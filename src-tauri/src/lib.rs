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
        atomic::{AtomicU64, Ordering},
        OnceLock,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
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

static COVER_RUN_DIR: OnceLock<PathBuf> = OnceLock::new();
static TEMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);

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
        if !path.exists() {
            return Ok(path);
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

#[tauri::command]
fn save_temp_image_from_path(path: String) -> Result<String, String> {
    convert_to_jpeg(&fs::read(path).map_err(|e| e.to_string())?)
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

    // Stage every new file before moving any original. This makes renames, including
    // filename swaps, an all-or-nothing operation.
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
    if !failed.is_empty() {
        for save in prepared {
            let _ = fs::remove_file(save.staged);
        }
        let failed_indexes: std::collections::HashSet<_> =
            failed.iter().map(|failure| failure.index).collect();
        for (index, track) in tracks.iter().enumerate() {
            if !failed_indexes.contains(&index) {
                failed.push(SaveFailure {
                    index,
                    filename: track.filename.clone(),
                    error: "Save was not attempted because another selected track could not be staged safely".to_string(),
                });
            }
        }
        return SaveResult { successful, failed };
    }

    let mut target_paths = std::collections::HashSet::new();
    let source_paths: std::collections::HashSet<_> = prepared
        .iter()
        .map(|save| portable_path_key(&save.original))
        .collect();
    for save in &prepared {
        let target_key = portable_path_key(&save.target);
        if !target_paths.insert(target_key.clone()) {
            failed.push(SaveFailure {
                index: save.index,
                filename: tracks[save.index].filename.clone(),
                error: "Another pending change uses this filename".to_string(),
            });
        } else if target_key != portable_path_key(&save.original)
            && save.target.exists()
            && !source_paths.contains(&target_key)
        {
            failed.push(SaveFailure {
                index: save.index,
                filename: tracks[save.index].filename.clone(),
                error: format!(
                    "A file named '{}' already exists",
                    tracks[save.index].filename
                ),
            });
        }
    }
    if !failed.is_empty() {
        for save in prepared {
            let _ = fs::remove_file(save.staged);
        }
        let failed_indexes: std::collections::HashSet<_> =
            failed.iter().map(|failure| failure.index).collect();
        for (index, track) in tracks.iter().enumerate() {
            if !failed_indexes.contains(&index) {
                failed.push(SaveFailure {
                    index,
                    filename: track.filename.clone(),
                    error: "Save was not attempted because the batch contains a filename conflict"
                        .to_string(),
                });
            }
        }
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
            return SaveResult {
                successful,
                failed: vec![SaveFailure {
                    index: save.index,
                    filename: tracks[save.index].filename.clone(),
                    error: format!("Could not prepare original for replacement: {error}"),
                }],
            };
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
            return SaveResult {
                successful,
                failed: vec![SaveFailure {
                    index: save.index,
                    filename: tracks[save.index].filename.clone(),
                    error: format!("Could not replace original after staging: {error}"),
                }],
            };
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
fn quit_application(app: tauri::AppHandle) {
    app.exit(0);
}

pub fn run() {
    cleanup_stale_cover_dirs();
    let result = tauri::Builder::default()
        .setup(|app| {
            #[cfg(target_os = "macos")]
            if let Some(window) = app.get_webview_window("main") {
                keep_traffic_lights_visible_when_zooming(&window);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            load_tracks_incrementally,
            select_directory,
            select_directories,
            select_mp3_files,
            select_cover_art,
            save_temp_image_from_bytes,
            save_temp_image_from_path,
            save_tracks,
            quit_application
        ])
        .run(tauri::generate_context!());
    if let Some(path) = COVER_RUN_DIR.get() {
        let _ = fs::remove_dir_all(path);
    }
    result.expect("error while running Vauta");
}

#[cfg(test)]
mod tests {
    use super::valid_filename;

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
}
