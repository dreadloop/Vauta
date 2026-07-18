use id3::{
    frame::{Picture, PictureType},
    Tag, TagLike, Version,
};
use image::{ImageFormat, ImageReader};
use rfd::FileDialog;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Cursor,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        OnceLock,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use walkdir::WalkDir;

static COVER_RUN_DIR: OnceLock<PathBuf> = OnceLock::new();
static TEMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct TrackInfo {
    path: String,
    filename: String,
    title: String,
    artist: String,
    album: String,
    cover_path: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TrackSaveInfo {
    path: String,
    filename: String,
    title: String,
    artist: String,
    album: String,
    cover_path: Option<String>,
    cover_changed: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SaveSuccess {
    index: usize,
    path: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SaveFailure {
    index: usize,
    filename: String,
    error: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SaveResult {
    successful: Vec<SaveSuccess>,
    failed: Vec<SaveFailure>,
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
    fs::create_dir_all(&path).map_err(|e| e.to_string())?;
    Ok(path)
}

fn cleanup_stale_cover_dirs() {
    let root = std::env::temp_dir().join("vauta_covers");
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let stale = entry
            .metadata()
            .ok()
            .and_then(|metadata| metadata.modified().ok())
            .and_then(|modified| SystemTime::now().duration_since(modified).ok())
            .is_some_and(|age| age > Duration::from_secs(24 * 60 * 60));
        if stale {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}

fn temp_jpeg_path() -> Result<PathBuf, String> {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_nanos();
    Ok(covers_dir()?.join(format!("cover-{stamp}.jpg")))
}

fn temp_image_path(extension: &str) -> Result<PathBuf, String> {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_nanos();
    Ok(covers_dir()?.join(format!("cover-{stamp}.{extension}")))
}

fn transaction_path(parent: &Path, suffix: &str) -> Result<PathBuf, String> {
    for _ in 0..100 {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|e| e.to_string())?
            .as_nanos();
        let count = TEMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = parent.join(format!(".vauta-{stamp}-{count}{suffix}"));
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
        {
            Ok(_) => return Ok(path),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.to_string()),
        }
    }
    Err("Could not reserve a temporary save path".to_string())
}

fn convert_to_jpeg(bytes: &[u8]) -> Result<String, String> {
    let image = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| e.to_string())?
        .decode()
        .map_err(|e| format!("Could not read image: {e}"))?;
    let path = temp_jpeg_path()?;
    image
        .save_with_format(&path, ImageFormat::Jpeg)
        .map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().to_string())
}

fn image_from_tag(tag: &Tag) -> Option<String> {
    // Loading never transforms embedded artwork. Conversion to JPEG is only
    // performed when the user explicitly replaces cover art.
    tag.pictures()
        .filter(|picture| picture.picture_type == PictureType::CoverFront)
        .chain(tag.pictures())
        .find(|picture| image_extension(&picture.data).is_some())
        .and_then(|picture| {
            let extension = image_extension(&picture.data)?;
            let path = temp_image_path(extension).ok()?;
            fs::write(&path, &picture.data).ok()?;
            Some(path.to_string_lossy().to_string())
        })
}

fn image_extension(data: &[u8]) -> Option<&'static str> {
    if data.starts_with(&[0xff, 0xd8, 0xff]) {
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

fn cover_mime_type(path: &str) -> &'static str {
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

fn scan_paths(paths: Vec<String>) -> Vec<PathBuf> {
    paths
        .into_iter()
        .flat_map(|raw| {
            let path = PathBuf::from(raw);
            if path.is_dir() {
                WalkDir::new(path)
                    .into_iter()
                    .filter_map(Result::ok)
                    .filter(|e| e.file_type().is_file())
                    .map(|e| e.into_path())
                    .collect::<Vec<_>>()
            } else {
                vec![path]
            }
        })
        .filter(|path| {
            path.extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("mp3"))
        })
        .collect()
}

#[tauri::command]
fn load_tracks(paths: Vec<String>) -> Result<Vec<TrackInfo>, String> {
    scan_paths(paths)
        .into_iter()
        .map(|path| {
            let filename = path
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or_default()
                .to_owned();
            let tag = Tag::read_from_path(&path).unwrap_or_else(|_| Tag::new());
            let cover_path = image_from_tag(&tag);
            Ok(TrackInfo {
                path: path.to_string_lossy().to_string(),
                filename,
                title: tag.title().unwrap_or_default().to_owned(),
                artist: tag.artist().unwrap_or_default().to_owned(),
                album: tag.album().unwrap_or_default().to_owned(),
                cover_path,
            })
        })
        .collect()
}

#[tauri::command]
fn select_directory() -> Option<String> {
    FileDialog::new()
        .pick_folder()
        .map(|p| p.to_string_lossy().to_string())
}

#[tauri::command]
fn select_directories() -> Option<Vec<String>> {
    FileDialog::new().pick_folders().map(|paths| {
        paths
            .into_iter()
            .map(|path| path.to_string_lossy().to_string())
            .collect()
    })
}

#[tauri::command]
fn select_mp3_files() -> Option<Vec<String>> {
    FileDialog::new()
        .add_filter("MP3 audio", &["mp3"])
        .pick_files()
        .map(|paths| {
            paths
                .into_iter()
                .map(|path| path.to_string_lossy().to_string())
                .collect()
        })
}

#[tauri::command]
fn select_cover_art() -> Result<Option<String>, String> {
    match FileDialog::new()
        .add_filter("Images", &["png", "jpg", "jpeg", "webp"])
        .pick_file()
    {
        Some(path) => Ok(Some(convert_to_jpeg(
            &fs::read(path).map_err(|e| e.to_string())?,
        )?)),
        None => Ok(None),
    }
}

#[tauri::command]
fn save_temp_image_from_bytes(bytes: Vec<u8>) -> Result<String, String> {
    convert_to_jpeg(&bytes)
}

#[tauri::command]
fn save_temp_image_from_path(path: String) -> Result<String, String> {
    convert_to_jpeg(&fs::read(path).map_err(|e| e.to_string())?)
}

fn valid_filename(filename: &str) -> bool {
    !filename.trim().is_empty()
        && !filename.contains(['/', '\\', '\0'])
        && filename.ends_with(".mp3")
}

fn save_track(track: TrackSaveInfo, strip_metadata: bool) -> Result<String, String> {
    let original = PathBuf::from(&track.path);
    let parent = original.parent().ok_or("Invalid track path")?;
    if !valid_filename(&track.filename) {
        return Err(format!("Invalid filename: {}", track.filename));
    }
    let target = parent.join(&track.filename);
    if target != original && target.exists() {
        return Err(format!("A file named '{}' already exists", track.filename));
    }

    // Read and validate every required input before creating a staged copy. A corrupt
    // tag is an error, not an invitation to replace the user's metadata with blanks.
    let mut tag = if strip_metadata {
        Tag::new()
    } else {
        Tag::read_from_path(&original)
            .map_err(|error| format!("Could not read ID3 tags: {error}"))?
    };
    let cover = if track.cover_changed {
        track
            .cover_path
            .filter(|cover| !cover.trim().is_empty())
            .map(|cover| {
                let data = fs::read(&cover)
                    .map_err(|error| format!("Could not read cover art: {error}"))?;
                Ok::<_, String>((cover, data))
            })
            .transpose()?
    } else {
        None
    };

    tag.set_title(track.title);
    tag.set_artist(track.artist);
    tag.set_album(track.album);
    if track.cover_changed {
        // Vauta owns one cover-art slot. Preserve artwork unless the user changes it,
        // then replace all picture frames with the requested single front cover.
        tag.remove_all_pictures();
        if let Some((cover_path, data)) = cover {
            tag.add_frame(Picture {
                mime_type: cover_mime_type(&cover_path).to_string(),
                picture_type: PictureType::CoverFront,
                description: String::new(),
                data,
            });
        }
    }

    let staged = transaction_path(parent, ".staged")?;
    let backup = transaction_path(parent, ".backup")?;
    let mut original_moved = false;
    let result = (|| {
        fs::copy(&original, &staged).map_err(|error| format!("Could not stage file: {error}"))?;
        tag.write_to_path(&staged, Version::Id3v24)
            .map_err(|error| format!("Could not write ID3 tags: {error}"))?;

        fs::rename(&original, &backup)
            .map_err(|error| format!("Could not prepare original for replacement: {error}"))?;
        original_moved = true;
        if let Err(error) = fs::rename(&staged, &target) {
            match fs::rename(&backup, &original) {
                Ok(()) => original_moved = false,
                Err(restore_error) => return Err(format!("Could not replace original after staging: {error}. The original was preserved at {}: {restore_error}", backup.display())),
            }
            return Err(format!("Could not replace original after staging: {error}"));
        }
        fs::remove_file(&backup).map_err(|error| {
            format!(
                "Saved, but could not remove backup {}: {error}",
                backup.display()
            )
        })?;
        original_moved = false;
        Ok(target.to_string_lossy().to_string())
    })();
    let _ = fs::remove_file(&staged);
    if !original_moved {
        let _ = fs::remove_file(&backup);
    }
    result
}

#[tauri::command]
fn save_tracks(tracks: Vec<TrackSaveInfo>, strip_metadata: bool) -> SaveResult {
    let mut successful = Vec::new();
    let mut failed = Vec::new();
    for (index, track) in tracks.into_iter().enumerate() {
        let filename = track.filename.clone();
        match save_track(track, strip_metadata) {
            Ok(path) => successful.push(SaveSuccess { index, path }),
            Err(error) => failed.push(SaveFailure {
                index,
                filename,
                error,
            }),
        }
    }
    SaveResult { successful, failed }
}

pub fn run() {
    cleanup_stale_cover_dirs();
    let result = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            load_tracks,
            select_directory,
            select_directories,
            select_mp3_files,
            select_cover_art,
            save_temp_image_from_bytes,
            save_temp_image_from_path,
            save_tracks
        ])
        .run(tauri::generate_context!());
    if let Some(path) = COVER_RUN_DIR.get() {
        let _ = fs::remove_dir_all(path);
    }
    result.expect("error while running Vauta");
}
