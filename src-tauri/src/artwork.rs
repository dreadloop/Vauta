//! Artwork handling: size and pixel limits, normalization to JPEG, the
//! per-session temporary cover folder, content-addressed grid thumbnails,
//! clipboard images, export, and the artwork-only Tauri commands.
//!
//! Temporary covers are an ownership protocol. Everything under the run folder
//! belongs to this process, a save or export names a cover only through
//! `session_cover_source`, and `remove_temp_cover_images` deletes only paths
//! that resolve inside it.
//!
//! Deliberate choices about what stayed in `lib.rs`:
//! - `TEMP_FILE_COUNTER` is shared with `fs_durable::transaction_path` and the
//!   test directories, so neither module depends on the other.
//! - The text clipboard commands and `MAX_CLIPBOARD_TEXT_BYTES` carry no artwork.
//! - `prepare_save_at` and `admit_save_tracks` stay with the save protocol in
//!   `save_transaction.rs`. They call `read_artwork_file`, `cover_mime_type`, and
//!   `session_cover_source`.

use super::{
    audio_metadata::AudioMetadata, file_dialog, fs_durable::remove_file_if_exists,
    session::SessionFileRegistry, tag_cache::parsed_tag_from_cache, validate_request_strings,
    TEMP_FILE_COUNTER,
};
use image::{codecs::jpeg::JpegEncoder, DynamicImage, ImageFormat, ImageReader, Limits};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    fs::{self, File},
    io::{BufWriter, Cursor, Read, Write},
    path::{Path, PathBuf},
    sync::{atomic::Ordering, Arc, Mutex, OnceLock},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri_plugin_clipboard_manager::ClipboardExt;

fn copy_cover_to_system_clipboard(app: &tauri::AppHandle, path: &str) -> Result<(), String> {
    let bytes = read_artwork_file(path)?;
    let decoded = decode_artwork(&bytes)
        .map_err(|error| format!("Could not decode cover art: {error}"))?
        .to_rgba8();
    let (width, height) = decoded.dimensions();
    let image = tauri::image::Image::new_owned(decoded.into_raw(), width, height);
    app.clipboard()
        .write_image(&image)
        .map_err(|error| format!("Could not write cover art to the clipboard: {error}"))
}

pub(crate) static COVER_RUN_DIR: OnceLock<PathBuf> = OnceLock::new();

static THUMBNAIL_CACHE: OnceLock<Mutex<ThumbnailCache>> = OnceLock::new();

type ThumbnailResult = Result<PathBuf, String>;

struct ThumbnailCacheEntry {
    result: Arc<OnceLock<ThumbnailResult>>,
    last_used: u64,
}

#[derive(Default)]
struct ThumbnailCache {
    entries: HashMap<String, ThumbnailCacheEntry>,
    lru: BTreeMap<u64, String>,
    clock: u64,
}

impl ThumbnailCache {
    fn acquire(&mut self, key: &str) -> (Arc<OnceLock<ThumbnailResult>>, Vec<PathBuf>) {
        self.clock = self.clock.wrapping_add(1);
        let last_used = self.clock;
        let result = {
            use std::collections::hash_map::Entry;
            match self.entries.entry(key.to_owned()) {
                Entry::Occupied(mut occupied) => {
                    let old_last_used = occupied.get().last_used;
                    let entry = occupied.get_mut();
                    entry.last_used = last_used;
                    if old_last_used != last_used {
                        self.lru.remove(&old_last_used);
                        self.lru.insert(last_used, key.to_owned());
                    }
                    entry.result.clone()
                }
                Entry::Vacant(vacant) => {
                    let result = Arc::new(OnceLock::new());
                    vacant.insert(ThumbnailCacheEntry {
                        result: result.clone(),
                        last_used,
                    });
                    self.lru.insert(last_used, key.to_owned());
                    result
                }
            }
        };

        let mut evicted = Vec::new();
        while self.entries.len() > MAX_THUMBNAIL_CACHE_ENTRIES {
            let evict_info: Option<(u64, String)> = self.lru.iter().find_map(|(lu, k)| {
                if k == key {
                    return None;
                }
                self.entries.get(k).and_then(|entry| {
                    if Arc::strong_count(&entry.result) == 1 && entry.result.get().is_some() {
                        Some((*lu, k.clone()))
                    } else {
                        None
                    }
                })
            });
            let Some((lu, candidate)) = evict_info else {
                break;
            };
            self.lru.remove(&lu);
            if let Some(entry) = self.entries.remove(&candidate) {
                if let Some(Ok(path)) = entry.result.get() {
                    evicted.push(path.clone());
                }
            }
        }
        (result, evicted)
    }

    fn remove_if_same(&mut self, key: &str, result: &Arc<OnceLock<ThumbnailResult>>) -> bool {
        let matches = self
            .entries
            .get(key)
            .is_some_and(|entry| Arc::ptr_eq(&entry.result, result));
        if !matches {
            return false;
        }
        let old = self
            .entries
            .remove(key)
            .expect("matching thumbnail entry must exist");
        self.lru.remove(&old.last_used);
        true
    }
}

fn covers_dir() -> Result<PathBuf, String> {
    let path = COVER_RUN_DIR
        .get_or_init(|| {
            let stamp = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos();
            std::env::temp_dir()
                .join("vauta_covers")
                .join(format!("{}-{stamp}", std::process::id()))
        })
        .clone();
    fs::create_dir_all(&path)
        .map_err(|e| format!("Could not create the temporary cover-art folder: {e}"))?;
    Ok(path)
}

pub(crate) fn cleanup_stale_cover_dirs() {
    const STALE_COVER_AGE: Duration = Duration::from_secs(24 * 60 * 60);
    let now = SystemTime::now();
    let root = std::env::temp_dir().join("vauta_covers");
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let old_enough = entry
            .metadata()
            .and_then(|metadata| metadata.modified())
            .ok()
            .is_some_and(|modified| cover_dir_is_stale(modified, now, STALE_COVER_AGE));
        if old_enough && entry.file_type().is_ok_and(|file_type| file_type.is_dir()) {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}

fn cover_dir_is_stale(modified: SystemTime, now: SystemTime, minimum_age: Duration) -> bool {
    now.duration_since(modified)
        .is_ok_and(|age| age >= minimum_age)
}

const MAX_TEMP_COVER_CLEANUP_PATHS: usize = 512;

#[tauri::command]
pub(crate) fn remove_temp_cover_images(paths: Vec<String>) -> Result<(), String> {
    if paths.len() > MAX_TEMP_COVER_CLEANUP_PATHS {
        return Err(
            "Too many temporary cover art paths in one cleanup request (maximum 512)".to_string(),
        );
    }
    validate_request_strings(paths.iter().map(String::as_str))?;
    let run_dir = covers_dir()?.canonicalize().map_err(|e| e.to_string())?;
    for path in paths {
        let candidate = PathBuf::from(path);
        let canonical = match candidate.canonicalize() {
            Ok(path) => path,
            Err(_) => continue,
        };
        if canonical.starts_with(&run_dir) && canonical.is_file() {
            fs::remove_file(canonical)
                .map_err(|e| format!("Could not remove temporary cover art: {e}"))?;
        }
    }
    Ok(())
}

fn temp_jpeg_path() -> Result<PathBuf, String> {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_nanos();
    let count = TEMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
    Ok(covers_dir()?.join(format!("cover-{stamp}-{count}.jpg")))
}

fn temp_image_path(extension: &str) -> Result<PathBuf, String> {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_nanos();
    let count = TEMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
    Ok(covers_dir()?.join(format!("cover-{stamp}-{count}.{extension}")))
}

pub(crate) const MAX_ARTWORK_BYTES: usize = 32 * 1024 * 1024;
const MAX_ARTWORK_DIMENSION: u32 = 3000;
const MAX_ARTWORK_PIXELS: u64 = 40_000_000;
const MAX_ARTWORK_DECODE_BYTES: u64 = MAX_ARTWORK_PIXELS * 4;

const JPEG_QUALITY: u8 = 88;
const THUMBNAIL_DIMENSION: u32 = 128;
const THUMBNAIL_JPEG_QUALITY: u8 = 82;
const MAX_THUMBNAIL_CACHE_ENTRIES: usize = 512;

fn validate_artwork_byte_length(byte_length: usize) -> Result<(), String> {
    if byte_length > MAX_ARTWORK_BYTES {
        Err("Cover art is larger than 32 MiB.".to_string())
    } else {
        Ok(())
    }
}

pub(crate) fn read_artwork_file(path: impl AsRef<Path>) -> Result<Vec<u8>, String> {
    let path = path.as_ref();
    let file = File::open(path).map_err(|error| format!("Could not read cover art: {error}"))?;
    let metadata = file
        .metadata()
        .map_err(|error| format!("Could not inspect cover art: {error}"))?;
    if !metadata.is_file() {
        return Err("Cover art must be a file".to_string());
    }
    let byte_length = usize::try_from(metadata.len()).unwrap_or(usize::MAX);
    validate_artwork_byte_length(byte_length)?;

    // Read through a capped handle as well as checking metadata. This keeps the
    // allocation bounded if a file is replaced or grows between inspection and read.
    let mut bytes = Vec::new();
    bytes
        .try_reserve_exact(byte_length)
        .map_err(|_| "There is not enough memory to read the cover art".to_string())?;
    file.take((MAX_ARTWORK_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("Could not read cover art: {error}"))?;
    validate_artwork_byte_length(bytes.len())?;
    Ok(bytes)
}

pub(crate) fn session_cover_source(path: impl AsRef<Path>) -> Result<PathBuf, String> {
    let run_dir = covers_dir()?
        .canonicalize()
        .map_err(|error| error.to_string())?;
    let source = path
        .as_ref()
        .canonicalize()
        .map_err(|error| format!("Could not find cover art: {error}"))?;
    if !source.starts_with(run_dir) || !source.is_file() {
        return Err("This cover art is not available in the current Vauta session.".to_string());
    }
    Ok(source)
}

fn export_cover_art_to_path(
    source: impl AsRef<Path>,
    destination: impl AsRef<Path>,
) -> Result<(), String> {
    let source = session_cover_source(source)?;
    let bytes = read_artwork_file(source)?;
    inspect_artwork(&bytes)?;
    image_extension(&bytes).ok_or("Could not identify the image format")?;
    fs::write(destination.as_ref(), bytes).map_err(|error| {
        format!(
            "Could not save cover art to '{}': {error}",
            destination.as_ref().display()
        )
    })
}

fn artwork_decode_limits() -> Limits {
    let mut limits = Limits::default();
    // The pixel-count check below is the tighter constraint for normal images.
    // These strict axis limits also reject pathological 1-pixel-wide images
    // before a decoder can allocate from attacker-controlled dimensions.
    limits.max_image_width = Some(MAX_ARTWORK_PIXELS as u32);
    limits.max_image_height = Some(MAX_ARTWORK_PIXELS as u32);
    limits.max_alloc = Some(MAX_ARTWORK_DECODE_BYTES);
    limits
}

fn validate_artwork_dimensions(width: u32, height: u32) -> Result<(), String> {
    let pixels = u64::from(width)
        .checked_mul(u64::from(height))
        .ok_or("Cover art dimensions are too large")?;
    if pixels > MAX_ARTWORK_PIXELS {
        Err("Cover art exceeds the 40-megapixel limit.".to_string())
    } else {
        Ok(())
    }
}

fn inspect_artwork(bytes: &[u8]) -> Result<(ImageFormat, u32, u32), String> {
    validate_artwork_byte_length(bytes.len())?;
    let format = image::guess_format(bytes)
        .map_err(|error| format!("Could not identify the image format: {error}"))?;
    if !matches!(
        format,
        ImageFormat::Bmp
            | ImageFormat::Gif
            | ImageFormat::Jpeg
            | ImageFormat::Png
            | ImageFormat::WebP
    ) {
        return Err("Could not identify the image format".to_string());
    }

    // GIF decoding is deliberately not compiled into the native image pipeline,
    // but its logical-screen dimensions are fixed in the ten-byte header.
    let (width, height) = if format == ImageFormat::Gif {
        if bytes.len() < 10 {
            return Err(
                "Could not read the image dimensions because the GIF header is incomplete."
                    .to_string(),
            );
        }
        (
            u32::from(u16::from_le_bytes([bytes[6], bytes[7]])),
            u32::from(u16::from_le_bytes([bytes[8], bytes[9]])),
        )
    } else {
        let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
        reader.limits(artwork_decode_limits());
        reader
            .into_dimensions()
            .map_err(|error| format!("Could not read image dimensions: {error}"))?
    };
    validate_artwork_dimensions(width, height)?;
    Ok((format, width, height))
}

fn decode_artwork_with_format(bytes: &[u8], format: ImageFormat) -> Result<DynamicImage, String> {
    let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
    reader.limits(artwork_decode_limits());
    reader
        .decode()
        .map_err(|error| format!("Could not read image: {error}"))
}

fn decode_artwork(bytes: &[u8]) -> Result<DynamicImage, String> {
    let (format, _, _) = inspect_artwork(bytes)?;
    decode_artwork_with_format(bytes, format)
}

pub(crate) fn convert_to_jpeg(bytes: &[u8]) -> Result<String, String> {
    let (format, width, height) = inspect_artwork(bytes)?;
    let needs_resize = width > MAX_ARTWORK_DIMENSION || height > MAX_ARTWORK_DIMENSION;
    let path = temp_jpeg_path()?;

    // Preserve compliant JPEGs byte-for-byte. Oversized JPEGs and every other
    // supported format must be decoded so they can be bounded and normalized.
    if format == ImageFormat::Jpeg && !needs_resize {
        fs::write(&path, bytes).map_err(|e| format!("Could not write temporary cover art: {e}"))?;
        return Ok(path.to_string_lossy().to_string());
    }

    let converted = (|| {
        let image = decode_artwork_with_format(bytes, format)?;
        let image = if needs_resize {
            image.thumbnail(MAX_ARTWORK_DIMENSION, MAX_ARTWORK_DIMENSION)
        } else {
            image
        };
        let file = fs::File::create(&path)
            .map_err(|e| format!("Could not create the temporary cover-art file: {e}"))?;
        let mut output = BufWriter::new(file);
        JpegEncoder::new_with_quality(&mut output, JPEG_QUALITY)
            .encode_image(&image)
            .map_err(|e| format!("Could not prepare cover art: {e}"))?;
        output
            .flush()
            .map_err(|e| format!("Could not finish writing temporary cover art: {e}"))
    })();
    if let Err(error) = converted {
        let _ = fs::remove_file(&path);
        return Err(error);
    }
    Ok(path.to_string_lossy().to_string())
}

fn convert_clipboard_rgba_to_jpeg(rgba: &[u8], width: u32, height: u32) -> Result<String, String> {
    if width == 0 || height == 0 {
        return Err("The copied image has no width or height.".to_string());
    }
    validate_artwork_dimensions(width, height)?;
    let expected_bytes = u64::from(width)
        .checked_mul(u64::from(height))
        .and_then(|pixels| pixels.checked_mul(4))
        .ok_or("The copied image is too large to process.")?;
    if expected_bytes > MAX_ARTWORK_DECODE_BYTES
        || usize::try_from(expected_bytes).ok() != Some(rgba.len())
    {
        return Err("The copied image data is invalid.".to_string());
    }
    let rgb_bytes = usize::try_from(
        u64::from(width)
            .checked_mul(u64::from(height))
            .and_then(|pixels| pixels.checked_mul(3))
            .ok_or("The copied image is too large to process.")?,
    )
    .map_err(|_| "The copied image is too large to process.")?;
    let mut rgb = Vec::new();
    rgb.try_reserve_exact(rgb_bytes)
        .map_err(|_| "There is not enough memory to process the clipboard image")?;
    for pixel in rgba.as_chunks::<4>().0 {
        rgb.extend_from_slice(&pixel[..3]);
    }
    let path = temp_jpeg_path()?;
    let converted = (|| {
        let file = fs::File::create(&path)
            .map_err(|error| format!("Could not create the temporary cover-art file: {error}"))?;
        let mut output = BufWriter::new(file);
        let mut encoder = JpegEncoder::new_with_quality(&mut output, JPEG_QUALITY);
        if width > MAX_ARTWORK_DIMENSION || height > MAX_ARTWORK_DIMENSION {
            let image = image::RgbImage::from_raw(width, height, rgb)
                .ok_or("The copied image data is invalid.")?;
            encoder.encode_image(
                &DynamicImage::ImageRgb8(image)
                    .thumbnail(MAX_ARTWORK_DIMENSION, MAX_ARTWORK_DIMENSION),
            )
        } else {
            encoder.encode(&rgb, width, height, image::ColorType::Rgb8.into())
        }
        .map_err(|error| format!("Could not prepare the copied cover art: {error}"))?;
        drop(encoder);
        output
            .flush()
            .map_err(|error| format!("Could not finish writing temporary cover art: {error}"))
    })();
    if let Err(error) = converted {
        let _ = fs::remove_file(&path);
        return Err(error);
    }
    Ok(path.to_string_lossy().to_string())
}

/// A file copied in a file manager is authoritative, as it is on macOS, so a bad
/// one is an error instead of a reason to try the clipboard's image.
#[cfg(not(target_os = "macos"))]
fn single_copied_file(mut files: Vec<PathBuf>) -> Result<Option<PathBuf>, String> {
    if files.len() > 1 {
        return Err("Copy exactly one image file before pasting".to_string());
    }
    files
        .pop()
        .map(|path| validated_dropped_image_path(path.to_string_lossy().into_owned()))
        .transpose()
}

fn paste_cover_from_system_clipboard(app: &tauri::AppHandle) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    if let Some(path) = crate::clipboard_artwork_macos::paste_file_artwork()? {
        return Ok(path);
    }
    #[cfg(target_os = "linux")]
    let files = crate::clipboard_linux::copied_files(app)?;
    #[cfg(target_os = "windows")]
    let files = crate::clipboard_windows::copied_files()?;
    #[cfg(not(target_os = "macos"))]
    if let Some(path) = single_copied_file(files)? {
        return convert_to_jpeg(&read_artwork_file(path)?);
    }
    let image = app
        .clipboard()
        .read_image()
        .map_err(|error| format!("Could not read cover art from the clipboard: {error}"))?;
    convert_clipboard_rgba_to_jpeg(image.rgba(), image.width(), image.height())
}

pub(crate) fn artwork_cache_key(data: &[u8]) -> String {
    lower_hex(&Sha256::digest(data))
}

// sha2 0.11 digests no longer implement `LowerHex`. Cache keys and save revisions
// must keep the same lowercase hex text so existing thumbnails and tokens match.
pub(crate) fn lower_hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    bytes
        .iter()
        .fold(String::with_capacity(bytes.len() * 2), |mut text, byte| {
            let _ = write!(text, "{byte:02x}");
            text
        })
}

fn content_addressed_preview_path(key: &str, extension: &str) -> Result<PathBuf, String> {
    Ok(covers_dir()?.join(format!("thumbnail-{key}.{extension}")))
}

fn write_original_preview(data: &[u8], key: &str, extension: &str) -> ThumbnailResult {
    let path = content_addressed_preview_path(key, extension)?;
    if !path.exists() {
        fs::write(&path, data)
            .map_err(|error| format!("Could not cache cover art preview: {error}"))?;
    }
    Ok(path)
}

fn create_thumbnail(data: &[u8], key: &str) -> ThumbnailResult {
    let extension = image_extension(data).ok_or("Could not identify the image format")?;
    let (format, _, _) = inspect_artwork(data)?;
    if format == ImageFormat::Gif {
        return write_original_preview(data, key, extension);
    }

    let image = decode_artwork_with_format(data, format)?
        .thumbnail(THUMBNAIL_DIMENSION, THUMBNAIL_DIMENSION);
    let path = content_addressed_preview_path(key, "jpg")?;
    if path.exists() {
        return Ok(path);
    }
    let file = fs::File::create(&path)
        .map_err(|error| format!("Could not create cover art thumbnail: {error}"))?;
    let mut output = BufWriter::new(file);
    if let Err(error) = JpegEncoder::new_with_quality(&mut output, THUMBNAIL_JPEG_QUALITY)
        .encode_image(&image)
        .map_err(|error| format!("Could not encode cover art thumbnail: {error}"))
        .and_then(|()| {
            output
                .flush()
                .map_err(|error| format!("Could not finish writing the cover-art preview: {error}"))
        })
    {
        let _ = fs::remove_file(&path);
        return Err(error);
    }
    Ok(path)
}

fn cached_artwork_preview(
    metadata: &AudioMetadata,
    cached_key: Option<&str>,
) -> Result<Option<String>, String> {
    let Some(data) = metadata.artwork() else {
        return Ok(None);
    };
    validate_artwork_byte_length(data.len())?;
    // The parsed-tag cache precomputes the content key so a repeat preview does
    // not re-hash embedded art that can reach the artwork byte limit.
    let key = cached_key
        .map(str::to_owned)
        .unwrap_or_else(|| artwork_cache_key(data));
    let cache = THUMBNAIL_CACHE.get_or_init(|| Mutex::new(ThumbnailCache::default()));
    loop {
        let (result, evicted) = cache
            .lock()
            .map_err(|_| "Cover art thumbnail cache is unavailable".to_string())?
            .acquire(&key);
        for path in evicted {
            let _ = remove_file_if_exists(&path);
        }

        let initialized = result.get().cloned();
        let stale = match initialized.as_ref() {
            Some(Ok(path)) => !path.exists(),
            Some(Err(_)) => true,
            None => false,
        };
        if stale {
            cache
                .lock()
                .map_err(|_| "Cover art thumbnail cache is unavailable".to_string())?
                .remove_if_same(&key, &result);
            continue;
        }

        let path = match initialized {
            Some(result) => result?,
            None => result
                .get_or_init(|| create_thumbnail(data, &key))
                .clone()?,
        };
        return Ok(Some(path.to_string_lossy().to_string()));
    }
}

fn original_image_from_tag(metadata: &AudioMetadata) -> Result<Option<String>, String> {
    // Full-quality extraction never transforms embedded artwork. Only the
    // separate grid preview is resized; copy, undo, and save use these bytes.
    let Some(data) = metadata.artwork() else {
        return Ok(None);
    };
    let (_, _, _) = inspect_artwork(data)?;
    let extension = image_extension(data).ok_or("Could not identify the image format")?;
    let path = temp_image_path(extension)?;
    fs::write(&path, data).map_err(|error| format!("Could not extract cover art: {error}"))?;
    Ok(Some(path.to_string_lossy().to_string()))
}

fn image_extension(data: &[u8]) -> Option<&'static str> {
    if is_jpeg(data) {
        Some("jpg")
    } else if data.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("png")
    } else if data.len() >= 12 && &data[0..4] == b"RIFF" && &data[8..12] == b"WEBP" {
        Some("webp")
    } else if data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a") {
        Some("gif")
    } else if data.starts_with(b"BM") {
        Some("bmp")
    } else {
        None
    }
}

fn is_jpeg(data: &[u8]) -> bool {
    data.starts_with(&[0xff, 0xd8, 0xff])
}

pub(crate) fn cover_mime_type(path: &str) -> &'static str {
    match Path::new(path)
        .extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| extension.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => "image/png",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("bmp") => "image/bmp",
        _ => "image/jpeg",
    }
}

#[tauri::command]
pub(crate) async fn load_track_cover(
    path: String,
    registry: tauri::State<'_, SessionFileRegistry>,
) -> Result<Option<String>, String> {
    let registry = registry.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let path = registry
            .authorize(Path::new(&path))?
            .to_str()
            .ok_or("Vauta cannot open files whose paths contain unsupported text.")?
            .to_string();
        let (tag, _) = parsed_tag_from_cache(&path)?;
        original_image_from_tag(&tag)
    })
    .await
    .map_err(|error| format!("Cover art loading task failed: {error}"))?
}

#[tauri::command]
pub(crate) async fn load_track_cover_preview(
    path: String,
    registry: tauri::State<'_, SessionFileRegistry>,
) -> Result<Option<String>, String> {
    let registry = registry.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let path = registry
            .authorize(Path::new(&path))?
            .to_str()
            .ok_or("Vauta cannot open files whose paths contain unsupported text.")?
            .to_string();
        let (tag, artwork_key) = parsed_tag_from_cache(&path)?;
        cached_artwork_preview(&tag, artwork_key.as_deref())
    })
    .await
    .map_err(|error| format!("Cover art preview task failed: {error}"))?
}

#[tauri::command]
pub(crate) async fn select_cover_art(
    window: tauri::WebviewWindow,
) -> Result<Option<String>, String> {
    // The async dialog suspends this task instead of pinning a runtime thread
    // while the native window is open; only the bounded decode work blocks.
    let Some(path) = file_dialog(&window)
        .add_filter("Images", &["png", "jpg", "jpeg", "webp", "bmp"])
        .pick_file()
        .await
        .map(|file| file.path().to_path_buf())
    else {
        return Ok(None);
    };
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = read_artwork_file(path)?;
        convert_to_jpeg(&bytes).map(Some)
    })
    .await
    .map_err(|error| format!("Could not select cover art: {error}"))?
}

/// How the desktop suite answers the native Save dialog, which WebDriver cannot drive.
#[cfg(feature = "e2e")]
enum E2eCoverExport {
    Cancel,
    Directory(PathBuf),
}

#[cfg(feature = "e2e")]
static E2E_COVER_EXPORT: Mutex<Option<E2eCoverExport>> = Mutex::new(None);

/// `Some(directory)` makes the next exports write `cover.<extension>` there, the
/// dialog's default name. `None` makes them behave as if the dialog were cancelled.
#[cfg(feature = "e2e")]
#[tauri::command]
pub(crate) fn set_e2e_cover_export_path(directory: Option<String>) -> Result<(), String> {
    let choice = match directory {
        None => E2eCoverExport::Cancel,
        Some(directory) if Path::new(&directory).is_absolute() => {
            E2eCoverExport::Directory(PathBuf::from(directory))
        }
        Some(_) => return Err("The end-to-end export directory must be absolute".to_string()),
    };
    *E2E_COVER_EXPORT
        .lock()
        .map_err(|_| "The end-to-end export choice is unavailable".to_string())? = Some(choice);
    Ok(())
}

/// Returns `None` while no choice is set, so the real dialog still opens.
#[cfg(feature = "e2e")]
fn e2e_cover_export_destination(extension: &str) -> Option<Option<PathBuf>> {
    match E2E_COVER_EXPORT.lock().ok()?.as_ref()? {
        E2eCoverExport::Cancel => Some(None),
        E2eCoverExport::Directory(directory) => {
            Some(Some(directory.join(format!("cover.{extension}"))))
        }
    }
}

#[tauri::command]
pub(crate) async fn extract_cover_art(
    window: tauri::WebviewWindow,
    source_path: String,
) -> Result<Option<String>, String> {
    let (source, filter_name, extension) = tauri::async_runtime::spawn_blocking(move || {
        let source = session_cover_source(&source_path)?;
        let bytes = read_artwork_file(&source)?;
        inspect_artwork(&bytes)?;
        let extension = image_extension(&bytes).ok_or("Could not identify the image format")?;
        let filter_name = match extension {
            "jpg" => "JPEG image",
            "png" => "PNG image",
            "webp" => "WebP image",
            "gif" => "GIF image",
            "bmp" => "BMP image",
            _ => "Image",
        };
        Ok::<_, String>((source, filter_name, extension))
    })
    .await
    .map_err(|error| format!("Could not inspect cover art for export: {error}"))??;

    #[cfg(feature = "e2e")]
    let e2e_destination = e2e_cover_export_destination(extension);
    #[cfg(not(feature = "e2e"))]
    let e2e_destination: Option<Option<PathBuf>> = None;

    // Awaiting the async Save dialog keeps the task suspended while the user
    // chooses a destination instead of holding a runtime thread.
    let destination = match e2e_destination {
        Some(chosen) => chosen,
        None => file_dialog(&window)
            .set_file_name(format!("cover.{extension}"))
            .add_filter(filter_name, &[extension])
            .save_file()
            .await
            .map(|file| file.path().to_path_buf()),
    };

    let Some(destination) = destination else {
        return Ok(None);
    };

    tauri::async_runtime::spawn_blocking(move || {
        export_cover_art_to_path(source, &destination)?;
        Ok(Some(destination.to_string_lossy().to_string()))
    })
    .await
    .map_err(|error| format!("Could not export cover art: {error}"))?
}

pub(crate) fn validated_dropped_image_path(path: String) -> Result<PathBuf, String> {
    let path = PathBuf::from(path)
        .canonicalize()
        .map_err(|error| format!("Could not access the cover-art file: {error}"))?;
    let metadata =
        fs::metadata(&path).map_err(|e| format!("Could not inspect the cover-art file: {e}"))?;
    if !metadata.is_file() {
        return Err("Cover art must be a file".to_string());
    }
    if metadata.len() > 32 * 1024 * 1024 {
        return Err("Cover art is larger than 32 MiB.".to_string());
    }
    Ok(path)
}

#[tauri::command]
pub(crate) async fn save_temp_image_from_path(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = validated_dropped_image_path(path)?;
        convert_to_jpeg(&read_artwork_file(path)?)
    })
    .await
    .map_err(|error| format!("Could not prepare dropped cover art: {error}"))?
}

#[tauri::command]
pub(crate) async fn copy_cover_art_to_clipboard(
    path: String,
    app: tauri::AppHandle,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || copy_cover_to_system_clipboard(&app, &path))
        .await
        .map_err(|error| format!("The cover-art clipboard operation failed: {error}"))?
}

#[tauri::command]
pub(crate) async fn paste_cover_art_from_clipboard(
    app: tauri::AppHandle,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || paste_cover_from_system_clipboard(&app))
        .await
        .map_err(|error| format!("The cover-art clipboard operation failed: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{jpeg_bytes, write, TestDirectory};
    use id3::{
        frame::{Picture, PictureType},
        Tag, TagLike,
    };

    #[test]
    fn artwork_cache_keys_are_lowercase_sha256_hex() {
        // Existing cached thumbnails are named by this exact text.
        assert_eq!(
            artwork_cache_key(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(lower_hex(&[0x00, 0x0f, 0xa0]), "000fa0");
    }

    fn bmp_bytes(width: u32, height: u32) -> Vec<u8> {
        let mut output = Cursor::new(Vec::new());
        DynamicImage::new_rgb8(width, height)
            .write_to(&mut output, image::ImageFormat::Bmp)
            .unwrap();
        output.into_inner()
    }

    #[test]
    fn thumbnail_limits_match_the_documented_runtime_limits() {
        // docs/ARCHITECTURE.md lists these values under "Runtime limits".
        assert_eq!(THUMBNAIL_DIMENSION, 128);
        assert_eq!(MAX_THUMBNAIL_CACHE_ENTRIES, 512);
    }

    #[test]
    fn identifies_jpeg_bytes_from_their_signature() {
        assert!(is_jpeg(&[0xff, 0xd8, 0xff, 0xe0]));
        assert!(!is_jpeg(b"\x89PNG\r\n\x1a\n"));
        assert!(!is_jpeg(&[0xff, 0xd8]));
    }

    #[test]
    fn preserves_compliant_jpeg_artwork_byte_for_byte() {
        let input = jpeg_bytes(64, 64);
        let output_path = PathBuf::from(convert_to_jpeg(&input).unwrap());

        assert_eq!(fs::read(&output_path).unwrap(), input);
        fs::remove_file(output_path).unwrap();
    }

    #[test]
    fn temporary_cover_cleanup_is_limited_to_the_current_session_directory() {
        let external_directory = TestDirectory::new();
        let external_path = external_directory.0.join("external-cover.jpg");
        let session_path = temp_jpeg_path().unwrap();
        write(&external_path, "external");
        write(&session_path, "session");

        remove_temp_cover_images(vec![
            external_path.to_string_lossy().to_string(),
            session_path.to_string_lossy().to_string(),
        ])
        .unwrap();

        assert!(external_path.exists());
        assert!(!session_path.exists());
    }

    #[test]
    fn matching_artwork_reuses_one_grid_sized_thumbnail() {
        let data = jpeg_bytes(640, 400);
        let original_data = data.clone();
        let key = artwork_cache_key(&data);
        let mut tag = Tag::new();
        tag.add_frame(Picture {
            mime_type: "image/jpeg".to_string(),
            picture_type: PictureType::CoverFront,
            description: String::new(),
            data,
        });

        let metadata = AudioMetadata::Mp3(Some(tag));
        let first = PathBuf::from(cached_artwork_preview(&metadata, None).unwrap().unwrap());
        let second = PathBuf::from(cached_artwork_preview(&metadata, None).unwrap().unwrap());
        let original = PathBuf::from(original_image_from_tag(&metadata).unwrap().unwrap());
        let (width, height) = ImageReader::open(&first)
            .unwrap()
            .into_dimensions()
            .unwrap();

        assert_eq!(first, second);
        assert!(first.file_name().unwrap().to_string_lossy().contains(&key));
        assert!(width <= THUMBNAIL_DIMENSION);
        assert!(height <= THUMBNAIL_DIMENSION);
        assert_ne!(first, original);
        assert_eq!(fs::read(&original).unwrap(), original_data);
        fs::remove_file(first).unwrap();
        fs::remove_file(original).unwrap();
    }

    #[test]
    fn grid_thumbnails_stay_sharp_at_maximum_zoom_on_retina() {
        // A 36 CSS px cover at the 150% maximum zoom on a 2x display needs 108 device pixels.
        const REQUIRED_DEVICE_PIXELS: u32 = 36 * 150 / 100 * 2;
        let key = "test-grid-thumbnail-retina";
        let expected = content_addressed_preview_path(key, "jpg").unwrap();
        // `create_thumbnail` reuses an existing file, so clear a leftover from an earlier run.
        let _ = fs::remove_file(&expected);

        let created = create_thumbnail(&jpeg_bytes(640, 640), key).unwrap();
        let (width, height) = ImageReader::open(&created)
            .unwrap()
            .into_dimensions()
            .unwrap();

        assert!(width.max(height) >= REQUIRED_DEVICE_PIXELS);
        fs::remove_file(created).unwrap();
    }

    #[test]
    fn thumbnail_cache_evicts_the_least_recently_used_completed_entry() {
        let mut cache = ThumbnailCache::default();
        let (first, _) = cache.acquire("coalesced");
        let (second, _) = cache.acquire("coalesced");
        assert!(std::sync::Arc::ptr_eq(&first, &second));
        first.set(Ok(PathBuf::from("/tmp/coalesced.jpg"))).unwrap();
        drop(first);
        drop(second);

        let mut evicted = Vec::new();
        for index in 0..MAX_THUMBNAIL_CACHE_ENTRIES {
            let key = format!("test-thumbnail-{index}");
            let (result, removed) = cache.acquire(&key);
            result
                .set(Ok(PathBuf::from(format!("/tmp/{key}.jpg"))))
                .unwrap();
            evicted.extend(removed);
        }

        assert_eq!(cache.entries.len(), MAX_THUMBNAIL_CACHE_ENTRIES);
        assert_eq!(evicted.len(), 1);
        assert!(evicted[0].ends_with("coalesced.jpg"));
    }

    #[test]
    fn thumbnail_cache_removes_stale_results_only_when_identity_still_matches() {
        let mut cache = ThumbnailCache::default();
        let (stale, _) = cache.acquire("artwork");
        stale.set(Ok(PathBuf::from("missing.jpg"))).unwrap();

        assert!(cache.remove_if_same("artwork", &stale));
        let (replacement, _) = cache.acquire("artwork");
        assert!(!Arc::ptr_eq(&stale, &replacement));
        assert!(!cache.remove_if_same("artwork", &stale));
        assert!(Arc::ptr_eq(
            &replacement,
            &cache.entries.get("artwork").unwrap().result
        ));
    }

    #[test]
    fn cover_directory_staleness_requires_the_full_minimum_age() {
        let now = UNIX_EPOCH + Duration::from_secs(200_000);
        let minimum_age = Duration::from_secs(24 * 60 * 60);

        assert!(!cover_dir_is_stale(
            now - minimum_age + Duration::from_secs(1),
            now,
            minimum_age
        ));
        assert!(cover_dir_is_stale(now - minimum_age, now, minimum_age));
        assert!(!cover_dir_is_stale(
            now + Duration::from_secs(1),
            now,
            minimum_age
        ));
    }

    #[test]
    fn clipboard_rgba_is_validated_and_normalized_to_jpeg() {
        let path = convert_clipboard_rgba_to_jpeg(&[255; 4 * 2 * 3], 2, 3).unwrap();
        let bytes = fs::read(&path).unwrap();
        let (width, height) = ImageReader::open(&path).unwrap().into_dimensions().unwrap();

        assert!(is_jpeg(&bytes));
        assert_eq!((width, height), (2, 3));
        assert_eq!(
            convert_clipboard_rgba_to_jpeg(&[0; 3], 1, 1).unwrap_err(),
            "The copied image data is invalid."
        );
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn oversized_clipboard_rgba_is_resized_within_the_normalized_limit() {
        let width = MAX_ARTWORK_DIMENSION + 1;
        let height = 2;
        let rgba = vec![127; width as usize * height as usize * 4];
        let path = convert_clipboard_rgba_to_jpeg(&rgba, width, height).unwrap();
        let bytes = fs::read(&path).unwrap();
        let (output_width, output_height) =
            ImageReader::open(&path).unwrap().into_dimensions().unwrap();

        assert!(is_jpeg(&bytes));
        assert!(output_width <= MAX_ARTWORK_DIMENSION);
        assert!(output_height <= MAX_ARTWORK_DIMENSION);
        assert_eq!(output_width, MAX_ARTWORK_DIMENSION);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn clipboard_rgba_rejects_images_above_the_pixel_limit_before_buffer_validation() {
        assert_eq!(
            convert_clipboard_rgba_to_jpeg(&[], 10_000, 4_001).unwrap_err(),
            "Cover art exceeds the 40-megapixel limit."
        );
    }

    #[test]
    fn rejects_artwork_over_the_byte_limit() {
        assert!(validate_artwork_byte_length(MAX_ARTWORK_BYTES).is_ok());
        assert_eq!(
            validate_artwork_byte_length(MAX_ARTWORK_BYTES + 1).unwrap_err(),
            "Cover art is larger than 32 MiB."
        );
    }

    #[test]
    fn artwork_file_reads_are_capped_before_allocation() {
        let root = TestDirectory::new();
        let path = root.0.join("oversized.jpg");
        let file = fs::File::create(&path).unwrap();
        file.set_len((MAX_ARTWORK_BYTES + 1) as u64).unwrap();

        assert_eq!(
            read_artwork_file(path).unwrap_err(),
            "Cover art is larger than 32 MiB."
        );
    }

    #[test]
    fn cover_art_export_preserves_exact_bytes() {
        let source = temp_image_path("jpg").unwrap();
        let destination_root = TestDirectory::new();
        let destination = destination_root.0.join("exported.jpg");
        let bytes = jpeg_bytes(3, 2);
        fs::write(&source, &bytes).unwrap();

        export_cover_art_to_path(&source, &destination).unwrap();

        assert_eq!(fs::read(destination).unwrap(), bytes);
        fs::remove_file(source).unwrap();
    }

    #[test]
    fn cover_art_export_rejects_non_session_sources_and_write_failures() {
        let outside_root = TestDirectory::new();
        let outside_source = outside_root.0.join("outside.jpg");
        fs::write(&outside_source, jpeg_bytes(2, 2)).unwrap();
        let destination_root = TestDirectory::new();
        let destination = destination_root.0.join("exported.jpg");

        assert_eq!(
            export_cover_art_to_path(&outside_source, &destination).unwrap_err(),
            "This cover art is not available in the current Vauta session."
        );

        let session_source = temp_image_path("jpg").unwrap();
        fs::write(&session_source, jpeg_bytes(2, 2)).unwrap();
        let error = export_cover_art_to_path(&session_source, &destination_root.0).unwrap_err();
        assert!(error.contains("Could not save cover art"), "{error}");
        fs::remove_file(session_source).unwrap();
    }

    #[test]
    fn artwork_decoders_use_the_pixel_memory_ceiling() {
        let limits = artwork_decode_limits();

        assert_eq!(limits.max_alloc, Some(MAX_ARTWORK_DECODE_BYTES));
        assert_eq!(limits.max_image_width, Some(MAX_ARTWORK_PIXELS as u32));
        assert_eq!(limits.max_image_height, Some(MAX_ARTWORK_PIXELS as u32));
    }

    #[test]
    fn dropped_bmp_and_content_validated_spoofed_extensions_are_normalized() {
        let root = TestDirectory::new();
        let bmp = root.0.join("cover.bmp");
        let spoofed = root.0.join("cover.txt");
        let bytes = bmp_bytes(3, 2);
        fs::write(&bmp, &bytes).unwrap();
        fs::write(&spoofed, &bytes).unwrap();

        for source in [bmp, spoofed] {
            let validated = validated_dropped_image_path(source.to_string_lossy().into()).unwrap();
            let output =
                PathBuf::from(convert_to_jpeg(&read_artwork_file(validated).unwrap()).unwrap());
            assert!(is_jpeg(&fs::read(&output).unwrap()));
            fs::remove_file(output).unwrap();
        }
    }

    #[test]
    fn user_supplied_gif_remains_unsupported_for_normalization() {
        let gif = b"GIF89a\x01\x00\x01\x00\x00\x00\x00\x00\x00\x00";
        assert!(convert_to_jpeg(gif)
            .unwrap_err()
            .contains("Could not read image"));
    }

    #[test]
    fn oversized_gif_is_not_passed_through_as_a_browser_preview() {
        let data = b"GIF89a\xff\xff\xff\xff";
        let key = artwork_cache_key(data);

        assert_eq!(
            inspect_artwork(data).unwrap_err(),
            "Cover art exceeds the 40-megapixel limit."
        );
        assert_eq!(
            create_thumbnail(data, &key).unwrap_err(),
            "Cover art exceeds the 40-megapixel limit."
        );
    }

    #[test]
    fn resizes_and_reencodes_oversized_jpeg_artwork() {
        let input = jpeg_bytes(MAX_ARTWORK_DIMENSION + 1, 2);
        let output_path = PathBuf::from(convert_to_jpeg(&input).unwrap());
        let output = fs::read(&output_path).unwrap();
        let (width, height) = ImageReader::new(Cursor::new(&output))
            .with_guessed_format()
            .unwrap()
            .into_dimensions()
            .unwrap();

        assert_ne!(output, input);
        assert!(width <= MAX_ARTWORK_DIMENSION);
        assert!(height <= MAX_ARTWORK_DIMENSION);
        fs::remove_file(output_path).unwrap();
    }

    #[test]
    fn artwork_cleanup_rejects_oversized_requests_before_deleting_anything() {
        let path = temp_jpeg_path().unwrap();
        fs::write(&path, b"owned").unwrap();
        let paths =
            vec![path.to_str().unwrap().to_owned(); super::MAX_TEMP_COVER_CLEANUP_PATHS + 1];
        assert!(remove_temp_cover_images(paths)
            .unwrap_err()
            .contains("maximum 512"));
        assert_eq!(fs::read(&path).unwrap(), b"owned");
        remove_temp_cover_images(vec![path.to_str().unwrap().to_owned()]).unwrap();
        assert!(!path.exists());
    }
}
