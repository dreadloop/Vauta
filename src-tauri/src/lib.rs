use id3::{
    frame::{Picture, PictureType},
    no_tag_ok, Tag, TagLike, Version,
};
use image::{ImageFormat, ImageReader};
use rfd::FileDialog;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Cursor,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Mutex, OnceLock,
    },
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{Emitter, Manager};
use walkdir::WalkDir;

#[cfg(target_os = "macos")]
fn keep_traffic_lights_visible_when_zooming(window: &tauri::WebviewWindow) {
    use objc2::sel;
    use objc2_app_kit::{NSWindow, NSWindowButton};

    let _ = window.with_webview(|webview| unsafe {
        let native_window: &NSWindow = &*webview.ns_window().cast();
        if let Some(zoom_button) = native_window.standardWindowButton(NSWindowButton::ZoomButton) {
            // Native fullscreen intentionally hides the title bar. Using the zoom
            // action fills the available screen while keeping the traffic lights fixed.
            zoom_button.setTarget(Some(native_window));
            zoom_button.setAction(Some(sel!(performZoom:)));
        }
    });
}

#[cfg(target_os = "macos")]
fn replace_quit_menu(app: &tauri::AppHandle) -> tauri::Result<()> {
    use tauri::menu::MenuItem;

    let Some(menu) = app.menu() else {
        return Ok(());
    };
    let menu_items = menu.items()?;
    let Some(app_menu) = menu_items.first().and_then(|item| item.as_submenu()) else {
        return Ok(());
    };
    let item_count = app_menu.items()?.len();
    if item_count == 0 {
        return Ok(());
    }

    // Tauri's standard macOS Quit item bypasses ExitRequested for Cmd+Q.
    // Replace it with a normal menu item so the frontend can show its save prompt.
    app_menu.remove_at(item_count - 1)?;
    let quit = MenuItem::with_id(app, "request-quit", "Quit Vauta", true, Some("Command+Q"))?;
    app_menu.append(&quit)
}

#[cfg(target_os = "macos")]
fn copy_cover_to_system_clipboard(path: &str) -> Result<(), String> {
    use objc2::{runtime::ProtocolObject, AnyThread};
    use objc2_app_kit::{NSImage, NSPasteboard, NSPasteboardWriting};
    use objc2_foundation::{NSArray, NSData};

    let bytes = fs::read(path).map_err(|error| format!("Could not read cover art: {error}"))?;
    let data = NSData::with_bytes(&bytes);
    let image = NSImage::initWithData(NSImage::alloc(), &data)
        .ok_or("Could not read cover art as an image")?;
    let image = ProtocolObject::<dyn NSPasteboardWriting>::from_retained(image);
    let images = NSArray::from_retained_slice(&[image]);
    let pasteboard = NSPasteboard::generalPasteboard();

    pasteboard.clearContents();
    if pasteboard.writeObjects(&images) {
        Ok(())
    } else {
        Err("macOS could not write the cover art to the clipboard".to_string())
    }
}

#[cfg(not(target_os = "macos"))]
fn copy_cover_to_system_clipboard(_path: &str) -> Result<(), String> {
    Err("Copying cover art is only supported on macOS".to_string())
}

#[cfg(target_os = "macos")]
fn copy_text_to_system_clipboard(text: &str) -> Result<(), String> {
    use objc2::runtime::ProtocolObject;
    use objc2_app_kit::{NSPasteboard, NSPasteboardWriting};
    use objc2_foundation::{NSArray, NSString};

    let text = NSString::from_str(text);
    let text = ProtocolObject::<dyn NSPasteboardWriting>::from_retained(text);
    let strings = NSArray::from_retained_slice(&[text]);
    let pasteboard = NSPasteboard::generalPasteboard();

    pasteboard.clearContents();
    if pasteboard.writeObjects(&strings) {
        Ok(())
    } else {
        Err("macOS could not write the text to the clipboard".to_string())
    }
}

#[cfg(not(target_os = "macos"))]
fn copy_text_to_system_clipboard(_text: &str) -> Result<(), String> {
    Err("Copying text is only supported on macOS".to_string())
}

static COVER_RUN_DIR: OnceLock<PathBuf> = OnceLock::new();
static TEMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Default)]
struct OpenPathState {
    frontend_ready: AtomicBool,
    pending: Mutex<Vec<String>>,
}

#[derive(Default)]
struct ExitApproval {
    approved: AtomicBool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TrackInfo {
    path: String,
    filename: String,
    title: String,
    artist: String,
    album: String,
    cover_path: Option<String>,
    tag_error: Option<String>,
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

#[derive(Debug, Clone, Serialize)]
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

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TrackLoadProgress {
    job_id: String,
    tracks: Vec<TrackInfo>,
    scanned: usize,
    loaded: usize,
    finished: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SaveProgress {
    job_id: String,
    completed: usize,
    total: usize,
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
        // Each run gets a unique child directory. No directory present before
        // this process starts belongs to us, so remove it immediately instead
        // of retaining crash leftovers for an arbitrary 24-hour period.
        if entry.file_type().is_ok_and(|file_type| file_type.is_dir()) {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}

#[tauri::command]
fn remove_temp_cover_images(paths: Vec<String>) -> Result<(), String> {
    let run_dir = covers_dir()?.canonicalize().map_err(|e| e.to_string())?;
    for path in paths {
        let candidate = PathBuf::from(path);
        let canonical = match candidate.canonicalize() {
            Ok(path) => path,
            Err(_) => continue,
        };
        if canonical.starts_with(&run_dir) && canonical.is_file() {
            fs::remove_file(canonical).map_err(|e| e.to_string())?;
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

fn transaction_path(parent: &Path, suffix: &str) -> Result<PathBuf, String> {
    for _ in 0..100 {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|e| e.to_string())?
            .as_nanos();
        let count = TEMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = parent.join(format!(".vauta-{stamp}-{count}{suffix}"));
        if !path.exists() {
            return Ok(path);
        }
    }
    Err("Could not reserve a temporary save path".to_string())
}

fn convert_to_jpeg(bytes: &[u8]) -> Result<String, String> {
    let path = temp_jpeg_path()?;
    // Keep JPEG artwork byte-for-byte intact. In particular, re-encoding a JPEG
    // adds another lossy compression generation without any user-visible benefit.
    if is_jpeg(bytes) {
        fs::write(&path, bytes).map_err(|e| e.to_string())?;
        return Ok(path.to_string_lossy().to_string());
    }

    let image = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| e.to_string())?
        .decode()
        .map_err(|e| format!("Could not read image: {e}"))?;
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

fn track_info(path: PathBuf) -> TrackInfo {
    let filename = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_owned();
    let (tag, tag_error) = match no_tag_ok(Tag::read_from_path(&path)) {
        Ok(Some(tag)) => (tag, None),
        Ok(None) => (Tag::new(), None),
        Err(error) => (
            Tag::new(),
            Some(format!("Could not read ID3 tags: {error}")),
        ),
    };
    let cover_path = image_from_tag(&tag);
    TrackInfo {
        path: path.to_string_lossy().to_string(),
        filename,
        title: tag.title().unwrap_or_default().to_owned(),
        artist: tag.artist().unwrap_or_default().to_owned(),
        album: tag.album().unwrap_or_default().to_owned(),
        cover_path,
        tag_error,
    }
}

fn emit_load_progress(
    app: &tauri::AppHandle,
    job_id: &str,
    tracks: Vec<TrackInfo>,
    scanned: usize,
    loaded: usize,
    finished: bool,
) {
    let _ = app.emit(
        "track-load-progress",
        TrackLoadProgress {
            job_id: job_id.to_owned(),
            tracks,
            scanned,
            loaded,
            finished,
        },
    );
}

#[tauri::command]
fn load_tracks_incrementally(paths: Vec<String>, job_id: String, app: tauri::AppHandle) {
    std::thread::spawn(move || {
        const BATCH_SIZE: usize = 100;
        const PROGRESS_INTERVAL: usize = 250;
        let mut batch = Vec::with_capacity(BATCH_SIZE);
        let mut scanned = 0;
        let mut loaded = 0;

        for raw_path in paths {
            let path = PathBuf::from(raw_path);
            let entries: Box<dyn Iterator<Item = PathBuf>> = if path.is_dir() {
                Box::new(
                    WalkDir::new(path)
                        .into_iter()
                        .filter_map(Result::ok)
                        .filter(|entry| entry.file_type().is_file())
                        .map(|entry| entry.into_path()),
                )
            } else {
                Box::new(std::iter::once(path))
            };

            for candidate in entries {
                scanned += 1;
                if scanned % PROGRESS_INTERVAL == 0 && !batch.is_empty() {
                    emit_load_progress(
                        &app,
                        &job_id,
                        std::mem::take(&mut batch),
                        scanned,
                        loaded,
                        false,
                    );
                }
                if !candidate
                    .extension()
                    .is_some_and(|extension| extension.eq_ignore_ascii_case("mp3"))
                {
                    if scanned % PROGRESS_INTERVAL == 0 {
                        emit_load_progress(&app, &job_id, Vec::new(), scanned, loaded, false);
                    }
                    continue;
                }
                batch.push(track_info(candidate));
                loaded += 1;
                if batch.len() == BATCH_SIZE {
                    emit_load_progress(
                        &app,
                        &job_id,
                        std::mem::take(&mut batch),
                        scanned,
                        loaded,
                        false,
                    );
                }
            }
        }
        emit_load_progress(&app, &job_id, batch, scanned, loaded, true);
    });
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

fn validated_dropped_image_path(path: String) -> Result<PathBuf, String> {
    let path = PathBuf::from(path)
        .canonicalize()
        .map_err(|_| "The dropped image could not be found".to_string())?;
    let metadata = fs::metadata(&path).map_err(|e| e.to_string())?;
    if !metadata.is_file() {
        return Err("Dropped cover art must be a file".to_string());
    }
    if metadata.len() > 32 * 1024 * 1024 {
        return Err("Dropped cover art is larger than 32 MB".to_string());
    }
    let supported = path
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| matches!(extension.to_ascii_lowercase().as_str(), "png" | "jpg" | "jpeg" | "webp"));
    if !supported {
        return Err("Dropped cover art must be a PNG, JPEG, or WebP image".to_string());
    }
    Ok(path)
}

#[tauri::command]
fn save_temp_image_from_path(path: String) -> Result<String, String> {
    let path = validated_dropped_image_path(path)?;
    convert_to_jpeg(&fs::read(path).map_err(|e| e.to_string())?)
}

#[tauri::command]
fn copy_cover_art_to_clipboard(path: String) -> Result<(), String> {
    copy_cover_to_system_clipboard(&path)
}

#[tauri::command]
fn copy_text_to_clipboard(text: String) -> Result<(), String> {
    copy_text_to_system_clipboard(&text)
}

#[tauri::command]
fn take_pending_open_paths(state: tauri::State<'_, OpenPathState>) -> Vec<String> {
    state.frontend_ready.store(true, Ordering::Release);
    std::mem::take(&mut *state.pending.lock().expect("open path state is poisoned"))
}

fn valid_filename(filename: &str) -> bool {
    let stem = Path::new(filename)
        .file_stem()
        .and_then(|stem| stem.to_str());
    let normalized = filename.trim_end_matches([' ', '.']);
    let reserved = [
        "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
        "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    ];
    !filename.trim().is_empty()
        && filename == normalized
        && filename.len() <= 255
        && !filename.contains(['/', '\\', '\0', '<', '>', ':', '"', '|', '?', '*'])
        && filename.to_ascii_lowercase().ends_with(".mp3")
        && stem.is_some_and(|stem| {
            !stem.trim().is_empty()
                && stem == stem.trim_end_matches([' ', '.'])
                && !reserved.iter().any(|name| stem.eq_ignore_ascii_case(name))
        })
}

fn preserves_original_extension(original: &Path, filename: &str) -> bool {
    original
        .extension()
        .and_then(|extension| extension.to_str())
        .zip(
            Path::new(filename)
                .extension()
                .and_then(|extension| extension.to_str()),
        )
        .is_some_and(|(original_extension, new_extension)| original_extension == new_extension)
}

fn portable_path_key(path: &Path) -> String {
    path.to_string_lossy().to_ascii_lowercase()
}

struct PreparedSave {
    index: usize,
    original: PathBuf,
    target: PathBuf,
    staged: PathBuf,
    backup: PathBuf,
}

fn prepare_save(index: usize, track: &TrackSaveInfo) -> Result<PreparedSave, String> {
    let original = PathBuf::from(&track.path);
    let parent = original.parent().ok_or("Invalid track path")?.to_path_buf();
    if !valid_filename(&track.filename) {
        return Err(format!("Invalid filename: {}", track.filename));
    }
    if !preserves_original_extension(&original, &track.filename) {
        return Err("Changing a file extension is not supported".to_string());
    }
    let target = parent.join(&track.filename);

    // A tagless MP3 can safely receive a new ID3 tag. Other read errors, such as a
    // malformed tag or I/O failure, remain errors so we do not discard metadata.
    let mut tag = no_tag_ok(Tag::read_from_path(&original))
        .map_err(|error| format!("Could not read ID3 tags: {error}"))?
        .unwrap_or_else(Tag::new);
    let cover = if track.cover_changed {
        track
            .cover_path
            .as_ref()
            .filter(|cover| !cover.trim().is_empty())
            .map(|cover| {
                let data = fs::read(cover)
                    .map_err(|error| format!("Could not read cover art: {error}"))?;
                Ok::<_, String>((cover.clone(), data))
            })
            .transpose()?
    } else {
        None
    };

    tag.set_title(track.title.clone());
    tag.set_artist(track.artist.clone());
    tag.set_album(track.album.clone());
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

    let staged = transaction_path(&parent, ".staged")?;
    fs::copy(&original, &staged).map_err(|error| format!("Could not stage file: {error}"))?;
    if let Err(error) = tag.write_to_path(&staged, Version::Id3v24) {
        let _ = fs::remove_file(&staged);
        return Err(format!("Could not write ID3 tags: {error}"));
    }
    Ok(PreparedSave {
        index,
        original,
        target,
        staged,
        backup: transaction_path(&parent, ".backup")?,
    })
}

#[tauri::command]
fn save_tracks(tracks: Vec<TrackSaveInfo>, job_id: String, app: tauri::AppHandle) -> SaveResult {
    let mut successful = Vec::new();
    let mut failed = Vec::new();
    let total = tracks.len();
    let mut prepared = Vec::new();

    // Stage each file before moving its original. A failure here affects only that
    // track; the remaining safely staged tracks can still be saved.
    for (index, track) in tracks.iter().enumerate() {
        match prepare_save(index, track) {
            Ok(save) => prepared.push(save),
            Err(error) => failed.push(SaveFailure {
                index,
                filename: track.filename.clone(),
                error,
            }),
        }
    }
    // Remove only the tracks with filename conflicts. Repeat because removing a
    // failed rename can turn another rename into a collision with its unchanged
    // source file (for example, A -> B after B has failed to stage).
    loop {
        let mut target_counts = std::collections::HashMap::new();
        let source_paths: std::collections::HashSet<_> = prepared
            .iter()
            .map(|save| portable_path_key(&save.original))
            .collect();
        for save in &prepared {
            *target_counts
                .entry(portable_path_key(&save.target))
                .or_insert(0usize) += 1;
        }

        let conflicts: Vec<_> = prepared
            .iter()
            .filter_map(|save| {
                let target_key = portable_path_key(&save.target);
                if target_counts[&target_key] > 1 {
                    Some((
                        save.index,
                        "Another pending change uses this filename".to_string(),
                    ))
                } else if target_key != portable_path_key(&save.original)
                    && save.target.exists()
                    && !source_paths.contains(&target_key)
                {
                    Some((
                        save.index,
                        format!(
                            "A file named '{}' already exists",
                            tracks[save.index].filename
                        ),
                    ))
                } else {
                    None
                }
            })
            .collect();
        if conflicts.is_empty() {
            break;
        }

        let conflict_indexes: std::collections::HashSet<_> =
            conflicts.iter().map(|(index, _)| *index).collect();
        for (index, error) in conflicts {
            failed.push(SaveFailure {
                index,
                filename: tracks[index].filename.clone(),
                error,
            });
        }
        prepared.retain(|save| {
            if conflict_indexes.contains(&save.index) {
                let _ = fs::remove_file(&save.staged);
                false
            } else {
                true
            }
        });
    }

    if prepared.is_empty() {
        return SaveResult { successful, failed };
    }

    for (moved, save) in prepared.iter().enumerate() {
        if let Err(error) = fs::rename(&save.original, &save.backup) {
            for restore in prepared[..moved].iter().rev() {
                let _ = fs::rename(&restore.backup, &restore.original);
            }
            for cleanup in &prepared {
                let _ = fs::remove_file(&cleanup.staged);
            }
            failed.push(SaveFailure {
                index: save.index,
                filename: tracks[save.index].filename.clone(),
                error: format!("Could not prepare original for replacement: {error}"),
            });
            return SaveResult { successful, failed };
        }
    }

    for (installed, save) in prepared.iter().enumerate() {
        if let Err(error) = fs::rename(&save.staged, &save.target) {
            for cleanup in prepared[..installed].iter().rev() {
                let _ = fs::remove_file(&cleanup.target);
            }
            for restore in prepared.iter().rev() {
                let _ = fs::rename(&restore.backup, &restore.original);
            }
            for cleanup in &prepared {
                let _ = fs::remove_file(&cleanup.staged);
            }
            failed.push(SaveFailure {
                index: save.index,
                filename: tracks[save.index].filename.clone(),
                error: format!("Could not replace original after staging: {error}"),
            });
            return SaveResult { successful, failed };
        }
        let _ = app.emit(
            "track-save-progress",
            SaveProgress {
                job_id: job_id.clone(),
                completed: installed + 1,
                total,
            },
        );
    }
    for save in &prepared {
        let _ = fs::remove_file(&save.backup);
        successful.push(SaveSuccess {
            index: save.index,
            path: save.target.to_string_lossy().to_string(),
        });
    }
    SaveResult { successful, failed }
}

#[tauri::command]
fn quit_application(app: tauri::AppHandle, exit_approval: tauri::State<'_, ExitApproval>) {
    exit_approval.approved.store(true, Ordering::Release);
    app.exit(0);
}

pub fn run() {
    cleanup_stale_cover_dirs();
    let result = tauri::Builder::default()
        .manage(OpenPathState::default())
        .manage(ExitApproval::default())
        .on_menu_event(|app, event| {
            #[cfg(target_os = "macos")]
            if event.id() == "request-quit" {
                let _ = app.emit("exit-requested", ());
            }
        })
        .setup(|app| {
            #[cfg(target_os = "macos")]
            {
                replace_quit_menu(app.handle())?;
                if let Some(window) = app.get_webview_window("main") {
                    keep_traffic_lights_visible_when_zooming(&window);
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            load_tracks_incrementally,
            select_directory,
            select_directories,
            select_mp3_files,
            select_cover_art,
            copy_cover_art_to_clipboard,
            copy_text_to_clipboard,
            take_pending_open_paths,
            save_temp_image_from_bytes,
            save_temp_image_from_path,
            remove_temp_cover_images,
            save_tracks,
            quit_application
        ])
        .build(tauri::generate_context!())
        .map(|app| app.run(|app, event| {
            if let tauri::RunEvent::ExitRequested { api, .. } = &event {
                let exit_approval = app.state::<ExitApproval>();
                if exit_approval.approved.swap(false, Ordering::AcqRel) {
                    return;
                }
                // Cmd+Q can bypass the webview's close-request event. Intercept all
                // unapproved exits and let the frontend show its normal save prompt.
                api.prevent_exit();
                let _ = app.emit("exit-requested", ());
                return;
            }
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = event {
                let paths: Vec<String> = urls
                    .into_iter()
                    .filter_map(|url| url.to_file_path().ok())
                    .map(|path| path.to_string_lossy().to_string())
                    .collect();
                if paths.is_empty() {
                    return;
                }

                let state = app.state::<OpenPathState>();
                if state.frontend_ready.load(Ordering::Acquire) {
                    let _ = app.emit("open-paths", paths);
                } else {
                    state
                        .pending
                        .lock()
                        .expect("open path state is poisoned")
                        .extend(paths);
                }
            }
        }));
    if let Some(path) = COVER_RUN_DIR.get() {
        let _ = fs::remove_dir_all(path);
    }
    result.expect("error while running Vauta");
}

#[cfg(test)]
mod tests {
    use super::{is_jpeg, preserves_original_extension, valid_filename};
    use std::path::Path;

    #[test]
    fn accepts_mp3_extensions_without_regard_to_case() {
        assert!(valid_filename("Track.MP3"));
        assert!(valid_filename("Track.mP3"));
    }

    #[test]
    fn rejects_portably_unsafe_filenames() {
        for filename in [
            "",
            "song.wav",
            "CON.mp3",
            "song?.mp3",
            "song .mp3",
            "song.mp3 ",
        ] {
            assert!(!valid_filename(filename), "{filename} should be rejected");
        }
    }

    #[test]
    fn requires_the_original_extension_to_be_preserved() {
        assert!(preserves_original_extension(Path::new("/music/Track.MP3"), "Renamed.MP3"));
        assert!(!preserves_original_extension(Path::new("/music/Track.MP3"), "Renamed.mp3"));
    }

    #[test]
    fn identifies_jpeg_bytes_from_their_signature() {
        assert!(is_jpeg(&[0xff, 0xd8, 0xff, 0xe0]));
        assert!(!is_jpeg(b"\x89PNG\r\n\x1a\n"));
        assert!(!is_jpeg(&[0xff, 0xd8]));
    }
}
