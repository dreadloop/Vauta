use id3::{
    frame::{Content, Frame},
    Tag, TagLike,
};
use image::{codecs::jpeg::JpegEncoder, DynamicImage, ImageFormat, ImageReader, Limits};
use rfd::{AsyncFileDialog, FileDialog};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet, VecDeque},
    ffi::OsStr,
    fs::{self, File, OpenOptions},
    io::{BufWriter, Cursor, ErrorKind, Read, Write},
    path::{Path, PathBuf},
    process::Command,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc::{self, RecvTimeoutError},
        Arc, Condvar, Mutex, OnceLock,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{Emitter, Manager};
use tauri_plugin_clipboard_manager::ClipboardExt;
use unicode_casefold::UnicodeCaseFold;
use unicode_normalization::UnicodeNormalization;
use walkdir::WalkDir;

mod audio_metadata;
#[cfg(target_os = "macos")]
mod clipboard_artwork_macos;
#[cfg(target_os = "macos")]
mod file_drop_macos;
mod filename_formatter;
mod id3_limits;
#[cfg(test)]
mod save_benchmark;
#[cfg(target_os = "macos")]
mod window_chrome_macos;
mod zoom;

/// AppKit pasteboard tests create boards from parallel test threads, and
/// concurrent use inside one process makes `writeObjects` and reads fail
/// intermittently. Every test that touches a pasteboard holds this lock, in
/// every module.
#[cfg(all(test, target_os = "macos"))]
mod pasteboard_test_lock {
    use std::sync::{Mutex, MutexGuard, PoisonError};

    static PASTEBOARD_TEST_LOCK: Mutex<()> = Mutex::new(());

    pub(crate) fn acquire() -> MutexGuard<'static, ()> {
        // A failed test must not fail every later one through poisoning.
        PASTEBOARD_TEST_LOCK
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn describe(board: &objc2_app_kit::NSPasteboard) -> String {
        format!("pasteboard types: {:?}", board.types())
    }
}

use audio_metadata::{is_supported_audio, AudioMetadata};

use filename_formatter::{
    apply_filename_rename_plan, collect_filename_sources, plan_filename_renames,
    provide_editor_paths, request_editor_paths, FilenameRenamePlanStore,
};

fn is_ignored_discovered_entry(path: &Path, is_directory: bool) -> bool {
    let Some(name) = path.file_name() else {
        return false;
    };
    if name.as_encoded_bytes().first() == Some(&b'.') {
        return true;
    }
    let Some(name) = name.to_str() else {
        return false;
    };
    if is_directory {
        ["__MACOSX", "@eaDir"]
            .iter()
            .any(|ignored| name.eq_ignore_ascii_case(ignored))
    } else {
        ["Thumbs.db", "ehthumbs.db", "desktop.ini"]
            .iter()
            .any(|ignored| name.eq_ignore_ascii_case(ignored))
    }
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

static COVER_RUN_DIR: OnceLock<PathBuf> = OnceLock::new();
static TEMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);
static PROCESS_START_STAMP: OnceLock<u128> = OnceLock::new();
static THUMBNAIL_CACHE: OnceLock<Mutex<ThumbnailCache>> = OnceLock::new();
static PARSED_TAG_CACHE: OnceLock<Mutex<ParsedTagCache>> = OnceLock::new();
#[cfg(feature = "e2e")]
static E2E_SAVE_DELAY_MS: AtomicU64 = AtomicU64::new(0);
#[cfg(feature = "e2e")]
static E2E_COMMIT_FAILURE: AtomicU64 = AtomicU64::new(0);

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

struct ParsedTagCacheEntry {
    fingerprint: SaveSourceFingerprint,
    tag: Arc<AudioMetadata>,
    artwork_key: Option<String>,
    retained_bytes: usize,
    last_used: u64,
}

#[derive(Default)]
struct ParsedTagCache {
    entries: HashMap<String, ParsedTagCacheEntry>,
    lru: BTreeMap<u64, String>,
    clock: u64,
    retained_bytes: usize,
    generation: u64,
}

impl ParsedTagCache {
    fn lookup(
        &mut self,
        path: &str,
        fingerprint: &SaveSourceFingerprint,
    ) -> Option<(Arc<AudioMetadata>, Option<String>)> {
        let stale = self
            .entries
            .get(path)
            .is_some_and(|entry| entry.fingerprint != *fingerprint);
        if stale {
            let old = self
                .entries
                .remove(path)
                .expect("a stale parsed-tag entry must exist");
            self.lru.remove(&old.last_used);
            self.retained_bytes = self.retained_bytes.saturating_sub(old.retained_bytes);
        }

        let entry = self.entries.get_mut(path)?;
        self.clock = self.clock.wrapping_add(1);
        let last_used = self.clock;
        let old_last_used = entry.last_used;
        entry.last_used = last_used;
        if old_last_used != last_used {
            self.lru.remove(&old_last_used);
            self.lru.insert(last_used, path.to_owned());
        }
        Some((entry.tag.clone(), entry.artwork_key.clone()))
    }

    fn insert(
        &mut self,
        path: String,
        fingerprint: SaveSourceFingerprint,
        tag: Arc<AudioMetadata>,
        artwork_key: Option<String>,
        retained_bytes: usize,
    ) {
        if let Some(previous) = self.entries.remove(&path) {
            self.lru.remove(&previous.last_used);
            self.retained_bytes = self.retained_bytes.saturating_sub(previous.retained_bytes);
        }
        if retained_bytes > MAX_PARSED_TAG_CACHE_BYTES {
            return;
        }
        self.clock = self.clock.wrapping_add(1);
        let last_used = self.clock;
        self.entries.insert(
            path.clone(),
            ParsedTagCacheEntry {
                fingerprint,
                tag,
                artwork_key,
                retained_bytes,
                last_used,
            },
        );
        self.lru.insert(last_used, path.clone());
        self.retained_bytes = self.retained_bytes.saturating_add(retained_bytes);
        self.evict();
    }

    fn invalidate(&mut self, path: &str) {
        // Increment even when the path has no entry. A read that missed before
        // this invalidation must not insert its older parse afterward.
        self.generation = self.generation.wrapping_add(1);
        if let Some(entry) = self.entries.remove(path) {
            self.lru.remove(&entry.last_used);
            self.retained_bytes = self.retained_bytes.saturating_sub(entry.retained_bytes);
        }
    }

    fn evict(&mut self) {
        while self.entries.len() > MAX_PARSED_TAG_CACHE_ENTRIES
            || self.retained_bytes > MAX_PARSED_TAG_CACHE_BYTES
        {
            let Some((last_used, key)) = self
                .lru
                .iter()
                .next()
                .map(|(last_used, key)| (*last_used, key.clone()))
            else {
                break;
            };
            self.lru.remove(&last_used);
            if let Some(entry) = self.entries.remove(&key) {
                self.retained_bytes = self.retained_bytes.saturating_sub(entry.retained_bytes);
            }
        }
    }
}

#[derive(Default)]
struct OpenPathHandoff {
    frontend_ready: bool,
    pending: Vec<String>,
    pending_bytes: usize,
    rejected: usize,
}

const MAX_OPEN_PATH_BYTES: usize = 4 * 1024 * 1024;
const MAX_OPEN_PATH_LENGTH: usize = 32_768;

#[derive(Default)]
struct OpenPathState {
    handoff: Mutex<OpenPathHandoff>,
}

impl OpenPathState {
    fn accept(&self, paths: Vec<String>) -> Option<Vec<String>> {
        if paths.is_empty() {
            return None;
        }
        let mut handoff = self
            .handoff
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut admitted = Vec::new();
        let mut bytes = if handoff.frontend_ready {
            0
        } else {
            handoff.pending_bytes
        };
        let mut count = if handoff.frontend_ready {
            0
        } else {
            handoff.pending.len()
        };
        for path in paths {
            if path.len() > MAX_OPEN_PATH_LENGTH
                || count >= MAX_IMPORTED_TRACKS
                || bytes.saturating_add(path.len()) > MAX_OPEN_PATH_BYTES
            {
                handoff.rejected = handoff.rejected.saturating_add(1);
                continue;
            }
            bytes += path.len();
            count += 1;
            admitted.push(path);
        }
        if handoff.frontend_ready {
            return (!admitted.is_empty()).then_some(admitted);
        }
        handoff.pending_bytes = bytes;
        handoff.pending.extend(admitted);
        None
    }

    fn reject(&self, count: usize) {
        if count == 0 {
            return;
        }
        let mut handoff = self
            .handoff
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        handoff.rejected = handoff.rejected.saturating_add(count);
    }

    fn mark_frontend_ready_and_take_pending(&self) -> Vec<String> {
        let mut handoff = self
            .handoff
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        handoff.frontend_ready = true;
        handoff.pending_bytes = 0;
        std::mem::take(&mut handoff.pending)
    }

    fn take_rejected_count(&self) -> usize {
        let mut handoff = self
            .handoff
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if handoff.frontend_ready {
            std::mem::take(&mut handoff.rejected)
        } else {
            0
        }
    }
}

const MAX_IMPORTED_TRACKS: usize = 50_000;
const MAX_PENDING_IMPORT_REQUESTS: usize = 32;
const MAX_IMPORT_ISSUE_DETAILS: usize = 100;

#[derive(Default)]
struct ImportQueueState {
    pending: VecDeque<ImportRequest>,
    running: bool,
    counted_paths: HashSet<String>,
}

#[derive(Clone, Default)]
pub(crate) struct SessionFileRegistry {
    paths: Arc<Mutex<HashSet<PathBuf>>>,
}

impl SessionFileRegistry {
    #[cfg(test)]
    fn register(&self, path: &Path) -> Result<PathBuf, String> {
        self.register_tracking_new(path)
            .map(|(canonical, _)| canonical)
    }

    /// Registers `path` and reports whether this call added it, so a caller
    /// that must undo the registration never revokes one it did not create.
    fn register_tracking_new(&self, path: &Path) -> Result<(PathBuf, bool), String> {
        let canonical = validate_audio_source(path)?;
        let added = self
            .paths
            .lock()
            .map_err(|_| "Vauta cannot access its list of open files.".to_string())?
            .insert(canonical.clone());
        Ok((canonical, added))
    }

    fn authorize(&self, path: &Path) -> Result<PathBuf, String> {
        let canonical = path
            .canonicalize()
            .map_err(|error| format!("Could not find imported file: {error}"))?;
        let registered = self
            .paths
            .lock()
            .map_err(|_| "Vauta cannot access its list of open files.".to_string())?
            .contains(&canonical);
        if registered {
            Ok(canonical)
        } else {
            Err("This file is not open in the current Vauta session.".to_string())
        }
    }

    /// Removes an exact canonical path without touching the filesystem, so the
    /// revocation still happens if the file moved or vanished after it was
    /// registered.
    fn revoke(&self, canonical: &Path) {
        self.paths
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(canonical);
    }
}

pub(crate) fn replace_registered_files_after_commit(
    registry: &SessionFileRegistry,
    mappings: &[(PathBuf, PathBuf)],
) -> Result<(), String> {
    let mut errors = Vec::new();
    let canonical = mappings
        .iter()
        .filter_map(|(original, target)| match target.canonicalize() {
            Ok(target) => Some((original.clone(), target)),
            Err(error) => {
                errors.push(format!(
                    "Could not inspect committed file '{}': {error}",
                    target.display()
                ));
                None
            }
        })
        .collect::<Vec<_>>();
    let mut paths = registry
        .paths
        .lock()
        .map_err(|_| "Vauta cannot access its list of open files.".to_string())?;
    // Decide eligibility from the pre-update set, before any mapping can grant
    // or remove a path used by another member of a swap/cycle.
    let authorized = canonical
        .into_iter()
        .filter(|(original, _)| paths.contains(original))
        .collect::<Vec<_>>();
    for (original, _) in &authorized {
        paths.remove(original);
    }
    for (_, target) in authorized {
        paths.insert(target);
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("; "))
    }
}

#[cfg(test)]
fn replace_registered_file_after_commit(
    registry: &SessionFileRegistry,
    original: &Path,
    target: &Path,
) -> Result<(), String> {
    replace_registered_files_after_commit(
        registry,
        &[(original.to_path_buf(), target.to_path_buf())],
    )
}

#[derive(Clone, Default)]
struct ImportCoordinator {
    inner: Arc<Mutex<ImportQueueState>>,
}

struct ImportRequest {
    paths: Vec<String>,
    job_id: String,
}

impl ImportCoordinator {
    fn enqueue(&self, request: ImportRequest) -> Result<bool, String> {
        if request.paths.len() > MAX_IMPORTED_TRACKS {
            return Err("Add at most 50,000 files or folders at once.".to_string());
        }
        validate_request_strings(
            request
                .paths
                .iter()
                .map(String::as_str)
                .chain(std::iter::once(request.job_id.as_str())),
        )?;
        let mut state = self
            .inner
            .lock()
            .map_err(|_| "Vauta cannot start the import.".to_string())?;
        if state.pending.len() >= MAX_PENDING_IMPORT_REQUESTS {
            return Err("Too many imports are queued. Wait, then try again.".to_string());
        }
        state.pending.push_back(request);
        if state.running {
            Ok(false)
        } else {
            state.running = true;
            Ok(true)
        }
    }

    fn next_request(&self) -> Result<Option<ImportRequest>, String> {
        let mut state = self
            .inner
            .lock()
            .map_err(|_| "Vauta cannot start the import.".to_string())?;
        let request = state.pending.pop_front();
        if request.is_none() {
            state.running = false;
        }
        Ok(request)
    }

    fn reserve_track(&self, path_key: String) -> Result<bool, String> {
        let mut state = self
            .inner
            .lock()
            .map_err(|_| "Vauta cannot start the import.".to_string())?;
        if state.counted_paths.contains(&path_key) {
            return Ok(true);
        }
        if state.counted_paths.len() >= MAX_IMPORTED_TRACKS {
            return Ok(false);
        }
        state.counted_paths.insert(path_key);
        Ok(true)
    }

    fn is_busy(&self) -> Result<bool, String> {
        let state = self
            .inner
            .lock()
            .map_err(|_| "Vauta cannot check the current import.".to_string())?;
        Ok(state.running || !state.pending.is_empty())
    }

    fn reset_running_after_failure(&self) {
        let mut state = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.running = false;
    }
}

fn validate_audio_source(path: &Path) -> Result<PathBuf, String> {
    if path.to_str().is_none() {
        return Err("Vauta cannot open files whose paths contain unsupported text.".to_string());
    }
    let canonical = path
        .canonicalize()
        .map_err(|error| format!("Could not locate the audio file: {error}"))?;
    if canonical.to_str().is_none() {
        return Err("Vauta cannot open files whose paths contain unsupported text.".to_string());
    }
    if !fs::metadata(&canonical)
        .map_err(|error| error.to_string())?
        .is_file()
    {
        return Err("Only regular audio files can be opened".to_string());
    }
    Ok(canonical)
}

fn reserve_import_candidate(
    registry: &SessionFileRegistry,
    coordinator: &ImportCoordinator,
    candidate: &Path,
) -> Result<bool, String> {
    let (canonical, added) = registry.register_tracking_new(candidate)?;
    // Registration and queue admission form one ownership step. If the queue
    // does not accept the track, revoke the authority this call granted. Keep
    // a registration that existed before, such as an already open track.
    let revoke = || {
        if added {
            registry.revoke(&canonical);
        }
    };
    match coordinator.reserve_track(portable_path_key(&canonical)) {
        Ok(true) => Ok(true),
        Ok(false) => {
            revoke();
            Ok(false)
        }
        Err(error) => {
            revoke();
            Err(error)
        }
    }
}

struct LaunchOpenPaths {
    paths: Vec<String>,
    /// Arguments that name a path but cannot be passed to the frontend as text.
    rejected: usize,
}

fn launch_open_paths<S: AsRef<OsStr>>(args: &[S], cwd: &Path) -> LaunchOpenPaths {
    let mut launch = LaunchOpenPaths {
        paths: Vec::new(),
        rejected: 0,
    };
    for argument in args.iter().skip(1).map(AsRef::as_ref) {
        if argument.as_encoded_bytes().first() == Some(&b'-') {
            continue;
        }
        if argument.to_str().is_none() {
            launch.rejected += 1;
            continue;
        }
        let path = PathBuf::from(argument);
        let path = if path.is_absolute() {
            path
        } else {
            cwd.join(path)
        };
        let Ok(path) = path.canonicalize() else {
            continue;
        };
        if !(path.is_dir() || (path.is_file() && is_supported_audio(&path))) {
            continue;
        }
        match path.to_str() {
            Some(path) => launch.paths.push(path.to_owned()),
            None => launch.rejected += 1,
        }
    }
    launch
}

fn forward_open_paths(app: &tauri::AppHandle, paths: Vec<String>, rejected: usize) {
    let state = app.state::<OpenPathState>();
    state.reject(rejected);
    if let Some(paths) = state.accept(paths) {
        let _ = app.emit("open-paths", paths);
    }
    let rejected = state.take_rejected_count();
    if rejected != 0 {
        let _ = app.emit("open-paths-rejected", rejected);
    }
}

#[derive(Default)]
struct ExitApproval {
    approved: AtomicBool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FileMutationKind {
    Save,
    FilenameRename,
}

#[derive(Default)]
struct FileMutationLifecycle {
    active: Option<FileMutationKind>,
    exit_requested: bool,
}

#[derive(Clone, Default)]
pub(crate) struct FileMutationCoordinator {
    inner: Arc<Mutex<()>>,
    lifecycle: Arc<Mutex<FileMutationLifecycle>>,
}

impl FileMutationCoordinator {
    pub(crate) fn begin(&self, kind: FileMutationKind) -> Result<(), String> {
        let mut lifecycle = self
            .lifecycle
            .lock()
            .map_err(|_| "Vauta cannot check the current file operation.".to_string())?;
        if lifecycle.active.is_some() {
            return Err("Another file operation is already in progress".to_string());
        }
        lifecycle.active = Some(kind);
        Ok(())
    }

    /// Claims the lifecycle for a formatter rename. The import check shares the
    /// lifecycle lock so a refusal leaves no claim behind. Rows that arrive
    /// after a rename would keep paths the rename has already moved.
    pub(crate) fn begin_filename_rename(&self, imports: &ImportCoordinator) -> Result<(), String> {
        let mut lifecycle = self
            .lifecycle
            .lock()
            .map_err(|_| "Vauta cannot check the current file operation.".to_string())?;
        if lifecycle.active.is_some() {
            return Err("Another file operation is already in progress".to_string());
        }
        if imports.is_busy()? {
            return Err("Finish importing before renaming files.".to_string());
        }
        lifecycle.active = Some(FileMutationKind::FilenameRename);
        Ok(())
    }

    /// Queues an import unless a filename rename holds the lifecycle. The
    /// lifecycle lock stays held while enqueueing, in the same lifecycle-then-
    /// import order as `begin_filename_rename`, so a rename cannot start between
    /// the check and the enqueue.
    fn enqueue_import(
        &self,
        imports: &ImportCoordinator,
        request: ImportRequest,
    ) -> Result<bool, String> {
        let lifecycle = self
            .lifecycle
            .lock()
            .map_err(|_| "Vauta cannot check the current file operation.".to_string())?;
        if lifecycle.active == Some(FileMutationKind::FilenameRename) {
            return Err(
                "Wait for the filename rename to finish, then open the files again.".to_string(),
            );
        }
        imports.enqueue(request)
    }

    pub(crate) fn is_active(&self, kind: FileMutationKind) -> Result<bool, String> {
        self.lifecycle
            .lock()
            .map(|lifecycle| lifecycle.active == Some(kind))
            .map_err(|_| "Vauta cannot check the current file operation.".to_string())
    }

    fn request_exit(&self) -> Result<bool, String> {
        let mut lifecycle = self
            .lifecycle
            .lock()
            .map_err(|_| "Vauta cannot check the current file operation.".to_string())?;
        if lifecycle.active.is_some() {
            lifecycle.exit_requested = true;
            Ok(true)
        } else {
            Ok(false)
        }
    }

    fn finish(&self, kind: FileMutationKind) -> bool {
        // Completion is invariant-restoring cleanup. Even if another lifecycle
        // caller panicked while holding the mutex, clear the active operation
        // and preserve a deferred quit request instead of wedging shutdown.
        let mut lifecycle = self
            .lifecycle
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if lifecycle.active == Some(kind) {
            lifecycle.active = None;
        }
        std::mem::take(&mut lifecycle.exit_requested)
    }
}

pub(crate) struct FileMutationGuard {
    coordinator: FileMutationCoordinator,
    kind: FileMutationKind,
    app: tauri::AppHandle,
}

impl FileMutationGuard {
    pub(crate) fn new(
        coordinator: FileMutationCoordinator,
        kind: FileMutationKind,
        app: tauri::AppHandle,
    ) -> Self {
        Self {
            coordinator,
            kind,
            app,
        }
    }
}

impl Drop for FileMutationGuard {
    fn drop(&mut self) {
        if self.coordinator.finish(self.kind) {
            self.app
                .state::<ExitApproval>()
                .approved
                .store(true, Ordering::Release);
            self.app.exit(0);
        }
    }
}

const MAX_STARTUP_RECOVERY_MESSAGE_BYTES: usize = 16 * 1024;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct StartupRecoveryIssue {
    workflow: &'static str,
    message: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct StartupRecoveryStatus {
    blocked: bool,
    issues: Vec<StartupRecoveryIssue>,
    omitted_issue_count: usize,
    recovery_directory: String,
}

#[derive(Clone, Default)]
struct StartupRecoveryState {
    inner: Arc<Mutex<Option<(PathBuf, StartupRecoveryStatus)>>>,
    // Failed operations in this live session must resolve as rollbacks. A fresh
    // process has no retained editing identities and uses the durable markers.
    pending_rollbacks: Arc<Mutex<HashSet<PathBuf>>>,
}

impl StartupRecoveryState {
    fn initialize(&self, directory: PathBuf, status: StartupRecoveryStatus) -> Result<(), String> {
        *self
            .inner
            .lock()
            .map_err(|_| "Vauta cannot read its recovery state.".to_string())? =
            Some((directory, status));
        Ok(())
    }

    fn status(&self) -> Result<StartupRecoveryStatus, String> {
        self.inner
            .lock()
            .map_err(|_| "Vauta cannot read its recovery state.".to_string())?
            .as_ref()
            .map(|(_, status)| status.clone())
            .ok_or_else(|| "Vauta has not finished setting up recovery.".to_string())
    }

    fn directory(&self) -> Result<PathBuf, String> {
        self.inner
            .lock()
            .map_err(|_| "Vauta cannot read its recovery state.".to_string())?
            .as_ref()
            .map(|(directory, _)| directory.clone())
            .ok_or_else(|| "Vauta has not finished setting up recovery.".to_string())
    }

    fn replace_status(&self, status: StartupRecoveryStatus) -> Result<(), String> {
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| "Vauta cannot read its recovery state.".to_string())?;
        let (_, current) = inner
            .as_mut()
            .ok_or_else(|| "Vauta has not finished setting up recovery.".to_string())?;
        *current = status;
        Ok(())
    }

    pub(crate) fn ensure_ready(&self) -> Result<(), String> {
        if self.status()?.blocked {
            Err("Resolve the interrupted file operation before using Vauta.".to_string())
        } else {
            Ok(())
        }
    }
}

struct RuntimeRollbackGuard {
    pending: Arc<Mutex<HashSet<PathBuf>>>,
    journal: PathBuf,
}
impl RuntimeRollbackGuard {
    fn new(recovery: &StartupRecoveryState, journal: &Path) -> Self {
        let pending = recovery.pending_rollbacks.clone();
        pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(journal.to_path_buf());
        Self {
            pending,
            journal: journal.to_path_buf(),
        }
    }
    fn committed(&self) {
        self.pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&self.journal);
    }
}
impl Drop for RuntimeRollbackGuard {
    fn drop(&mut self) {
        if !self.journal.exists() {
            self.committed();
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TrackInfo {
    path: String,
    canonical_path: String,
    source_revision: Option<String>,
    filename: String,
    title: String,
    artist: String,
    album_artist: String,
    album: String,
    genre: String,
    track_number: String,
    cover_path: Option<String>,
    has_artwork: bool,
    tag_error: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TrackSaveInfo {
    path: String,
    source_revision: Option<String>,
    overwrite_source_revision: Option<String>,
    filename: String,
    title: String,
    artist: String,
    album_artist: String,
    album: String,
    genre: String,
    track_number: String,
    cover_path: Option<String>,
    cover_changed: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SaveSuccess {
    index: usize,
    path: String,
    source_revision: String,
    has_artwork: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum SaveFailureKind {
    SourceChanged,
    Other,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SaveFailure {
    kind: SaveFailureKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    observed_source_revision: Option<String>,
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
struct ImportIssue {
    path: String,
    reason: String,
    category: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct ImportIssueCounts {
    unsupported: usize,
    duplicate: usize,
    access: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TrackLoadProgress {
    job_id: String,
    tracks: Vec<TrackInfo>,
    scanned: usize,
    loaded: usize,
    finished: bool,
    limit_reached: bool,
    issue_counts: ImportIssueCounts,
    issues: Vec<ImportIssue>,
}

#[derive(Default)]
struct TrackLoadProgressUpdate {
    scanned: usize,
    loaded: usize,
    finished: bool,
    limit_reached: bool,
    issue_counts: ImportIssueCounts,
    issues: Vec<ImportIssue>,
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
    fs::create_dir_all(&path)
        .map_err(|e| format!("Could not create the temporary cover-art folder: {e}"))?;
    Ok(path)
}

fn cleanup_stale_cover_dirs() {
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
fn remove_temp_cover_images(paths: Vec<String>) -> Result<(), String> {
    if paths.len() > MAX_TEMP_COVER_CLEANUP_PATHS {
        return Err(
            "Too many temporary artwork paths in one cleanup request (maximum 512)".to_string(),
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

fn transaction_path(parent: &Path, suffix: &str) -> Result<PathBuf, String> {
    let current_stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_nanos();
    let process_stamp = *PROCESS_START_STAMP.get_or_init(|| current_stamp);
    let count = TEMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
    Ok(parent.join(format!(
        ".vauta-{}-{process_stamp}-{count}{suffix}",
        std::process::id()
    )))
}

fn sync_directory(path: &Path) -> Result<(), String> {
    #[cfg(not(target_os = "windows"))]
    {
        fs::File::open(path)
            .and_then(|directory| directory.sync_all())
            .map_err(|error| {
                format!(
                    "Could not confirm file changes in folder '{}': {error}",
                    path.display()
                )
            })
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::{
            ffi::OsStrExt,
            io::{AsRawHandle, FromRawHandle},
        };
        use windows_sys::Win32::Foundation::{GENERIC_WRITE, INVALID_HANDLE_VALUE};
        use windows_sys::Win32::Storage::FileSystem::{
            CreateFileW, FlushFileBuffers, FILE_FLAG_BACKUP_SEMANTICS, FILE_SHARE_DELETE,
            FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
        };

        let wide = path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect::<Vec<_>>();
        let handle = unsafe {
            CreateFileW(
                wide.as_ptr(),
                GENERIC_WRITE,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                std::ptr::null(),
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS,
                std::ptr::null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            return Err(format!(
                "Could not open folder '{}' to confirm file changes: {}",
                path.display(),
                std::io::Error::last_os_error()
            ));
        }
        let directory = unsafe { fs::File::from_raw_handle(handle) };
        if unsafe { FlushFileBuffers(directory.as_raw_handle()) } == 0 {
            return Err(format!(
                "Could not confirm file changes in folder '{}': {}",
                path.display(),
                std::io::Error::last_os_error()
            ));
        }
        Ok(())
    }
}

fn remove_file_if_exists(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("Could not remove '{}': {error}", path.display())),
    }
}

#[cfg(target_vendor = "apple")]
fn rename_without_replace(source: &Path, target: &Path) -> std::io::Result<()> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};

    let source = CString::new(source.as_os_str().as_bytes())
        .map_err(|_| std::io::Error::new(ErrorKind::InvalidInput, "Source path contains NUL"))?;
    let target = CString::new(target.as_os_str().as_bytes()).map_err(|_| {
        std::io::Error::new(
            ErrorKind::InvalidInput,
            "The destination path contains an invalid null character.",
        )
    })?;
    if unsafe { libc::renamex_np(source.as_ptr(), target.as_ptr(), libc::RENAME_EXCL) } == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn rename_without_replace(source: &Path, target: &Path) -> std::io::Result<()> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};

    let source = CString::new(source.as_os_str().as_bytes())
        .map_err(|_| std::io::Error::new(ErrorKind::InvalidInput, "Source path contains NUL"))?;
    let target = CString::new(target.as_os_str().as_bytes()).map_err(|_| {
        std::io::Error::new(
            ErrorKind::InvalidInput,
            "The destination path contains an invalid null character.",
        )
    })?;
    if unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            libc::AT_FDCWD,
            source.as_ptr(),
            libc::AT_FDCWD,
            target.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    } == 0
    {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(target_os = "windows")]
fn rename_without_replace(source: &Path, target: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::MoveFileW;

    let source = source
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    let target = target
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    if unsafe { MoveFileW(source.as_ptr(), target.as_ptr()) } != 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(not(any(
    target_vendor = "apple",
    target_os = "linux",
    target_os = "android",
    target_os = "windows"
)))]
fn rename_without_replace(source: &Path, target: &Path) -> std::io::Result<()> {
    fs::hard_link(source, target)?;
    if let Err(error) = fs::remove_file(source) {
        let _ = fs::remove_file(target);
        return Err(error);
    }
    Ok(())
}

pub(crate) const MAX_ARTWORK_BYTES: usize = 32 * 1024 * 1024;
const MAX_ARTWORK_DIMENSION: u32 = 3000;
const MAX_ARTWORK_PIXELS: u64 = 40_000_000;
const MAX_ARTWORK_DECODE_BYTES: u64 = MAX_ARTWORK_PIXELS * 4;
const MAX_CLIPBOARD_TEXT_BYTES: usize = 4 * 1024 * 1024;
const JPEG_QUALITY: u8 = 88;
const THUMBNAIL_DIMENSION: u32 = 128;
const THUMBNAIL_JPEG_QUALITY: u8 = 82;
const MAX_THUMBNAIL_CACHE_ENTRIES: usize = 512;
const MAX_PARSED_TAG_CACHE_ENTRIES: usize = 512;
pub(crate) const MAX_PARSED_TAG_CACHE_BYTES: usize = 128 * 1024 * 1024;
const PARSED_TAG_CACHE_ENTRY_OVERHEAD: usize = 512;

fn validate_artwork_byte_length(byte_length: usize) -> Result<(), String> {
    if byte_length > MAX_ARTWORK_BYTES {
        Err("Cover art is larger than 32 MiB.".to_string())
    } else {
        Ok(())
    }
}

fn read_artwork_file(path: impl AsRef<Path>) -> Result<Vec<u8>, String> {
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

fn session_cover_source(path: impl AsRef<Path>) -> Result<PathBuf, String> {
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
    image_extension(&bytes).ok_or("Could not identify the artwork format")?;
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
        .ok_or("Artwork dimensions are too large")?;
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
        return Err("Could not identify the artwork format".to_string());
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

fn convert_to_jpeg(bytes: &[u8]) -> Result<String, String> {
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

fn validate_clipboard_text(text: &str) -> Result<(), String> {
    if text.len() > MAX_CLIPBOARD_TEXT_BYTES {
        Err("Clipboard text is larger than 4 MiB.".to_string())
    } else {
        Ok(())
    }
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
        .map_err(|_| "There is not enough memory to process clipboard artwork")?;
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

fn paste_cover_from_system_clipboard(app: &tauri::AppHandle) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    if let Some(path) = clipboard_artwork_macos::paste_file_artwork()? {
        return Ok(path);
    }
    let image = app
        .clipboard()
        .read_image()
        .map_err(|error| format!("Could not read cover art from the clipboard: {error}"))?;
    convert_clipboard_rgba_to_jpeg(image.rgba(), image.width(), image.height())
}

fn artwork_cache_key(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}

fn content_addressed_preview_path(key: &str, extension: &str) -> Result<PathBuf, String> {
    Ok(covers_dir()?.join(format!("thumbnail-{key}.{extension}")))
}

fn write_original_preview(data: &[u8], key: &str, extension: &str) -> ThumbnailResult {
    let path = content_addressed_preview_path(key, extension)?;
    if !path.exists() {
        fs::write(&path, data)
            .map_err(|error| format!("Could not cache artwork preview: {error}"))?;
    }
    Ok(path)
}

fn create_thumbnail(data: &[u8], key: &str) -> ThumbnailResult {
    let extension = image_extension(data).ok_or("Could not identify the artwork format")?;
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
        .map_err(|error| format!("Could not create artwork thumbnail: {error}"))?;
    let mut output = BufWriter::new(file);
    if let Err(error) = JpegEncoder::new_with_quality(&mut output, THUMBNAIL_JPEG_QUALITY)
        .encode_image(&image)
        .map_err(|error| format!("Could not encode artwork thumbnail: {error}"))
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
            .map_err(|_| "Artwork thumbnail cache is unavailable".to_string())?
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
                .map_err(|_| "Artwork thumbnail cache is unavailable".to_string())?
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
    let extension = image_extension(data).ok_or("Could not identify the artwork format")?;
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

fn track_info_contained(path: PathBuf, read: impl FnOnce(PathBuf) -> TrackInfo) -> TrackInfo {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| read(path.clone()))).unwrap_or_else(
        |_| TrackInfo {
            source_revision: None,
            canonical_path: path.to_string_lossy().into_owned(),
            filename: path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned(),
            path: path.to_string_lossy().into_owned(),
            title: String::new(),
            artist: String::new(),
            album_artist: String::new(),
            album: String::new(),
            genre: String::new(),
            track_number: String::new(),
            cover_path: None,
            has_artwork: false,
            tag_error: Some(
                "Vauta could not read this file's metadata because of an unexpected error."
                    .to_string(),
            ),
        },
    )
}

fn track_info(path: PathBuf) -> TrackInfo {
    let canonical_path = path
        .canonicalize()
        .unwrap_or_else(|_| path.clone())
        .to_string_lossy()
        .to_string();
    let filename = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_owned();
    let read = (|| {
        let fingerprint = SaveSourceFingerprint::read(&path)?;
        let metadata = AudioMetadata::read_from_path(&path)?;
        fingerprint.verify(&path)?;
        Ok::<_, String>((metadata, fingerprint.revision()))
    })();
    let (metadata, source_revision, tag_error) = match read {
        Ok((metadata, revision)) => (Some(metadata), Some(revision), None),
        Err(error) => (None, None, Some(error)),
    };
    let has_artwork = metadata.as_ref().and_then(AudioMetadata::artwork).is_some();
    TrackInfo {
        path: path.to_string_lossy().to_string(),
        canonical_path,
        source_revision,
        filename,
        title: metadata
            .as_ref()
            .map(AudioMetadata::title)
            .unwrap_or_default()
            .to_owned(),
        artist: metadata
            .as_ref()
            .map(AudioMetadata::artist)
            .unwrap_or_default()
            .to_owned(),
        album_artist: metadata
            .as_ref()
            .map(AudioMetadata::album_artist)
            .unwrap_or_default()
            .to_owned(),
        album: metadata
            .as_ref()
            .map(AudioMetadata::album)
            .unwrap_or_default()
            .to_owned(),
        genre: metadata
            .as_ref()
            .map(AudioMetadata::genre)
            .unwrap_or_default()
            .to_owned(),
        track_number: metadata
            .as_ref()
            .and_then(AudioMetadata::track_number)
            .filter(|number| *number != 0)
            .map(|number| number.to_string())
            .unwrap_or_default(),
        // Embedded artwork is extracted only when its virtualized row becomes
        // visible. This keeps large imports from writing thousands of images
        // that the user may never view.
        cover_path: None,
        has_artwork,
        tag_error,
    }
}

fn read_parsed_tag(path: &str) -> Result<AudioMetadata, String> {
    AudioMetadata::read_from_path(Path::new(path))
}

fn cached_tag_artwork_key(metadata: &AudioMetadata) -> Option<String> {
    metadata.artwork().map(artwork_cache_key)
}

fn add_retained_bytes(total: &mut usize, bytes: usize) -> Option<()> {
    *total = total.checked_add(bytes)?;
    Some(())
}

fn vector_allocation_bytes<T>(values: &Vec<T>) -> Option<usize> {
    values.capacity().checked_mul(std::mem::size_of::<T>())
}

fn frame_vector_retained_bytes(frames: &Vec<Frame>) -> Option<usize> {
    let mut bytes = vector_allocation_bytes(frames)?;
    for frame in frames {
        add_retained_bytes(&mut bytes, frame.id().len())?;
        add_retained_bytes(&mut bytes, content_retained_bytes(frame.content())?)?;
    }
    Some(bytes)
}

fn content_retained_bytes(content: &Content) -> Option<usize> {
    let mut bytes = 0;
    match content {
        Content::Text(value) | Content::Link(value) => {
            add_retained_bytes(&mut bytes, value.capacity())?;
        }
        Content::ExtendedText(value) => {
            add_retained_bytes(&mut bytes, value.description.capacity())?;
            add_retained_bytes(&mut bytes, value.value.capacity())?;
        }
        Content::ExtendedLink(value) => {
            add_retained_bytes(&mut bytes, value.description.capacity())?;
            add_retained_bytes(&mut bytes, value.link.capacity())?;
        }
        Content::Comment(value) => {
            add_retained_bytes(&mut bytes, value.lang.capacity())?;
            add_retained_bytes(&mut bytes, value.description.capacity())?;
            add_retained_bytes(&mut bytes, value.text.capacity())?;
        }
        Content::Popularimeter(value) => {
            add_retained_bytes(&mut bytes, value.user.capacity())?;
        }
        Content::Lyrics(value) => {
            add_retained_bytes(&mut bytes, value.lang.capacity())?;
            add_retained_bytes(&mut bytes, value.description.capacity())?;
            add_retained_bytes(&mut bytes, value.text.capacity())?;
        }
        Content::SynchronisedLyrics(value) => {
            add_retained_bytes(&mut bytes, value.lang.capacity())?;
            add_retained_bytes(&mut bytes, value.description.capacity())?;
            add_retained_bytes(&mut bytes, vector_allocation_bytes(&value.content)?)?;
            for (_, text) in &value.content {
                add_retained_bytes(&mut bytes, text.capacity())?;
            }
        }
        Content::Picture(value) => {
            add_retained_bytes(&mut bytes, value.mime_type.capacity())?;
            add_retained_bytes(&mut bytes, value.description.capacity())?;
            add_retained_bytes(&mut bytes, value.data.capacity())?;
        }
        Content::EncapsulatedObject(value) => {
            add_retained_bytes(&mut bytes, value.mime_type.capacity())?;
            add_retained_bytes(&mut bytes, value.filename.capacity())?;
            add_retained_bytes(&mut bytes, value.description.capacity())?;
            add_retained_bytes(&mut bytes, value.data.capacity())?;
        }
        Content::Chapter(value) => {
            add_retained_bytes(&mut bytes, value.element_id.capacity())?;
            add_retained_bytes(&mut bytes, frame_vector_retained_bytes(&value.frames)?)?;
        }
        Content::MpegLocationLookupTable(value) => {
            add_retained_bytes(&mut bytes, vector_allocation_bytes(&value.references)?)?;
        }
        Content::Private(value) => {
            add_retained_bytes(&mut bytes, value.owner_identifier.capacity())?;
            add_retained_bytes(&mut bytes, value.private_data.capacity())?;
        }
        Content::TableOfContents(value) => {
            add_retained_bytes(&mut bytes, value.element_id.capacity())?;
            add_retained_bytes(&mut bytes, vector_allocation_bytes(&value.elements)?)?;
            for element in &value.elements {
                add_retained_bytes(&mut bytes, element.capacity())?;
            }
            add_retained_bytes(&mut bytes, frame_vector_retained_bytes(&value.frames)?)?;
        }
        Content::UniqueFileIdentifier(value) => {
            add_retained_bytes(&mut bytes, value.owner_identifier.capacity())?;
            add_retained_bytes(&mut bytes, value.identifier.capacity())?;
        }
        Content::InvolvedPeopleList(value) => {
            add_retained_bytes(&mut bytes, vector_allocation_bytes(&value.items)?)?;
            for item in &value.items {
                add_retained_bytes(&mut bytes, item.involvement.capacity())?;
                add_retained_bytes(&mut bytes, item.involvee.capacity())?;
            }
        }
        Content::Unknown(value) => {
            add_retained_bytes(&mut bytes, value.data.capacity())?;
        }
        _ => return None,
    }
    Some(bytes)
}

fn retained_tag_bytes(tag: &Tag) -> Option<usize> {
    let mut bytes = std::mem::size_of::<Tag>();
    add_retained_bytes(&mut bytes, frame_vector_retained_bytes(tag.frames_vec())?)?;
    Some(bytes)
}

fn retained_audio_metadata_bytes(metadata: &AudioMetadata) -> Option<usize> {
    match metadata {
        AudioMetadata::Mp3(Some(tag)) => retained_tag_bytes(tag),
        AudioMetadata::Mp3(None) => Some(std::mem::size_of::<AudioMetadata>()),
        AudioMetadata::M4a(_) | AudioMetadata::Flac(_) => metadata.retained_payload_bytes(),
    }
}

fn parsed_tag_cache_entry_bytes(
    path: &str,
    metadata: &AudioMetadata,
    artwork_key: Option<&str>,
) -> Option<usize> {
    let mut bytes = retained_audio_metadata_bytes(metadata)?;
    add_retained_bytes(&mut bytes, PARSED_TAG_CACHE_ENTRY_OVERHEAD)?;
    add_retained_bytes(&mut bytes, path.len().checked_mul(2)?)?;
    add_retained_bytes(&mut bytes, artwork_key.map_or(0, str::len))?;
    Some(bytes)
}

fn file_fingerprint(path: &str) -> Option<SaveSourceFingerprint> {
    SaveSourceFingerprint::read(Path::new(path)).ok()
}

fn parsed_tag_from_cache_with<F>(
    path: &str,
    cache: &Mutex<ParsedTagCache>,
    read_tag: F,
) -> Result<(Arc<AudioMetadata>, Option<String>), String>
where
    F: FnOnce(&str) -> Result<AudioMetadata, String>,
{
    // A path can disappear or change between requests, for example during a
    // save's rename phase. Only a matching length, modification-time, and (on
    // Unix) device and inode fingerprint may reuse a parsed tag, and an
    // unfingerprintable path is read through instead of cached so a transient
    // state can never poison later reads. The identity matters because a
    // rename keeps the modification time while swapping which file a path names.
    let Some(fingerprint) = file_fingerprint(path) else {
        return Ok((Arc::new(read_tag(path)?), None));
    };
    let (cached, generation) = {
        let mut cache = cache
            .lock()
            .map_err(|_| "Parsed tag cache is unavailable".to_string())?;
        let generation = cache.generation;
        (cache.lookup(path, &fingerprint), generation)
    };
    if let Some(cached) = cached {
        return Ok(cached);
    }

    let tag = Arc::new(read_tag(path)?);
    let artwork_key = cached_tag_artwork_key(&tag);
    let retained_bytes = parsed_tag_cache_entry_bytes(path, &tag, artwork_key.as_deref());
    if let Some(retained_bytes) = retained_bytes {
        if file_fingerprint(path).as_ref() == Some(&fingerprint) {
            let mut cache = cache
                .lock()
                .map_err(|_| "Parsed tag cache is unavailable".to_string())?;
            if cache.generation == generation {
                cache.insert(
                    path.to_owned(),
                    fingerprint,
                    tag.clone(),
                    artwork_key.clone(),
                    retained_bytes,
                );
            }
        }
    }
    Ok((tag, artwork_key))
}

fn parsed_tag_from_cache(path: &str) -> Result<(Arc<AudioMetadata>, Option<String>), String> {
    let cache = PARSED_TAG_CACHE.get_or_init(|| Mutex::new(ParsedTagCache::default()));
    parsed_tag_from_cache_with(path, cache, read_parsed_tag)
}

fn invalidate_parsed_tag_cache(paths: &[PathBuf]) {
    if let Some(cache) = PARSED_TAG_CACHE.get() {
        let mut cache = cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for path in paths {
            cache.invalidate(&path.to_string_lossy());
        }
    }
}

/// Armed before the transaction phase begins. On whichever exit path the save
/// takes, the cache is invalidated for every original and target path it can
/// rewrite, so a later preview or extraction never reads data older than the
/// save.
struct ParsedTagCacheInvalidator(Vec<PathBuf>);

impl Drop for ParsedTagCacheInvalidator {
    fn drop(&mut self) {
        invalidate_parsed_tag_cache(&self.0);
    }
}

#[tauri::command]
async fn load_track_cover(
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
    .map_err(|error| format!("Artwork loading task failed: {error}"))?
}

#[tauri::command]
async fn load_track_cover_preview(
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
    .map_err(|error| format!("Artwork preview task failed: {error}"))?
}

fn emit_load_progress(
    app: &tauri::AppHandle,
    job_id: &str,
    tracks: Vec<TrackInfo>,
    update: TrackLoadProgressUpdate,
) {
    let _ = app.emit(
        "track-load-progress",
        TrackLoadProgress {
            job_id: job_id.to_owned(),
            tracks,
            scanned: update.scanned,
            loaded: update.loaded,
            finished: update.finished,
            limit_reached: update.limit_reached,
            issue_counts: update.issue_counts,
            issues: update.issues,
        },
    );
}

fn record_import_issue(
    path: PathBuf,
    reason: String,
    category: &str,
    seen_details: &mut HashSet<(PathBuf, String, String)>,
    details: &mut Vec<ImportIssue>,
) {
    // Counts are maintained separately so the complete totals survive this detail cap.
    let detail_key = (path.clone(), reason.clone(), category.to_owned());
    if details.len() >= MAX_IMPORT_ISSUE_DETAILS || !seen_details.insert(detail_key) {
        return;
    }
    details.push(ImportIssue {
        path: path.to_string_lossy().to_string(),
        reason,
        category: category.to_owned(),
    });
}

fn scan_folder_entries(
    path: &Path,
) -> impl Iterator<Item = Result<(PathBuf, bool), walkdir::Error>> {
    WalkDir::new(path)
        .into_iter()
        .filter_entry(|entry| {
            entry.depth() == 0
                || !is_ignored_discovered_entry(entry.path(), entry.file_type().is_dir())
        })
        .filter_map(|entry| match entry {
            Ok(entry) if entry.file_type().is_file() || entry.file_type().is_symlink() => {
                let symlink = entry.file_type().is_symlink();
                Some(Ok((entry.into_path(), symlink)))
            }
            Ok(_) => None,
            Err(error) => Some(Err(error)),
        })
}

fn unsupported_file_reason(path: &Path) -> String {
    match path.extension().and_then(|extension| extension.to_str()) {
        Some(extension) if !extension.is_empty() => {
            format!("Unsupported file type (.{extension}). Open an MP3, M4A, or FLAC file.")
        }
        _ => "Unsupported file type. Open an MP3, M4A, or FLAC file.".to_string(),
    }
}

fn process_import_request(
    paths: Vec<String>,
    job_id: String,
    app: &tauri::AppHandle,
    coordinator: &ImportCoordinator,
    registry: &SessionFileRegistry,
) {
    const BATCH_SIZE: usize = 512;
    const SCAN_SIGNAL_INTERVAL: usize = 256;
    const EMIT_INTERVAL: Duration = Duration::from_millis(100);

    enum ImportMessage {
        Scanned(usize),
        Track(usize, Box<TrackInfo>),
        ScanFinished {
            scanned: usize,
            tracks: usize,
            limit_reached: bool,
            issue_counts: ImportIssueCounts,
            issues: Vec<ImportIssue>,
        },
    }

    let worker_count = std::thread::available_parallelism()
        .map(|parallelism| parallelism.get())
        .unwrap_or(1)
        .clamp(1, 8);
    let (work_sender, work_receiver) = mpsc::sync_channel(worker_count * 4);
    let work_receiver = Arc::new(Mutex::new(work_receiver));
    let (message_sender, message_receiver) = mpsc::sync_channel(worker_count * 8);
    let reorder_progress = Arc::new((Mutex::new(0_usize), Condvar::new()));
    let reorder_window = worker_count * 8;

    std::thread::scope(|scope| {
        let producer_messages = message_sender.clone();
        let producer_progress = Arc::clone(&reorder_progress);
        let producer_coordinator = coordinator.clone();
        let producer_registry = registry.clone();
        scope.spawn(move || {
            let mut scanned = 0;
            let mut tracks = 0;
            let mut seen_candidates = HashSet::new();
            let mut limit_reached = false;
            let mut issue_details = HashSet::new();
            let mut issue_counts = ImportIssueCounts::default();
            let mut issues = Vec::new();
            'scan: for raw_path in paths {
                let path = PathBuf::from(raw_path);
                let metadata = match fs::metadata(&path) {
                    Ok(metadata) => metadata,
                    Err(error) => {
                        issue_counts.access += 1;
                        record_import_issue(
                            path,
                            format!("Could not inspect the selected file or folder: {error}"),
                            "access",
                            &mut issue_details,
                            &mut issues,
                        );
                        continue;
                    }
                };
                let entries: Box<dyn Iterator<Item = Result<(PathBuf, bool), walkdir::Error>>> =
                    if metadata.is_dir() {
                        Box::new(scan_folder_entries(&path))
                    } else {
                        Box::new(std::iter::once(Ok((path.clone(), false))))
                    };

                for entry in entries {
                    let (candidate, is_symlink) = match entry {
                        Ok(candidate) => candidate,
                        Err(error) => {
                            let failure_path = error.path().unwrap_or(&path).to_path_buf();
                            let reason = error
                                .io_error()
                                .map(ToString::to_string)
                                .unwrap_or_else(|| error.to_string());
                            issue_counts.access += 1;
                            record_import_issue(
                                failure_path,
                                format!("Could not scan the folder: {reason}"),
                                "access",
                                &mut issue_details,
                                &mut issues,
                            );
                            continue;
                        }
                    };
                    scanned += 1;
                    if is_symlink {
                        issue_counts.unsupported += 1;
                        record_import_issue(
                            candidate,
                            "Symbolic link skipped. Open the file directly to import its target."
                                .to_string(),
                            "unsupported",
                            &mut issue_details,
                            &mut issues,
                        );
                        continue;
                    }
                    let supported = is_supported_audio(&candidate);
                    if supported && seen_candidates.len() >= MAX_IMPORTED_TRACKS {
                        limit_reached = true;
                        break 'scan;
                    }
                    if supported && !seen_candidates.insert(candidate.clone()) {
                        issue_counts.duplicate += 1;
                        record_import_issue(
                            candidate,
                            "Already included in this import.".to_string(),
                            "duplicate",
                            &mut issue_details,
                            &mut issues,
                        );
                    } else if !supported {
                        issue_counts.unsupported += 1;
                        record_import_issue(
                            candidate.clone(),
                            unsupported_file_reason(&candidate),
                            "unsupported",
                            &mut issue_details,
                            &mut issues,
                        );
                    } else {
                        match reserve_import_candidate(
                            &producer_registry,
                            &producer_coordinator,
                            &candidate,
                        ) {
                            Ok(true) => {}
                            Ok(false) => {
                                limit_reached = true;
                                break 'scan;
                            }
                            Err(error) => {
                                issue_counts.access += 1;
                                record_import_issue(
                                    candidate,
                                    error,
                                    "access",
                                    &mut issue_details,
                                    &mut issues,
                                );
                                continue;
                            }
                        }
                        let (completed, changed) = &*producer_progress;
                        let mut completed = completed
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                        while tracks >= *completed + reorder_window {
                            completed = changed
                                .wait(completed)
                                .unwrap_or_else(std::sync::PoisonError::into_inner);
                        }
                        drop(completed);
                        if work_sender.send((tracks, candidate)).is_err() {
                            return;
                        }
                        tracks += 1;
                    }
                    if scanned % SCAN_SIGNAL_INTERVAL == 0 {
                        let _ = producer_messages.send(ImportMessage::Scanned(scanned));
                    }
                }
            }
            drop(work_sender);
            let _ = producer_messages.send(ImportMessage::ScanFinished {
                scanned,
                tracks,
                limit_reached,
                issue_counts,
                issues,
            });
        });

        for _ in 0..worker_count {
            let receiver = Arc::clone(&work_receiver);
            let worker_messages = message_sender.clone();
            scope.spawn(move || loop {
                let work = receiver
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .recv();
                let Ok((index, path)) = work else { break };
                if worker_messages
                    .send(ImportMessage::Track(
                        index,
                        Box::new(track_info_contained(path, track_info)),
                    ))
                    .is_err()
                {
                    break;
                }
            });
        }
        drop(message_sender);

        let mut batch = Vec::with_capacity(BATCH_SIZE);
        let mut pending = BTreeMap::new();
        let mut next_track = 0;
        let mut received_tracks = 0;
        let mut emitted_tracks = 0;
        let mut scanned = 0;
        let mut expected_tracks = None;
        let mut limit_reached = false;
        let mut issue_counts = ImportIssueCounts::default();
        let mut issues = Vec::new();
        let mut progress_changed = false;
        let mut last_emit = Instant::now();

        loop {
            match message_receiver.recv_timeout(Duration::from_millis(25)) {
                Ok(ImportMessage::Scanned(count)) => {
                    scanned = scanned.max(count);
                    progress_changed = true;
                }
                Ok(ImportMessage::Track(index, track)) => {
                    received_tracks += 1;
                    pending.insert(index, *track);
                    let previous_next = next_track;
                    while let Some(track) = pending.remove(&next_track) {
                        batch.push(track);
                        next_track += 1;
                    }
                    if next_track != previous_next {
                        let (completed, changed) = &*reorder_progress;
                        *completed
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner) = next_track;
                        changed.notify_all();
                    }
                    progress_changed = true;
                }
                Ok(ImportMessage::ScanFinished {
                    scanned: count,
                    tracks,
                    limit_reached: reached,
                    issue_counts: scan_counts,
                    issues: scan_issues,
                }) => {
                    scanned = scanned.max(count);
                    expected_tracks = Some(tracks);
                    limit_reached = reached;
                    issue_counts.unsupported = scan_counts.unsupported;
                    issue_counts.duplicate = scan_counts.duplicate;
                    issue_counts.access = scan_counts.access;
                    issues = scan_issues;
                    progress_changed = true;
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => break,
            }

            let finished = expected_tracks.is_some_and(|total| received_tracks == total);
            while batch.len() >= BATCH_SIZE && !finished {
                let remaining = batch.split_off(BATCH_SIZE);
                let outgoing = std::mem::replace(&mut batch, remaining);
                emitted_tracks += outgoing.len();
                emit_load_progress(
                    app,
                    &job_id,
                    outgoing,
                    TrackLoadProgressUpdate {
                        scanned,
                        loaded: emitted_tracks,
                        ..Default::default()
                    },
                );
                progress_changed = false;
                last_emit = Instant::now();
            }
            if progress_changed && last_emit.elapsed() >= EMIT_INTERVAL && !finished {
                let outgoing = std::mem::take(&mut batch);
                emitted_tracks += outgoing.len();
                emit_load_progress(
                    app,
                    &job_id,
                    outgoing,
                    TrackLoadProgressUpdate {
                        scanned,
                        loaded: emitted_tracks,
                        ..Default::default()
                    },
                );
                progress_changed = false;
                last_emit = Instant::now();
            }
            if finished {
                emitted_tracks += batch.len();
                emit_load_progress(
                    app,
                    &job_id,
                    batch,
                    TrackLoadProgressUpdate {
                        scanned,
                        loaded: emitted_tracks,
                        finished: true,
                        limit_reached,
                        issue_counts,
                        issues,
                    },
                );
                break;
            }
        }
    });
}

fn run_import_queue(
    coordinator: ImportCoordinator,
    registry: SessionFileRegistry,
    app: tauri::AppHandle,
) {
    drain_import_queue(
        &coordinator,
        |request| {
            process_import_request(request.paths, request.job_id, &app, &coordinator, &registry);
        },
        |job_id| {
            emit_load_progress(
                &app,
                job_id,
                Vec::new(),
                TrackLoadProgressUpdate {
                    finished: true,
                    issue_counts: ImportIssueCounts {
                        access: 1,
                        ..Default::default()
                    },
                    issues: vec![ImportIssue {
                        path: String::new(),
                        reason: "Import stopped unexpectedly. Try importing again.".to_string(),
                        category: "access".to_string(),
                    }],
                    ..Default::default()
                },
            );
        },
    );
}

fn drain_import_queue<F, P>(coordinator: &ImportCoordinator, mut process: F, mut report_panic: P)
where
    F: FnMut(ImportRequest),
    P: FnMut(&str),
{
    loop {
        let request = match coordinator.next_request() {
            Ok(Some(request)) => request,
            Ok(None) => break,
            Err(_) => {
                coordinator.reset_running_after_failure();
                break;
            }
        };
        let job_id = request.job_id.clone();
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            process(request);
        }));
        if result.is_err() {
            report_panic(&job_id);
        }
    }
}

#[tauri::command]
fn load_tracks_incrementally(
    paths: Vec<String>,
    job_id: String,
    app: tauri::AppHandle,
    coordinator: tauri::State<'_, ImportCoordinator>,
    mutations: tauri::State<'_, FileMutationCoordinator>,
    registry: tauri::State<'_, SessionFileRegistry>,
    recovery: tauri::State<'_, StartupRecoveryState>,
) -> Result<bool, String> {
    recovery.ensure_ready()?;
    let coordinator = coordinator.inner().clone();
    let started = mutations.enqueue_import(&coordinator, ImportRequest { paths, job_id })?;
    if started {
        let worker_coordinator = coordinator.clone();
        let registry = registry.inner().clone();
        std::thread::spawn(move || run_import_queue(worker_coordinator, registry, app));
    }
    Ok(started)
}

fn selected_paths_for_ipc(paths: Option<Vec<PathBuf>>) -> Result<Option<Vec<String>>, String> {
    let Some(paths) = paths else {
        return Ok(None);
    };
    if paths.len() > MAX_IMPORTED_TRACKS {
        return Err("Select at most 50,000 files or folders at once.".to_string());
    }
    let unsupported = paths.iter().filter(|path| path.to_str().is_none()).count();
    if unsupported != 0 {
        let noun = if unsupported == 1 {
            "path contains"
        } else {
            "paths contain"
        };
        return Err(format!("{unsupported} selected {noun} unsupported text. Nothing from this selection was added. Rename the affected files or folders, then select them again."));
    }
    let paths: Vec<_> = paths
        .into_iter()
        .map(|path| path.to_str().expect("validated Unicode path").to_owned())
        .collect();
    validate_request_strings(paths.iter().map(String::as_str))?;
    Ok(Some(paths))
}

#[tauri::command]
fn select_directories() -> Result<Option<Vec<String>>, String> {
    selected_paths_for_ipc(FileDialog::new().pick_folders())
}

#[tauri::command]
fn select_audio_files() -> Result<Option<Vec<String>>, String> {
    selected_paths_for_ipc(
        FileDialog::new()
            .add_filter("Audio files", &["mp3", "m4a", "flac"])
            .pick_files(),
    )
}

#[cfg(target_os = "macos")]
fn select_music_paths_on_macos() -> Option<Vec<String>> {
    use objc2::{rc::autoreleasepool, MainThreadMarker};
    use objc2_app_kit::{NSModalResponseOK, NSOpenPanel};
    autoreleasepool(|_| {
        let show_panel = |mtm| {
            let panel = NSOpenPanel::openPanel(mtm);

            panel.setCanChooseFiles(true);
            panel.setCanChooseDirectories(true);
            panel.setAllowsMultipleSelection(true);

            if panel.runModal() != NSModalResponseOK {
                return None;
            }

            Some(
                panel
                    .URLs()
                    .into_iter()
                    .filter_map(|url| url.path())
                    .map(|path| path.to_string())
                    .collect(),
            )
        };

        if let Some(mtm) = MainThreadMarker::new() {
            show_panel(mtm)
        } else {
            dispatch2::run_on_main(show_panel)
        }
    })
}

#[tauri::command]
fn select_music_paths() -> Result<Option<Vec<String>>, String> {
    #[cfg(target_os = "macos")]
    {
        Ok(select_music_paths_on_macos())
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("A combined file and folder picker is only available on macOS.".to_string())
    }
}

#[tauri::command]
async fn select_cover_art() -> Result<Option<String>, String> {
    // The async dialog suspends this task instead of pinning a runtime thread
    // while the native window is open; only the bounded decode work blocks.
    let Some(path) = AsyncFileDialog::new()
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

#[tauri::command]
async fn extract_cover_art(source_path: String) -> Result<Option<String>, String> {
    let (source, filter_name, extension) = tauri::async_runtime::spawn_blocking(move || {
        let source = session_cover_source(&source_path)?;
        let bytes = read_artwork_file(&source)?;
        inspect_artwork(&bytes)?;
        let extension = image_extension(&bytes).ok_or("Could not identify the artwork format")?;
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

    // Awaiting the async Save dialog keeps the task suspended while the user
    // chooses a destination instead of holding a runtime thread.
    let destination = AsyncFileDialog::new()
        .set_file_name(format!("cover.{extension}"))
        .add_filter(filter_name, &[extension])
        .save_file()
        .await
        .map(|file| file.path().to_path_buf());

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

fn validated_dropped_image_path(path: String) -> Result<PathBuf, String> {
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
async fn save_temp_image_from_path(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = validated_dropped_image_path(path)?;
        convert_to_jpeg(&read_artwork_file(path)?)
    })
    .await
    .map_err(|error| format!("Could not prepare dropped cover art: {error}"))?
}

#[tauri::command]
async fn copy_cover_art_to_clipboard(path: String, app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || copy_cover_to_system_clipboard(&app, &path))
        .await
        .map_err(|error| format!("The cover-art clipboard operation failed: {error}"))?
}

#[tauri::command]
async fn write_text_to_clipboard(text: String, app: tauri::AppHandle) -> Result<(), String> {
    validate_clipboard_text(&text)?;
    tauri::async_runtime::spawn_blocking(move || {
        app.clipboard()
            .write_text(text)
            .map_err(|error| format!("Could not write text to the clipboard: {error}"))
    })
    .await
    .map_err(|error| format!("The text clipboard operation failed: {error}"))?
}

#[tauri::command]
async fn read_text_from_clipboard(app: tauri::AppHandle) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let text = app
            .clipboard()
            .read_text()
            .map_err(|error| format!("Could not read text from the clipboard: {error}"))?;
        validate_clipboard_text(&text)?;
        Ok(text)
    })
    .await
    .map_err(|error| format!("The text clipboard operation failed: {error}"))?
}

#[tauri::command]
async fn paste_cover_art_from_clipboard(app: tauri::AppHandle) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || paste_cover_from_system_clipboard(&app))
        .await
        .map_err(|error| format!("The cover-art clipboard operation failed: {error}"))?
}

#[tauri::command]
fn take_pending_open_paths(
    state: tauri::State<'_, OpenPathState>,
    app: tauri::AppHandle,
) -> Vec<String> {
    let paths = state.mark_frontend_ready_and_take_pending();
    let rejected = state.take_rejected_count();
    if rejected != 0 {
        let _ = app.emit("open-paths-rejected", rejected);
    }
    paths
}

#[tauri::command]
fn reveal_window(window: tauri::WebviewWindow) -> Result<(), String> {
    if !matches!(window.label(), "main" | "filename-formatter") {
        return Err("This window cannot be revealed by the frontend.".to_string());
    }
    window
        .show()
        .map_err(|error| format!("Could not show the window: {error}"))?;
    // Tao's macOS show path already uses makeKeyAndOrderFront. Calling
    // set_focus immediately afterward repeats that native transition and can
    // visibly adjust the window after it appears.
    #[cfg(not(target_os = "macos"))]
    window
        .set_focus()
        .map_err(|error| format!("Could not focus the window: {error}"))?;
    Ok(())
}

#[cfg(target_os = "macos")]
fn native_document_edited(
    window: &tauri::WebviewWindow,
    edited: Option<bool>,
) -> Result<bool, String> {
    dispatch2::run_on_main(|_| {
        let pointer = window.ns_window().map_err(|error| error.to_string())?;
        // SAFETY: Tauri supplies this window's NSWindow. The WebviewWindow
        // remains alive throughout this call, and AppKit runs on the main thread.
        let native = unsafe { pointer.cast::<objc2_app_kit::NSWindow>().as_ref() }
            .ok_or("The native editor window is unavailable")?;
        if let Some(edited) = edited {
            native.setDocumentEdited(edited);
        }
        Ok(native.isDocumentEdited())
    })
}

#[tauri::command]
fn set_document_edited(window: tauri::WebviewWindow, edited: bool) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Only the editor window can show unsaved changes.".to_string());
    }
    #[cfg(target_os = "macos")]
    {
        native_document_edited(&window, Some(edited))?;
        // Changing the edited marker makes AppKit reset the traffic lights. The
        // marker itself was applied, so an alignment failure is only logged.
        let aligned = zoom::current_percent(window.app_handle())
            .and_then(|percent| window_chrome_macos::update(&window, percent));
        if let Err(error) = aligned {
            eprintln!("Could not align native window controls: {error}");
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = edited;
    Ok(())
}

#[cfg(all(feature = "e2e", target_os = "macos"))]
#[tauri::command]
fn get_e2e_document_edited(window: tauri::WebviewWindow) -> Result<bool, String> {
    if window.label() != "main" {
        return Err("Only the editor window can show unsaved changes.".to_string());
    }
    native_document_edited(&window, None)
}

fn schedule_window_reveal_watchdog(window: tauri::WebviewWindow) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(2));
        if window.is_visible().is_ok_and(|visible| !visible) {
            let _ = window.show();
        }
    });
}

#[cfg(feature = "e2e")]
#[tauri::command]
fn force_activate_window(window: tauri::WebviewWindow) -> Result<(), String> {
    window
        .show()
        .map_err(|error| format!("Could not show the window: {error}"))?;
    window
        .unminimize()
        .map_err(|error| format!("Could not restore the window: {error}"))?;
    // macOS may deny the launch-time activation of a programmatically spawned
    // binary, which leaves :focus-within styling dormant in the test suite.
    // set_focus performs makeKeyAndOrderFront plus activateIgnoringOtherApps,
    // the same activation path tao uses at launch.
    window
        .set_focus()
        .map_err(|error| format!("Could not focus the window: {error}"))?;
    // Synthetic WebDriver clicks do not make WKWebView the native keyboard
    // responder. Window activation alone cannot establish text-input focus.
    window
        .as_ref()
        .set_focus()
        .map_err(|error| error.to_string())?;
    Ok(())
}

#[cfg(feature = "e2e")]
#[tauri::command]
fn set_e2e_save_delay(milliseconds: u64) -> Result<(), String> {
    if milliseconds > 2_000 {
        return Err("The end-to-end save delay is too long".to_string());
    }
    E2E_SAVE_DELAY_MS.store(milliseconds, Ordering::Release);
    Ok(())
}

#[cfg(feature = "e2e")]
#[tauri::command]
fn set_e2e_commit_failure() {
    E2E_COMMIT_FAILURE.store(1, Ordering::Release);
}

#[cfg(all(feature = "e2e", target_os = "macos"))]
#[tauri::command]
async fn set_e2e_file_clipboard(paths: Vec<String>, app: tauri::AppHandle) -> Result<(), String> {
    if paths.is_empty() || paths.len() > 2 {
        return Err("The clipboard fixture needs one or two files".to_string());
    }
    validate_request_strings(paths.iter().map(String::as_str))?;
    tauri::async_runtime::spawn_blocking(move || {
        // A competing TIFF icon must never win over Finder's actual file URL.
        app.clipboard()
            .write_image(&tauri::image::Image::new_owned(vec![0, 255, 0, 255], 1, 1))
            .map_err(|error| error.to_string())?;
        clipboard_artwork_macos::set_file_clipboard(&paths)
    })
    .await
    .map_err(|error| error.to_string())?
}

fn portable_text_key(value: &str) -> String {
    // Compatibility normalization catches canonically equivalent spellings and
    // width variants. Full Unicode case folding then catches multi-character
    // mappings such as "ß" and "SS". Normalize once more because folding can
    // introduce a decomposed sequence.
    value.chars().nfkc().case_fold().nfkc().collect::<String>()
}

fn describe_filename_problem(filename: &str) -> Option<String> {
    let supported_extension = Path::new(filename)
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            extension.eq_ignore_ascii_case("mp3")
                || extension.eq_ignore_ascii_case("m4a")
                || extension.eq_ignore_ascii_case("flac")
        });
    let stem = Path::new(filename)
        .file_stem()
        .and_then(|stem| stem.to_str());
    let trimmed = filename.trim_end_matches([' ', '.']);
    let portable_stem = portable_text_key(filename)
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    let reserved = [
        "CON", "PRN", "AUX", "NUL", "CLOCK$", "CONIN$", "CONOUT$", "COM1", "COM2", "COM3", "COM4",
        "COM5", "COM6", "COM7", "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6",
        "LPT7", "LPT8", "LPT9",
    ];
    if filename.trim().is_empty() {
        return Some("The filename is empty.".to_string());
    }
    if filename != trimmed {
        return Some("The filename ends with a space or dot.".to_string());
    }
    if filename != filename.trim() {
        return Some("The filename starts or ends with whitespace.".to_string());
    }
    if filename.len() > 255 || filename.encode_utf16().count() > 255 {
        return Some(
            "The filename is too long. Use a shorter name.\nLimit: 255 bytes.".to_string(),
        );
    }
    if filename.chars().any(|character| character.is_control()) {
        return Some("The filename contains a control character.".to_string());
    }
    if let Some(invalid) = filename
        .chars()
        .find(|character| ['/', '\\', '<', '>', ':', '"', '|', '?', '*'].contains(character))
    {
        return Some(format!(
            "The filename contains a forbidden character: '{invalid}'."
        ));
    }
    if !supported_extension {
        return Some("The filename must end in .mp3, .m4a, or .flac.".to_string());
    }
    if !stem.is_some_and(|stem| !stem.is_empty() && stem == stem.trim_end_matches('.').trim()) {
        return Some(
            "The filename needs a name before the extension and cannot end that name with a dot."
                .to_string(),
        );
    }
    if reserved.contains(&portable_stem.as_str()) {
        return Some("The filename uses a reserved Windows name such as CON or COM1.".to_string());
    }
    None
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
        .is_some_and(|(original_extension, new_extension)| {
            original_extension.eq_ignore_ascii_case(new_extension)
        })
}

fn portable_path_key(path: &Path) -> String {
    portable_text_key(&path.to_string_lossy())
}

pub(crate) fn inspect_destination(path: &Path) -> Result<bool, String> {
    // Follow neither dangling links nor inaccessible entries to a false "free" result.
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.to_string()),
    }
}

// Each destination is inspected once. Removing a source propagates only to
// renames that depend on that source vacating its path; cycles remain legal.
pub(crate) fn filename_conflict_reasons(
    renames: &[(usize, &Path, &Path, &str)],
    mut inspect: impl FnMut(&Path) -> Result<bool, String>,
) -> HashMap<usize, String> {
    let keys: Vec<_> = renames
        .iter()
        .map(|r| (portable_path_key(r.1), portable_path_key(r.2)))
        .collect();
    let mut sources: HashMap<&str, usize> = HashMap::new();
    let mut dependents: HashMap<&str, Vec<usize>> = HashMap::new();
    for (index, (source, target)) in keys.iter().enumerate() {
        *sources.entry(source).or_default() += 1;
        dependents.entry(target).or_default().push(index);
    }
    let inspections: Vec<_> = renames
        .iter()
        .zip(&keys)
        .map(|(r, (source, target))| {
            if source == target {
                Ok(false)
            } else {
                inspect(r.2).map_err(bounded_recovery_message)
            }
        })
        .collect();
    let occupied = |index: usize| !matches!(inspections[index], Ok(false));
    let occupied_reason = |index: usize| {
        bounded_recovery_message(match &inspections[index] {
            Err(error) => format!(
                "Could not inspect the destination for '{}': {error}",
                renames[index].3
            ),
            Ok(_) => format!(
                "A file named '{}' already exists in this folder",
                renames[index].3
            ),
        })
    };
    let mut reasons = HashMap::new();
    let mut queue = std::collections::VecDeque::new();
    for (index, (_, target)) in keys.iter().enumerate() {
        let reason = if dependents[target.as_str()].len() > 1 {
            Some("Another selected file generates the same filename".to_string())
        } else if occupied(index) && !sources.contains_key(target.as_str()) {
            Some(occupied_reason(index))
        } else {
            None
        };
        if let Some(reason) = reason {
            reasons.insert(renames[index].0, reason);
            queue.push_back(index);
        }
    }
    while let Some(index) = queue.pop_front() {
        let source = keys[index].0.as_str();
        let remaining = sources.get_mut(source).expect("known source");
        *remaining -= 1;
        if *remaining != 0 {
            continue;
        }
        for &dependent in dependents.get(source).into_iter().flatten() {
            if occupied(dependent) && !reasons.contains_key(&renames[dependent].0) {
                reasons.insert(renames[dependent].0, occupied_reason(dependent));
                queue.push_back(dependent);
            }
        }
    }
    reasons
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SaveSourceFingerprint {
    length: u64,
    modified: SystemTime,
    #[cfg(unix)]
    identity: (u64, u64),
}
impl SaveSourceFingerprint {
    fn revision(&self) -> String {
        // An opaque token avoids losing u64 inode/timestamp precision in JavaScript.
        format!("{:x}", Sha256::digest(format!("{self:?}").as_bytes()))
    }

    fn read(path: &Path) -> Result<Self, String> {
        let metadata = fs::metadata(path)
            .map_err(|error| format!("Could not inspect the source file: {error}"))?;
        if !metadata.is_file() {
            return Err("The source is not a regular file.".to_string());
        }
        Ok(Self {
            length: metadata.len(),
            modified: metadata.modified().map_err(|error| {
                format!("Could not read the source file modification time: {error}")
            })?,
            #[cfg(unix)]
            identity: {
                use std::os::unix::fs::MetadataExt;
                (metadata.dev(), metadata.ino())
            },
        })
    }
    fn verify(&self, path: &Path) -> Result<(), String> {
        if Self::read(path)? != *self {
            return Err(
                "The source file changed during this operation. Try again to check its current state."
                    .to_string(),
            );
        }
        Ok(())
    }
}

struct PreparedSave {
    has_artwork: bool,
    fingerprint: SaveSourceFingerprint,
    replacement_revision: String,
    index: usize,
    original: PathBuf,
    target: PathBuf,
    staged: PathBuf,
    backup: PathBuf,
}

const SAVE_TRANSACTION_DIR: &str = "save-transactions";
const SAVE_PREPARATION_DIR: &str = "save-preparations";
fn deserialize_recovery_entries<'de, D, T>(deserializer: D) -> Result<Vec<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    struct BoundedEntries<T>(std::marker::PhantomData<T>);
    impl<'de, T: Deserialize<'de>> serde::de::Visitor<'de> for BoundedEntries<T> {
        type Value = Vec<T>;
        fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
            write!(formatter, "at most {MAX_IMPORTED_TRACKS} recovery entries")
        }
        fn visit_seq<A: serde::de::SeqAccess<'de>>(
            self,
            mut sequence: A,
        ) -> Result<Vec<T>, A::Error> {
            let mut entries = Vec::new();
            while entries.len() < MAX_IMPORTED_TRACKS {
                match sequence.next_element()? {
                    Some(entry) => entries.push(entry),
                    None => return Ok(entries),
                }
            }
            if sequence.next_element::<serde::de::IgnoredAny>()?.is_some() {
                return Err(serde::de::Error::custom(
                    "The recovery record contains more than 50,000 files.",
                ));
            }
            Ok(entries)
        }
    }
    deserializer.deserialize_seq(BoundedEntries(std::marker::PhantomData))
}

fn push_recovery_record_path(paths: &mut Vec<PathBuf>, path: PathBuf) -> Result<(), String> {
    if paths.len() >= MAX_IMPORTED_TRACKS {
        return Err("More than 50,000 recovery records need to be checked.".to_string());
    }
    paths.push(path);
    Ok(())
}

const MAX_RECOVERY_RECORD_BYTES: usize = 64 * 1024 * 1024;
const MAX_NATIVE_REQUEST_BYTES: usize = 64 * 1024 * 1024;
const MAX_TRACK_FIELD_CODE_UNITS: usize = 65_536;

fn validate_track_text<'a>(values: impl IntoIterator<Item = &'a str>) -> Result<(), String> {
    for value in values {
        if value
            .encode_utf16()
            .take(MAX_TRACK_FIELD_CODE_UNITS + 1)
            .count()
            > MAX_TRACK_FIELD_CODE_UNITS
        {
            return Err("A tag field is too long.\nLimit: 65,536 UTF-16 code units.".to_string());
        }
    }
    Ok(())
}

fn validate_request_strings<'a>(values: impl IntoIterator<Item = &'a str>) -> Result<(), String> {
    let mut bytes = 0usize;
    for value in values {
        bytes = bytes.saturating_add(value.len());
        if bytes > MAX_NATIVE_REQUEST_BYTES {
            return Err(
                "The selected paths and text exceed the 64 MiB limit for one operation."
                    .to_string(),
            );
        }
    }
    Ok(())
}

fn read_recovery_record(path: &Path) -> std::io::Result<Vec<u8>> {
    let file = fs::File::open(path)?;
    let mut bytes = Vec::new();
    std::io::Read::take(file, MAX_RECOVERY_RECORD_BYTES as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > MAX_RECOVERY_RECORD_BYTES {
        return Err(std::io::Error::new(
            ErrorKind::InvalidData,
            "The recovery record is larger than 64 MiB.",
        ));
    }
    Ok(bytes)
}

fn record_recovery_error(errors: &mut Vec<String>, error: String) {
    if errors.len() < MAX_STARTUP_RECOVERY_ISSUES {
        errors.push(bounded_recovery_message(error));
    }
}

const MAX_STARTUP_RECOVERY_ISSUES: usize = 8;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SaveJournalEntry {
    original: PathBuf,
    target: PathBuf,
    staged: PathBuf,
    backup: PathBuf,
}

#[derive(Debug, Serialize, Deserialize)]
struct SaveJournal {
    #[serde(deserialize_with = "deserialize_recovery_entries")]
    entries: Vec<SaveJournalEntry>,
}

#[derive(Debug, Serialize, Deserialize)]
struct SavePreparationManifest {
    #[serde(deserialize_with = "deserialize_recovery_entries")]
    staged: Vec<PathBuf>,
}

fn create_save_preparation_manifest(
    app_data_dir: &Path,
    staged: Vec<PathBuf>,
) -> Result<PathBuf, String> {
    let directory = app_data_dir.join(SAVE_PREPARATION_DIR);
    fs::create_dir_all(&directory)
        .map_err(|error| format!("Could not create the save recovery folder: {error}"))?;
    sync_directory(app_data_dir)?;
    let path = transaction_path(&directory, ".preparation")?;
    let contents = serialize_recovery_record(&SavePreparationManifest { staged })
        .map_err(|error| format!("Could not encode the save preparation record: {error}"))?;
    create_durable_file(&path, &contents)?;
    Ok(path)
}

fn finish_save_preparation_manifest(path: &Path) -> Result<(), String> {
    remove_file_if_exists(path)?;
    if let Some(parent) = path.parent() {
        sync_directory(parent)?;
    }
    Ok(())
}

fn cleanup_save_preparation(path: &Path, transferred: &[PreparedSave]) -> Result<(), String> {
    let contents = read_recovery_record(path)
        .map_err(|error| format!("Could not read the save preparation record: {error}"))?;
    let manifest: SavePreparationManifest = serde_json::from_slice(&contents).map_err(|error| {
        format!("Could not read the contents of the save preparation record: {error}")
    })?;
    let transferred: HashSet<_> = transferred.iter().map(|save| &save.staged).collect();
    for staged in manifest.staged {
        if transferred.contains(&staged) {
            continue;
        }
        remove_file_if_exists(&staged)?;
        sync_directory(
            staged
                .parent()
                .ok_or("A temporary save file has no parent folder.")?,
        )?;
    }
    finish_save_preparation_manifest(path)
}

struct SavePreparationGuard(Option<PathBuf>);

impl SavePreparationGuard {
    fn finish(&mut self, transferred: &[PreparedSave]) -> Result<(), String> {
        if let Some(path) = self.0.as_ref() {
            cleanup_save_preparation(path, transferred)?;
            self.0 = None;
            Ok(())
        } else {
            Ok(())
        }
    }
}

impl Drop for SavePreparationGuard {
    fn drop(&mut self) {
        if std::thread::panicking() {
            return;
        }
        if let Some(path) = self.0.take() {
            let _ = cleanup_save_preparation(&path, &[]);
        }
    }
}

fn recover_save_preparations(app_data_dir: &Path) -> Result<(), String> {
    let directory = app_data_dir.join(SAVE_PREPARATION_DIR);
    let entries = match fs::read_dir(&directory) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
        Err(error) => {
            return Err(format!(
                "Could not inspect save preparation records: {error}"
            ))
        }
    };
    let mut paths = Vec::new();
    let mut errors = Vec::new();
    for entry in entries {
        match entry {
            Ok(entry)
                if entry
                    .path()
                    .extension()
                    .is_some_and(|extension| extension == "preparation") =>
            {
                push_recovery_record_path(&mut paths, entry.path())?;
            }
            Ok(_) => {}
            Err(error) => record_recovery_error(
                &mut errors,
                format!("Could not inspect a save preparation record: {error}"),
            ),
        }
    }
    paths.sort();
    for path in paths {
        let result = read_recovery_record(&path)
            .map_err(|error| {
                format!(
                    "Could not read save preparation record '{}': {error}",
                    path.display()
                )
            })
            .and_then(|contents| {
                serde_json::from_slice::<SavePreparationManifest>(&contents).map_err(|error| {
                    format!(
                        "Could not read the contents of save preparation record '{}': {error}",
                        path.display()
                    )
                })
            })
            .and_then(|manifest| {
                if manifest.staged.len() > MAX_IMPORTED_TRACKS {
                    return Err("Too many preparation entries".to_string());
                }
                for staged in manifest.staged {
                    let valid_name = staged
                        .file_name()
                        .and_then(|name| name.to_str())
                        .is_some_and(|name| {
                            name.starts_with(".vauta-") && name.ends_with(".staged")
                        });
                    if !staged.is_absolute() || !valid_name {
                        return Err(format!(
                            "Save preparation record '{}' contains an invalid temporary file path.",
                            path.display()
                        ));
                    }
                    remove_file_if_exists(&staged)?;
                    if let Some(parent) = staged.parent() {
                        sync_directory(parent)?;
                    }
                }
                finish_save_preparation_manifest(&path)
            });
        if let Err(error) = result {
            record_recovery_error(&mut errors, error);
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("; "))
    }
}

impl SaveJournal {
    fn from_prepared(prepared: &[PreparedSave]) -> Self {
        Self {
            entries: prepared
                .iter()
                .map(|save| SaveJournalEntry {
                    original: save.original.clone(),
                    target: save.target.clone(),
                    staged: save.staged.clone(),
                    backup: save.backup.clone(),
                })
                .collect(),
        }
    }
}

fn transaction_marker_path(journal_path: &Path, extension: &str) -> PathBuf {
    journal_path.with_extension(extension)
}

fn transaction_directories(journal: &SaveJournal) -> Vec<PathBuf> {
    let mut directories = journal
        .entries
        .iter()
        .filter_map(|entry| entry.original.parent().map(Path::to_path_buf))
        .collect::<Vec<_>>();
    directories.sort();
    directories.dedup();
    directories
}

fn sync_transaction_directories(journal: &SaveJournal) -> Result<(), String> {
    let mut errors = Vec::new();
    for directory in transaction_directories(journal) {
        if let Err(error) = sync_directory(&directory) {
            record_recovery_error(&mut errors, error);
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("; "))
    }
}

fn serialize_recovery_record(value: &impl Serialize) -> Result<Vec<u8>, String> {
    struct Bounded(Vec<u8>);
    impl Write for Bounded {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            if bytes.len() > MAX_RECOVERY_RECORD_BYTES.saturating_sub(self.0.len()) {
                return Err(std::io::Error::other(
                    "The recovery record is larger than 64 MiB.",
                ));
            }
            self.0.extend_from_slice(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut writer = Bounded(Vec::new());
    serde_json::to_writer(&mut writer, value).map_err(|error| error.to_string())?;
    Ok(writer.0)
}

// Keep unwinding inside the serialization lock so cleanup/recovery runs before
// another mutation can be admitted, and the unit mutex is never poisoned.
fn contain_mutation_panic<T>(operation: impl FnOnce() -> T) -> Result<T, String> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(operation)).map_err(|_| {
        "A file operation stopped unexpectedly. Vauta checked whether recovery is needed."
            .to_string()
    })
}

fn create_durable_file(path: &Path, contents: &[u8]) -> Result<(), String> {
    create_durable_file_with(
        path,
        contents,
        |file, bytes| file.write_all(bytes).and_then(|()| file.sync_all()),
        sync_directory,
    )
}

fn create_durable_file_with(
    path: &Path,
    contents: &[u8],
    persist: impl FnOnce(&mut fs::File, &[u8]) -> std::io::Result<()>,
    sync_parent: impl Fn(&Path) -> Result<(), String>,
) -> Result<(), String> {
    if contents.len() > MAX_RECOVERY_RECORD_BYTES {
        return Err("The recovery record is larger than 64 MiB.".to_string());
    }
    let parent = path
        .parent()
        .ok_or("The recovery file has no parent folder.")?;
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|error| {
            format!(
                "Could not create recovery file '{}': {error}",
                path.display()
            )
        })?;
    if let Err(error) = persist(&mut file, contents) {
        drop(file);
        let cleanup = remove_file_if_exists(path).and_then(|()| sync_parent(parent));
        return Err(format!(
            "Could not write recovery file '{}': {error}",
            path.display()
        ) + &cleanup
            .err()
            .map(|error| format!("; temporary recovery-file cleanup also failed: {error}"))
            .unwrap_or_default());
    }
    sync_parent(parent)
}

fn create_save_journal(app_data_dir: &Path, journal: &SaveJournal) -> Result<PathBuf, String> {
    let directory = app_data_dir.join(SAVE_TRANSACTION_DIR);
    fs::create_dir_all(&directory)
        .map_err(|error| format!("Could not create the save recovery folder: {error}"))?;
    sync_directory(app_data_dir)?;
    let path = transaction_path(&directory, ".journal")?;
    let contents = serialize_recovery_record(journal)
        .map_err(|error| format!("Could not encode the save recovery record: {error}"))?;
    create_durable_file(&path, &contents)?;
    Ok(path)
}

fn create_transaction_marker(journal_path: &Path, extension: &str) -> Result<(), String> {
    create_durable_file(&transaction_marker_path(journal_path, extension), b"")?;
    #[cfg(feature = "e2e")]
    if extension == "commit"
        && E2E_COMMIT_FAILURE
            .compare_exchange(1, 2, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    {
        return Err("Injected commit directory flush failure".to_string());
    }
    Ok(())
}

fn finish_save_journal(journal_path: &Path) -> Result<(), String> {
    // The journal is the recovery authority. Delete it and sync that deletion
    // before removing phase markers, so a crash can only leave harmless orphans.
    remove_file_if_exists(journal_path)?;
    if let Some(parent) = journal_path.parent() {
        sync_directory(parent)?;
    }
    remove_file_if_exists(&transaction_marker_path(journal_path, "installing"))?;
    remove_file_if_exists(&transaction_marker_path(journal_path, "commit"))?;
    remove_file_if_exists(&transaction_marker_path(journal_path, "restoring"))?;
    if let Some(parent) = journal_path.parent() {
        sync_directory(parent)?;
    }
    Ok(())
}

fn revoke_transaction_commit(journal_path: &Path) -> Result<(), String> {
    #[cfg(feature = "e2e")]
    if E2E_COMMIT_FAILURE
        .compare_exchange(2, 0, Ordering::AcqRel, Ordering::Acquire)
        .is_ok()
    {
        return Err("Injected commit revocation failure".to_string());
    }
    // A failed directory flush may leave a visible commit marker. Make its
    // absence durable before rollback changes any installed file.
    remove_file_if_exists(&transaction_marker_path(journal_path, "commit"))?;
    sync_directory(
        journal_path
            .parent()
            .ok_or("The recovery record has no parent folder.")?,
    )
}

fn rollback_save_transaction(journal_path: &Path, journal: &SaveJournal) -> Result<(), String> {
    revoke_transaction_commit(journal_path)?;
    let installing = transaction_marker_path(journal_path, "installing").exists();
    let restoring = transaction_marker_path(journal_path, "restoring").exists();
    let mut errors = Vec::new();

    // Before the restoration phase, every installed source must still have its
    // backup. Legacy records with missing backups are ambiguous: the target may
    // already be the restored original. Validate the entire batch before deletion.
    if !restoring {
        for entry in &journal.entries {
            if !entry.backup.exists() && (installing || !entry.original.exists()) {
                return Err(format!("Cannot safely recover '{}': its backup is missing and restoration was not recorded", entry.original.display()));
            }
        }
        if installing {
            for entry in &journal.entries {
                if !entry.staged.exists() {
                    remove_file_if_exists(&entry.target)?;
                }
            }
        }
        sync_transaction_directories(journal)?;
        create_transaction_marker(journal_path, "restoring")?;
    }
    // Also re-sync an existing marker: its creation may previously have failed
    // at the directory flush, before any original was restored.
    if let Some(parent) = journal_path.parent() {
        sync_directory(parent)?;
    }

    for entry in journal.entries.iter().rev() {
        if !entry.backup.exists() {
            if !entry.original.exists() {
                record_recovery_error(
                    &mut errors,
                    format!(
                        "Original and backup are both missing: '{}'",
                        entry.original.display()
                    ),
                );
            }
            continue;
        }
        if entry.original.exists() {
            record_recovery_error(
                &mut errors,
                format!(
                    "Could not restore '{}' because that path already exists",
                    entry.original.display()
                ),
            );
            continue;
        }
        if let Err(error) = rename_without_replace(&entry.backup, &entry.original) {
            record_recovery_error(
                &mut errors,
                format!(
                    "Could not restore '{}' from '{}': {error}",
                    entry.original.display(),
                    entry.backup.display()
                ),
            );
        }
    }

    if let Err(error) = sync_transaction_directories(journal) {
        record_recovery_error(&mut errors, error);
    }
    if errors.is_empty() {
        for entry in &journal.entries {
            if let Err(error) = remove_file_if_exists(&entry.staged) {
                record_recovery_error(&mut errors, error);
            }
        }
    }
    if errors.is_empty() {
        sync_transaction_directories(journal)?;
        finish_save_journal(journal_path)?;
        Ok(())
    } else {
        Err(errors.join("; "))
    }
}

fn cleanup_committed_transaction(journal_path: &Path, journal: &SaveJournal) -> Result<(), String> {
    let missing_targets = journal
        .entries
        .iter()
        .filter(|entry| !entry.target.exists())
        .take(MAX_STARTUP_RECOVERY_ISSUES)
        .map(|entry| entry.target.display().to_string())
        .collect::<Vec<_>>();
    if !missing_targets.is_empty() {
        return Err(format!(
            "Saved replacement files are missing: {}",
            missing_targets.join(", ")
        ));
    }

    let mut errors = Vec::new();
    for entry in &journal.entries {
        if let Err(error) = remove_file_if_exists(&entry.backup) {
            record_recovery_error(&mut errors, error);
        }
        if let Err(error) = remove_file_if_exists(&entry.staged) {
            record_recovery_error(&mut errors, error);
        }
    }
    if let Err(error) = sync_transaction_directories(journal) {
        record_recovery_error(&mut errors, error);
    }
    if errors.is_empty() {
        finish_save_journal(journal_path)
    } else {
        Err(errors.join("; "))
    }
}

#[cfg(test)]
fn recover_save_transactions(app_data_dir: &Path) -> Result<(), String> {
    recover_save_transactions_with_decisions(app_data_dir, &mut HashSet::new())
}

fn recover_save_transactions_with_decisions(
    app_data_dir: &Path,
    pending: &mut HashSet<PathBuf>,
) -> Result<(), String> {
    let directory = app_data_dir.join(SAVE_TRANSACTION_DIR);
    let entries = match fs::read_dir(&directory) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(format!("Could not inspect save recovery records: {error}")),
    };
    let mut journal_paths = Vec::new();
    let mut errors = Vec::new();
    for entry in entries {
        match entry {
            Ok(entry) => {
                let path = entry.path();
                if path
                    .extension()
                    .is_some_and(|extension| extension == "journal")
                {
                    push_recovery_record_path(&mut journal_paths, path)?;
                }
            }
            Err(error) => record_recovery_error(
                &mut errors,
                format!("Could not inspect a save recovery record: {error}"),
            ),
        }
    }
    journal_paths.sort();

    for journal_path in journal_paths {
        let recovered = read_recovery_record(&journal_path)
            .map_err(|error| {
                format!(
                    "Could not read save recovery record '{}': {error}",
                    journal_path.display()
                )
            })
            .and_then(|contents| {
                serde_json::from_slice::<SaveJournal>(&contents).map_err(|error| {
                    format!(
                        "Could not read the contents of save recovery record '{}': {error}",
                        journal_path.display()
                    )
                })
            })
            .and_then(|journal| {
                if journal.entries.len() > MAX_IMPORTED_TRACKS {
                    return Err("Too many transaction entries".to_string());
                }
                if !pending.contains(&journal_path)
                    && transaction_marker_path(&journal_path, "commit").exists()
                {
                    cleanup_committed_transaction(&journal_path, &journal)
                } else {
                    rollback_save_transaction(&journal_path, &journal)
                }
            });
        match recovered {
            Ok(()) => {
                pending.remove(&journal_path);
            }
            Err(error) => record_recovery_error(&mut errors, error),
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("; "))
    }
}

fn bounded_recovery_message(message: String) -> String {
    if message.len() <= MAX_STARTUP_RECOVERY_MESSAGE_BYTES {
        return message;
    }
    let mut end = MAX_STARTUP_RECOVERY_MESSAGE_BYTES.saturating_sub("…".len());
    while !message.is_char_boundary(end) {
        end = end.saturating_sub(1);
    }
    format!("{}…", &message[..end])
}

fn recover_startup_transactions(app_data_dir: &Path) -> StartupRecoveryStatus {
    recover_startup_transactions_with_decisions(app_data_dir, &mut HashSet::new())
}

fn recover_startup_transactions_with_decisions(
    app_data_dir: &Path,
    pending: &mut HashSet<PathBuf>,
) -> StartupRecoveryStatus {
    let mut issues = Vec::new();
    if pending.iter().any(|path| !path.exists()) {
        issues.push(StartupRecoveryIssue { workflow: "save", message: "The recovery record for an unfinished file operation is missing. Vauta cannot determine the result.".to_string() });
    }
    let save_recovery = recover_save_transactions_with_decisions(app_data_dir, pending);
    if let Err(error) = &save_recovery {
        issues.push(StartupRecoveryIssue {
            workflow: "save",
            message: bounded_recovery_message(error.clone()),
        });
    } else if let Err(error) = recover_save_preparations(app_data_dir) {
        issues.push(StartupRecoveryIssue {
            workflow: "savePreparation",
            message: bounded_recovery_message(error),
        });
    }
    if let Err(error) = filename_formatter::recover_filename_rename_transactions_with_decisions(
        app_data_dir,
        pending,
    ) {
        issues.push(StartupRecoveryIssue {
            workflow: "filenameRename",
            message: bounded_recovery_message(error),
        });
    }
    let omitted_issue_count = issues.len().saturating_sub(MAX_STARTUP_RECOVERY_ISSUES);
    issues.truncate(MAX_STARTUP_RECOVERY_ISSUES);
    StartupRecoveryStatus {
        blocked: !issues.is_empty() || omitted_issue_count > 0,
        issues,
        omitted_issue_count,
        recovery_directory: app_data_dir.to_string_lossy().to_string(),
    }
}

fn transaction_data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    #[cfg(feature = "e2e")]
    if let Some(path) = std::env::var_os("VAUTA_E2E_APP_DATA_DIR") {
        return Ok(PathBuf::from(path));
    }
    app.path()
        .app_data_dir()
        .map_err(|error| format!("Could not locate Vauta's data folder: {error}"))
}

#[tauri::command]
fn startup_recovery_status(
    recovery: tauri::State<'_, StartupRecoveryState>,
) -> Result<StartupRecoveryStatus, String> {
    recovery.status()
}

#[tauri::command]
async fn retry_startup_recovery(
    recovery: tauri::State<'_, StartupRecoveryState>,
    mutations: tauri::State<'_, FileMutationCoordinator>,
) -> Result<StartupRecoveryStatus, String> {
    let recovery = recovery.inner().clone();
    let mutations = mutations.inner.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = mutations
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let directory = recovery.directory()?;
        let mut pending = recovery.pending_rollbacks.lock().map_err(|_| {
            "Vauta cannot read the recovery decisions for this session.".to_string()
        })?;
        let status = recover_startup_transactions_with_decisions(&directory, &mut pending);
        recovery.replace_status(status.clone())?;
        Ok(status)
    })
    .await
    .map_err(|error| format!("Recovery stopped unexpectedly: {error}"))?
}

fn open_directory_in_file_manager(path: &Path) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let mut command = Command::new("open");
    #[cfg(target_os = "windows")]
    let mut command = Command::new("explorer");
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut command = Command::new("xdg-open");
    command
        .arg(path)
        .spawn()
        .map(|_| ())
        .map_err(|error| format!("Could not show the recovery folder: {error}"))
}

#[tauri::command]
fn show_startup_recovery_files(
    recovery: tauri::State<'_, StartupRecoveryState>,
) -> Result<(), String> {
    let directory = recovery.directory()?;
    fs::create_dir_all(&directory)
        .map_err(|error| format!("Could not create the recovery folder: {error}"))?;
    open_directory_in_file_manager(&directory)
}

fn abort_save_transaction(journal_path: &Path, journal: &SaveJournal, error: String) -> String {
    match rollback_save_transaction(journal_path, journal) {
        Ok(()) => error,
        Err(rollback_error) => format!(
            "{error}. Some files could not be restored: {rollback_error}. Retry recovery in Vauta. Recovery will also be checked at the next launch."
        ),
    }
}

fn transaction_failure_result(
    tracks: &[TrackSaveInfo],
    prepared: &[PreparedSave],
    mut failed: Vec<SaveFailure>,
    root_index: Option<usize>,
    root_error: String,
) -> SaveResult {
    let root_index = root_index.or_else(|| prepared.first().map(|save| save.index));
    let root_error = bounded_recovery_message(root_error);
    failed.extend(prepared.iter().map(|save| {
        let error = if root_index.is_some_and(|index| index != save.index) {
            "Not saved because the batch failed. See the detailed failure.".to_string()
        } else {
            root_error.clone()
        };
        SaveFailure {
            kind: SaveFailureKind::Other,
            observed_source_revision: None,
            index: save.index,
            filename: tracks[save.index].filename.clone(),
            error,
        }
    }));
    SaveResult {
        successful: Vec::new(),
        failed,
    }
}

fn committed_save_result(prepared: &[PreparedSave], failed: Vec<SaveFailure>) -> SaveResult {
    SaveResult {
        successful: prepared
            .iter()
            .map(|save| SaveSuccess {
                index: save.index,
                path: save.target.to_string_lossy().to_string(),
                source_revision: save.replacement_revision.clone(),
                has_artwork: save.has_artwork,
            })
            .collect(),
        failed,
    }
}

fn is_regular_file(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|metadata| metadata.file_type().is_file())
        .unwrap_or(false)
}

fn requested_track_number(value: &str) -> Result<Option<u32>, String> {
    let value = value.trim();
    if value.is_empty() {
        return Ok(None);
    }
    if !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(
            "Track # must be blank or a positive whole number. Entering 0 clears it.".to_string(),
        );
    }
    let number = value
        .parse::<u32>()
        .map_err(|_| "Track # must be 4,294,967,295 or less.".to_string())?;
    if number == 0 {
        return Ok(None);
    }
    Ok(Some(number))
}

fn is_rename_only_save(
    metadata: &AudioMetadata,
    track: &TrackSaveInfo,
    track_number: Option<u32>,
) -> bool {
    if track.cover_changed {
        return false;
    }
    metadata.title() == track.title
        && metadata.artist() == track.artist
        && metadata.album_artist() == track.album_artist
        && metadata.album() == track.album
        && metadata.genre() == track.genre
        && metadata.track_number() == track_number
}

fn sync_staged_file(path: &Path) -> std::io::Result<()> {
    let mut options = OpenOptions::new();
    options.read(true);
    // Windows FlushFileBuffers requires a writable handle. Unix can flush a
    // read-only handle, which preserves rename-only support for read-only files.
    #[cfg(target_os = "windows")]
    options.write(true);
    options.open(path)?.sync_all()
}

fn stage_rename_only_with<F>(original: &Path, staged: &Path, hard_link: F) -> Result<(), String>
where
    F: FnOnce(&Path, &Path) -> std::io::Result<()>,
{
    if is_regular_file(original) && hard_link(original, staged).is_ok() {
        return sync_staged_file(staged)
            .map_err(|error| format!("Could not write the temporary file to disk: {error}"));
    }

    fs::copy(original, staged)
        .map_err(|error| format!("Could not prepare a temporary copy of the file: {error}"))?;
    sync_staged_file(staged)
        .map_err(|error| format!("Could not write the temporary file to disk: {error}"))
}

fn valid_source_revision(revision: &str) -> bool {
    revision.len() == 64
        && revision
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

#[derive(Debug)]
enum SavePreparationError {
    SourceChanged(String),
    Other(String),
}
impl std::fmt::Display for SavePreparationError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::SourceChanged(_) => formatter.write_str("The file changed outside Vauta. Remove and reopen it to use its disk values, or choose Save Vauta values."),
            Self::Other(error) => formatter.write_str(error),
        }
    }
}
impl From<String> for SavePreparationError {
    fn from(error: String) -> Self {
        Self::Other(error)
    }
}
impl From<&str> for SavePreparationError {
    fn from(error: &str) -> Self {
        Self::Other(error.to_string())
    }
}
impl SavePreparationError {
    fn failure(self, index: usize, filename: String) -> SaveFailure {
        let error = self.to_string();
        let (kind, observed_source_revision) = match self {
            Self::SourceChanged(revision) => (SaveFailureKind::SourceChanged, Some(revision)),
            Self::Other(_) => (SaveFailureKind::Other, None),
        };
        SaveFailure {
            kind,
            observed_source_revision,
            index,
            filename,
            error,
        }
    }
}

fn prepare_save_at(
    index: usize,
    track: &TrackSaveInfo,
    staged: PathBuf,
    backup: PathBuf,
) -> Result<PreparedSave, SavePreparationError> {
    validate_track_text([
        track.title.as_str(),
        track.artist.as_str(),
        track.album_artist.as_str(),
        track.album.as_str(),
        track.genre.as_str(),
        track.track_number.as_str(),
    ])?;
    let original = PathBuf::from(&track.path);
    let parent = original
        .parent()
        .ok_or("The file path has no parent folder.")?
        .to_path_buf();
    if let Some(reason) = describe_filename_problem(&track.filename) {
        return Err(reason.into());
    }
    if !preserves_original_extension(&original, &track.filename) {
        return Err("Changing a file extension is not supported".into());
    }
    let track_number = requested_track_number(&track.track_number)?;
    let target = parent.join(&track.filename);

    // A tagless MP3 or FLAC can safely receive native metadata. Malformed metadata
    // remains an error so Vauta never discards data it could not read.
    let fingerprint = SaveSourceFingerprint::read(&original)?;
    let baseline = track
        .source_revision
        .as_deref()
        .filter(|revision| valid_source_revision(revision))
        .ok_or("Vauta could not verify the file when it was opened. Remove and reopen it before saving.")?;
    let expected = track
        .overwrite_source_revision
        .as_deref()
        .unwrap_or(baseline);
    if !valid_source_revision(expected) {
        return Err("The file version for Save Vauta values is invalid.".into());
    }
    let observed = fingerprint.revision();
    if expected != observed {
        return Err(SavePreparationError::SourceChanged(observed));
    }
    let mut metadata = AudioMetadata::read_from_path(&original)?;
    fingerprint.verify(&original)?;

    // A rename-only save changes no metadata. Prefer a sibling hard link for
    // regular files, but preserve the exact source bytes with a normal copy when
    // hard links are unavailable or the source is a symlink. Neither path may
    // rewrite or normalize the ID3 tag.
    if is_rename_only_save(&metadata, track, track_number) {
        if let Err(error) = stage_rename_only_with(&original, &staged, |source, destination| {
            fs::hard_link(source, destination)
        }) {
            let _ = fs::remove_file(&staged);
            return Err(error.into());
        }
        fingerprint.verify(&original)?;
        return Ok(PreparedSave {
            has_artwork: metadata.artwork().is_some(),
            replacement_revision: SaveSourceFingerprint::read(&staged)?.revision(),
            fingerprint,
            index,
            original,
            target,
            staged,
            backup,
        });
    }

    let cover = if track.cover_changed {
        track
            .cover_path
            .as_ref()
            .filter(|cover| !cover.trim().is_empty())
            .map(|cover| {
                let data = read_artwork_file(cover)?;
                Ok::<_, String>((cover.clone(), data))
            })
            .transpose()?
    } else {
        None
    };

    if metadata.title() != track.title {
        metadata.set_title(&track.title);
    }
    if metadata.artist() != track.artist {
        metadata.set_artist(&track.artist);
    }
    if metadata.album() != track.album {
        metadata.set_album(&track.album);
    }
    if metadata.album_artist() != track.album_artist {
        metadata.set_album_artist(&track.album_artist);
    }
    if metadata.genre() != track.genre {
        metadata.set_genre(&track.genre);
    }
    if metadata.track_number() != track_number {
        metadata.set_track_number(track_number)?;
    }
    if track.cover_changed {
        // Vauta owns one cover-art slot. Preserve artwork unless the user changes it,
        // then replace all picture frames with the requested single front cover.
        let artwork = cover.map(|(cover_path, data)| (cover_mime_type(&cover_path), data));
        metadata.replace_artwork(artwork)?;
    }

    if let Err(error) = metadata.write_to_staged(&original, &staged) {
        let _ = fs::remove_file(&staged);
        return Err(error.into());
    }
    if let Err(error) = sync_staged_file(&staged) {
        let _ = fs::remove_file(&staged);
        return Err(format!("Could not write the prepared metadata to disk: {error}").into());
    }
    fingerprint.verify(&original)?;
    Ok(PreparedSave {
        has_artwork: metadata.artwork().is_some(),
        replacement_revision: SaveSourceFingerprint::read(&staged)?.revision(),
        fingerprint,
        index,
        original,
        target,
        staged,
        backup,
    })
}

#[cfg(test)]
fn prepare_save(index: usize, track: &TrackSaveInfo) -> Result<PreparedSave, String> {
    let original = Path::new(&track.path);
    let parent = original
        .parent()
        .ok_or("The file path has no parent folder.")?;
    prepare_save_at(
        index,
        track,
        transaction_path(parent, ".staged")?,
        transaction_path(parent, ".backup")?,
    )
    .map_err(|error| error.to_string())
}

fn save_tracks_blocking(
    tracks: Vec<TrackSaveInfo>,
    job_id: String,
    app: tauri::AppHandle,
) -> SaveResult {
    #[cfg(feature = "e2e")]
    {
        let delay = E2E_SAVE_DELAY_MS.swap(0, Ordering::AcqRel);
        if delay > 0 {
            std::thread::sleep(Duration::from_millis(delay));
        }
    }
    let mut failed = Vec::new();
    let mut prepared = Vec::new();
    let app_data_dir = match transaction_data_dir(&app) {
        Ok(directory) => directory,
        Err(error) => {
            return SaveResult {
                successful: Vec::new(),
                failed: tracks
                    .iter()
                    .enumerate()
                    .map(|(index, track)| SaveFailure {
                        kind: SaveFailureKind::Other,
                        observed_source_revision: None,
                        index,
                        filename: track.filename.clone(),
                        error: format!("Could not prepare the save recovery record: {error}"),
                    })
                    .collect(),
            }
        }
    };
    let planned_paths = tracks
        .iter()
        .map(|track| {
            let parent = Path::new(&track.path)
                .parent()
                .ok_or("The file path has no parent folder.")?;
            Ok::<_, String>((
                transaction_path(parent, ".staged")?,
                transaction_path(parent, ".backup")?,
            ))
        })
        .collect::<Result<Vec<_>, _>>();
    let planned_paths = match planned_paths {
        Ok(paths) => paths,
        Err(error) => {
            return SaveResult {
                successful: Vec::new(),
                failed: tracks
                    .iter()
                    .enumerate()
                    .map(|(index, track)| SaveFailure {
                        kind: SaveFailureKind::Other,
                        observed_source_revision: None,
                        index,
                        filename: track.filename.clone(),
                        error: format!("Could not reserve temporary files for saving: {error}"),
                    })
                    .collect(),
            }
        }
    };
    let preparation_path = match create_save_preparation_manifest(
        &app_data_dir,
        planned_paths
            .iter()
            .map(|(staged, _)| staged.clone())
            .collect(),
    ) {
        Ok(path) => path,
        Err(error) => {
            return SaveResult {
                successful: Vec::new(),
                failed: tracks
                    .iter()
                    .enumerate()
                    .map(|(index, track)| SaveFailure {
                        kind: SaveFailureKind::Other,
                        observed_source_revision: None,
                        index,
                        filename: track.filename.clone(),
                        error: format!("Could not prepare the save recovery record: {error}"),
                    })
                    .collect(),
            }
        }
    };
    let mut preparation_guard = SavePreparationGuard(Some(preparation_path));

    // Stage each file before moving its original. A failure here affects only that
    // track; the remaining safely staged tracks can still be saved. Staging is
    // disk-bound and independent per track, so it runs on bounded worker threads;
    // results stay index-ordered so the conflict resolution below can rely on
    // deterministic ordering.
    let worker_count = std::thread::available_parallelism()
        .map(|parallelism| parallelism.get())
        .unwrap_or(1)
        .clamp(1, 8);
    let staged: Vec<Option<Result<PreparedSave, SaveFailure>>> = {
        let results = Mutex::new((0..tracks.len()).map(|_| None).collect::<Vec<_>>());
        let next = std::sync::atomic::AtomicUsize::new(0);
        std::thread::scope(|scope| {
            for _ in 0..worker_count {
                scope.spawn(|| loop {
                    let index = next.fetch_add(1, Ordering::Relaxed);
                    if index >= tracks.len() {
                        break;
                    }
                    let track = &tracks[index];
                    let (staged, backup) = &planned_paths[index];
                    let result = prepare_save_at(index, track, staged.clone(), backup.clone())
                        .map_err(|error| error.failure(index, track.filename.clone()));
                    results
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)[index] = Some(result);
                });
            }
        });
        results
            .into_inner()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    };
    for result in staged.into_iter().flatten() {
        match result {
            Ok(save) => prepared.push(save),
            Err(failure) => failed.push(failure),
        }
    }
    // Reject occupied destinations and propagate failed-source dependencies once.
    // Independent prepared tracks remain eligible; swaps and cycles stay legal.
    let changes: Vec<_> = prepared
        .iter()
        .map(|save| {
            (
                save.index,
                save.original.as_path(),
                save.target.as_path(),
                tracks[save.index].filename.as_str(),
            )
        })
        .collect();
    let conflicts = filename_conflict_reasons(&changes, inspect_destination);
    prepared.retain(|save| {
        if let Some(error) = conflicts.get(&save.index) {
            failed.push(SaveFailure {
                kind: SaveFailureKind::Other,
                observed_source_revision: None,
                index: save.index,
                filename: tracks[save.index].filename.clone(),
                error: error.clone(),
            });
            let _ = fs::remove_file(&save.staged);
            false
        } else {
            true
        }
    });

    if prepared.is_empty() {
        return SaveResult {
            successful: Vec::new(),
            failed,
        };
    }

    let install_total = prepared.len();
    let _ = app.emit(
        "track-save-progress",
        SaveProgress {
            job_id: job_id.clone(),
            completed: 0,
            total: install_total,
        },
    );
    let journal = SaveJournal::from_prepared(&prepared);
    let journal_path = match create_save_journal(&app_data_dir, &journal) {
        Ok(path) => path,
        Err(error) => {
            for save in &prepared {
                let _ = remove_file_if_exists(&save.staged);
            }
            return transaction_failure_result(
                &tracks,
                &prepared,
                failed,
                None,
                format!("Could not start the save recovery record: {error}"),
            );
        }
    };
    let runtime_rollback =
        RuntimeRollbackGuard::new(&app.state::<StartupRecoveryState>(), &journal_path);
    if let Err(error) = preparation_guard.finish(&prepared) {
        // The manifest removal itself may have succeeded before its flush
        // failed. Keep journal authority until its recorded staging is cleaned.
        let error = abort_save_transaction(
            &journal_path,
            &journal,
            format!("Could not finish preparing the save: {error}"),
        );
        return transaction_failure_result(&tracks, &prepared, failed, None, error);
    }

    // From this point the transaction can replace originals or install new
    // targets. Every exit path must stop serving cached tags for those paths so
    // a later preview or extraction can never read data older than this save.
    let _invalidate_cached_tags = {
        let mut paths = Vec::with_capacity(prepared.len() * 2);
        for save in &prepared {
            paths.push(save.original.clone());
            paths.push(save.target.clone());
        }
        ParsedTagCacheInvalidator(paths)
    };

    for save in &prepared {
        let move_result = save
            .fingerprint
            .verify(&save.original)
            .and_then(|()| {
                fs::rename(&save.original, &save.backup).map_err(|error| error.to_string())
            })
            .and_then(|()| save.fingerprint.verify(&save.backup));
        if let Err(error) = move_result {
            let root_error = abort_save_transaction(
                &journal_path,
                &journal,
                format!("Could not move the original file to its backup: {error}"),
            );
            return transaction_failure_result(
                &tracks,
                &prepared,
                failed,
                Some(save.index),
                root_error,
            );
        }
    }
    if let Err(error) = sync_transaction_directories(&journal) {
        let root_error = abort_save_transaction(
            &journal_path,
            &journal,
            format!("Could not confirm the backup files on disk: {error}"),
        );
        return transaction_failure_result(&tracks, &prepared, failed, None, root_error);
    }
    if let Err(error) = create_transaction_marker(&journal_path, "installing") {
        let root_error = abort_save_transaction(
            &journal_path,
            &journal,
            format!("Could not record that file replacement is starting: {error}"),
        );
        return transaction_failure_result(&tracks, &prepared, failed, None, root_error);
    }

    const INSTALL_EMIT_INTERVAL: Duration = Duration::from_millis(100);
    const INSTALL_EMIT_STRIDE: usize = 64;
    let mut last_install_emit = Instant::now();
    for (installed, save) in prepared.iter().enumerate() {
        if let Err(error) = rename_without_replace(&save.staged, &save.target) {
            let message = if error.kind() == ErrorKind::AlreadyExists {
                format!(
                    "A file named '{}' appeared before the save could finish",
                    tracks[save.index].filename
                )
            } else {
                format!("Could not install the prepared replacement file: {error}")
            };
            let root_error = abort_save_transaction(&journal_path, &journal, message);
            return transaction_failure_result(
                &tracks,
                &prepared,
                failed,
                Some(save.index),
                root_error,
            );
        }
        let is_final_install = installed + 1 == install_total;
        if is_final_install
            || installed % INSTALL_EMIT_STRIDE == 0
            || last_install_emit.elapsed() >= INSTALL_EMIT_INTERVAL
        {
            let _ = app.emit(
                "track-save-progress",
                SaveProgress {
                    job_id: job_id.clone(),
                    completed: installed + 1,
                    total: install_total,
                },
            );
            last_install_emit = Instant::now();
        }
    }
    if let Err(error) = sync_transaction_directories(&journal) {
        let root_error = abort_save_transaction(
            &journal_path,
            &journal,
            format!("Could not confirm the replacement files on disk: {error}"),
        );
        return transaction_failure_result(&tracks, &prepared, failed, None, root_error);
    }
    if let Err(error) = create_transaction_marker(&journal_path, "commit") {
        let root_error = abort_save_transaction(
            &journal_path,
            &journal,
            format!("Could not record that the save completed: {error}"),
        );
        return transaction_failure_result(&tracks, &prepared, failed, None, root_error);
    }

    runtime_rollback.committed();
    if let Err(error) = cleanup_committed_transaction(&journal_path, &journal) {
        // The commit marker makes this safe to retry on startup. The replacements
        // are already durable, so cleanup trouble must not report a false save failure.
        eprintln!("Could not finish save transaction cleanup: {error}");
    }
    committed_save_result(&prepared, failed)
}

fn has_unresolved_transactions(directory: &Path) -> bool {
    [
        "save-transactions",
        "filename-rename-transactions",
        "save-preparations",
    ]
    .iter()
    .any(|name| match fs::read_dir(directory.join(name)) {
        Ok(entries) => entries.into_iter().any(|entry| match entry {
            Ok(entry) => entry
                .path()
                .extension()
                .is_some_and(|extension| extension == "journal" || extension == "preparation"),
            Err(_) => true,
        }),
        Err(error) => error.kind() != ErrorKind::NotFound,
    })
}

fn block_on_unresolved_transactions(app: &tauri::AppHandle) {
    let recovery = app.state::<StartupRecoveryState>();
    let Ok(directory) = recovery.directory() else {
        return;
    };
    let unresolved = has_unresolved_transactions(&directory);
    if unresolved {
        let status = StartupRecoveryStatus {
            blocked: true,
            issues: vec![StartupRecoveryIssue { workflow: "save", message: "An interrupted file operation needs recovery. Your unsaved edits are retained in this window.".to_string() }],
            omitted_issue_count: 0,
            recovery_directory: directory.to_string_lossy().to_string(),
        };
        if recovery.replace_status(status.clone()).is_ok() {
            let _ = app.emit("recovery-required", status);
        }
    }
}

struct SaveAdmission {
    tracks: Vec<TrackSaveInfo>,
    indexes: Vec<usize>,
    failed: Vec<SaveFailure>,
}

fn admit_save_tracks(tracks: Vec<TrackSaveInfo>, registry: &SessionFileRegistry) -> SaveAdmission {
    let mut admission = SaveAdmission {
        tracks: Vec::new(),
        indexes: Vec::new(),
        failed: Vec::new(),
    };
    let mut candidates = Vec::new();
    let mut counts = HashMap::new();
    for (index, mut track) in tracks.into_iter().enumerate() {
        let result = (|| {
            track.path = registry
                .authorize(Path::new(&track.path))?
                .to_string_lossy()
                .to_string();
            if track.cover_changed {
                if let Some(cover) = track
                    .cover_path
                    .as_mut()
                    .filter(|cover| !cover.trim().is_empty())
                {
                    *cover = session_cover_source(&*cover)?.to_string_lossy().to_string();
                }
            }
            Ok::<_, String>(())
        })();
        match result {
            Ok(()) => {
                *counts.entry(track.path.clone()).or_insert(0_usize) += 1;
                candidates.push((index, track));
            }
            Err(error) => admission.failed.push(SaveFailure {
                kind: SaveFailureKind::Other,
                observed_source_revision: None,
                index,
                filename: track.filename,
                error,
            }),
        }
    }
    for (index, track) in candidates {
        if counts[&track.path] > 1 {
            admission.failed.push(SaveFailure {
                kind: SaveFailureKind::Other,
                observed_source_revision: None,
                index,
                filename: track.filename,
                error: "The same file was included more than once in this save.".to_string(),
            });
        } else {
            admission.indexes.push(index);
            admission.tracks.push(track);
        }
    }
    admission
}

#[tauri::command]
async fn save_tracks(
    tracks: Vec<TrackSaveInfo>,
    job_id: String,
    app: tauri::AppHandle,
    mutations: tauri::State<'_, FileMutationCoordinator>,
    registry: tauri::State<'_, SessionFileRegistry>,
    recovery: tauri::State<'_, StartupRecoveryState>,
) -> Result<SaveResult, String> {
    recovery.ensure_ready()?;
    if tracks.len() > MAX_IMPORTED_TRACKS {
        return Err("Save at most 50,000 tracks at once.".to_string());
    }
    validate_request_strings(
        tracks
            .iter()
            .flat_map(|track| {
                [
                    track.path.as_str(),
                    track.source_revision.as_deref().unwrap_or(""),
                    track.overwrite_source_revision.as_deref().unwrap_or(""),
                    track.filename.as_str(),
                    track.title.as_str(),
                    track.artist.as_str(),
                    track.album.as_str(),
                    track.album_artist.as_str(),
                    track.genre.as_str(),
                    track.track_number.as_str(),
                    track.cover_path.as_deref().unwrap_or(""),
                ]
            })
            .chain(std::iter::once(job_id.as_str())),
    )?;
    let recovery = recovery.inner().clone();
    let registry = registry.inner().clone();
    let mutation_coordinator = mutations.inner().clone();
    mutation_coordinator.begin(FileMutationKind::Save)?;
    let mutation_lock = mutation_coordinator.inner.clone();
    // The guard exists before the spawn so a task that never starts still
    // releases the claim when its closure is dropped.
    let lifecycle_guard =
        FileMutationGuard::new(mutation_coordinator, FileMutationKind::Save, app.clone());
    tauri::async_runtime::spawn_blocking(move || {
        let _lifecycle_guard = lifecycle_guard;
        let _guard = mutation_lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        block_on_unresolved_transactions(&app);
        recovery.ensure_ready()?;
        let operation = contain_mutation_panic(|| {
            let admission = admit_save_tracks(tracks, &registry);
            let original_paths = admission
                .tracks
                .iter()
                .map(|track| PathBuf::from(&track.path))
                .collect::<Vec<_>>();
            let mut result = if admission.tracks.is_empty() {
                SaveResult {
                    successful: Vec::new(),
                    failed: Vec::new(),
                }
            } else {
                save_tracks_blocking(admission.tracks, job_id, app.clone())
            };
            let mappings = result
                .successful
                .iter()
                .map(|success| {
                    (
                        original_paths[success.index].clone(),
                        PathBuf::from(&success.path),
                    )
                })
                .collect::<Vec<_>>();
            if let Err(error) = replace_registered_files_after_commit(&registry, &mappings) {
                eprintln!("Could not update session registry after save: {error}");
            }
            for success in &mut result.successful {
                success.index = admission.indexes[success.index];
            }
            for failure in &mut result.failed {
                failure.index = admission.indexes[failure.index];
            }
            result.failed.extend(admission.failed);
            result.failed.sort_by_key(|failure| failure.index);
            result
        });
        block_on_unresolved_transactions(&app);
        operation
    })
    .await
    .map_err(|error| format!("Saving stopped unexpectedly: {error}"))?
}

#[tauri::command]
async fn open_filename_formatter(
    app: tauri::AppHandle,
    recovery: tauri::State<'_, StartupRecoveryState>,
) -> Result<(), String> {
    recovery.ensure_ready()?;
    if let Some(window) = app.get_webview_window("filename-formatter") {
        window
            .show()
            .map_err(|error| format!("Could not show the window: {error}"))?;
        window
            .unminimize()
            .map_err(|error| format!("Could not restore the window: {error}"))?;
        window
            .set_focus()
            .map_err(|error| format!("Could not focus the window: {error}"))?;
        return Ok(());
    }

    let window = tauri::WebviewWindowBuilder::new(
        &app,
        "filename-formatter",
        tauri::WebviewUrl::App("formatter.html".into()),
    )
    .title("Automatic Filename Formatter")
    .inner_size(940.0, 680.0)
    .min_inner_size(800.0, 600.0)
    .center()
    .zoom_hotkeys_enabled(false)
    .visible(false);
    #[cfg(feature = "e2e")]
    let window = window.incognito(true);
    let window = window
        .build()
        .map_err(|error| format!("Could not open Automatic Filename Formatter: {error}"))?;
    if let Err(error) = zoom::apply_to_window(&window).await {
        let _ = window.destroy();
        return Err(error);
    }
    schedule_window_reveal_watchdog(window);
    Ok(())
}

#[tauri::command]
fn close_filename_formatter(
    app: tauri::AppHandle,
    mutations: tauri::State<'_, FileMutationCoordinator>,
    store: tauri::State<'_, FilenameRenamePlanStore>,
) -> Result<(), String> {
    if mutations.is_active(FileMutationKind::FilenameRename)? {
        return Err("Wait for renaming to finish before closing this window.".to_string());
    }
    if let Some(window) = app.get_webview_window("filename-formatter") {
        window
            .destroy()
            .map_err(|error| format!("Could not close Automatic Filename Formatter: {error}"))?;
    }
    store.invalidate()?;
    Ok(())
}

#[tauri::command]
fn quit_application(
    app: tauri::AppHandle,
    exit_approval: tauri::State<'_, ExitApproval>,
    mutations: tauri::State<'_, FileMutationCoordinator>,
) -> Result<(), String> {
    if mutations.request_exit()? {
        return Ok(());
    }
    exit_approval.approved.store(true, Ordering::Release);
    app.exit(0);
    Ok(())
}

pub fn run() {
    let context = tauri::generate_context!();
    #[cfg(feature = "e2e")]
    let context = {
        let mut context = context;
        // Recovery-directory isolation does not isolate WebKit localStorage.
        // Test windows use disposable browser storage, leaving real preferences
        // untouched and giving every journey a fresh preference state.
        for window in &mut context.config_mut().app.windows {
            window.incognito = true;
        }
        context
    };
    #[cfg(target_os = "macos")]
    let context = {
        let mut context = context;
        // Let WebKit deliver DOM drops with its own client coordinates and target.
        // Wry's native handler otherwise suppresses those browser events.
        if let Some(window) = context
            .config_mut()
            .app
            .windows
            .iter_mut()
            .find(|window| window.label == "main")
        {
            window.drag_drop_enabled = false;
            window.title_bar_style = tauri::TitleBarStyle::Overlay;
            window.hidden_title = true;
        }
        context
    };
    let builder = tauri::Builder::default();
    #[cfg(not(feature = "e2e"))]
    let builder = builder
        // This must be the first plugin. A rejected launch exits during plugin
        // setup, before normal app setup is allowed to clean temporary covers.
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            let launch = launch_open_paths(&args, Path::new(&cwd));
            forward_open_paths(app, launch.paths, launch.rejected);
            #[cfg(target_os = "macos")]
            let _ = app.show();
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }));
    #[cfg(feature = "e2e")]
    let builder = builder.plugin(tauri_plugin_wdio_webdriver::init());
    let result = builder
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(zoom::ZoomState::default())
        .manage(OpenPathState::default())
        .manage(ImportCoordinator::default())
        .manage(SessionFileRegistry::default())
        .manage(ExitApproval::default())
        .manage(FileMutationCoordinator::default())
        .manage(StartupRecoveryState::default())
        .manage(FilenameRenamePlanStore::default())
        .on_menu_event(|app, event| {
            zoom::handle_menu(app, event.id().as_ref());
            #[cfg(target_os = "macos")]
            if event.id() == "request-quit" {
                let _ = app.emit("exit-requested", ());
            }
        })
        .setup(|app| {
            cleanup_stale_cover_dirs();
            let app_data_dir = transaction_data_dir(app.handle()).map_err(std::io::Error::other)?;
            // Recovery comes first so no cosmetic setup failure can hide it.
            let recovery_status = recover_startup_transactions(&app_data_dir);
            app.state::<StartupRecoveryState>()
                .initialize(app_data_dir.clone(), recovery_status)
                .map_err(std::io::Error::other)?;
            if let Err(error) = zoom::initialize(app.handle(), &app_data_dir) {
                eprintln!("Could not restore saved zoom: {error}");
            }
            if let Err(error) = zoom::install_menu(app.handle()) {
                // Zoom menu failures must not withhold file opening or recovery.
                // get_zoom reports nativeShortcuts=false so macOS can use DOM keys.
                eprintln!("Could not install zoom menu: {error}");
            }
            let args = std::env::args_os().collect::<Vec<_>>();
            let cwd = std::env::current_dir().unwrap_or_default();
            let launch = launch_open_paths(&args, &cwd);
            forward_open_paths(app.handle(), launch.paths, launch.rejected);
            if let Some(window) = app.get_webview_window("main") {
                #[cfg(target_os = "macos")]
                {
                    // Without the native reader, drops onto the window fail;
                    // everything else keeps working.
                    if let Err(error) = file_drop_macos::install(&window) {
                        eprintln!("Could not install native file-drop support: {error}");
                    }
                    let aligned = zoom::current_percent(app.handle())
                        .and_then(|percent| window_chrome_macos::update(&window, percent));
                    if let Err(error) = aligned {
                        eprintln!("Could not align native window controls: {error}");
                    }
                    let editor = window.clone();
                    window.on_window_event(move |event| {
                        if matches!(
                            event,
                            tauri::WindowEvent::Resized(_)
                                | tauri::WindowEvent::ScaleFactorChanged { .. }
                        ) {
                            let result = zoom::current_percent(editor.app_handle())
                                .and_then(|percent| window_chrome_macos::update(&editor, percent));
                            if let Err(error) = result {
                                eprintln!("Could not align native window controls: {error}");
                            }
                        }
                    });
                }
                schedule_window_reveal_watchdog(window);
            }
            #[cfg(target_os = "macos")]
            {
                // Unlike the cosmetic steps above, this stays fatal. Without the
                // replacement, Cmd+Q would skip the unsaved-changes prompt.
                replace_quit_menu(app.handle())?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            load_tracks_incrementally,
            load_track_cover,
            load_track_cover_preview,
            select_directories,
            select_audio_files,
            select_music_paths,
            select_cover_art,
            extract_cover_art,
            copy_cover_art_to_clipboard,
            write_text_to_clipboard,
            read_text_from_clipboard,
            paste_cover_art_from_clipboard,
            take_pending_open_paths,
            startup_recovery_status,
            retry_startup_recovery,
            show_startup_recovery_files,
            reveal_window,
            zoom::get_zoom,
            zoom::set_zoom,
            zoom::step_zoom,
            #[cfg(feature = "e2e")]
            zoom::set_e2e_zoom_window_size,
            #[cfg(all(feature = "e2e", target_os = "macos"))]
            zoom::dispatch_e2e_zoom_key,
            #[cfg(all(feature = "e2e", target_os = "macos"))]
            zoom::get_e2e_zoom_menu,
            set_document_edited,
            save_temp_image_from_path,
            #[cfg(target_os = "macos")]
            file_drop_macos::read_macos_drop_paths,
            remove_temp_cover_images,
            save_tracks,
            open_filename_formatter,
            close_filename_formatter,
            collect_filename_sources,
            plan_filename_renames,
            apply_filename_rename_plan,
            request_editor_paths,
            provide_editor_paths,
            quit_application,
            #[cfg(feature = "e2e")]
            force_activate_window,
            #[cfg(all(feature = "e2e", target_os = "macos"))]
            get_e2e_document_edited,
            #[cfg(all(feature = "e2e", target_os = "macos"))]
            window_chrome_macos::get_e2e_window_controls,
            #[cfg(all(feature = "e2e", target_os = "macos"))]
            window_chrome_macos::set_e2e_fullscreen,
            #[cfg(feature = "e2e")]
            set_e2e_save_delay,
            #[cfg(feature = "e2e")]
            set_e2e_commit_failure,
            #[cfg(all(feature = "e2e", target_os = "macos"))]
            set_e2e_file_clipboard,
            #[cfg(all(feature = "e2e", target_os = "macos"))]
            file_drop_macos::set_e2e_artwork_zoom,
            #[cfg(all(feature = "e2e", target_os = "macos"))]
            file_drop_macos::set_e2e_artwork_drag_hint,
            #[cfg(all(feature = "e2e", target_os = "macos"))]
            file_drop_macos::set_e2e_drop_paths
        ])
        .build(context)
        .map(|app| {
            app.run(|app, event| {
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
                        .filter_map(|path| path.to_str().map(str::to_owned))
                        .collect();
                    forward_open_paths(app, paths, 0);
                }
            })
        });
    if let Some(path) = COVER_RUN_DIR.get() {
        let _ = fs::remove_dir_all(path);
    }
    result.expect("error while running Vauta");
}

#[cfg(test)]
mod tests {
    use super::audio_metadata::{is_supported_audio, AudioMetadata};
    use super::{
        artwork_cache_key, artwork_decode_limits, bounded_recovery_message, cached_artwork_preview,
        cleanup_committed_transaction, committed_save_result, content_addressed_preview_path,
        convert_clipboard_rgba_to_jpeg, convert_to_jpeg, cover_dir_is_stale, create_save_journal,
        create_save_preparation_manifest, create_thumbnail, create_transaction_marker,
        describe_filename_problem, drain_import_queue, export_cover_art_to_path, inspect_artwork,
        is_ignored_discovered_entry, is_jpeg, launch_open_paths, original_image_from_tag,
        parsed_tag_from_cache, parsed_tag_from_cache_with, portable_path_key, prepare_save,
        preserves_original_extension, read_artwork_file, read_parsed_tag, record_import_issue,
        recover_save_preparations, recover_save_transactions, recover_startup_transactions,
        remove_temp_cover_images, rename_without_replace, replace_registered_file_after_commit,
        reserve_import_candidate, retained_audio_metadata_bytes, retained_tag_bytes,
        stage_rename_only_with, sync_transaction_directories, temp_image_path, temp_jpeg_path,
        track_info, transaction_failure_result, transaction_path, unsupported_file_reason,
        validate_artwork_byte_length, validate_clipboard_text, validated_dropped_image_path,
        FileMutationCoordinator, FileMutationKind, ImportCoordinator, ImportRequest, OpenPathState,
        ParsedTagCache, PreparedSave, SaveFailure, SaveFailureKind, SaveJournal, SaveJournalEntry,
        SavePreparationGuard, SessionFileRegistry, StartupRecoveryState, ThumbnailCache,
        TrackSaveInfo, MAX_ARTWORK_BYTES, MAX_ARTWORK_DECODE_BYTES, MAX_ARTWORK_DIMENSION,
        MAX_ARTWORK_PIXELS, MAX_CLIPBOARD_TEXT_BYTES, MAX_IMPORTED_TRACKS,
        MAX_IMPORT_ISSUE_DETAILS, MAX_PARSED_TAG_CACHE_BYTES, MAX_PARSED_TAG_CACHE_ENTRIES,
        MAX_PENDING_IMPORT_REQUESTS, MAX_STARTUP_RECOVERY_MESSAGE_BYTES,
        MAX_THUMBNAIL_CACHE_ENTRIES, SAVE_PREPARATION_DIR, SAVE_TRANSACTION_DIR, TEMP_FILE_COUNTER,
        THUMBNAIL_DIMENSION,
    };
    use id3::{
        frame::{Chapter, Content, ExtendedText, Lyrics, Picture, PictureType, Private, Unknown},
        v1, v1v2, Encoder, Frame, Tag, TagLike, Version,
    };
    use image::{codecs::jpeg::JpegEncoder, DynamicImage, ImageReader};
    use metaflac::{
        block::PictureType as FlacPictureType, BlockType as FlacBlockType, Tag as FlacTag,
    };
    use mp4ameta::{
        Chapter as Mp4Chapter, Data as Mp4Data, FreeformIdent, Img as Mp4Image, Tag as Mp4Tag,
    };
    use std::{
        collections::HashSet,
        fs::{self, OpenOptions},
        io::{Cursor, Write},
        path::{Path, PathBuf},
        sync::{atomic::Ordering, Arc, Barrier, Mutex},
        time::{Duration, UNIX_EPOCH},
    };

    struct TestDirectory(PathBuf);

    impl TestDirectory {
        fn new() -> Self {
            let count = TEMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "vauta-save-transaction-test-{}-{count}",
                std::process::id()
            ));
            fs::create_dir_all(&path).expect("test directory should be created");
            Self(path)
        }
    }

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn write(path: &Path, contents: &str) {
        fs::write(path, contents).expect("test file should be written");
    }

    fn test_fingerprint(
        length: u64,
        modified: std::time::SystemTime,
    ) -> super::SaveSourceFingerprint {
        super::SaveSourceFingerprint {
            length,
            modified,
            #[cfg(unix)]
            identity: (0, 0),
        }
    }

    fn empty_cached_metadata() -> Arc<AudioMetadata> {
        Arc::new(AudioMetadata::Mp3(Some(Tag::new())))
    }

    #[test]
    fn open_paths_before_frontend_readiness_are_drained_exactly_once() {
        let state = OpenPathState::default();

        assert_eq!(state.accept(vec!["before.mp3".into()]), None);
        assert_eq!(
            state.mark_frontend_ready_and_take_pending(),
            vec!["before.mp3"]
        );
        assert!(state.mark_frontend_ready_and_take_pending().is_empty());
    }

    #[test]
    fn open_paths_after_frontend_readiness_are_forwarded_not_queued() {
        let state = OpenPathState::default();

        assert!(state.mark_frontend_ready_and_take_pending().is_empty());
        assert_eq!(
            state.accept(vec!["after.flac".into()]),
            Some(vec!["after.flac".into()])
        );
        assert!(state.mark_frontend_ready_and_take_pending().is_empty());
    }

    #[test]
    fn resource_open_paths_share_a_byte_budget_until_the_startup_drain() {
        let state = OpenPathState::default();
        let path = "p".repeat(super::MAX_OPEN_PATH_LENGTH);
        let count = super::MAX_OPEN_PATH_BYTES / path.len();
        assert_eq!(state.accept(vec![path.clone(); count]), None);
        assert_eq!(state.accept(vec!["overflow.mp3".into()]), None);
        assert_eq!(
            state.take_rejected_count(),
            0,
            "Keep rejection reporting until listeners are ready"
        );
        let admitted = state.mark_frontend_ready_and_take_pending();
        assert_eq!(admitted.len(), count);
        assert_eq!(
            admitted.iter().map(String::len).sum::<usize>(),
            super::MAX_OPEN_PATH_BYTES
        );
        assert_eq!(state.take_rejected_count(), 1);
        assert_eq!(state.take_rejected_count(), 0);
        assert_eq!(
            state.accept(vec!["later.mp3".into()]),
            Some(vec!["later.mp3".into()])
        );
    }

    #[test]
    fn resource_open_paths_limit_count_and_individual_paths() {
        let state = OpenPathState::default();
        state.accept(vec!["a".into(); MAX_IMPORTED_TRACKS]);
        state.accept(vec!["extra".into()]);
        assert_eq!(
            state.mark_frontend_ready_and_take_pending().len(),
            MAX_IMPORTED_TRACKS
        );
        assert_eq!(state.take_rejected_count(), 1);
        assert_eq!(
            state.accept(vec![
                "x".repeat(super::MAX_OPEN_PATH_LENGTH + 1),
                "valid.mp3".into()
            ]),
            Some(vec!["valid.mp3".into()])
        );
        assert_eq!(state.take_rejected_count(), 1);
        assert_eq!(
            state.accept(vec!["x".repeat(super::MAX_OPEN_PATH_LENGTH + 1)]),
            None
        );
        assert_eq!(
            state.take_rejected_count(),
            1,
            "Report rejection without an empty open event"
        );
    }

    #[test]
    fn resource_track_text_checks_utf16_and_rejects_save_before_staging() {
        let maximum = "😀".repeat(super::MAX_TRACK_FIELD_CODE_UNITS / 2);
        assert!(super::validate_track_text([maximum.as_str()]).is_ok());
        assert_eq!(
            super::validate_track_text([format!("{maximum}x").as_str()]).unwrap_err(),
            "A tag field is too long.\nLimit: 65,536 UTF-16 code units."
        );
        let root = TestDirectory::new();
        let path = root.0.join("track.mp3");
        write_tagged_mp3(&path, Vec::new());
        let original = fs::read(&path).unwrap();
        let mut track = track_to_save(&root.0, "track.mp3");
        track.title = "x".repeat(super::MAX_TRACK_FIELD_CODE_UNITS + 1);
        assert!(prepare_save(0, &track)
            .err()
            .expect("oversized field must fail")
            .contains("65,536"));
        assert_eq!(fs::read(&path).unwrap(), original);
        assert_eq!(fs::read_dir(&root.0).unwrap().count(), 1);
        let mut tag = Tag::read_from_path(&path).unwrap();
        tag.set_album_artist(&track.title);
        tag.write_to_path(&path, Version::Id3v24).unwrap();
        let imported = track_info(path);
        assert!(imported.tag_error.unwrap().contains("65,536"));
        assert!(imported.album_artist.is_empty());
        assert!(imported.source_revision.is_none());
    }

    fn decode_hex_fixture(contents: &str) -> Vec<u8> {
        let digits = contents
            .bytes()
            .filter(|byte| !byte.is_ascii_whitespace())
            .collect::<Vec<_>>();
        assert_eq!(digits.len() % 2, 0);
        digits
            .as_chunks::<2>()
            .0
            .iter()
            .map(|pair| {
                let digit = |byte: u8| match byte {
                    b'0'..=b'9' => byte - b'0',
                    b'a'..=b'f' => byte - b'a' + 10,
                    b'A'..=b'F' => byte - b'A' + 10,
                    _ => panic!("invalid fixture hex"),
                };
                digit(pair[0]) << 4 | digit(pair[1])
            })
            .collect()
    }

    fn write_m4a_fixture(path: &Path, alac: bool) -> Vec<Vec<u8>> {
        let fixture = if alac {
            include_str!("../test-fixtures/m4a/alac.m4a.hex")
        } else {
            include_str!("../test-fixtures/m4a/aac.m4a.hex")
        };
        fs::write(path, decode_hex_fixture(fixture)).unwrap();
        mdat_payloads(path)
    }

    fn write_flac_fixture(path: &Path) -> Vec<u8> {
        fs::write(
            path,
            decode_hex_fixture(include_str!("../test-fixtures/flac/tagged.flac.hex")),
        )
        .unwrap();
        flac_audio_payload(path)
    }

    fn flac_audio_payload(path: &Path) -> Vec<u8> {
        let bytes = fs::read(path).unwrap();
        assert_eq!(&bytes[..4], b"fLaC");
        let mut offset = 4usize;
        loop {
            assert!(offset + 4 <= bytes.len());
            let is_last = bytes[offset] & 0x80 != 0;
            let length =
                u32::from_be_bytes([0, bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]])
                    as usize;
            offset += 4 + length;
            assert!(offset <= bytes.len());
            if is_last {
                return bytes[offset..].to_vec();
            }
        }
    }

    fn mdat_payloads(path: &Path) -> Vec<Vec<u8>> {
        let bytes = fs::read(path).unwrap();
        let mut payloads = Vec::new();
        let mut offset = 0usize;
        while offset + 8 <= bytes.len() {
            let short_size = u32::from_be_bytes(bytes[offset..offset + 4].try_into().unwrap());
            let atom_type = &bytes[offset + 4..offset + 8];
            let (size, header) = if short_size == 1 {
                if offset + 16 > bytes.len() {
                    break;
                }
                (
                    u64::from_be_bytes(bytes[offset + 8..offset + 16].try_into().unwrap()) as usize,
                    16,
                )
            } else if short_size == 0 {
                (bytes.len() - offset, 8)
            } else {
                (short_size as usize, 8)
            };
            if size < header || offset + size > bytes.len() {
                break;
            }
            if atom_type == b"mdat" {
                payloads.push(bytes[offset + header..offset + size].to_vec());
            }
            offset += size;
        }
        assert!(!payloads.is_empty(), "fixture must contain an mdat atom");
        payloads
    }

    fn test_audio_payload() -> Vec<u8> {
        (0u8..16)
            .flat_map(|index| {
                [
                    0xff,
                    0xfb,
                    0x90,
                    0x64,
                    index,
                    index.wrapping_add(1),
                    index.wrapping_add(2),
                    index.wrapping_add(3),
                ]
            })
            .collect()
    }

    fn audio_payload(path: &Path) -> Vec<u8> {
        let contents = fs::read(path).expect("test MP3 should be readable");
        let without_v2 = if contents.len() >= 10 && &contents[..3] == b"ID3" {
            let tag_size = contents[6..10]
                .iter()
                .fold(0usize, |size, byte| (size << 7) | usize::from(byte & 0x7f));
            let footer_size = if contents[5] & 0x10 == 0x10 { 10 } else { 0 };
            &contents[10 + tag_size + footer_size..]
        } else {
            &contents[..]
        };
        if without_v2.len() >= 128
            && &without_v2[without_v2.len() - 128..without_v2.len() - 125] == b"TAG"
        {
            without_v2[..without_v2.len() - 128].to_vec()
        } else {
            without_v2.to_vec()
        }
    }

    fn id3v1_tag_bytes(
        title: &str,
        artist: &str,
        album: &str,
        year: &str,
        comment: &str,
        track: Option<u8>,
        genre_id: u8,
    ) -> [u8; 128] {
        let mut bytes = [0u8; 128];
        bytes[0..3].copy_from_slice(b"TAG");
        let write_str = |dest: &mut [u8], src: &str| {
            let len = src.len().min(dest.len());
            dest[..len].copy_from_slice(&src.as_bytes()[..len]);
        };
        write_str(&mut bytes[3..33], title);
        write_str(&mut bytes[33..63], artist);
        write_str(&mut bytes[63..93], album);
        write_str(&mut bytes[93..97], year);
        if let Some(track) = track {
            write_str(&mut bytes[97..125], comment);
            bytes[125] = 0;
            bytes[126] = track;
        } else {
            write_str(&mut bytes[97..127], comment);
        }
        bytes[127] = genre_id;
        bytes
    }

    fn write_tagged_mp3(path: &Path, pictures: Vec<Picture>) -> Vec<u8> {
        let audio = test_audio_payload();
        fs::write(path, &audio).expect("test audio should be written");
        let mut tag = Tag::new();
        tag.set_title("Original title");
        tag.set_artist("Original artist");
        tag.set_album("Original album");
        for picture in pictures {
            tag.add_frame(picture);
        }
        tag.write_to_path(path, Version::Id3v24)
            .expect("test ID3 tag should be written");
        assert_eq!(audio_payload(path), audio);
        audio
    }

    fn front_cover(data: Vec<u8>) -> Picture {
        Picture {
            mime_type: "image/jpeg".to_string(),
            picture_type: PictureType::CoverFront,
            description: "Front".to_string(),
            data,
        }
    }

    fn jpeg_bytes(width: u32, height: u32) -> Vec<u8> {
        let image = DynamicImage::new_rgb8(width, height);
        let mut bytes = Vec::new();
        JpegEncoder::new_with_quality(&mut bytes, 90)
            .encode_image(&image)
            .expect("test JPEG should encode");
        bytes
    }

    fn bmp_bytes(width: u32, height: u32) -> Vec<u8> {
        let mut output = Cursor::new(Vec::new());
        DynamicImage::new_rgb8(width, height)
            .write_to(&mut output, image::ImageFormat::Bmp)
            .unwrap();
        output.into_inner()
    }

    fn prepared_save(root: &Path, index: usize, filename: &str) -> PreparedSave {
        PreparedSave {
            has_artwork: false,
            replacement_revision: "test-revision".to_string(),
            fingerprint: super::SaveSourceFingerprint {
                length: 0,
                modified: std::time::SystemTime::UNIX_EPOCH,
                #[cfg(unix)]
                identity: (0, 0),
            },
            index,
            original: root.join(format!("original-{filename}")),
            target: root.join(filename),
            staged: root.join(format!("staged-{filename}")),
            backup: root.join(format!("backup-{filename}")),
        }
    }

    fn track_to_save(root: &Path, filename: &str) -> TrackSaveInfo {
        TrackSaveInfo {
            overwrite_source_revision: None,
            source_revision: super::SaveSourceFingerprint::read(&root.join(filename))
                .ok()
                .map(|fingerprint| fingerprint.revision()),
            path: root.join(filename).to_string_lossy().to_string(),
            filename: filename.to_string(),
            title: String::new(),
            artist: String::new(),
            album_artist: String::new(),
            album: String::new(),
            genre: String::new(),
            track_number: String::new(),
            cover_path: None,
            cover_changed: false,
        }
    }

    /// `setup` needs a running Tauri app, which unit tests cannot create, so
    /// this pins the startup ordering and fatality choices in the source.
    #[test]
    fn startup_runs_recovery_before_cosmetic_setup_and_keeps_only_the_quit_menu_fatal() {
        let source = include_str!("lib.rs");
        let setup = &source[source.find(".setup(|app| {").unwrap()..];
        let setup = &setup[..setup.find(".invoke_handler(").unwrap()];
        let position = |needle: &str| {
            setup
                .find(needle)
                .unwrap_or_else(|| panic!("setup is missing {needle}"))
        };

        let recovery = position("recover_startup_transactions(");
        assert!(recovery < position("zoom::initialize("));
        assert!(recovery < position("zoom::install_menu("));
        assert!(recovery < position("window_chrome_macos::update("));
        assert!(recovery < position("file_drop_macos::install("));
        assert!(setup.contains("if let Err(error) = zoom::initialize("));
        assert!(setup.contains("if let Err(error) = file_drop_macos::install("));
        assert!(!setup.contains("file_drop_macos::install(&window)?;"));
        assert!(!setup.contains("zoom::current_percent(app.handle())?"));
        assert!(setup.contains("let aligned = zoom::current_percent("));
        assert!(setup.contains("replace_quit_menu(app.handle())?;"));
    }

    #[cfg(unix)]
    #[test]
    fn launch_arguments_count_non_unicode_paths_as_rejected() {
        use std::os::unix::ffi::OsStringExt;
        let root = TestDirectory::new();
        write(&root.0.join("song.mp3"), "audio");
        // APFS refuses non-UTF-8 names, so the argument need not exist.
        let latin1 = std::ffi::OsString::from_vec(b"caf\xe9.mp3".to_vec());
        let args = vec![
            std::ffi::OsString::from("vauta"),
            latin1,
            std::ffi::OsString::from_vec(b"--flag\xff".to_vec()),
            std::ffi::OsString::from("song.mp3"),
        ];

        let launch = launch_open_paths(&args, &root.0);

        assert_eq!(launch.paths.len(), 1);
        assert!(launch.paths[0].ends_with("song.mp3"));
        assert_eq!(launch.rejected, 1);
    }

    #[test]
    fn open_path_state_reports_launch_rejections_after_readiness() {
        let state = OpenPathState::default();
        state.reject(2);
        assert_eq!(state.take_rejected_count(), 0);
        state.mark_frontend_ready_and_take_pending();
        assert_eq!(state.take_rejected_count(), 2);
        assert_eq!(state.take_rejected_count(), 0);
    }

    #[test]
    fn launch_arguments_accept_supported_audio_files_and_folders() {
        let root = TestDirectory::new();
        let folder = root.0.join("album");
        fs::create_dir(&folder).unwrap();
        write(&root.0.join("song.MP3"), "audio");
        write(&root.0.join("lossless.M4A"), "audio");
        write(&root.0.join("archive.FLAC"), "audio");
        write(&root.0.join("notes.txt"), "notes");
        let args = vec![
            "vauta".to_string(),
            "song.MP3".to_string(),
            "lossless.M4A".to_string(),
            "archive.FLAC".to_string(),
            "album".to_string(),
            "notes.txt".to_string(),
            "--ignored".to_string(),
        ];

        let paths = launch_open_paths(&args, &root.0).paths;

        assert_eq!(paths.len(), 4);
        assert!(paths.contains(
            &root
                .0
                .join("song.MP3")
                .canonicalize()
                .unwrap()
                .to_string_lossy()
                .to_string()
        ));
        assert!(paths.contains(
            &root
                .0
                .join("archive.FLAC")
                .canonicalize()
                .unwrap()
                .to_string_lossy()
                .to_string()
        ));
        assert!(paths.contains(
            &root
                .0
                .join("lossless.M4A")
                .canonicalize()
                .unwrap()
                .to_string_lossy()
                .to_string()
        ));
        assert!(paths.contains(&folder.canonicalize().unwrap().to_string_lossy().to_string()));
    }

    #[test]
    fn import_coordinator_runs_requests_one_at_a_time_in_fifo_order() {
        let coordinator = ImportCoordinator::default();
        assert!(coordinator
            .enqueue(ImportRequest {
                paths: vec!["first".to_string()],
                job_id: "first".to_string(),
            })
            .unwrap());
        assert!(!coordinator
            .enqueue(ImportRequest {
                paths: vec!["second".to_string()],
                job_id: "second".to_string(),
            })
            .unwrap());

        assert_eq!(coordinator.next_request().unwrap().unwrap().job_id, "first");
        assert_eq!(
            coordinator.next_request().unwrap().unwrap().job_id,
            "second"
        );
        assert!(coordinator.next_request().unwrap().is_none());
        assert!(coordinator
            .enqueue(ImportRequest {
                paths: vec!["third".to_string()],
                job_id: "third".to_string(),
            })
            .unwrap());
    }

    #[test]
    fn import_queue_reports_a_panic_and_continues_with_later_requests() {
        let coordinator = ImportCoordinator::default();
        for job_id in ["panic", "later"] {
            coordinator
                .enqueue(ImportRequest {
                    paths: Vec::new(),
                    job_id: job_id.to_string(),
                })
                .unwrap();
        }
        let processed = Mutex::new(Vec::new());
        let panics = Mutex::new(Vec::new());

        drain_import_queue(
            &coordinator,
            |request| {
                if request.job_id == "panic" {
                    panic!("injected import failure");
                }
                processed.lock().unwrap().push(request.job_id);
            },
            |job_id| panics.lock().unwrap().push(job_id.to_string()),
        );

        assert_eq!(*panics.lock().unwrap(), ["panic"]);
        assert_eq!(*processed.lock().unwrap(), ["later"]);
        assert!(!coordinator.inner.lock().unwrap().running);
    }

    #[test]
    fn import_coordinator_bounds_waiting_requests() {
        let coordinator = ImportCoordinator::default();
        for index in 0..MAX_PENDING_IMPORT_REQUESTS {
            coordinator
                .enqueue(ImportRequest {
                    paths: Vec::new(),
                    job_id: index.to_string(),
                })
                .unwrap();
        }

        assert_eq!(
            coordinator
                .enqueue(ImportRequest {
                    paths: Vec::new(),
                    job_id: "overflow".to_string(),
                })
                .unwrap_err(),
            "Too many imports are queued. Wait, then try again."
        );
    }

    #[test]
    fn import_coordinator_caps_unique_tracks_but_allows_known_paths() {
        let coordinator = ImportCoordinator::default();
        for index in 0..MAX_IMPORTED_TRACKS {
            assert!(coordinator
                .reserve_track(format!("track-{index}.mp3"))
                .unwrap());
        }

        assert!(coordinator
            .reserve_track("track-0.mp3".to_string())
            .unwrap());
        assert!(!coordinator
            .reserve_track("one-too-many.mp3".to_string())
            .unwrap());
    }

    #[test]
    fn import_reservations_share_canonical_identity_across_path_aliases() {
        let root = TestDirectory::new();
        let music = root.0.join("music");
        fs::create_dir_all(&music).unwrap();
        let track = music.join("track.mp3");
        fs::write(&track, b"audio").unwrap();
        let alias = music.join("..").join("music").join("track.mp3");
        let coordinator = ImportCoordinator::default();
        let registry = SessionFileRegistry::default();

        assert!(reserve_import_candidate(&registry, &coordinator, &track).unwrap());
        assert!(reserve_import_candidate(&registry, &coordinator, &alias).unwrap());

        assert_eq!(coordinator.inner.lock().unwrap().counted_paths.len(), 1);
        assert_eq!(registry.paths.lock().unwrap().len(), 1);
        assert!(registry.authorize(&alias).is_ok());
    }

    #[test]
    fn import_issue_details_are_distinct_and_globally_bounded() {
        let mut seen_details = HashSet::new();
        let mut details = Vec::new();
        for index in 0..MAX_IMPORT_ISSUE_DETAILS + 5 {
            record_import_issue(
                PathBuf::from(format!("/music/inaccessible-{index}")),
                "Permission denied".to_string(),
                "access",
                &mut seen_details,
                &mut details,
            );
        }
        record_import_issue(
            PathBuf::from("/music/inaccessible-0"),
            "Permission denied".to_string(),
            "access",
            &mut seen_details,
            &mut details,
        );

        assert_eq!(details.len(), MAX_IMPORT_ISSUE_DETAILS);
        assert_eq!(seen_details.len(), MAX_IMPORT_ISSUE_DETAILS);
        assert_eq!(details[0].path, "/music/inaccessible-0");
        assert_eq!(details[0].reason, "Permission denied");
        assert_eq!(details[0].category, "access");
    }

    #[test]
    fn import_file_type_classification_is_case_insensitive_and_explains_skips() {
        assert!(is_supported_audio(Path::new("/music/track.mp3")));
        assert!(is_supported_audio(Path::new("/music/track.MP3")));
        assert!(is_supported_audio(Path::new("/music/track.m4a")));
        assert!(is_supported_audio(Path::new("/music/track.M4A")));
        assert!(is_supported_audio(Path::new("/music/track.flac")));
        assert!(is_supported_audio(Path::new("/music/track.FLAC")));
        assert!(!is_supported_audio(Path::new("/music/track.aac")));
        assert!(!is_supported_audio(Path::new("/music/README")));
        assert_eq!(
            unsupported_file_reason(Path::new("/music/track.wav")),
            "Unsupported file type (.wav). Open an MP3, M4A, or FLAC file."
        );
        assert_eq!(
            unsupported_file_reason(Path::new("/music/README")),
            "Unsupported file type. Open an MP3, M4A, or FLAC file."
        );
    }

    #[test]
    fn discovered_entry_filter_is_typed_exact_and_case_insensitive() {
        for path in [".DS_Store", "._Track.mp3", ".metadata"] {
            assert!(is_ignored_discovered_entry(Path::new(path), false));
            assert!(is_ignored_discovered_entry(Path::new(path), true));
        }
        for path in ["Thumbs.db", "THUMBS.DB", "ehthumbs.db", "Desktop.INI"] {
            assert!(is_ignored_discovered_entry(Path::new(path), false));
            assert!(!is_ignored_discovered_entry(Path::new(path), true));
        }
        for path in ["__MACOSX", "__macosx", "@eaDir", "@EADIR"] {
            assert!(is_ignored_discovered_entry(Path::new(path), true));
            assert!(!is_ignored_discovered_entry(Path::new(path), false));
        }
        for path in [
            "Track.mp3",
            "Thumbs.db.bak",
            "desktop.ini.txt",
            "__MACOSX backup",
            "Folder.jpg",
        ] {
            assert!(!is_ignored_discovered_entry(Path::new(path), false));
            assert!(!is_ignored_discovered_entry(Path::new(path), true));
        }
    }

    fn swap_journal(music: &Path) -> SaveJournal {
        SaveJournal {
            entries: vec![
                SaveJournalEntry {
                    original: music.join("A.mp3"),
                    target: music.join("B.mp3"),
                    staged: music.join(".a.staged"),
                    backup: music.join(".a.backup"),
                },
                SaveJournalEntry {
                    original: music.join("B.mp3"),
                    target: music.join("A.mp3"),
                    staged: music.join(".b.staged"),
                    backup: music.join(".b.backup"),
                },
            ],
        }
    }

    #[test]
    fn accepts_supported_audio_extensions_without_regard_to_case() {
        assert!(describe_filename_problem("Track.MP3").is_none());
        assert!(describe_filename_problem("Track.mP3").is_none());
        assert!(describe_filename_problem("Singer's Song.mp3").is_none());
        assert!(describe_filename_problem("Track.M4A").is_none());
        assert!(describe_filename_problem("Track.m4a").is_none());
        assert!(describe_filename_problem("Track.FLAC").is_none());
        assert!(describe_filename_problem("Track.flac").is_none());
    }

    #[test]
    fn rejects_portably_unsafe_filenames() {
        for filename in [
            "",
            "song.wav",
            "CON.mp3",
            "CON.notes.mp3",
            "ＣＯＮ.mp3",
            "COM¹.mp3",
            "song?.mp3",
            "song .mp3",
            " song.mp3",
            "song.mp3 ",
            "song\u{a0}.mp3",
            "song\nname.mp3",
        ] {
            assert!(
                describe_filename_problem(filename).is_some(),
                "{filename} should be rejected"
            );
        }
    }

    #[test]
    fn describes_why_a_filename_is_rejected() {
        let reason =
            |filename: &str| describe_filename_problem(filename).expect("expected a reason");
        assert!(reason("").contains("empty"), "{}", reason(""));
        assert!(
            reason("song.wav").contains(".mp3, .m4a, or .flac"),
            "{}",
            reason("song.wav")
        );
        assert!(
            reason("CON.mp3").contains("reserved Windows name"),
            "{}",
            reason("CON.mp3")
        );
        assert!(
            reason("song?.mp3").contains("forbidden character: '?'"),
            "{}",
            reason("song?.mp3")
        );
        assert!(
            reason("song.mp3.").contains("ends with a space or dot"),
            "{}",
            reason("song.mp3.")
        );
        assert!(
            reason("song.mp3 ").contains("ends with a space or dot"),
            "{}",
            reason("song.mp3 ")
        );
        assert!(
            reason("a.mp3.mp3 ").contains("ends with a space or dot"),
            "{}",
            reason("a.mp3.mp3 ")
        );
        assert!(
            reason("..mp3").contains("needs a name before the extension"),
            "{}",
            reason("..mp3")
        );
        assert!(
            reason("song\nname.mp3").contains("control character"),
            "{}",
            reason("song\nname.mp3")
        );
        assert!(
            reason("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.mp3")
                .contains("too long"),
            "over-long filename should be rejected"
        );
        assert_eq!(
            describe_filename_problem("Track.mp3"),
            None,
            "a valid filename has no reason"
        );
    }

    #[test]
    fn filename_reasons_are_complete_sentences_in_save_failures() {
        let root = TestDirectory::new();
        let mut track = track_to_save(&root.0, "original.mp3");
        let cases = [
            ("", "The filename is empty."),
            ("song.mp3.", "The filename ends with a space or dot."),
            (" song.mp3", "The filename starts or ends with whitespace."),
            ("song\nname.mp3", "The filename contains a control character."),
            ("song?.mp3", "The filename contains a forbidden character: '?'."),
            ("song.wav", "The filename must end in .mp3, .m4a, or .flac."),
            ("..mp3", "The filename needs a name before the extension and cannot end that name with a dot."),
            ("CON.mp3", "The filename uses a reserved Windows name such as CON or COM1."),
        ];
        for (filename, expected) in cases {
            assert_eq!(
                describe_filename_problem(filename).as_deref(),
                Some(expected)
            );
            track.filename = filename.to_string();
            assert_eq!(prepare_save(0, &track).err().unwrap(), expected);
        }
        track.filename = format!("{}.mp3", "x".repeat(256));
        assert_eq!(
            prepare_save(0, &track).err().unwrap(),
            "The filename is too long. Use a shorter name.\nLimit: 255 bytes."
        );
    }

    #[test]
    fn destination_conflicts_distinguish_existing_files_from_inspection_failures() {
        let root = TestDirectory::new();
        let source = root.0.join("source.mp3");
        let target = root.0.join("target.mp3");
        fs::write(&source, b"source bytes").unwrap();
        let changes = [(0, source.as_path(), target.as_path(), "target.mp3")];
        assert!(super::filename_conflict_reasons(&changes, super::inspect_destination).is_empty());
        fs::write(&target, b"existing bytes").unwrap();
        let reasons = super::filename_conflict_reasons(&changes, super::inspect_destination);
        assert_eq!(
            reasons[&0],
            "A file named 'target.mp3' already exists in this folder"
        );
        for detail in ["permission denied", "inspection failed"] {
            let reasons = super::filename_conflict_reasons(&changes, |_| Err(detail.to_string()));
            assert_eq!(
                reasons[&0],
                format!("Could not inspect the destination for 'target.mp3': {detail}")
            );
        }
        assert_eq!(fs::read(&source).unwrap(), b"source bytes");
        assert_eq!(fs::read(&target).unwrap(), b"existing bytes");
        assert!(super::inspect_destination(&target.join("child.mp3")).is_err());
    }

    #[test]
    fn destination_inspection_failures_propagate_without_claiming_a_collision() {
        let first = Path::new("/isolated/first.mp3");
        let second = Path::new("/isolated/second.mp3");
        let third = Path::new("/isolated/third.mp3");
        let changes = [
            (0, first, second, "second.mp3"),
            (1, second, third, "third.mp3"),
        ];
        let mut probes = 0;
        let reasons = super::filename_conflict_reasons(&changes, |_| {
            probes += 1;
            Err("permission denied".to_string())
        });
        assert_eq!(probes, 2);
        assert_eq!(reasons.len(), 2);
        assert_eq!(
            reasons[&0],
            "Could not inspect the destination for 'second.mp3': permission denied"
        );
        assert_eq!(
            reasons[&1],
            "Could not inspect the destination for 'third.mp3': permission denied"
        );
    }

    #[test]
    fn destination_conflict_diagnostics_bound_the_complete_unicode_message() {
        let source = Path::new("/isolated/source.mp3");
        let target = Path::new("/isolated/target.mp3");
        let filename = format!("{}.mp3", "🎵".repeat(60));
        let changes = [(0, source, target, filename.as_str())];
        for detail in [
            "é".repeat(MAX_STARTUP_RECOVERY_MESSAGE_BYTES / 2),
            "🎵".repeat(MAX_STARTUP_RECOVERY_MESSAGE_BYTES),
        ] {
            let reasons = super::filename_conflict_reasons(&changes, |_| Err(detail.clone()));
            let reason = &reasons[&0];
            assert!(reason.starts_with(&format!(
                "Could not inspect the destination for '{filename}': "
            )));
            assert!(reason.len() <= MAX_STARTUP_RECOVERY_MESSAGE_BYTES);
            assert!(reason.ends_with('…'));
            assert!(std::str::from_utf8(reason.as_bytes()).is_ok());
        }

        let long_filename = "🎵".repeat(MAX_STARTUP_RECOVERY_MESSAGE_BYTES);
        let changes = [(0, source, target, long_filename.as_str())];
        let reasons = super::filename_conflict_reasons(&changes, |_| Ok(true));
        assert!(reasons[&0].starts_with("A file named '"));
        assert!(reasons[&0].len() <= MAX_STARTUP_RECOVERY_MESSAGE_BYTES);
        assert!(reasons[&0].ends_with('…'));
    }

    #[test]
    fn portable_path_keys_fold_case_and_unicode_equivalents() {
        let pairs = [
            ("Song.mp3", "song.MP3"),
            ("É.mp3", "e\u{301}.mp3"),
            ("Straße.mp3", "STRASSE.mp3"),
            ("Ｓｏｎｇ.mp3", "song.mp3"),
        ];

        for (left, right) in pairs {
            assert_eq!(
                portable_path_key(Path::new(left)),
                portable_path_key(Path::new(right)),
                "{left} and {right} should have the same portable identity"
            );
        }
    }

    #[test]
    fn no_replace_rename_preserves_an_existing_destination() {
        let root = TestDirectory::new();
        let staged = root.0.join(".track.staged");
        let target = root.0.join("Track.mp3");
        write(&staged, "replacement");
        write(&target, "existing");

        let error = rename_without_replace(&staged, &target).unwrap_err();

        assert_eq!(error.kind(), std::io::ErrorKind::AlreadyExists);
        assert_eq!(fs::read_to_string(&staged).unwrap(), "replacement");
        assert_eq!(fs::read_to_string(&target).unwrap(), "existing");
    }

    #[test]
    fn no_replace_rename_allows_a_prepared_filename_swap() {
        let root = TestDirectory::new();
        let journal = swap_journal(&root.0);
        write(&journal.entries[0].original, "original A");
        write(&journal.entries[1].original, "original B");
        write(&journal.entries[0].staged, "replacement A");
        write(&journal.entries[1].staged, "replacement B");
        for entry in &journal.entries {
            fs::rename(&entry.original, &entry.backup).unwrap();
        }

        for entry in &journal.entries {
            rename_without_replace(&entry.staged, &entry.target).unwrap();
        }

        assert_eq!(
            fs::read_to_string(&journal.entries[0].target).unwrap(),
            "replacement A"
        );
        assert_eq!(
            fs::read_to_string(&journal.entries[1].target).unwrap(),
            "replacement B"
        );
        assert_eq!(
            fs::read_to_string(&journal.entries[0].backup).unwrap(),
            "original A"
        );
        assert_eq!(
            fs::read_to_string(&journal.entries[1].backup).unwrap(),
            "original B"
        );
    }

    #[test]
    fn requires_the_original_extension_to_be_preserved() {
        assert!(preserves_original_extension(
            Path::new("/music/Track.MP3"),
            "Renamed.mp3"
        ));
        assert!(!preserves_original_extension(
            Path::new("/music/Track.MP3"),
            "Renamed.flac"
        ));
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
    fn importing_detects_embedded_artwork_without_extracting_it() {
        let root = TestDirectory::new();
        let path = root.0.join("artwork.mp3");
        fs::write(&path, []).unwrap();
        let mut tag = Tag::new();
        tag.add_frame(Picture {
            mime_type: "image/jpeg".to_string(),
            picture_type: PictureType::CoverFront,
            description: String::new(),
            data: jpeg_bytes(8, 8),
        });
        tag.write_to_path(&path, Version::Id3v24).unwrap();

        let track = track_info(path);

        assert!(track.has_artwork);
        assert!(track.cover_path.is_none());
    }

    #[test]
    fn importing_exposes_apple_music_metadata_and_track_number_only() {
        let root = TestDirectory::new();
        let path = root.0.join("apple.mp3");
        fs::write(&path, test_audio_payload()).unwrap();
        let mut tag = Tag::new();
        tag.set_album_artist("Compilation artist");
        tag.set_genre("Alternative");
        tag.set_track(3);
        tag.set_total_tracks(12);
        tag.write_to_path(&path, Version::Id3v24).unwrap();

        let track = track_info(path);

        assert_eq!(track.album_artist, "Compilation artist");
        assert_eq!(track.genre, "Alternative");
        assert_eq!(track.track_number, "3");
    }

    #[test]
    fn importing_a_track_number_of_zero_is_treated_as_blank() {
        let root = TestDirectory::new();
        let path = root.0.join("zero.mp3");
        fs::write(&path, test_audio_payload()).unwrap();
        let mut tag = Tag::new();
        tag.set_track(0);
        tag.write_to_path(&path, Version::Id3v24).unwrap();

        let track = track_info(path);

        assert_eq!(track.track_number, "");
    }

    #[test]
    fn saving_a_track_number_of_zero_clears_it_without_erroring() {
        let root = TestDirectory::new();
        let path = root.0.join("zero.mp3");
        write_tagged_mp3(&path, Vec::new());
        let mut track = track_to_save(&root.0, "zero.mp3");
        track.title = "Updated title".to_string();
        track.track_number = "0".to_string();

        let prepared = prepare_save(0, &track).expect("a track number of 0 must not fail staging");

        let staged = Tag::read_from_path(&prepared.staged).unwrap();
        assert_eq!(staged.title(), Some("Updated title"));
        assert_eq!(staged.track(), None);
    }

    #[test]
    fn importing_mp3_with_id3v1_only_reads_metadata() {
        let root = TestDirectory::new();
        let path = root.0.join("v1_only.mp3");
        let mut file_bytes = test_audio_payload();
        file_bytes.extend_from_slice(&id3v1_tag_bytes(
            "Legacy Title",
            "Legacy Artist",
            "Legacy Album",
            "2001",
            "Legacy Comment",
            Some(5),
            17, // Rock
        ));
        fs::write(&path, file_bytes).unwrap();

        let track = track_info(path);

        assert_eq!(track.title, "Legacy Title");
        assert_eq!(track.artist, "Legacy Artist");
        assert_eq!(track.album, "Legacy Album");
        assert_eq!(track.genre, "Rock");
        assert_eq!(track.track_number, "5");
    }

    #[test]
    fn importing_and_staging_m4a_preserves_media_chapters_and_unedited_metadata() {
        let root = TestDirectory::new();
        let path = root.0.join("track.m4a");
        write_m4a_fixture(&path, false);
        let original_cover = jpeg_bytes(20, 20);
        let custom_ident = FreeformIdent::new_static("org.vauta.test", "fixture");
        let mut source_tag = Mp4Tag::read_from_path(&path).unwrap();
        source_tag.set_artwork(Mp4Image::jpeg(original_cover.clone()));
        source_tag.set_data(custom_ident, Mp4Data::Utf8("keep me".to_string()));
        source_tag
            .chapter_list_mut()
            .push(Mp4Chapter::new(Duration::from_secs(1), "Chapter"));
        source_tag.write_to_path(&path).unwrap();
        let original_bytes = fs::read(&path).unwrap();
        let original_media = mdat_payloads(&path);
        let path_string = path.to_string_lossy().to_string();
        let (first_cached, first_key) = parsed_tag_from_cache(&path_string).unwrap();
        let (second_cached, second_key) = parsed_tag_from_cache(&path_string).unwrap();
        assert!(Arc::ptr_eq(&first_cached, &second_cached));
        assert_eq!(first_key, Some(artwork_cache_key(&original_cover)));
        assert_eq!(second_key, first_key);

        let imported = track_info(path.clone());
        assert_eq!(imported.title, "Original title");
        assert_eq!(imported.artist, "Original artist");
        assert_eq!(imported.album, "Original album");
        assert_eq!(imported.album_artist, "Original album artist");
        assert_eq!(imported.genre, "Original genre");
        assert_eq!(imported.track_number, "3");
        assert!(imported.has_artwork);
        assert!(imported.cover_path.is_none());
        assert!(imported.tag_error.is_none());

        let mut track = track_to_save(&root.0, "track.m4a");
        track.title = "Updated title".to_string();
        track.artist = "Updated artist".to_string();
        track.album = "Updated album".to_string();
        track.album_artist = "Updated album artist".to_string();
        track.genre = "Updated genre".to_string();
        track.track_number = "4".to_string();

        let prepared = prepare_save(0, &track).expect("M4A metadata should be staged");

        assert_eq!(fs::read(&path).unwrap(), original_bytes);
        assert_eq!(mdat_payloads(&prepared.staged), original_media);
        let staged = Mp4Tag::read_from_path(&prepared.staged).unwrap();
        assert_eq!(staged.title(), Some("Updated title"));
        assert_eq!(staged.artist(), Some("Updated artist"));
        assert_eq!(staged.album(), Some("Updated album"));
        assert_eq!(staged.album_artist(), Some("Updated album artist"));
        assert_eq!(staged.genre(), Some("Updated genre"));
        assert_eq!(staged.track_number(), Some(4));
        assert_eq!(staged.total_tracks(), Some(12));
        assert_eq!(staged.artwork().unwrap().data, original_cover);
        assert_eq!(staged.strings_of(&custom_ident).next(), Some("keep me"));
        assert_eq!(staged.chapter_list().len(), 1);
        assert_eq!(staged.chapter_list()[0].title, "Chapter");

        track.track_number.clear();
        let cleared = prepare_save(1, &track).expect("M4A Track # should clear");
        let cleared = Mp4Tag::read_from_path(&cleared.staged).unwrap();
        assert_eq!(cleared.track_number(), None);
        assert_eq!(cleared.total_tracks(), None);
    }

    #[test]
    fn m4a_artwork_changes_and_track_limits_preserve_the_media_payload() {
        let root = TestDirectory::new();
        let path = root.0.join("artwork.m4a");
        let original_media = write_m4a_fixture(&path, false);
        let replacement = jpeg_bytes(32, 32);
        let replacement_path = root.0.join("replacement.jpg");
        fs::write(&replacement_path, &replacement).unwrap();
        let mut track = track_to_save(&root.0, "artwork.m4a");
        track.title = "Original title".to_string();
        track.artist = "Original artist".to_string();
        track.album = "Original album".to_string();
        track.album_artist = "Original album artist".to_string();
        track.genre = "Original genre".to_string();
        track.track_number = "3".to_string();
        track.cover_changed = true;
        track.cover_path = Some(replacement_path.to_string_lossy().to_string());

        let prepared = prepare_save(0, &track).expect("M4A artwork should be staged");

        assert_eq!(mdat_payloads(&prepared.staged), original_media);
        let staged = Mp4Tag::read_from_path(&prepared.staged).unwrap();
        assert_eq!(staged.artworks().count(), 1);
        assert_eq!(staged.artwork().unwrap().data, replacement);

        track.track_number = "65536".to_string();
        let error = prepare_save(1, &track)
            .err()
            .expect("an out-of-range M4A track number must fail");
        assert!(error.contains("65,535"), "{error}");
    }

    #[test]
    fn alac_m4a_filename_only_save_is_byte_identical() {
        let root = TestDirectory::new();
        let path = root.0.join("lossless.M4A");
        write_m4a_fixture(&path, true);
        let original = fs::read(&path).unwrap();
        let mut track = track_to_save(&root.0, "lossless.M4A");
        track.filename = "renamed.M4A".to_string();
        track.title = "Original title".to_string();
        track.artist = "Original artist".to_string();
        track.album = "Original album".to_string();
        track.album_artist = "Original album artist".to_string();
        track.genre = "Original genre".to_string();
        track.track_number = "3".to_string();

        let prepared = prepare_save(0, &track).expect("rename-only M4A should be staged");

        assert_eq!(fs::read(&prepared.staged).unwrap(), original);
        assert_eq!(prepared.target, root.0.join("renamed.M4A"));
    }

    #[test]
    fn malformed_m4a_is_reported_and_never_staged() {
        let root = TestDirectory::new();
        let path = root.0.join("broken.m4a");
        let malformed = b"not an MPEG-4 container";
        fs::write(&path, malformed).unwrap();

        let imported = track_info(path.clone());
        assert!(imported
            .tag_error
            .as_deref()
            .is_some_and(|error| error.contains("Could not read M4A metadata")));
        let error = prepare_save(0, &track_to_save(&root.0, "broken.m4a"))
            .err()
            .expect("malformed M4A metadata must fail");
        assert!(error.contains("Could not read M4A metadata"), "{error}");
        assert_eq!(fs::read(path).unwrap(), malformed);
        assert_eq!(fs::read_dir(&root.0).unwrap().count(), 1);
    }

    #[test]
    fn importing_and_staging_flac_preserves_frames_multivalues_and_blocks() {
        let root = TestDirectory::new();
        let path = root.0.join("track.flac");
        let original_audio = write_flac_fixture(&path);
        let mut mixed_case = fs::read(&path).unwrap();
        let comment_key = mixed_case
            .windows(b"COMMENT=Preserve me".len())
            .position(|window| window == b"COMMENT=Preserve me")
            .unwrap();
        mixed_case[comment_key..comment_key + 7].copy_from_slice(b"cOmMeNt");
        fs::write(&path, mixed_case).unwrap();
        let original_bytes = fs::read(&path).unwrap();

        let imported = track_info(path.clone());
        assert_eq!(imported.title, "Original title");
        assert_eq!(imported.artist, "Original artist");
        assert_eq!(imported.album_artist, "Original album artist");
        assert_eq!(imported.album, "Original album");
        assert_eq!(imported.genre, "Original genre");
        assert_eq!(imported.track_number, "3");
        assert!(imported.has_artwork);
        assert!(imported.tag_error.is_none());

        let source = FlacTag::read_from_path(&path).unwrap();
        assert_eq!(
            source.get_vorbis("ARTIST").unwrap().collect::<Vec<_>>(),
            ["Original artist", "Second artist"]
        );
        let original_seek_tables = source.get_blocks(FlacBlockType::SeekTable).count();
        let original_padding = source.get_blocks(FlacBlockType::Padding).count();
        assert_eq!(source.pictures().count(), 2);

        let mut track = track_to_save(&root.0, "track.flac");
        track.title = "Updated title".to_string();
        track.artist = "Updated artist".to_string();
        track.album_artist = "Updated album artist".to_string();
        track.album = "Updated album".to_string();
        track.genre = "Updated genre".to_string();
        track.track_number = "4".to_string();

        let prepared = prepare_save(0, &track).expect("FLAC metadata should be staged");

        assert_eq!(fs::read(&path).unwrap(), original_bytes);
        assert_eq!(flac_audio_payload(&prepared.staged), original_audio);
        let staged = FlacTag::read_from_path(&prepared.staged).unwrap();
        assert_eq!(
            staged.get_vorbis("TITLE").unwrap().next(),
            Some("Updated title")
        );
        assert_eq!(
            staged.get_vorbis("ARTIST").unwrap().collect::<Vec<_>>(),
            ["Updated artist"]
        );
        assert_eq!(
            staged.get_vorbis("ALBUMARTIST").unwrap().next(),
            Some("Updated album artist")
        );
        assert_eq!(
            staged.get_vorbis("ALBUM").unwrap().next(),
            Some("Updated album")
        );
        assert_eq!(
            staged.get_vorbis("GENRE").unwrap().next(),
            Some("Updated genre")
        );
        assert_eq!(
            staged.get_vorbis("TRACKNUMBER").unwrap().next(),
            Some("4/12")
        );
        assert_eq!(
            staged.get_vorbis("COMMENT").unwrap().next(),
            Some("Preserve me")
        );
        assert!(fs::read(&prepared.staged)
            .unwrap()
            .windows(b"cOmMeNt=Preserve me".len())
            .any(|window| window == b"cOmMeNt=Preserve me"));
        assert_eq!(staged.pictures().count(), 2);
        assert_eq!(
            staged.get_blocks(FlacBlockType::SeekTable).count(),
            original_seek_tables
        );
        assert_eq!(
            staged.get_blocks(FlacBlockType::Padding).count(),
            original_padding
        );
    }

    #[test]
    fn flac_aliases_track_totals_artwork_and_cache_accounting_are_bounded() {
        let root = TestDirectory::new();
        let path = root.0.join("artwork.FLAC");
        let original_audio = write_flac_fixture(&path);
        let mut source = FlacTag::read_from_path(&path).unwrap();
        source.remove_vorbis("ALBUMARTIST");
        source.set_vorbis("ALBUM ARTIST", vec!["Alias artist"]);
        source.remove_vorbis("TRACKNUMBER");
        source.set_vorbis("TRACKNUMBER", vec!["3"]);
        source.set_vorbis("TRACKTOTAL", vec!["12"]);
        source.write_to_path(&path).unwrap();

        let metadata = AudioMetadata::read_from_path(&path).unwrap();
        assert_eq!(metadata.album_artist(), "Alias artist");
        let retained = retained_audio_metadata_bytes(&metadata).unwrap();
        assert!(retained > std::mem::size_of::<AudioMetadata>());

        let replacement = jpeg_bytes(32, 32);
        let replacement_path = root.0.join("replacement.jpg");
        fs::write(&replacement_path, &replacement).unwrap();
        let mut track = track_to_save(&root.0, "artwork.FLAC");
        track.title = "Original title".to_string();
        track.artist = "Original artist".to_string();
        track.album_artist = "Canonical artist".to_string();
        track.album = "Original album".to_string();
        track.genre = "Original genre".to_string();
        track.track_number = "4".to_string();
        track.cover_changed = true;
        track.cover_path = Some(replacement_path.to_string_lossy().to_string());

        let prepared = prepare_save(0, &track).expect("FLAC artwork should be staged");
        assert_eq!(flac_audio_payload(&prepared.staged), original_audio);
        let staged = FlacTag::read_from_path(&prepared.staged).unwrap();
        assert_eq!(staged.pictures().count(), 1);
        let picture = staged.pictures().next().unwrap();
        assert_eq!(picture.picture_type, FlacPictureType::CoverFront);
        assert_eq!(picture.data, replacement);
        assert_eq!(
            staged.get_vorbis("ALBUMARTIST").unwrap().next(),
            Some("Canonical artist")
        );
        assert!(staged.get_vorbis("ALBUM ARTIST").is_none());
        assert_eq!(staged.get_vorbis("TRACKNUMBER").unwrap().next(), Some("4"));
        assert_eq!(staged.get_vorbis("TRACKTOTAL").unwrap().next(), Some("12"));

        track.track_number.clear();
        track.cover_changed = false;
        let cleared = prepare_save(1, &track).expect("FLAC Track # should clear");
        let cleared = FlacTag::read_from_path(&cleared.staged).unwrap();
        assert!(cleared.get_vorbis("TRACKNUMBER").is_none());
        assert!(cleared.get_vorbis("TRACKTOTAL").is_none());
        assert!(cleared.get_vorbis("TOTALTRACKS").is_none());
    }

    #[test]
    fn tagless_and_malformed_flac_have_safe_distinct_behavior() {
        let root = TestDirectory::new();
        let tagless_path = root.0.join("tagless.flac");
        let audio = write_flac_fixture(&tagless_path);
        let mut tag = FlacTag::read_from_path(&tagless_path).unwrap();
        tag.remove_blocks(FlacBlockType::VorbisComment);
        tag.write_to_path(&tagless_path).unwrap();
        let mut track = track_to_save(&root.0, "tagless.flac");
        track.title = "New title".to_string();
        let prepared = prepare_save(0, &track).expect("tagless FLAC should accept comments");
        assert_eq!(flac_audio_payload(&prepared.staged), audio);
        assert_eq!(
            FlacTag::read_from_path(&prepared.staged)
                .unwrap()
                .get_vorbis("TITLE")
                .unwrap()
                .next(),
            Some("New title")
        );

        let malformed_path = root.0.join("broken.flac");
        let malformed = b"fLaC\x84\x00\x01\x00too short";
        fs::write(&malformed_path, malformed).unwrap();
        let imported = track_info(malformed_path.clone());
        assert!(imported
            .tag_error
            .as_deref()
            .is_some_and(|error| error.contains("Could not read FLAC metadata")));
        let error = prepare_save(1, &track_to_save(&root.0, "broken.flac"))
            .err()
            .expect("malformed FLAC metadata must fail");
        assert!(error.contains("Could not read FLAC metadata"), "{error}");
        assert_eq!(fs::read(malformed_path).unwrap(), malformed);
    }

    #[test]
    fn flac_filename_only_save_is_byte_identical() {
        let root = TestDirectory::new();
        let path = root.0.join("lossless.FLAC");
        write_flac_fixture(&path);
        let original = fs::read(&path).unwrap();
        let mut track = track_to_save(&root.0, "lossless.FLAC");
        track.filename = "renamed.FLAC".to_string();
        track.title = "Original title".to_string();
        track.artist = "Original artist".to_string();
        track.album_artist = "Original album artist".to_string();
        track.album = "Original album".to_string();
        track.genre = "Original genre".to_string();
        track.track_number = "3".to_string();

        let prepared = prepare_save(0, &track).expect("rename-only FLAC should be staged");
        assert_eq!(fs::read(&prepared.staged).unwrap(), original);
        assert_eq!(prepared.target, root.0.join("renamed.FLAC"));
    }

    #[test]
    fn preparing_save_updates_and_clears_apple_music_metadata_without_changing_audio() {
        let root = TestDirectory::new();
        let path = root.0.join("track.mp3");
        let audio = write_tagged_mp3(&path, Vec::new());
        let mut tag = Tag::read_from_path(&path).unwrap();
        tag.set_album_artist("Original album artist");
        tag.set_genre("Original genre");
        tag.set_track(3);
        tag.set_total_tracks(12);
        tag.write_to_path(&path, Version::Id3v24).unwrap();
        let mut track = track_to_save(&root.0, "track.mp3");
        track.title = "Original title".to_string();
        track.artist = "Original artist".to_string();
        track.album = "Original album".to_string();
        track.album_artist = "Updated album artist".to_string();
        track.genre = "Updated genre".to_string();
        track.track_number = "4".to_string();

        let prepared = prepare_save(0, &track).expect("Apple metadata should be staged");

        assert_eq!(audio_payload(&prepared.staged), audio);
        let staged_tag = Tag::read_from_path(&prepared.staged).unwrap();
        assert_eq!(staged_tag.album_artist(), Some("Updated album artist"));
        assert_eq!(staged_tag.genre(), Some("Updated genre"));
        assert_eq!(staged_tag.track(), Some(4));
        assert_eq!(staged_tag.total_tracks(), Some(12));

        track.album_artist.clear();
        track.genre.clear();
        track.track_number.clear();
        let cleared = prepare_save(1, &track).expect("Apple metadata should be removable");
        let cleared_tag = Tag::read_from_path(&cleared.staged).unwrap();
        assert!(cleared_tag.album_artist().is_none());
        assert!(cleared_tag.genre().is_none());
        assert!(cleared_tag.track().is_none());
        assert!(cleared_tag.total_tracks().is_none());
        assert_eq!(audio_payload(&cleared.staged), audio);
    }

    #[test]
    fn native_save_rejects_invalid_track_numbers_before_staging() {
        let root = TestDirectory::new();
        let path = root.0.join("track.mp3");
        write_tagged_mp3(&path, Vec::new());
        let mut track = track_to_save(&root.0, "track.mp3");
        let before = fs::read(&path).unwrap();
        for (value, expected) in [
            (
                "3/12",
                "Track # must be blank or a positive whole number. Entering 0 clears it.",
            ),
            (
                "-1",
                "Track # must be blank or a positive whole number. Entering 0 clears it.",
            ),
            (
                "1.5",
                "Track # must be blank or a positive whole number. Entering 0 clears it.",
            ),
            ("4294967296", "Track # must be 4,294,967,295 or less."),
        ] {
            track.track_number = value.to_string();
            let error = prepare_save(0, &track)
                .err()
                .expect("invalid track number must not be staged");
            assert_eq!(error, expected);
            assert_eq!(fs::read_dir(&root.0).unwrap().count(), 1);
            assert_eq!(fs::read(&path).unwrap(), before);
        }
        assert_eq!(super::requested_track_number(""), Ok(None));
        assert_eq!(super::requested_track_number("0"), Ok(None));
        assert_eq!(super::requested_track_number("1"), Ok(Some(1)));
        assert_eq!(
            super::requested_track_number("4294967295"),
            Ok(Some(u32::MAX))
        );
    }

    #[test]
    fn preparing_save_updates_tags_without_touching_the_original_or_audio_payload() {
        let root = TestDirectory::new();
        let path = root.0.join("track.mp3");
        let original_cover = jpeg_bytes(24, 24);
        let secondary_cover = jpeg_bytes(16, 16);
        let audio = write_tagged_mp3(
            &path,
            vec![
                front_cover(original_cover.clone()),
                Picture {
                    mime_type: "image/jpeg".to_string(),
                    picture_type: PictureType::Artist,
                    description: "Artist".to_string(),
                    data: secondary_cover.clone(),
                },
            ],
        );
        let original_file = fs::read(&path).unwrap();
        let mut track = track_to_save(&root.0, "track.mp3");
        track.title = "Updated title".to_string();
        track.artist = "Updated artist".to_string();
        track.album = "Updated album".to_string();

        let prepared = prepare_save(0, &track).expect("save should be staged");

        assert_eq!(fs::read(&path).unwrap(), original_file);
        assert_eq!(audio_payload(&prepared.staged), audio);
        let staged_tag = Tag::read_from_path(&prepared.staged).unwrap();
        assert_eq!(staged_tag.title(), Some("Updated title"));
        assert_eq!(staged_tag.artist(), Some("Updated artist"));
        assert_eq!(staged_tag.album(), Some("Updated album"));
        let staged_pictures = staged_tag.pictures().collect::<Vec<_>>();
        assert_eq!(staged_pictures.len(), 2);
        assert_eq!(staged_pictures[0].data, original_cover);
        assert_eq!(staged_pictures[1].data, secondary_cover);
    }

    /// Writes a tagged MP3 whose ID3v2.4 tag is followed by `padding` zero bytes
    /// (none when `None`), like files from editors that reserve room for edits.
    fn write_mp3_with_padding(path: &Path, padding: Option<usize>) -> Vec<u8> {
        let audio = test_audio_payload();
        fs::write(path, &audio).unwrap();
        let mut tag = Tag::new();
        tag.set_title("Original title");
        tag.set_artist("Original artist");
        tag.set_album("Original album");
        let mut encoder = Encoder::new().version(Version::Id3v24);
        if let Some(padding) = padding {
            encoder = encoder.padding(padding);
        }
        encoder.write_to_path(&tag, path).unwrap();
        audio
    }

    /// Header plus declared body, which includes any padding.
    fn id3v2_region_length(path: &Path) -> usize {
        let bytes = fs::read(path).unwrap();
        assert_eq!(&bytes[..3], b"ID3");
        10 + bytes[6..10]
            .iter()
            .fold(0usize, |size, byte| (size << 7) | usize::from(byte & 0x7f))
    }

    /// Length of the staged tag without any padding.
    fn unpadded_tag_length(path: &Path) -> usize {
        let mut encoded = Vec::new();
        Encoder::new()
            .version(Version::Id3v24)
            .encode(&Tag::read_from_path(path).unwrap(), &mut encoded)
            .unwrap();
        encoded.len()
    }

    #[test]
    fn saving_an_mp3_title_edit_reuses_the_padded_tag_region() {
        let root = TestDirectory::new();
        let path = root.0.join("track.mp3");
        let audio = write_mp3_with_padding(&path, Some(4096));
        let mut with_v1 = fs::read(&path).unwrap();
        with_v1.extend_from_slice(&id3v1_tag_bytes("Old", "Old", "Old", "", "", None, 17));
        fs::write(&path, &with_v1).unwrap();
        let region = id3v2_region_length(&path);
        let mut track = track_to_save(&root.0, "track.mp3");
        track.title = "Edited".to_string();
        track.artist = "Original artist".to_string();
        track.album = "Original album".to_string();

        let prepared = prepare_save(0, &track).expect("save should be staged");

        let staged = fs::read(&prepared.staged).unwrap();
        assert_eq!(id3v2_region_length(&prepared.staged), region);
        assert_eq!(staged.len(), with_v1.len() - 128, "only ID3v1 is removed");
        assert_eq!(&staged[region..], &audio[..], "audio bytes stay in place");
        assert!(
            staged[region - 1000..region].iter().all(|byte| *byte == 0),
            "unused tag space remains as padding"
        );
        assert_eq!(
            Tag::read_from_path(&prepared.staged).unwrap().title(),
            Some("Edited")
        );
        assert_eq!(fs::read(&path).unwrap(), with_v1);
    }

    #[test]
    fn saving_an_mp3_tag_that_outgrows_its_region_adds_headroom_padding() {
        let root = TestDirectory::new();
        let path = root.0.join("track.mp3");
        let audio = write_mp3_with_padding(&path, Some(64));
        let mut track = track_to_save(&root.0, "track.mp3");
        track.title = "x".repeat(6000);
        track.artist = "Original artist".to_string();
        track.album = "Original album".to_string();

        let prepared = prepare_save(0, &track).expect("save should be staged");

        let region = id3v2_region_length(&prepared.staged);
        assert_eq!(region, unpadded_tag_length(&prepared.staged) + 2048);
        assert_eq!(audio_payload(&prepared.staged), audio);
        assert_eq!(fs::read(&prepared.staged).unwrap()[region..], audio[..]);
        assert_eq!(
            Tag::read_from_path(&prepared.staged).unwrap().title(),
            Some(track.title.as_str())
        );
    }

    #[test]
    fn saving_an_unpadded_mp3_keeps_its_length_when_the_tag_shrinks() {
        let root = TestDirectory::new();
        let path = root.0.join("track.mp3");
        let audio = write_mp3_with_padding(&path, None);
        let original_length = fs::metadata(&path).unwrap().len();
        let mut track = track_to_save(&root.0, "track.mp3");
        track.title = "Short".to_string();
        track.artist = "Original artist".to_string();
        track.album = "Original album".to_string();

        let prepared = prepare_save(0, &track).expect("save should be staged");

        assert_eq!(
            fs::metadata(&prepared.staged).unwrap().len(),
            original_length
        );
        assert_eq!(audio_payload(&prepared.staged), audio);
        assert_eq!(
            Tag::read_from_path(&prepared.staged).unwrap().title(),
            Some("Short")
        );
    }

    #[test]
    fn saving_an_unpadded_mp3_adds_headroom_when_the_tag_grows() {
        let root = TestDirectory::new();
        let path = root.0.join("track.mp3");
        let audio = write_mp3_with_padding(&path, None);
        let mut track = track_to_save(&root.0, "track.mp3");
        track.title = "A much longer title than the original one".to_string();
        track.artist = "Original artist".to_string();
        track.album = "Original album".to_string();

        let prepared = prepare_save(0, &track).expect("save should be staged");

        let region = id3v2_region_length(&prepared.staged);
        assert_eq!(region, unpadded_tag_length(&prepared.staged) + 2048);
        assert_eq!(audio_payload(&prepared.staged), audio);
        assert_eq!(fs::read(&prepared.staged).unwrap()[region..], audio[..]);
        assert_eq!(
            Tag::read_from_path(&prepared.staged).unwrap().title(),
            Some(track.title.as_str())
        );
    }

    /// Writes an MP3 whose ID3v2 tag has an extended header and/or a v2.4
    /// footer, followed by `padding` zero bytes inside the declared body.
    fn write_mp3_with_framing(
        path: &Path,
        version: Version,
        extended_header: bool,
        footer: bool,
        padding: usize,
    ) -> Vec<u8> {
        let audio = test_audio_payload();
        let mut tag = Tag::new();
        tag.set_title("Original title");
        tag.set_artist("Original artist");
        tag.set_album("Original album");
        let mut plain = Vec::new();
        Encoder::new()
            .version(version)
            .encode(&tag, &mut plain)
            .unwrap();
        let mut body = Vec::new();
        if extended_header {
            body.extend([0, 0, 0, 6, 1, 0]);
        }
        body.extend(&plain[10..]);
        body.extend(std::iter::repeat_n(0u8, padding));
        let mut bytes = plain[..6].to_vec();
        if extended_header {
            bytes[5] |= 0x40;
        }
        if footer {
            bytes[5] |= 0x10;
        }
        bytes.extend(
            (0..4)
                .rev()
                .map(|index| ((body.len() >> (7 * index)) & 0x7f) as u8),
        );
        bytes.extend(body);
        if footer {
            let header = bytes[3..10].to_vec();
            bytes.extend(b"3DI");
            bytes.extend(header);
        }
        bytes.extend(&audio);
        fs::write(path, bytes).unwrap();
        audio
    }

    /// Saves a new title into an MP3 from `write_mp3_with_framing` and checks
    /// that the new tag replaces the whole old tag region and nothing else.
    fn assert_framed_mp3_save(
        version: Version,
        extended_header: bool,
        footer: bool,
        padding: usize,
        title: &str,
        fits_old_region: bool,
    ) {
        let root = TestDirectory::new();
        let path = root.0.join("track.mp3");
        let audio = write_mp3_with_framing(&path, version, extended_header, footer, padding);
        let mut with_v1 = fs::read(&path).unwrap();
        with_v1.extend_from_slice(&id3v1_tag_bytes("Old", "Old", "Old", "", "", None, 17));
        fs::write(&path, &with_v1).unwrap();
        let old_region = with_v1.len() - 128 - audio.len();
        let mut track = track_to_save(&root.0, "track.mp3");
        track.title = title.to_string();
        track.artist = "Original artist".to_string();
        track.album = "Original album".to_string();

        let prepared = prepare_save(0, &track).expect("save should be staged");

        let staged = fs::read(&prepared.staged).unwrap();
        let region = id3v2_region_length(&prepared.staged);
        let context = format!(
            "{version:?} extended={extended_header} footer={footer} padding={padding} title={}",
            title.len()
        );
        assert_eq!(staged[3], 4, "{context}: written as ID3v2.4");
        assert_eq!(
            staged[5] & 0x50,
            0,
            "{context}: no extended header or footer"
        );
        assert_eq!(&staged[region..], &audio[..], "{context}: audio payload");
        if fits_old_region {
            assert_eq!(region, old_region, "{context}: audio stays in place");
        } else {
            assert_eq!(
                region,
                unpadded_tag_length(&prepared.staged) + 2048,
                "{context}: headroom padding"
            );
        }
        let saved = Tag::read_from_path(&prepared.staged).unwrap();
        assert_eq!(saved.title(), Some(title), "{context}");
        assert_eq!(saved.artist(), Some("Original artist"), "{context}");
        assert_eq!(fs::read(&path).unwrap(), with_v1, "{context}: original");
    }

    #[test]
    fn saving_an_mp3_with_an_extended_header_replaces_the_whole_old_tag() {
        let long_title = "A much longer title than the original one".repeat(4);
        for padding in [0, 4096] {
            assert_framed_mp3_save(Version::Id3v24, true, false, padding, "Short", true);
            assert_framed_mp3_save(
                Version::Id3v24,
                true,
                false,
                padding,
                &long_title,
                padding == 4096,
            );
        }
    }

    #[test]
    fn saving_an_mp3_with_an_id3v23_extended_header_is_refused_and_writes_nothing() {
        let root = TestDirectory::new();
        let path = root.0.join("track.mp3");
        write_mp3_with_framing(&path, Version::Id3v23, true, false, 0);
        let before = fs::read(&path).unwrap();
        let mut track = track_to_save(&root.0, "track.mp3");
        track.title = "Edited".to_string();

        let error = prepare_save(0, &track).err().expect("save must be refused");

        assert!(
            error.contains("ID3v2.3 tags with an extended header"),
            "{error}"
        );
        assert_eq!(fs::read(&path).unwrap(), before);
        let leftovers: Vec<_> = fs::read_dir(&root.0)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .filter(|name| name != "track.mp3")
            .collect();
        assert!(
            leftovers.is_empty(),
            "no staged files remain: {leftovers:?}"
        );
    }

    #[test]
    fn saving_an_mp3_with_an_id3v24_footer_replaces_the_whole_old_tag() {
        let long_title = "A much longer title than the original one".repeat(4);
        assert_framed_mp3_save(Version::Id3v24, false, true, 0, "Short", true);
        assert_framed_mp3_save(Version::Id3v24, false, true, 0, &long_title, false);
        assert_framed_mp3_save(Version::Id3v24, true, true, 0, "Short", true);
        assert_framed_mp3_save(Version::Id3v24, true, true, 0, &long_title, false);
    }

    #[test]
    fn preparing_save_replaces_all_embedded_pictures_with_one_front_cover() {
        let root = TestDirectory::new();
        let path = root.0.join("track.mp3");
        let audio = write_tagged_mp3(
            &path,
            vec![
                front_cover(jpeg_bytes(24, 24)),
                Picture {
                    mime_type: "image/jpeg".to_string(),
                    picture_type: PictureType::Artist,
                    description: "Artist".to_string(),
                    data: jpeg_bytes(16, 16),
                },
            ],
        );
        let replacement = jpeg_bytes(32, 32);
        let replacement_path = root.0.join("replacement.jpg");
        fs::write(&replacement_path, &replacement).unwrap();
        let mut track = track_to_save(&root.0, "track.mp3");
        track.cover_changed = true;
        track.cover_path = Some(replacement_path.to_string_lossy().to_string());

        let prepared = prepare_save(0, &track).expect("save should be staged");

        assert_eq!(audio_payload(&prepared.staged), audio);
        let staged_tag = Tag::read_from_path(&prepared.staged).unwrap();
        let pictures = staged_tag.pictures().collect::<Vec<_>>();
        assert_eq!(pictures.len(), 1);
        assert_eq!(pictures[0].picture_type, PictureType::CoverFront);
        assert_eq!(pictures[0].mime_type, "image/jpeg");
        assert_eq!(pictures[0].data, replacement);
    }

    #[test]
    fn preparing_save_can_remove_artwork_without_changing_audio() {
        let root = TestDirectory::new();
        let path = root.0.join("track.mp3");
        let audio = write_tagged_mp3(&path, vec![front_cover(jpeg_bytes(24, 24))]);
        let mut track = track_to_save(&root.0, "track.mp3");
        track.cover_changed = true;
        track.cover_path = None;

        let prepared = prepare_save(0, &track).expect("save should be staged");

        assert_eq!(audio_payload(&prepared.staged), audio);
        let staged_tag = Tag::read_from_path(&prepared.staged).unwrap();
        assert_eq!(staged_tag.pictures().count(), 0);
    }

    #[test]
    fn preparing_save_adds_tags_to_a_tagless_mp3_without_changing_audio() {
        let root = TestDirectory::new();
        let path = root.0.join("tagless.mp3");
        let audio = test_audio_payload();
        fs::write(&path, &audio).unwrap();
        let mut track = track_to_save(&root.0, "tagless.mp3");
        track.title = "New title".to_string();
        track.artist = "New artist".to_string();
        track.album = "New album".to_string();

        let prepared = prepare_save(0, &track).expect("save should be staged");

        assert_eq!(audio_payload(&prepared.staged), audio);
        let staged_tag = Tag::read_from_path(&prepared.staged).unwrap();
        assert_eq!(staged_tag.title(), Some("New title"));
        assert_eq!(staged_tag.artist(), Some("New artist"));
        assert_eq!(staged_tag.album(), Some("New album"));
    }

    #[test]
    fn preparing_save_rejects_a_malformed_tag_without_modifying_the_original() {
        let root = TestDirectory::new();
        let path = root.0.join("malformed.mp3");
        let malformed = b"ID3\x04\x00\x01\x00\x00\x00\x00invalid header flags";
        fs::write(&path, malformed).unwrap();
        let track = track_to_save(&root.0, "malformed.mp3");

        let error = prepare_save(0, &track)
            .err()
            .expect("malformed tags must not be staged");

        assert!(error.contains("Could not read ID3 tags"), "{error}");
        assert_eq!(fs::read(&path).unwrap(), malformed);
        assert_eq!(fs::read_dir(&root.0).unwrap().count(), 1);
    }

    #[test]
    fn preparing_save_links_the_original_for_a_filename_only_rename() {
        let root = TestDirectory::new();
        let path = root.0.join("track.mp3");
        write_tagged_mp3(&path, vec![front_cover(jpeg_bytes(24, 24))]);
        let mut tag = Tag::read_from_path(&path).unwrap();
        tag.set_album_artist("Original album artist");
        tag.set_genre("Original genre");
        tag.set_track(3);
        tag.set_total_tracks(12);
        tag.write_to_path(&path, Version::Id3v24).unwrap();
        let original_bytes = fs::read(&path).unwrap();
        let mut track = track_to_save(&root.0, "track.mp3");
        track.filename = "renamed.mp3".to_string();
        track.title = "Original title".to_string();
        track.artist = "Original artist".to_string();
        track.album = "Original album".to_string();
        track.album_artist = "Original album artist".to_string();
        track.genre = "Original genre".to_string();
        track.track_number = "3".to_string();

        let prepared = prepare_save(0, &track).expect("rename-only save should be staged");

        assert_eq!(prepared.target, root.0.join("renamed.mp3"));
        assert_eq!(fs::read(&path).unwrap(), original_bytes);
        assert_eq!(fs::read(&prepared.staged).unwrap(), original_bytes);
        let staged_tag = Tag::read_from_path(&prepared.staged).unwrap();
        assert_eq!(staged_tag.title(), Some("Original title"));
        assert_eq!(staged_tag.artist(), Some("Original artist"));
        assert_eq!(staged_tag.album(), Some("Original album"));
        assert_eq!(staged_tag.album_artist(), Some("Original album artist"));
        assert_eq!(staged_tag.genre(), Some("Original genre"));
        assert_eq!(staged_tag.track(), Some(3));
        assert_eq!(staged_tag.total_tracks(), Some(12));
        assert_eq!(staged_tag.pictures().count(), 1);
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            assert_eq!(
                fs::metadata(&path).unwrap().ino(),
                fs::metadata(&prepared.staged).unwrap().ino()
            );
        }
    }

    #[test]
    fn preparing_save_preserves_the_tag_version_for_a_filename_only_rename() {
        let root = TestDirectory::new();
        let path = root.0.join("track.mp3");
        let audio = test_audio_payload();
        fs::write(&path, &audio).unwrap();
        let mut tag = Tag::new();
        tag.set_title("Original title");
        tag.set_artist("Original artist");
        tag.set_album("Original album");
        tag.write_to_path(&path, Version::Id3v23).unwrap();
        let original_bytes = fs::read(&path).unwrap();
        let mut track = track_to_save(&root.0, "track.mp3");
        track.filename = "renamed.mp3".to_string();
        track.title = "Original title".to_string();
        track.artist = "Original artist".to_string();
        track.album = "Original album".to_string();

        let prepared = prepare_save(0, &track).expect("rename-only save should be staged");

        assert_eq!(fs::read(&prepared.staged).unwrap(), original_bytes);
        assert_eq!(&fs::read(&prepared.staged).unwrap()[3..6], &[3, 0, 0]);
        assert_eq!(audio_payload(&prepared.staged), audio);
    }

    #[test]
    fn preparing_save_keeps_a_tagless_filename_only_rename_tagless() {
        let root = TestDirectory::new();
        let path = root.0.join("tagless.mp3");
        let audio = test_audio_payload();
        fs::write(&path, &audio).unwrap();
        let mut track = track_to_save(&root.0, "tagless.mp3");
        track.filename = "renamed.mp3".to_string();

        let prepared = prepare_save(0, &track).expect("rename-only save should be staged");

        assert_eq!(fs::read(&prepared.staged).unwrap(), audio);
        assert_eq!(audio_payload(&prepared.staged), audio);
        assert_ne!(&fs::read(&prepared.staged).unwrap()[..3], b"ID3");
    }

    #[test]
    fn rename_only_copy_fallback_preserves_id3v23_bytes() {
        let root = TestDirectory::new();
        let path = root.0.join("track.mp3");
        let staged = root.0.join("staged.mp3");
        fs::write(&path, test_audio_payload()).unwrap();
        let mut tag = Tag::new();
        tag.set_title("Original title");
        tag.set_artist("Original artist");
        tag.set_album("Original album");
        tag.write_to_path(&path, Version::Id3v23).unwrap();
        let original_bytes = fs::read(&path).unwrap();

        stage_rename_only_with(&path, &staged, |_, _| {
            Err(std::io::Error::new(
                std::io::ErrorKind::Unsupported,
                "hard links are unavailable",
            ))
        })
        .expect("copy fallback should stage the file");

        assert_eq!(fs::read(&staged).unwrap(), original_bytes);
        assert_eq!(&fs::read(&staged).unwrap()[3..6], &[3, 0, 0]);
        assert_eq!(audio_payload(&staged), test_audio_payload());
    }

    #[test]
    fn rename_only_copy_fallback_keeps_a_tagless_file_tagless() {
        let root = TestDirectory::new();
        let path = root.0.join("tagless.mp3");
        let staged = root.0.join("staged.mp3");
        let audio = test_audio_payload();
        fs::write(&path, &audio).unwrap();

        stage_rename_only_with(&path, &staged, |_, _| {
            Err(std::io::Error::new(
                std::io::ErrorKind::Unsupported,
                "hard links are unavailable",
            ))
        })
        .expect("copy fallback should stage the file");

        assert_eq!(fs::read(&staged).unwrap(), audio);
        assert_ne!(&fs::read(&staged).unwrap()[..3], b"ID3");
    }

    #[test]
    fn preparing_save_rewrites_when_metadata_changed_even_with_a_rename() {
        let root = TestDirectory::new();
        let path = root.0.join("track.mp3");
        write_tagged_mp3(&path, Vec::new());
        let original_bytes = fs::read(&path).unwrap();
        let mut track = track_to_save(&root.0, "track.mp3");
        track.filename = "renamed.mp3".to_string();
        track.title = "Updated title".to_string();

        let prepared = prepare_save(0, &track).expect("save should be staged");

        assert_eq!(fs::read(&path).unwrap(), original_bytes);
        assert_ne!(fs::read(&prepared.staged).unwrap(), original_bytes);
        let staged_tag = Tag::read_from_path(&prepared.staged).unwrap();
        assert_eq!(staged_tag.title(), Some("Updated title"));
        assert_eq!(audio_payload(&prepared.staged), test_audio_payload());
    }

    #[test]
    fn preparing_save_removes_id3v1_trailer_without_changing_audio() {
        let root = TestDirectory::new();
        let path = root.0.join("v1_and_v2.mp3");
        let audio = test_audio_payload();
        fs::write(&path, &audio).unwrap();

        let mut tag = Tag::new();
        tag.set_title("Old V2 Title");
        tag.set_artist("Old V2 Artist");
        tag.set_album("Old V2 Album");
        tag.write_to_path(&path, Version::Id3v23).unwrap();

        let v1_bytes = id3v1_tag_bytes(
            "Old V1 Title",
            "Old V1 Artist",
            "Old V1 Album",
            "1999",
            "",
            Some(1),
            12,
        );
        let mut file = OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(&v1_bytes).unwrap();
        drop(file);

        assert_eq!(
            v1v2::is_candidate_path(&path).unwrap(),
            v1v2::FormatVersion::Both
        );

        let mut track = track_to_save(&root.0, "v1_and_v2.mp3");
        track.title = "Updated Title".to_string();
        track.artist = "Updated Artist".to_string();
        track.album = "Updated Album".to_string();

        let prepared = prepare_save(0, &track).expect("save should be prepared");

        assert_eq!(
            v1v2::is_candidate_path(&prepared.staged).unwrap(),
            v1v2::FormatVersion::Id3v2
        );
        assert!(!v1::Tag::is_candidate(fs::File::open(&prepared.staged).unwrap()).unwrap());

        let staged_tag = Tag::read_from_path(&prepared.staged).unwrap();
        assert_eq!(staged_tag.title(), Some("Updated Title"));
        assert_eq!(staged_tag.artist(), Some("Updated Artist"));
        assert_eq!(staged_tag.album(), Some("Updated Album"));

        assert_eq!(audio_payload(&prepared.staged), audio);
    }

    #[test]
    fn rename_only_save_preserves_id3v1_bytes() {
        let root = TestDirectory::new();
        let path = root.0.join("v1_track.mp3");
        let mut file_bytes = test_audio_payload();
        file_bytes.extend_from_slice(&id3v1_tag_bytes(
            "Original Title",
            "Original Artist",
            "Original Album",
            "2000",
            "",
            Some(2),
            1,
        ));
        fs::write(&path, &file_bytes).unwrap();

        let mut track = track_to_save(&root.0, "v1_track.mp3");
        track.filename = "renamed_v1.mp3".to_string();
        track.title = "Original Title".to_string();
        track.artist = "Original Artist".to_string();
        track.album = "Original Album".to_string();
        track.track_number = "2".to_string();
        track.genre = "Classic Rock".to_string();

        let prepared = prepare_save(0, &track).expect("rename-only save should be staged");

        assert_eq!(fs::read(&prepared.staged).unwrap(), file_bytes);
        assert_eq!(
            v1v2::is_candidate_path(&prepared.staged).unwrap(),
            v1v2::FormatVersion::Id3v1
        );
    }

    #[cfg(unix)]
    #[test]
    fn preparing_save_falls_back_to_a_copy_for_a_symlinked_source() {
        use std::os::unix::fs::{symlink, MetadataExt};

        let root = TestDirectory::new();
        let real = root.0.join("real.mp3");
        write_tagged_mp3(&real, Vec::new());
        let original_bytes = fs::read(&real).unwrap();
        let link = root.0.join("link.mp3");
        symlink(&real, &link).unwrap();
        let mut track = track_to_save(&root.0, "link.mp3");
        track.filename = "renamed.mp3".to_string();
        track.title = "Original title".to_string();
        track.artist = "Original artist".to_string();
        track.album = "Original album".to_string();

        let prepared = prepare_save(0, &track).expect("save should be staged");

        // The fast path must never link to a symlink node; the fallback stages a
        // byte-identical regular copy and leaves the source untouched.
        let staged_type = fs::symlink_metadata(&prepared.staged).unwrap().file_type();
        assert!(staged_type.is_file());
        assert!(!staged_type.is_symlink());
        assert_ne!(
            fs::metadata(&real).unwrap().ino(),
            fs::metadata(&prepared.staged).unwrap().ino()
        );
        assert_eq!(fs::read(&link).unwrap(), original_bytes);
        assert_eq!(fs::read(&prepared.staged).unwrap(), original_bytes);
        let staged_tag = Tag::read_from_path(&prepared.staged).unwrap();
        assert_eq!(staged_tag.title(), Some("Original title"));
    }

    #[test]
    fn rename_only_save_installs_through_the_existing_transaction() {
        let root = TestDirectory::new();
        let music = root.0.join("music");
        let app_data = root.0.join("app-data");
        fs::create_dir_all(&music).unwrap();
        let path = music.join("track.mp3");
        write_tagged_mp3(&path, Vec::new());
        let original_bytes = fs::read(&path).unwrap();
        let mut track = track_to_save(&music, "track.mp3");
        track.filename = "renamed.mp3".to_string();
        track.title = "Original title".to_string();
        track.artist = "Original artist".to_string();
        track.album = "Original album".to_string();
        let prepared = prepare_save(0, &track).expect("rename-only save should be staged");
        let journal = SaveJournal::from_prepared(std::slice::from_ref(&prepared));
        let journal_path = create_save_journal(&app_data, &journal).unwrap();

        fs::rename(&prepared.original, &prepared.backup).unwrap();
        sync_transaction_directories(&journal).unwrap();
        create_transaction_marker(&journal_path, "installing").unwrap();
        rename_without_replace(&prepared.staged, &prepared.target).unwrap();
        sync_transaction_directories(&journal).unwrap();
        create_transaction_marker(&journal_path, "commit").unwrap();
        cleanup_committed_transaction(&journal_path, &journal).unwrap();

        assert!(!path.exists());
        assert!(!prepared.backup.exists());
        assert!(!prepared.staged.exists());
        assert!(!journal_path.exists());
        assert_eq!(fs::read(&prepared.target).unwrap(), original_bytes);
        let target_tag = Tag::read_from_path(&prepared.target).unwrap();
        assert_eq!(target_tag.title(), Some("Original title"));
        assert_eq!(audio_payload(&prepared.target), test_audio_payload());
    }

    #[test]
    fn recovers_a_crash_during_a_rename_only_backup() {
        let root = TestDirectory::new();
        let music = root.0.join("music");
        let app_data = root.0.join("app-data");
        fs::create_dir_all(&music).unwrap();
        let path = music.join("track.mp3");
        write_tagged_mp3(&path, Vec::new());
        let original_bytes = fs::read(&path).unwrap();
        let mut track = track_to_save(&music, "track.mp3");
        track.filename = "renamed.mp3".to_string();
        track.title = "Original title".to_string();
        track.artist = "Original artist".to_string();
        track.album = "Original album".to_string();
        let prepared = prepare_save(0, &track).expect("rename-only save should be staged");
        let journal = SaveJournal::from_prepared(std::slice::from_ref(&prepared));
        let journal_path = create_save_journal(&app_data, &journal).unwrap();

        fs::rename(&prepared.original, &prepared.backup).unwrap();
        recover_save_transactions(&app_data).unwrap();

        assert_eq!(fs::read(&path).unwrap(), original_bytes);
        assert!(!prepared.backup.exists());
        assert!(!prepared.staged.exists());
        assert!(!prepared.target.exists());
        assert!(!journal_path.exists());
    }

    #[test]
    fn finishes_a_committed_rename_only_save_crash() {
        let root = TestDirectory::new();
        let music = root.0.join("music");
        let app_data = root.0.join("app-data");
        fs::create_dir_all(&music).unwrap();
        let path = music.join("track.mp3");
        write_tagged_mp3(&path, Vec::new());
        let original_bytes = fs::read(&path).unwrap();
        let mut track = track_to_save(&music, "track.mp3");
        track.filename = "renamed.mp3".to_string();
        track.title = "Original title".to_string();
        track.artist = "Original artist".to_string();
        track.album = "Original album".to_string();
        let prepared = prepare_save(0, &track).expect("rename-only save should be staged");
        let journal = SaveJournal::from_prepared(std::slice::from_ref(&prepared));
        let journal_path = create_save_journal(&app_data, &journal).unwrap();

        fs::rename(&prepared.original, &prepared.backup).unwrap();
        create_transaction_marker(&journal_path, "installing").unwrap();
        rename_without_replace(&prepared.staged, &prepared.target).unwrap();
        create_transaction_marker(&journal_path, "commit").unwrap();
        recover_save_transactions(&app_data).unwrap();

        assert!(!path.exists());
        assert!(!prepared.backup.exists());
        assert!(!journal_path.exists());
        assert_eq!(fs::read(&prepared.target).unwrap(), original_bytes);
    }

    #[test]
    fn rename_only_saves_support_a_prepared_filename_swap() {
        let root = TestDirectory::new();
        let music = root.0.join("music");
        fs::create_dir_all(&music).unwrap();
        let first_path = music.join("A.mp3");
        let second_path = music.join("B.mp3");
        let audio = test_audio_payload();
        fs::write(&first_path, &audio).unwrap();
        let mut tag_a = Tag::new();
        tag_a.set_title("Title A");
        tag_a.write_to_path(&first_path, Version::Id3v24).unwrap();
        fs::write(&second_path, &audio).unwrap();
        let mut tag_b = Tag::new();
        tag_b.set_title("Title B");
        tag_b.write_to_path(&second_path, Version::Id3v24).unwrap();
        let first_bytes = fs::read(&first_path).unwrap();
        let second_bytes = fs::read(&second_path).unwrap();
        assert_ne!(first_bytes, second_bytes);
        let mut first = track_to_save(&music, "A.mp3");
        first.filename = "B.mp3".to_string();
        first.title = "Title A".to_string();
        let mut second = track_to_save(&music, "B.mp3");
        second.filename = "A.mp3".to_string();
        second.title = "Title B".to_string();
        let first_save = prepare_save(0, &first).expect("rename-only save should be staged");
        let second_save = prepare_save(1, &second).expect("rename-only save should be staged");

        for save in [&first_save, &second_save] {
            fs::rename(&save.original, &save.backup).unwrap();
        }
        rename_without_replace(&first_save.staged, &first_save.target).unwrap();
        rename_without_replace(&second_save.staged, &second_save.target).unwrap();

        assert_eq!(fs::read(&second_path).unwrap(), first_bytes);
        assert_eq!(fs::read(&first_path).unwrap(), second_bytes);
        assert_eq!(
            Tag::read_from_path(&second_path).unwrap().title(),
            Some("Title A")
        );
        assert_eq!(
            Tag::read_from_path(&first_path).unwrap().title(),
            Some("Title B")
        );
        assert!(first_save.backup.exists());
        assert!(second_save.backup.exists());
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
    fn transaction_candidates_are_process_scoped_and_do_not_probe_occupancy() {
        let root = TestDirectory::new();
        let first = transaction_path(&root.0, ".staged").unwrap();
        fs::write(&first, b"occupied").unwrap();
        let second = transaction_path(&root.0, ".staged").unwrap();

        assert_ne!(first, second);
        assert!(first
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with(&format!(".vauta-{}-", std::process::id())));
        assert_eq!(fs::read(first).unwrap(), b"occupied");
        assert!(!second.exists());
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

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_directory_sync_flushes_an_openable_directory() {
        let root = TestDirectory::new();
        super::sync_directory(&root.0).unwrap();
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_directory_sync_reports_a_missing_directory() {
        let root = TestDirectory::new();
        let missing = root.0.join("missing");
        let error = super::sync_directory(&missing).unwrap_err();
        assert!(error.contains("Could not open folder"), "{error}");
    }

    #[test]
    fn parsed_tag_cache_serves_repeated_lookups_from_memory() {
        let mut cache = ParsedTagCache::default();
        let tag = empty_cached_metadata();
        cache.insert(
            "/music/track.mp3".to_string(),
            test_fingerprint(1234, UNIX_EPOCH),
            tag.clone(),
            None,
            512,
        );

        let (first, _) = cache
            .lookup("/music/track.mp3", &test_fingerprint(1234, UNIX_EPOCH))
            .expect("first lookup should hit");
        let (second, _) = cache
            .lookup("/music/track.mp3", &test_fingerprint(1234, UNIX_EPOCH))
            .expect("second lookup should hit");

        assert!(Arc::ptr_eq(&first, &second));
    }

    #[test]
    fn parsed_tag_cache_misses_and_removes_entries_on_a_fingerprint_change() {
        let mut cache = ParsedTagCache::default();
        cache.insert(
            "/music/track.mp3".to_string(),
            test_fingerprint(1234, UNIX_EPOCH),
            empty_cached_metadata(),
            None,
            512,
        );

        assert!(cache
            .lookup("/music/track.mp3", &test_fingerprint(1234, UNIX_EPOCH))
            .is_some());
        assert!(cache
            .lookup("/music/track.mp3", &test_fingerprint(1235, UNIX_EPOCH))
            .is_none());
        assert!(
            cache
                .lookup(
                    "/music/track.mp3",
                    &test_fingerprint(1234, UNIX_EPOCH + Duration::from_secs(1))
                )
                .is_none(),
            "the stale entry must be removed after a fingerprint mismatch"
        );
        assert!(cache
            .lookup("/music/track.mp3", &test_fingerprint(1234, UNIX_EPOCH))
            .is_none());
    }

    #[test]
    fn parsed_tag_cache_evicts_the_least_recently_used_entry() {
        let mut cache = ParsedTagCache::default();
        for index in 0..MAX_PARSED_TAG_CACHE_ENTRIES {
            cache.insert(
                format!("/music/track-{index}.mp3"),
                test_fingerprint(1, UNIX_EPOCH),
                empty_cached_metadata(),
                None,
                512,
            );
        }
        assert_eq!(cache.entries.len(), MAX_PARSED_TAG_CACHE_ENTRIES);

        cache.insert(
            "/music/one-too-many.mp3".to_string(),
            test_fingerprint(1, UNIX_EPOCH),
            empty_cached_metadata(),
            None,
            512,
        );

        assert_eq!(cache.entries.len(), MAX_PARSED_TAG_CACHE_ENTRIES);
        assert!(!cache.entries.contains_key("/music/track-0.mp3"));
    }

    #[test]
    fn parsed_tag_cache_bounds_retained_bytes() {
        let mut cache = ParsedTagCache::default();
        let entry_bytes = MAX_PARSED_TAG_CACHE_BYTES / 2 + 1;

        cache.insert(
            "/music/first.mp3".to_string(),
            test_fingerprint(1, UNIX_EPOCH),
            empty_cached_metadata(),
            None,
            entry_bytes,
        );
        cache.insert(
            "/music/second.mp3".to_string(),
            test_fingerprint(2, UNIX_EPOCH),
            empty_cached_metadata(),
            None,
            entry_bytes,
        );

        assert_eq!(cache.entries.len(), 1);
        assert!(cache.retained_bytes <= MAX_PARSED_TAG_CACHE_BYTES);
    }

    #[test]
    fn parsed_tag_cache_rejects_an_individually_oversized_entry() {
        let mut cache = ParsedTagCache::default();

        cache.insert(
            "/music/oversized.mp3".to_string(),
            test_fingerprint(1, UNIX_EPOCH),
            empty_cached_metadata(),
            None,
            MAX_PARSED_TAG_CACHE_BYTES + 1,
        );

        assert!(cache.entries.is_empty());
        assert_eq!(cache.retained_bytes, 0);
    }

    #[test]
    fn parsed_tag_weight_counts_every_owned_frame_payload() {
        const PAYLOAD_SIZE: usize = 1_048_576;
        let mut tag = Tag::new();
        tag.add_frame(ExtendedText {
            description: "description".to_string(),
            value: "x".repeat(PAYLOAD_SIZE),
        });
        tag.add_frame(Lyrics {
            lang: "eng".to_string(),
            description: "lyrics".to_string(),
            text: "y".repeat(PAYLOAD_SIZE),
        });
        tag.add_frame(Private {
            owner_identifier: "vauta.test".to_string(),
            private_data: vec![1; PAYLOAD_SIZE],
        });
        tag.add_frame(Picture {
            mime_type: "image/jpeg".to_string(),
            picture_type: PictureType::CoverFront,
            description: String::new(),
            data: vec![2; PAYLOAD_SIZE],
        });
        tag.add_frame(Frame::with_content(
            "XVAU",
            Content::Unknown(Unknown {
                data: vec![3; PAYLOAD_SIZE],
                version: Version::Id3v24,
            }),
        ));
        tag.add_frame(Chapter {
            element_id: "chapter".to_string(),
            start_time: 0,
            end_time: 1,
            start_offset: u32::MAX,
            end_offset: u32::MAX,
            frames: vec![Frame::with_content(
                "TIT2",
                Content::Text("z".repeat(PAYLOAD_SIZE)),
            )],
        });

        let retained = retained_tag_bytes(&tag).expect("known frame types should be measurable");

        assert!(
            retained >= PAYLOAD_SIZE * 6,
            "retained byte weight was {retained}"
        );
    }

    #[test]
    fn parsed_tag_cache_invalidate_forces_a_miss() {
        let mut cache = ParsedTagCache::default();
        cache.insert(
            "/music/track.mp3".to_string(),
            test_fingerprint(1, UNIX_EPOCH),
            empty_cached_metadata(),
            None,
            512,
        );
        assert!(cache
            .lookup("/music/track.mp3", &test_fingerprint(1, UNIX_EPOCH))
            .is_some());

        cache.invalidate("/music/track.mp3");

        assert!(cache
            .lookup("/music/track.mp3", &test_fingerprint(1, UNIX_EPOCH))
            .is_none());
    }

    #[test]
    fn parsed_tag_cache_does_not_reinsert_an_inflight_read_after_invalidation() {
        let root = TestDirectory::new();
        let path = root.0.join("track.mp3");
        let replacement_path = root.0.join("replacement.mp3");
        let original_cover = jpeg_bytes(24, 24);
        let mut replacement_cover = original_cover.clone();
        let changed_byte = replacement_cover.len() / 2;
        replacement_cover[changed_byte] ^= 1;
        write_tagged_mp3(&path, vec![front_cover(original_cover.clone())]);
        write_tagged_mp3(
            &replacement_path,
            vec![front_cover(replacement_cover.clone())],
        );
        let replacement_bytes = fs::read(&replacement_path).unwrap();
        let original_metadata = fs::metadata(&path).unwrap();
        let original_modified = original_metadata.modified().unwrap();
        assert_eq!(replacement_bytes.len() as u64, original_metadata.len());

        let cache = Mutex::new(ParsedTagCache::default());
        let parsed = Barrier::new(2);
        let resume = Barrier::new(2);
        let path_string = path.to_string_lossy().to_string();
        let stale_result = std::thread::scope(|scope| {
            let worker = scope.spawn(|| {
                parsed_tag_from_cache_with(&path_string, &cache, |path| {
                    let tag = read_parsed_tag(path)?;
                    parsed.wait();
                    resume.wait();
                    Ok(tag)
                })
            });

            parsed.wait();
            let mut file = OpenOptions::new()
                .write(true)
                .truncate(true)
                .open(&path)
                .unwrap();
            file.write_all(&replacement_bytes).unwrap();
            file.sync_all().unwrap();
            file.set_modified(original_modified).unwrap();
            assert_eq!(fs::metadata(&path).unwrap().len(), original_metadata.len());
            assert_eq!(
                fs::metadata(&path).unwrap().modified().unwrap(),
                original_modified
            );
            cache.lock().unwrap().invalidate(&path_string);
            resume.wait();

            worker.join().unwrap().unwrap()
        });

        assert_eq!(stale_result.1, Some(artwork_cache_key(&original_cover)));
        assert!(!cache.lock().unwrap().entries.contains_key(&path_string));

        let (replacement, replacement_key) =
            parsed_tag_from_cache_with(&path_string, &cache, read_parsed_tag).unwrap();
        let (cached, cached_key) =
            parsed_tag_from_cache_with(&path_string, &cache, read_parsed_tag).unwrap();
        assert_eq!(replacement_key, Some(artwork_cache_key(&replacement_cover)));
        assert_eq!(cached_key, replacement_key);
        assert!(Arc::ptr_eq(&replacement, &cached));
    }

    #[test]
    fn parsed_tag_cache_reuses_a_parsed_tag_for_the_same_file() {
        let root = TestDirectory::new();
        let path = root.0.join("track.mp3");
        let cover = jpeg_bytes(24, 24);
        write_tagged_mp3(&path, vec![front_cover(cover.clone())]);
        let path_string = path.to_string_lossy().to_string();

        let (first, first_key) = parsed_tag_from_cache(&path_string).unwrap();
        let (second, second_key) = parsed_tag_from_cache(&path_string).unwrap();

        assert_eq!(first.title(), second.title());
        assert_eq!(first.artwork().unwrap(), cover);
        assert_eq!(first_key, Some(artwork_cache_key(&cover)));
        assert_eq!(first_key, second_key);
    }

    #[test]
    fn parsed_tag_cache_never_serves_stale_artwork_after_a_rewrite() {
        let root = TestDirectory::new();
        let path = root.0.join("track.mp3");
        let original_cover = jpeg_bytes(24, 24);
        let audio = write_tagged_mp3(&path, vec![front_cover(original_cover.clone())]);
        let original_modified = fs::metadata(&path).unwrap().modified().unwrap();
        let path_string = path.to_string_lossy().to_string();

        let (first, first_key) = parsed_tag_from_cache(&path_string).unwrap();
        assert_eq!(first.artwork().unwrap(), original_cover);
        assert_eq!(first_key, Some(artwork_cache_key(&original_cover)));

        // Simulate a committed save: the file at the same path now holds a
        // different tag and a different fingerprint.
        let replacement_cover = jpeg_bytes(32, 32);
        let mut tag = Tag::read_from_path(&path).unwrap();
        tag.remove_all_pictures();
        tag.add_frame(front_cover(replacement_cover.clone()));
        tag.write_to_path(&path, Version::Id3v24).unwrap();
        fs::File::open(&path)
            .unwrap()
            .set_modified(original_modified + Duration::from_secs(1))
            .unwrap();

        let (second, second_key) = parsed_tag_from_cache(&path_string).unwrap();
        assert_eq!(second.artwork().unwrap(), replacement_cover);
        assert_eq!(second_key, Some(artwork_cache_key(&replacement_cover)));
        assert_eq!(audio_payload(&path), audio);
    }

    #[cfg(unix)]
    #[test]
    fn parsed_tag_cache_misses_when_a_rename_swaps_same_size_files_with_equal_mtimes() {
        let root = TestDirectory::new();
        let first = root.0.join("first.mp3");
        let second = root.0.join("second.mp3");
        let first_cover = jpeg_bytes(24, 24);
        let mut second_cover = first_cover.clone();
        let last = second_cover.len() - 1;
        second_cover[last] ^= 0xff;
        write_tagged_mp3(&first, vec![front_cover(first_cover.clone())]);
        write_tagged_mp3(&second, vec![front_cover(second_cover.clone())]);
        let modified = fs::metadata(&first).unwrap().modified().unwrap();
        fs::File::open(&second)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        assert_eq!(
            fs::metadata(&first).unwrap().len(),
            fs::metadata(&second).unwrap().len()
        );
        let cache = Mutex::new(ParsedTagCache::default());
        let first_string = first.to_string_lossy().to_string();

        let (before, _) =
            parsed_tag_from_cache_with(&first_string, &cache, read_parsed_tag).unwrap();
        assert_eq!(before.artwork().unwrap(), first_cover);

        // rename(2) keeps each file's length and mtime, so only the inode
        // distinguishes what the path names afterward.
        let parked = root.0.join("parked.mp3");
        fs::rename(&first, &parked).unwrap();
        fs::rename(&second, &first).unwrap();

        let (after, _) =
            parsed_tag_from_cache_with(&first_string, &cache, read_parsed_tag).unwrap();
        assert_eq!(after.artwork().unwrap(), second_cover);
    }

    #[test]
    fn parsed_tag_cache_does_not_cache_a_missing_path() {
        let root = TestDirectory::new();
        let path = root.0.join("missing.mp3");

        let error = parsed_tag_from_cache(&path.to_string_lossy()).unwrap_err();

        assert!(error.contains("Could not read ID3 tags"), "{error}");
    }

    #[test]
    fn clipboard_text_is_explicitly_bounded() {
        assert!(validate_clipboard_text("Title\tArtist").is_ok());
        assert_eq!(
            validate_clipboard_text(&"x".repeat(MAX_CLIPBOARD_TEXT_BYTES + 1)).unwrap_err(),
            "Clipboard text is larger than 4 MiB."
        );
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
    fn committed_result_keeps_partial_preparation_failures_separate() {
        let root = TestDirectory::new();
        let prepared = vec![
            prepared_save(&root.0, 0, "saved-a.mp3"),
            prepared_save(&root.0, 2, "saved-b.mp3"),
        ];
        let failed = vec![SaveFailure {
            kind: SaveFailureKind::Other,
            observed_source_revision: None,
            index: 1,
            filename: "failed.mp3".to_string(),
            error: "Could not stage file".to_string(),
        }];

        let result = committed_save_result(&prepared, failed);

        assert_eq!(
            result
                .successful
                .iter()
                .map(|save| save.index)
                .collect::<Vec<_>>(),
            vec![0, 2]
        );
        assert_eq!(result.failed.len(), 1);
        assert_eq!(result.failed[0].index, 1);
        assert_eq!(result.failed[0].error, "Could not stage file");
    }

    #[test]
    fn transaction_abort_reports_every_prepared_track_as_unsaved() {
        let root = TestDirectory::new();
        let tracks = vec![
            track_to_save(&root.0, "failed-preparation.mp3"),
            track_to_save(&root.0, "rolled-back.mp3"),
            track_to_save(&root.0, "root-failure.mp3"),
        ];
        let prepared = vec![
            prepared_save(&root.0, 1, "rolled-back.mp3"),
            prepared_save(&root.0, 2, "root-failure.mp3"),
        ];
        let failed = vec![SaveFailure {
            kind: SaveFailureKind::Other,
            observed_source_revision: None,
            index: 0,
            filename: tracks[0].filename.clone(),
            error: "Could not stage file".to_string(),
        }];
        let root_error = "Could not install the prepared replacement file: disk disconnected. Some files could not be restored: disk disconnected.".to_string();

        let result =
            transaction_failure_result(&tracks, &prepared, failed, Some(2), root_error.clone());

        assert!(result.successful.is_empty());
        assert_eq!(result.failed.len(), tracks.len());
        assert_eq!(
            result
                .failed
                .iter()
                .find(|failure| failure.index == 0)
                .unwrap()
                .error,
            "Could not stage file"
        );
        let rolled_back = result
            .failed
            .iter()
            .find(|failure| failure.index == 1)
            .unwrap();
        assert_eq!(
            rolled_back.error,
            "Not saved because the batch failed. See the detailed failure."
        );
        assert!(rolled_back.error.len() < 128);
        assert_eq!(
            result
                .failed
                .iter()
                .find(|failure| failure.index == 2)
                .unwrap()
                .error,
            root_error
        );
    }

    #[test]
    fn recovers_a_crash_during_backup_without_deleting_a_swap_source() {
        let root = TestDirectory::new();
        let music = root.0.join("music");
        let app_data = root.0.join("app-data");
        fs::create_dir_all(&music).unwrap();
        let journal = swap_journal(&music);
        write(&journal.entries[0].original, "original A");
        write(&journal.entries[1].original, "original B");
        write(&journal.entries[0].staged, "replacement A");
        write(&journal.entries[1].staged, "replacement B");
        let journal_path = create_save_journal(&app_data, &journal).unwrap();

        fs::rename(&journal.entries[0].original, &journal.entries[0].backup).unwrap();
        recover_save_transactions(&app_data).unwrap();

        assert_eq!(
            fs::read_to_string(&journal.entries[0].original).unwrap(),
            "original A"
        );
        assert_eq!(
            fs::read_to_string(&journal.entries[1].original).unwrap(),
            "original B"
        );
        assert!(!journal.entries[0].backup.exists());
        assert!(!journal.entries[0].staged.exists());
        assert!(!journal.entries[1].staged.exists());
        assert!(!journal_path.exists());
    }

    #[test]
    fn rolls_back_a_crash_during_swap_installation() {
        let root = TestDirectory::new();
        let music = root.0.join("music");
        let app_data = root.0.join("app-data");
        fs::create_dir_all(&music).unwrap();
        let journal = swap_journal(&music);
        write(&journal.entries[0].original, "original A");
        write(&journal.entries[1].original, "original B");
        write(&journal.entries[0].staged, "replacement A");
        write(&journal.entries[1].staged, "replacement B");
        let journal_path = create_save_journal(&app_data, &journal).unwrap();
        for entry in &journal.entries {
            fs::rename(&entry.original, &entry.backup).unwrap();
        }
        create_transaction_marker(&journal_path, "installing").unwrap();
        fs::rename(&journal.entries[0].staged, &journal.entries[0].target).unwrap();

        recover_save_transactions(&app_data).unwrap();

        assert_eq!(
            fs::read_to_string(&journal.entries[0].original).unwrap(),
            "original A"
        );
        assert_eq!(
            fs::read_to_string(&journal.entries[1].original).unwrap(),
            "original B"
        );
        assert!(!journal.entries[0].backup.exists());
        assert!(!journal.entries[1].backup.exists());
        assert!(!journal_path.exists());
    }

    #[test]
    fn finishes_cleanup_after_a_committed_save_crash() {
        let root = TestDirectory::new();
        let music = root.0.join("music");
        let app_data = root.0.join("app-data");
        fs::create_dir_all(&music).unwrap();
        let entry = SaveJournalEntry {
            original: music.join("A.mp3"),
            target: music.join("A.mp3"),
            staged: music.join(".a.staged"),
            backup: music.join(".a.backup"),
        };
        let journal = SaveJournal {
            entries: vec![entry],
        };
        write(&journal.entries[0].original, "original");
        write(&journal.entries[0].staged, "replacement");
        let journal_path = create_save_journal(&app_data, &journal).unwrap();
        fs::rename(&journal.entries[0].original, &journal.entries[0].backup).unwrap();
        create_transaction_marker(&journal_path, "installing").unwrap();
        fs::rename(&journal.entries[0].staged, &journal.entries[0].target).unwrap();
        create_transaction_marker(&journal_path, "commit").unwrap();

        recover_save_transactions(&app_data).unwrap();

        assert_eq!(
            fs::read_to_string(&journal.entries[0].target).unwrap(),
            "replacement"
        );
        assert!(!journal.entries[0].backup.exists());
        assert!(!journal_path.exists());
    }

    #[test]
    fn retains_the_journal_when_rollback_cannot_restore_an_original() {
        let root = TestDirectory::new();
        let music = root.0.join("music");
        let app_data = root.0.join("app-data");
        fs::create_dir_all(&music).unwrap();
        let entry = SaveJournalEntry {
            original: music.join("A.mp3"),
            target: music.join("A.mp3"),
            staged: music.join(".a.staged"),
            backup: music.join(".a.backup"),
        };
        let journal = SaveJournal {
            entries: vec![entry],
        };
        write(&journal.entries[0].original, "unexpected occupant");
        write(&journal.entries[0].backup, "original");
        write(&journal.entries[0].staged, "replacement");
        let journal_path = create_save_journal(&app_data, &journal).unwrap();

        let error = recover_save_transactions(&app_data).unwrap_err();

        assert!(error.contains("already exists"));
        assert_eq!(
            fs::read_to_string(&journal.entries[0].backup).unwrap(),
            "original"
        );
        assert!(journal_path.exists());
    }

    #[test]
    fn recovery_returns_error_for_a_truncated_journal() {
        // Simulates a torn write: power loss mid-write leaves a partial JSON
        // file that serde_json::from_slice rejects.  The function must return
        // Err (not panic) and must not delete the corrupt file so a future
        // startup can still inspect or retry it.
        let root = TestDirectory::new();
        let app_data = root.0.join("app-data");
        let txn_dir = app_data.join("save-transactions");
        fs::create_dir_all(&txn_dir).unwrap();
        // Write a truncated / invalid JSON payload – no valid SaveJournal here.
        let journal_path = txn_dir.join("0000000000000.journal");
        fs::write(&journal_path, b"{\"entries\":[{").unwrap();

        let error = recover_save_transactions(&app_data).unwrap_err();

        assert!(
            error.contains("Could not read the contents of save recovery record"),
            "unexpected error: {error}"
        );
        // The corrupt file must be retained for manual inspection / next-startup retry.
        assert!(journal_path.exists());
    }

    #[test]
    fn recovery_continues_past_a_corrupt_journal_to_clean_up_a_valid_one() {
        // A truncated journal must not stop the recovery loop.  A second,
        // well-formed committed journal in the same directory must still be
        // cleaned up, proving per-journal error collection works end-to-end.
        let root = TestDirectory::new();
        let music = root.0.join("music");
        let app_data = root.0.join("app-data");
        fs::create_dir_all(&music).unwrap();

        // Journal 1: corrupt (sorts before .vauta-... by name in ASCII).
        let txn_dir = app_data.join("save-transactions");
        fs::create_dir_all(&txn_dir).unwrap();
        let corrupt_path = txn_dir.join(".a-corrupt.journal");
        fs::write(&corrupt_path, b"{bad json}").unwrap();

        // Journal 2: a cleanly committed transaction (sorts after journal 1).
        let entry = SaveJournalEntry {
            original: music.join("B.mp3"),
            target: music.join("B.mp3"),
            staged: music.join(".b.staged"),
            backup: music.join(".b.backup"),
        };
        let journal = SaveJournal {
            entries: vec![entry],
        };
        // Simulate the committed state: target exists, backup + staged linger.
        write(&journal.entries[0].target, "replacement");
        write(&journal.entries[0].backup, "original");
        write(&journal.entries[0].staged, "replacement");
        let valid_journal_path = create_save_journal(&app_data, &journal).unwrap();
        create_transaction_marker(&valid_journal_path, "commit").unwrap();
        assert!(
            corrupt_path < valid_journal_path,
            "corrupt journal must sort before valid journal to test continuation"
        );

        // Recovery must fail overall (corrupt journal) but still clean up the
        // valid committed transaction.
        let error = recover_save_transactions(&app_data).unwrap_err();

        assert!(
            error.contains("Could not read the contents of save recovery record"),
            "unexpected error: {error}"
        );
        // The corrupt journal stays on disk.
        assert!(corrupt_path.exists());
        // The valid journal and its leftover files were cleaned up.
        assert!(!journal.entries[0].backup.exists());
        assert!(!journal.entries[0].staged.exists());
        assert!(!valid_journal_path.exists());
    }

    #[test]
    fn startup_recovery_fails_closed_after_attempting_each_transaction_protocol() {
        let root = TestDirectory::new();
        let app_data = root.0.join("app-data");
        let save_directory = app_data.join(SAVE_TRANSACTION_DIR);
        let rename_directory = app_data.join("filename-rename-transactions");
        fs::create_dir_all(&save_directory).unwrap();
        fs::create_dir_all(&rename_directory).unwrap();
        fs::write(save_directory.join("broken.journal"), b"{broken save").unwrap();
        fs::write(rename_directory.join("broken.journal"), b"{broken rename").unwrap();

        let status = recover_startup_transactions(&app_data);

        assert!(status.blocked);
        assert_eq!(status.issues.len(), 2);
        assert_eq!(status.issues[0].workflow, "save");
        assert!(status.issues[0]
            .message
            .contains("Could not read the contents of save recovery record"));
        assert_eq!(status.issues[1].workflow, "filenameRename");
        assert!(status.issues[1]
            .message
            .contains("Could not read the contents of filename recovery record"));
        assert!(save_directory.join("broken.journal").exists());
        assert!(rename_directory.join("broken.journal").exists());
    }

    #[test]
    fn startup_recovery_state_unlocks_only_after_a_clean_retry() {
        let root = TestDirectory::new();
        let app_data = root.0.join("app-data");
        let save_directory = app_data.join(SAVE_TRANSACTION_DIR);
        fs::create_dir_all(&save_directory).unwrap();
        let journal_path = save_directory.join("broken.journal");
        fs::write(&journal_path, b"{broken save").unwrap();
        let recovery = StartupRecoveryState::default();
        recovery
            .initialize(app_data.clone(), recover_startup_transactions(&app_data))
            .unwrap();

        assert!(recovery.ensure_ready().is_err());
        let still_blocked = recover_startup_transactions(&app_data);
        recovery.replace_status(still_blocked).unwrap();
        assert!(recovery.ensure_ready().is_err());

        fs::remove_file(journal_path).unwrap();
        let recovered = recover_startup_transactions(&app_data);
        assert!(!recovered.blocked);
        recovery.replace_status(recovered).unwrap();
        recovery.ensure_ready().unwrap();
    }

    #[test]
    fn startup_recovery_messages_are_utf8_safe_and_bounded() {
        let message = "é".repeat(MAX_STARTUP_RECOVERY_MESSAGE_BYTES);

        let bounded = bounded_recovery_message(message);

        assert!(bounded.len() <= MAX_STARTUP_RECOVERY_MESSAGE_BYTES);
        assert!(bounded.ends_with('…'));
        assert!(std::str::from_utf8(bounded.as_bytes()).is_ok());
    }

    #[test]
    fn preparation_recovery_removes_only_recorded_staging_files() {
        let root = TestDirectory::new();
        let app_data = root.0.join("app-data");
        let music = root.0.join("music");
        fs::create_dir_all(&music).unwrap();
        let recorded = music.join(".vauta-recorded.staged");
        let unknown = music.join(".vauta-unknown.staged");
        write(&recorded, "recorded");
        write(&unknown, "unknown");
        let manifest = create_save_preparation_manifest(&app_data, vec![recorded.clone()]).unwrap();

        recover_save_preparations(&app_data).unwrap();

        assert!(!recorded.exists());
        assert!(unknown.exists());
        assert!(!manifest.exists());
    }

    #[test]
    fn preparation_guard_retains_recovery_authority_during_a_panic() {
        let root = TestDirectory::new();
        let manifest = create_save_preparation_manifest(&root.0, Vec::new()).unwrap();

        let _ = std::panic::catch_unwind({
            let manifest = manifest.clone();
            move || {
                let _guard = SavePreparationGuard(Some(manifest));
                panic!("injected staging panic");
            }
        });

        assert!(manifest.exists());
    }

    #[test]
    fn corrupt_preparation_manifest_blocks_startup_recovery() {
        let root = TestDirectory::new();
        let directory = root.0.join("app-data").join(SAVE_PREPARATION_DIR);
        fs::create_dir_all(&directory).unwrap();
        fs::write(directory.join("broken.preparation"), b"{broken").unwrap();

        let status = recover_startup_transactions(&root.0.join("app-data"));

        assert!(status.blocked);
        assert_eq!(status.issues[0].workflow, "savePreparation");
    }

    #[test]
    fn session_registry_rejects_unknown_files_and_follows_renames() {
        let root = TestDirectory::new();
        let original = root.0.join("original.mp3");
        let renamed = root.0.join("renamed.mp3");
        fs::write(&original, b"audio").unwrap();
        fs::write(&renamed, b"audio").unwrap();
        let registry = SessionFileRegistry::default();

        assert!(registry.authorize(&original).is_err());
        registry.register(&original).unwrap();
        let canonical_original = registry.authorize(&original).unwrap();
        let canonical_renamed = renamed.canonicalize().unwrap();
        replace_registered_file_after_commit(&registry, &canonical_original, &renamed).unwrap();

        assert!(registry.authorize(&original).is_err());
        assert_eq!(registry.authorize(&renamed).unwrap(), canonical_renamed);
    }

    #[test]
    fn committed_registry_update_reports_a_missing_target_without_revoking_the_original() {
        let root = TestDirectory::new();
        let original = root.0.join("original.mp3");
        let missing = root.0.join("missing.mp3");
        fs::write(&original, b"audio").unwrap();
        let registry = SessionFileRegistry::default();
        registry.register(&original).unwrap();

        let error = replace_registered_file_after_commit(&registry, &original, &missing)
            .expect_err("a missing committed target must be observable");

        assert!(error.contains("Could not inspect committed file"));
        assert_eq!(
            registry.authorize(&original).unwrap(),
            original.canonicalize().unwrap()
        );
        assert!(registry.authorize(&missing).is_err());
    }

    #[test]
    fn mutation_lifecycle_defers_exit_until_the_active_operation_finishes() {
        let coordinator = FileMutationCoordinator::default();
        coordinator.begin(FileMutationKind::Save).unwrap();
        assert!(coordinator.request_exit().unwrap());
        assert!(coordinator.finish(FileMutationKind::Save));
        assert!(!coordinator.request_exit().unwrap());
    }

    #[test]
    fn filename_rename_is_refused_while_an_import_is_running_or_queued() {
        let mutations = FileMutationCoordinator::default();
        let imports = ImportCoordinator::default();
        let request = |job_id: &str| ImportRequest {
            paths: Vec::new(),
            job_id: job_id.to_string(),
        };

        assert!(imports.enqueue(request("first")).unwrap());
        let error = mutations.begin_filename_rename(&imports).unwrap_err();
        assert_eq!(error, "Finish importing before renaming files.");
        assert!(!mutations
            .is_active(FileMutationKind::FilenameRename)
            .unwrap());
        mutations.begin(FileMutationKind::Save).unwrap();
        assert!(!mutations.finish(FileMutationKind::Save));

        assert!(imports.next_request().unwrap().is_some());
        assert!(!imports.enqueue(request("queued")).unwrap());
        assert!(mutations.begin_filename_rename(&imports).is_err());
        assert!(imports.next_request().unwrap().is_some());
        assert!(mutations.begin_filename_rename(&imports).is_err());

        assert!(imports.next_request().unwrap().is_none());
        mutations.begin_filename_rename(&imports).unwrap();
        assert!(mutations
            .is_active(FileMutationKind::FilenameRename)
            .unwrap());
        assert!(mutations.begin_filename_rename(&imports).is_err());
    }

    #[test]
    fn imports_are_refused_while_a_filename_rename_is_active() {
        let mutations = FileMutationCoordinator::default();
        let imports = ImportCoordinator::default();
        let request = || ImportRequest {
            paths: Vec::new(),
            job_id: "late".to_string(),
        };

        mutations.begin_filename_rename(&imports).unwrap();
        let error = mutations.enqueue_import(&imports, request()).unwrap_err();
        assert_eq!(
            error,
            "Wait for the filename rename to finish, then open the files again."
        );
        assert!(imports.next_request().unwrap().is_none());

        mutations.finish(FileMutationKind::FilenameRename);
        assert!(mutations.enqueue_import(&imports, request()).unwrap());

        // A save does not move paths, so imports may queue during one.
        assert!(imports.next_request().unwrap().is_some());
        assert!(imports.next_request().unwrap().is_none());
        mutations.begin(FileMutationKind::Save).unwrap();
        assert!(mutations.enqueue_import(&imports, request()).unwrap());
    }

    #[test]
    fn import_reservation_failure_revokes_session_authority() {
        let root = TestDirectory::new();
        let path = root.0.join("track.mp3");
        fs::write(&path, b"audio").unwrap();
        let registry = SessionFileRegistry::default();
        let coordinator = ImportCoordinator::default();
        let poisoned = coordinator.inner.clone();

        let _ = std::panic::catch_unwind(move || {
            let _guard = poisoned.lock().unwrap();
            panic!("poison import coordinator");
        });

        assert!(reserve_import_candidate(&registry, &coordinator, &path).is_err());
        assert!(registry.authorize(&path).is_err());
    }

    #[test]
    fn rejected_import_keeps_authority_for_an_already_open_track() {
        let root = TestDirectory::new();
        let open = root.0.join("open.mp3");
        let fresh = root.0.join("fresh.mp3");
        fs::write(&open, b"audio").unwrap();
        fs::write(&fresh, b"audio").unwrap();
        let registry = SessionFileRegistry::default();
        registry.register(&open).unwrap();
        let coordinator = ImportCoordinator::default();
        // A full queue rejects every path it has not already counted.
        coordinator.inner.lock().unwrap().counted_paths = (0..MAX_IMPORTED_TRACKS)
            .map(|i| format!("other-{i}"))
            .collect();

        assert!(!reserve_import_candidate(&registry, &coordinator, &open).unwrap());
        assert!(!reserve_import_candidate(&registry, &coordinator, &fresh).unwrap());

        assert!(
            registry.authorize(&open).is_ok(),
            "existing authority is kept"
        );
        assert!(
            registry.authorize(&fresh).is_err(),
            "new authority is revoked"
        );
    }

    #[test]
    fn registry_revocation_does_not_depend_on_the_file_still_existing() {
        let root = TestDirectory::new();
        let path = root.0.join("track.mp3");
        fs::write(&path, b"audio").unwrap();
        let registry = SessionFileRegistry::default();
        let (canonical, added) = registry.register_tracking_new(&path).unwrap();
        assert!(added);
        fs::remove_file(&path).unwrap();

        registry.revoke(&canonical);

        assert!(registry.paths.lock().unwrap().is_empty());
    }

    #[test]
    fn mutation_completion_preserves_deferred_exit_after_poison() {
        let coordinator = FileMutationCoordinator::default();
        let poisoned = coordinator.lifecycle.clone();
        let _ = std::panic::catch_unwind(move || {
            let mut lifecycle = poisoned.lock().unwrap();
            lifecycle.active = Some(FileMutationKind::Save);
            lifecycle.exit_requested = true;
            panic!("poison mutation lifecycle");
        });

        assert!(coordinator.finish(FileMutationKind::Save));
        let lifecycle = coordinator
            .lifecycle
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        assert_eq!(lifecycle.active, None);
        assert!(!lifecycle.exit_requested);
    }

    #[test]
    fn clearing_mp3_text_removes_frames_without_changing_audio() {
        let root = TestDirectory::new();
        let path = root.0.join("track.mp3");
        let audio = write_tagged_mp3(&path, Vec::new());
        let mut track = track_to_save(&root.0, "track.mp3");
        track.title.clear();
        track.artist.clear();
        track.album.clear();

        let prepared = prepare_save(0, &track).unwrap();
        let tag = Tag::read_from_path(&prepared.staged).unwrap();
        assert!(tag.title().is_none());
        assert!(tag.artist().is_none());
        assert!(tag.album().is_none());
        assert_eq!(audio_payload(&prepared.staged), audio);
    }

    #[test]
    fn recovery_returns_error_when_a_committed_target_is_missing() {
        // If a committed transaction's target file has been deleted before
        // cleanup runs, recovery must return Err and retain the journal so the
        // next startup can inspect the situation rather than silently losing
        // information.
        let root = TestDirectory::new();
        let music = root.0.join("music");
        let app_data = root.0.join("app-data");
        fs::create_dir_all(&music).unwrap();
        let entry = SaveJournalEntry {
            original: music.join("A.mp3"),
            target: music.join("A.mp3"),
            staged: music.join(".a.staged"),
            backup: music.join(".a.backup"),
        };
        let journal = SaveJournal {
            entries: vec![entry],
        };
        // Write everything a committed transaction would leave behind, but
        // deliberately omit the target file to simulate it having been moved.
        write(&journal.entries[0].backup, "original");
        write(&journal.entries[0].staged, "replacement");
        let journal_path = create_save_journal(&app_data, &journal).unwrap();
        create_transaction_marker(&journal_path, "commit").unwrap();
        // target is absent – not written here.

        let error = recover_save_transactions(&app_data).unwrap_err();

        assert!(error.contains("missing"), "unexpected error: {error}");
        // The journal must be retained for the next startup to retry.
        assert!(journal_path.exists());
    }
    #[test]
    fn legacy_rollback_never_deletes_an_already_restored_original() {
        let root = TestDirectory::new();
        let original = root.0.join("A.mp3");
        write(&original, "original audio");
        let journal = SaveJournal {
            entries: vec![SaveJournalEntry {
                original: original.clone(),
                target: original.clone(),
                staged: root.0.join("missing.staged"),
                backup: root.0.join("missing.backup"),
            }],
        };
        let app_data = root.0.join("app-data");
        let journal_path = create_save_journal(&app_data, &journal).unwrap();
        create_transaction_marker(&journal_path, "installing").unwrap();
        assert!(recover_save_transactions(&app_data).is_err());
        assert_eq!(fs::read(&original).unwrap(), b"original audio");
        assert!(journal_path.exists());
    }

    #[test]
    fn restoration_phase_survives_repeated_recovery_after_original_restore() {
        let root = TestDirectory::new();
        let original = root.0.join("A.mp3");
        write(&original, "original audio");
        let journal = SaveJournal {
            entries: vec![SaveJournalEntry {
                original: original.clone(),
                target: original.clone(),
                staged: root.0.join("missing.staged"),
                backup: root.0.join("missing.backup"),
            }],
        };
        let app_data = root.0.join("app-data");
        let journal_path = create_save_journal(&app_data, &journal).unwrap();
        create_transaction_marker(&journal_path, "installing").unwrap();
        create_transaction_marker(&journal_path, "restoring").unwrap();
        recover_save_transactions(&app_data).unwrap();
        recover_save_transactions(&app_data).unwrap();
        assert_eq!(fs::read(&original).unwrap(), b"original audio");
        assert!(!journal_path.exists());
    }

    #[test]
    fn registry_batch_preserves_cycles_without_granting_unregistered_sources() {
        let root = TestDirectory::new();
        let a = root.0.join("A.mp3");
        let b = root.0.join("B.mp3");
        let c = root.0.join("C.mp3");
        for path in [&a, &b, &c] {
            write(path, "audio");
        }
        let registry = SessionFileRegistry::default();
        let a = registry.register(&a).unwrap();
        let b = registry.register(&b).unwrap();
        let c = c.canonicalize().unwrap();
        super::replace_registered_files_after_commit(
            &registry,
            &[(a.clone(), b.clone()), (b.clone(), a.clone())],
        )
        .unwrap();
        registry.authorize(&a).unwrap();
        registry.authorize(&b).unwrap();
        super::replace_registered_files_after_commit(
            &registry,
            &[(a.clone(), c.clone()), (c.clone(), b.clone())],
        )
        .unwrap();
        registry.authorize(&c).unwrap();
        assert_eq!(registry.paths.lock().unwrap().len(), 2);
        assert!(registry.authorize(&a).is_err());
    }

    #[test]
    fn admission_isolates_missing_and_duplicate_sources_with_original_indexes() {
        let root = TestDirectory::new();
        let registry = SessionFileRegistry::default();
        for name in ["A.mp3", "B.mp3"] {
            write(&root.0.join(name), "audio");
            registry.register(&root.0.join(name)).unwrap();
        }
        let tracks = ["missing.mp3", "A.mp3", "B.mp3", "B.mp3"]
            .iter()
            .map(|name| track_to_save(&root.0, name))
            .collect();
        let admitted = super::admit_save_tracks(tracks, &registry);
        assert_eq!(admitted.indexes, vec![1]);
        assert_eq!(admitted.tracks.len(), 1);
        assert_eq!(
            admitted
                .failed
                .iter()
                .map(|failure| failure.index)
                .collect::<Vec<_>>(),
            vec![0, 2, 3]
        );
        assert!(admitted.failed[1].error.contains("more than once"));
    }
    #[test]
    fn recovery_resumes_a_swap_after_only_one_original_was_restored() {
        let root = TestDirectory::new();
        let journal = swap_journal(&root.0);
        write(&journal.entries[0].backup, "audio A");
        write(&journal.entries[1].original, "audio B");
        let app_data = root.0.join("app-data");
        let journal_path = create_save_journal(&app_data, &journal).unwrap();
        create_transaction_marker(&journal_path, "installing").unwrap();
        create_transaction_marker(&journal_path, "restoring").unwrap();
        recover_save_transactions(&app_data).unwrap();
        assert_eq!(fs::read(&journal.entries[0].original).unwrap(), b"audio A");
        assert_eq!(fs::read(&journal.entries[1].original).unwrap(), b"audio B");
        assert!(!journal_path.exists());
    }

    #[test]
    fn restoration_preserves_authority_when_original_and_backup_are_missing() {
        let root = TestDirectory::new();
        let journal = swap_journal(&root.0);
        let app_data = root.0.join("app-data");
        let journal_path = create_save_journal(&app_data, &journal).unwrap();
        create_transaction_marker(&journal_path, "restoring").unwrap();
        assert!(recover_save_transactions(&app_data).is_err());
        assert!(journal_path.exists());
    }
    #[test]
    fn rollback_revokes_a_visible_commit_before_restoring_originals() {
        let root = TestDirectory::new();
        let music = root.0.join("music");
        fs::create_dir_all(&music).unwrap();
        let journal = swap_journal(&music);
        for entry in &journal.entries {
            write(&entry.original, "original");
            write(&entry.staged, "replacement");
        }
        let path = create_save_journal(&root.0.join("data"), &journal).unwrap();
        for entry in &journal.entries {
            fs::rename(&entry.original, &entry.backup).unwrap();
        }
        create_transaction_marker(&path, "installing").unwrap();
        for entry in &journal.entries {
            fs::rename(&entry.staged, &entry.target).unwrap();
        }
        create_transaction_marker(&path, "commit").unwrap();
        // Force rollback to stop after commit revocation but before restoration.
        fs::create_dir(super::transaction_marker_path(&path, "restoring")).unwrap();
        // An existing restoring marker selects the already-restoring phase;
        // occupied swap targets then stop restoration without deleting originals.
        assert!(super::rollback_save_transaction(&path, &journal).is_err());
        assert!(!super::transaction_marker_path(&path, "commit").exists());
        fs::remove_dir(super::transaction_marker_path(&path, "restoring")).unwrap();
        recover_save_transactions(&root.0.join("data")).unwrap();
        recover_save_transactions(&root.0.join("data")).unwrap();
        for entry in &journal.entries {
            assert_eq!(fs::read(&entry.original).unwrap(), b"original");
        }
    }

    #[test]
    fn live_failed_commit_recovery_rolls_back_a_swap_and_retries_cleanly() {
        let root = TestDirectory::new();
        let journal = swap_journal(&root.0);
        let data = root.0.join("data");
        let path = create_save_journal(&data, &journal).unwrap();
        let recovery = StartupRecoveryState::default();
        let guard = super::RuntimeRollbackGuard::new(&recovery, &path);
        for (i, entry) in journal.entries.iter().enumerate() {
            write(&entry.backup, &format!("original {i}"));
            write(&entry.target, &format!("installed {i}"));
        }
        create_transaction_marker(&path, "installing").unwrap();
        // A visible marker whose revocation failed cannot change a failed live
        // operation into a commit, even after its stack has unwound.
        let marker = super::transaction_marker_path(&path, "commit");
        fs::create_dir(&marker).unwrap();
        drop(guard);
        let mut pending = recovery.pending_rollbacks.lock().unwrap();
        assert!(super::recover_startup_transactions_with_decisions(&data, &mut pending).blocked);
        assert!(pending.contains(&path));
        fs::remove_dir(&marker).unwrap();
        create_transaction_marker(&path, "commit").unwrap();
        assert!(!super::recover_startup_transactions_with_decisions(&data, &mut pending).blocked);
        assert!(pending.is_empty());
        for (i, entry) in journal.entries.iter().enumerate() {
            assert_eq!(
                fs::read_to_string(&entry.original).unwrap(),
                format!("original {i}")
            );
        }
        assert!(!super::recover_startup_transactions_with_decisions(&data, &mut pending).blocked);
    }

    #[test]
    fn live_recovery_cannot_unlock_after_its_journal_disappears() {
        let root = TestDirectory::new();
        let mut pending = std::collections::HashSet::from([root.0.join("missing.json")]);
        let status = super::recover_startup_transactions_with_decisions(&root.0, &mut pending);
        assert!(status.blocked);
        assert!(status.issues[0]
            .message
            .contains("recovery record for an unfinished file operation is missing"));
    }

    #[test]
    fn cleanup_retains_bounded_diagnostics_and_keeps_authority_on_many_failures() {
        let root = TestDirectory::new();
        let mut journal = SaveJournal {
            entries: Vec::new(),
        };
        for i in 0..32 {
            let target = root.0.join(format!("target-{i}.mp3"));
            write(&target, "installed");
            let backup = root.0.join(format!("backup-{i}"));
            fs::create_dir(&backup).unwrap();
            journal.entries.push(SaveJournalEntry {
                original: root.0.join(format!("original-{i}.mp3")),
                target,
                staged: root.0.join(format!("staged-{i}")),
                backup,
            });
        }
        let path = create_save_journal(&root.0.join("data"), &journal).unwrap();
        let error = cleanup_committed_transaction(&path, &journal).unwrap_err();
        assert_eq!(
            error.split("; ").count(),
            super::MAX_STARTUP_RECOVERY_ISSUES
        );
        assert!(
            error.len()
                <= super::MAX_STARTUP_RECOVERY_ISSUES * (MAX_STARTUP_RECOVERY_MESSAGE_BYTES + 2)
        );
        assert!(path.exists());
        for entry in journal.entries {
            assert_eq!(fs::read(entry.target).unwrap(), b"installed");
        }
    }

    #[test]
    fn recovery_entry_limit_stops_before_materializing_an_extra_entry() {
        #[derive(serde::Deserialize)]
        struct Entries {
            #[serde(deserialize_with = "super::deserialize_recovery_entries")]
            entries: Vec<u8>,
        }
        let accepted = format!(
            "{{\"entries\":[{}]}}",
            vec!["0"; MAX_IMPORTED_TRACKS].join(",")
        );
        assert_eq!(
            serde_json::from_str::<Entries>(&accepted)
                .unwrap()
                .entries
                .len(),
            MAX_IMPORTED_TRACKS
        );
        // An object cannot deserialize as u8. The entry-limit error proves the
        // extra value is skipped rather than materialized as an entry.
        let oversized = accepted.replace("]}", ",{\"extra\":true}]}");
        let error = serde_json::from_str::<Entries>(&oversized)
            .err()
            .unwrap()
            .to_string();
        assert!(
            error.contains("The recovery record contains more than 50,000 files."),
            "{error}"
        );
        let mut paths = vec![PathBuf::new(); MAX_IMPORTED_TRACKS];
        assert!(super::push_recovery_record_path(&mut paths, PathBuf::new()).is_err());
        assert_eq!(paths.len(), MAX_IMPORTED_TRACKS);
    }

    #[test]
    fn failed_commit_revocation_preserves_installed_files_and_backups() {
        let root = TestDirectory::new();
        let journal = swap_journal(&root.0);
        let path = create_save_journal(&root.0.join("data"), &journal).unwrap();
        for entry in &journal.entries {
            write(&entry.target, "replacement");
            write(&entry.backup, "original");
        }
        fs::create_dir(super::transaction_marker_path(&path, "commit")).unwrap();
        assert!(super::rollback_save_transaction(&path, &journal).is_err());
        for entry in &journal.entries {
            assert_eq!(fs::read(&entry.target).unwrap(), b"replacement");
            assert_eq!(fs::read(&entry.backup).unwrap(), b"original");
        }
        assert!(path.exists());
    }

    #[test]
    fn preparation_guard_cleans_partial_files_and_retains_failed_cleanup() {
        let root = TestDirectory::new();
        let staged = root.0.join(".vauta-partial.staged");
        fs::write(&staged, b"partial copy").unwrap();
        let path = create_save_preparation_manifest(&root.0, vec![staged.clone()]).unwrap();
        drop(SavePreparationGuard(Some(path.clone())));
        assert!(!staged.exists());
        assert!(!path.exists());
        fs::create_dir(&staged).unwrap();
        let path = create_save_preparation_manifest(&root.0, vec![staged.clone()]).unwrap();
        drop(SavePreparationGuard(Some(path.clone())));
        assert!(path.exists());
        fs::remove_dir(&staged).unwrap();
        recover_save_preparations(&root.0).unwrap();
        assert!(!path.exists());
    }

    #[test]
    fn preparation_handoff_cleans_excluded_files_but_keeps_journal_owned_staging() {
        let root = TestDirectory::new();
        let accepted = prepared_save(&root.0, 0, "accepted.mp3");
        let rejected = root.0.join(".vauta-rejected.staged");
        write(&accepted.staged, "accepted");
        write(&rejected, "rejected");
        let manifest = create_save_preparation_manifest(
            &root.0,
            vec![accepted.staged.clone(), rejected.clone()],
        )
        .unwrap();
        let mut guard = SavePreparationGuard(Some(manifest.clone()));
        guard.finish(std::slice::from_ref(&accepted)).unwrap();
        assert!(accepted.staged.exists());
        assert!(!rejected.exists());
        assert!(!manifest.exists());
    }

    #[test]
    fn source_revision_tokens_require_lowercase_hex() {
        let root = TestDirectory::new();
        let source = root.0.join("source.mp3");
        write(&source, "original");
        let revision = super::SaveSourceFingerprint::read(&source)
            .unwrap()
            .revision();
        assert!(super::valid_source_revision(&revision));
        for invalid in ["A".repeat(64), "a".repeat(63), "g".repeat(64)] {
            assert!(!super::valid_source_revision(&invalid));
        }
    }

    #[test]
    fn source_fingerprint_rejects_external_changes_and_replacement() {
        let root = TestDirectory::new();
        let source = root.0.join("source.mp3");
        write(&source, "original");
        let fingerprint = super::SaveSourceFingerprint::read(&source).unwrap();
        fingerprint.verify(&source).unwrap();
        write(&source, "external change");
        let error = fingerprint.verify(&source).unwrap_err();
        assert!(error.contains("changed during this operation"));
        assert!(!error.contains("remove and reopen"));
        fs::remove_file(&source).unwrap();
        assert!(fingerprint.verify(&source).is_err());
    }

    #[test]
    fn save_rejects_a_stale_import_before_creating_staging_in_every_format() {
        let root = TestDirectory::new();
        for extension in ["mp3", "m4a", "flac"] {
            let source = root.0.join(format!("source.{extension}"));
            match extension {
                "mp3" => fs::write(&source, test_audio_payload()).unwrap(),
                "m4a" => {
                    write_m4a_fixture(&source, false);
                }
                _ => {
                    write_flac_fixture(&source);
                }
            }
            let imported = serde_json::to_value(super::track_info(source.clone())).unwrap();
            assert_eq!(imported["sourceRevision"].as_str().unwrap().len(), 64);
            let request = serde_json::json!({
                "path": source.to_str().unwrap(), "filename": format!("new.{extension}"),
                "title": "My edit", "artist": "", "albumArtist": "", "album": "",
                "genre": "", "trackNumber": "", "coverPath": null, "coverChanged": false,
                "sourceRevision": imported.get("sourceRevision")
            });
            // Another editor modifies a field Vauta's user never edited.
            let mut external = super::AudioMetadata::read_from_path(&source).unwrap();
            external.set_artist("External artist");
            external.write_to_path(&source).unwrap();
            let before = fs::read(&source).unwrap();
            let track: TrackSaveInfo = serde_json::from_value(request).unwrap();
            let staged = root.0.join(format!("test.{extension}.staged"));
            let outcome = super::prepare_save_at(0, &track, staged.clone(), root.0.join("backup"));
            assert!(outcome.is_err(), "{extension}: stale input was accepted");
            assert!(!staged.exists());
            assert_eq!(fs::read(&source).unwrap(), before);
        }
    }

    #[test]
    fn authoritative_save_accepts_only_the_observed_revision_in_every_format() {
        let root = TestDirectory::new();
        let artwork = jpeg_bytes(8, 8);
        let replacement = jpeg_bytes(12, 12);
        let cover_path = root.0.join("cover.jpg");
        fs::write(&cover_path, &replacement).unwrap();
        for extension in ["mp3", "m4a", "flac"] {
            let name = format!("authoritative.{extension}");
            let source = root.0.join(&name);
            match extension {
                "mp3" => fs::write(&source, test_audio_payload()).unwrap(),
                "m4a" => {
                    write_m4a_fixture(&source, false);
                }
                _ => {
                    write_flac_fixture(&source);
                }
            }
            let payload = |path: &Path| match extension {
                "mp3" => vec![audio_payload(path)],
                "m4a" => mdat_payloads(path),
                _ => vec![flac_audio_payload(path)],
            };
            let before_audio = payload(&source);
            let mut request = track_to_save(&root.0, &name);
            request.title = "Vauta title".to_string();
            request.artist = "Vauta artist".to_string();
            request.album_artist = "Vauta hidden value".to_string();
            // An external edit also changes artwork and a hidden text field.
            let mut external = super::AudioMetadata::read_from_path(&source).unwrap();
            external.set_artist("External artist");
            external.set_genre("External genre");
            external
                .replace_artwork(Some(("image/jpeg", artwork.clone())))
                .unwrap();
            external.write_to_path(&source).unwrap();
            let staged = root.0.join(format!("retry.{extension}.staged"));
            let backup = root.0.join(format!("retry.{extension}.backup"));
            let error = super::prepare_save_at(0, &request, staged.clone(), backup.clone())
                .err()
                .unwrap();
            let failure = error.failure(0, name.clone());
            assert_eq!(failure.kind, SaveFailureKind::SourceChanged);
            assert!(!staged.exists());
            request.overwrite_source_revision = failure.observed_source_revision;
            // A second external edit invalidates the explicit retry.
            external.set_album("External album changed again");
            external.write_to_path(&source).unwrap();
            let bytes = fs::read(&source).unwrap();
            let error = super::prepare_save_at(0, &request, staged.clone(), backup.clone())
                .err()
                .unwrap();
            let failure = error.failure(0, name.clone());
            assert_eq!(failure.kind, SaveFailureKind::SourceChanged);
            assert!(!staged.exists());
            assert_eq!(fs::read(&source).unwrap(), bytes);
            request.overwrite_source_revision = failure.observed_source_revision;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&source, fs::Permissions::from_mode(0o600)).unwrap();
            }
            let prepared =
                super::prepare_save_at(0, &request, staged.clone(), backup.clone()).unwrap();
            let read_staged = || {
                let readable = root.0.join(format!("verified.{extension}"));
                fs::copy(&staged, &readable).unwrap();
                super::AudioMetadata::read_from_path(&readable).unwrap()
            };
            let saved = read_staged();
            assert_eq!(saved.title(), "Vauta title");
            assert_eq!(saved.artist(), "Vauta artist");
            assert_eq!(saved.album_artist(), "Vauta hidden value");
            assert_eq!(saved.genre(), "");
            assert_eq!(saved.album(), "");
            assert_eq!(saved.artwork(), Some(artwork.as_slice()));
            assert!(prepared.has_artwork);
            assert_eq!(payload(&staged), before_audio);
            assert_eq!(fs::read(&source).unwrap(), bytes);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                assert_eq!(
                    fs::metadata(&staged).unwrap().permissions().mode() & 0o777,
                    0o600
                );
            }
            fs::remove_file(&staged).unwrap();
            // Explicit cover replacement and removal still follow cover_changed.
            request.cover_changed = true;
            request.cover_path = Some(cover_path.to_string_lossy().to_string());
            super::prepare_save_at(0, &request, staged.clone(), backup.clone()).unwrap();
            assert_eq!(read_staged().artwork(), Some(replacement.as_slice()));
            assert_eq!(payload(&staged), before_audio);
            fs::remove_file(&staged).unwrap();
            request.cover_path = None;
            let prepared =
                super::prepare_save_at(0, &request, staged.clone(), backup.clone()).unwrap();
            assert!(!prepared.has_artwork);
            assert!(read_staged().artwork().is_none());
            assert_eq!(payload(&staged), before_audio);
            fs::remove_file(&staged).unwrap();
            // Accepting an external revision never disables later fingerprint checks.
            external.set_title("Another write during preparation");
            external.write_to_path(&source).unwrap();
            assert!(prepared.fingerprint.verify(&source).is_err());
            request.overwrite_source_revision = Some(
                super::SaveSourceFingerprint::read(&source)
                    .unwrap()
                    .revision(),
            );
            request.filename = "../escape.mp3".to_string();
            let invalid_name = super::prepare_save_at(0, &request, staged.clone(), backup.clone())
                .err()
                .unwrap();
            assert_eq!(
                invalid_name.failure(0, name.clone()).kind,
                SaveFailureKind::Other
            );
            assert!(!staged.exists());
            request.filename = name.clone();
            request.cover_path = Some(
                root.0
                    .join("missing-cover.jpg")
                    .to_string_lossy()
                    .to_string(),
            );
            let missing_cover = super::prepare_save_at(0, &request, staged.clone(), backup.clone())
                .err()
                .unwrap();
            assert_eq!(
                missing_cover.failure(0, name.clone()).kind,
                SaveFailureKind::Other
            );
            assert!(!staged.exists());
            request.cover_path = None;
            for baseline in [None, Some("invalid".to_string())] {
                request.source_revision = baseline;
                let error = super::prepare_save_at(0, &request, staged.clone(), backup.clone())
                    .err()
                    .unwrap();
                assert_eq!(error.failure(0, name.clone()).kind, SaveFailureKind::Other);
                assert!(!staged.exists());
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn metadata_staging_preserves_private_file_permissions_in_every_format() {
        use std::os::unix::fs::PermissionsExt;
        let root = TestDirectory::new();
        for extension in ["mp3", "m4a", "flac"] {
            let name = format!("private.{extension}");
            let source = root.0.join(&name);
            match extension {
                "mp3" => fs::write(&source, test_audio_payload()).unwrap(),
                "m4a" => {
                    write_m4a_fixture(&source, false);
                }
                _ => {
                    write_flac_fixture(&source);
                }
            }
            fs::set_permissions(&source, fs::Permissions::from_mode(0o600)).unwrap();
            let before = fs::read(&source).unwrap();
            let payload = |path: &Path| match extension {
                "mp3" => vec![audio_payload(path)],
                "m4a" => mdat_payloads(path),
                _ => vec![flac_audio_payload(path)],
            };
            let before_audio = payload(&source);
            let mut request = track_to_save(&root.0, &name);
            request.title = "Private edit".to_string();
            let prepared = prepare_save(0, &request).unwrap();
            assert_eq!(
                fs::metadata(&prepared.staged).unwrap().permissions().mode() & 0o777,
                0o600,
                "{extension}"
            );
            let title = match extension {
                "mp3" => Tag::read_from_path(&prepared.staged)
                    .unwrap()
                    .title()
                    .unwrap()
                    .to_string(),
                "m4a" => Mp4Tag::read_from_path(&prepared.staged)
                    .unwrap()
                    .title()
                    .unwrap()
                    .to_string(),
                _ => FlacTag::read_from_path(&prepared.staged)
                    .unwrap()
                    .get_vorbis("TITLE")
                    .unwrap()
                    .next()
                    .unwrap()
                    .to_string(),
            };
            assert_eq!(title, "Private edit");
            assert_eq!(payload(&prepared.staged), before_audio, "{extension}");
            assert_eq!(fs::read(&source).unwrap(), before);
            fs::remove_file(prepared.staged).unwrap();
        }
    }

    #[test]
    fn save_conflicts_bound_probes_and_isolate_dangling_destinations() {
        let root = TestDirectory::new();
        let paths: Vec<_> = (0..=MAX_IMPORTED_TRACKS)
            .map(|index| root.0.join(format!("{index}.mp3")))
            .collect();
        let changes: Vec<_> = (0..MAX_IMPORTED_TRACKS)
            .map(|index| {
                (
                    index,
                    paths[index].as_path(),
                    paths[index + 1].as_path(),
                    "target.mp3",
                )
            })
            .collect();
        let mut probes = 0;
        let reasons = super::filename_conflict_reasons(&changes, |_| {
            probes += 1;
            Ok(true)
        });
        assert_eq!(probes, MAX_IMPORTED_TRACKS);
        assert_eq!(reasons.len(), MAX_IMPORTED_TRACKS);

        #[cfg(unix)]
        {
            let blocked = root.0.join("dangling.mp3");
            std::os::unix::fs::symlink(root.0.join("missing.mp3"), &blocked).unwrap();
            let changes = [
                (0, paths[0].as_path(), blocked.as_path(), "dangling.mp3"),
                (1, paths[1].as_path(), paths[2].as_path(), "2.mp3"),
            ];
            let reasons = super::filename_conflict_reasons(&changes, super::inspect_destination);
            assert_eq!(reasons.len(), 1);
            assert!(reasons[&0].contains("already exists"));
            assert!(fs::symlink_metadata(blocked)
                .unwrap()
                .file_type()
                .is_symlink());
        }
    }

    #[test]
    fn import_reader_panic_returns_an_ordered_error_result() {
        let result = super::track_info_contained(PathBuf::from("/isolated/panic.mp3"), |_| {
            panic!("injected reader panic")
        });
        assert_eq!(result.filename, "panic.mp3");
        assert!(result.tag_error.unwrap().contains("unexpected error"));
        assert!(!result.has_artwork);
    }
    #[test]
    fn oversized_flac_save_preserves_original_tags_and_audio() {
        let root = TestDirectory::new();
        let path = root.0.join("source.flac");
        let audio = write_flac_fixture(&path);
        // Keep the editable field within its new limit. An unrelated comment
        // puts the original block near the FLAC format limit, so a valid edit
        // must still fail the independent 24-bit output check.
        let mut metadata = FlacTag::read_from_path(&path).unwrap();
        metadata.set_vorbis("COMMENT", vec!["x".repeat(0x00ff_ffff - 1024)]);
        metadata.write_to_path(&path).unwrap();
        let original = fs::read(&path).unwrap();
        let mut track = track_to_save(&root.0, "source.flac");
        track.title = "x".repeat(super::MAX_TRACK_FIELD_CODE_UNITS);
        assert!(prepare_save(0, &track)
            .err()
            .unwrap()
            .contains("16,777,215 bytes"));
        assert_eq!(fs::read(&path).unwrap(), original);
        assert_eq!(flac_audio_payload(&path), audio);
    }

    #[test]
    fn native_text_and_recovery_reads_have_explicit_byte_limits() {
        let value = "x".repeat(super::MAX_NATIVE_REQUEST_BYTES);
        assert!(super::validate_request_strings([value.as_str()]).is_ok());
        assert!(super::validate_request_strings([value.as_str(), "x"]).is_err());
        let root = TestDirectory::new();
        let path = root.0.join("large.journal");
        fs::File::create(&path)
            .unwrap()
            .set_len(super::MAX_RECOVERY_RECORD_BYTES as u64 + 1)
            .unwrap();
        assert!(super::read_recovery_record(&path).is_err());
        assert!(path.exists());
    }
    #[test]
    fn retained_preparations_and_uncertain_commits_block_new_mutations() {
        let root = TestDirectory::new();
        assert!(!super::has_unresolved_transactions(&root.0));
        let manifest = create_save_preparation_manifest(&root.0, Vec::new()).unwrap();
        assert!(super::has_unresolved_transactions(&root.0));
        super::finish_save_preparation_manifest(&manifest).unwrap();
        assert!(!super::has_unresolved_transactions(&root.0));
        let path = create_save_journal(
            &root.0,
            &SaveJournal {
                entries: Vec::new(),
            },
        )
        .unwrap();
        create_transaction_marker(&path, "commit").unwrap();
        assert!(super::has_unresolved_transactions(&root.0));
    }

    #[test]
    fn failed_preparation_handoff_keeps_journal_until_staging_cleanup_succeeds() {
        let root = TestDirectory::new();
        let save = prepared_save(&root.0, 0, "track.mp3");
        write(&save.original, "original");
        // A directory at a recorded staging path injects a deletion failure.
        fs::create_dir(&save.staged).unwrap();
        let journal = SaveJournal::from_prepared(std::slice::from_ref(&save));
        let path = create_save_journal(&root.0.join("data"), &journal).unwrap();
        let message =
            super::abort_save_transaction(&path, &journal, "handoff flush failed".to_string());
        assert!(message.contains("Some files could not be restored"));
        assert!(path.exists());
        assert_eq!(fs::read(&save.original).unwrap(), b"original");
        fs::remove_dir(&save.staged).unwrap();
        recover_save_transactions(&root.0.join("data")).unwrap();
        assert!(!path.exists());
        assert_eq!(fs::read(&save.original).unwrap(), b"original");
    }
    #[test]
    fn failed_durable_write_flushes_its_deletion() {
        let root = TestDirectory::new();
        let path = root.0.join("partial.journal");
        let calls = std::cell::Cell::new(0);
        let error = super::create_durable_file_with(
            &path,
            b"record",
            |file, _| {
                file.write_all(b"{")?;
                Err(std::io::Error::other("injected write failure"))
            },
            |parent| {
                assert_eq!(parent, root.0);
                assert!(!path.exists());
                calls.set(calls.get() + 1);
                Ok(())
            },
        )
        .unwrap_err();
        assert!(error.contains("injected write failure"));
        assert_eq!(calls.get(), 1);
    }

    #[test]
    fn recovery_serialization_bounds_escaped_output() {
        let text = "\u{1}".repeat(super::MAX_RECOVERY_RECORD_BYTES / 6 + 1);
        assert!(super::serialize_recovery_record(&text)
            .unwrap_err()
            .contains("64 MiB"));
        assert_eq!(
            super::serialize_recovery_record(&vec!["ordinary"]).unwrap(),
            br#"["ordinary"]"#
        );
    }

    #[test]
    fn mutation_panic_keeps_lock_usable_and_recovery_authority() {
        let root = TestDirectory::new();
        let coordinator = FileMutationCoordinator::default();
        let guard = coordinator.inner.lock().unwrap();
        let manifest = super::create_save_preparation_manifest(
            &root.0,
            vec![root.0.join(".vauta-partial.staged")],
        )
        .unwrap();
        let result = super::contain_mutation_panic(|| {
            let _preparation = SavePreparationGuard(Some(manifest.clone()));
            panic!("injected save panic");
        });
        assert!(result.is_err());
        assert!(super::has_unresolved_transactions(&root.0));
        drop(guard);
        assert!(coordinator.inner.lock().is_ok());
        assert!(!recover_startup_transactions(&root.0).blocked);
    }

    #[cfg(unix)]
    #[test]
    fn imports_reject_fifo_and_non_unicode_without_authorizing_a_lossy_sibling() {
        use std::os::unix::ffi::OsStringExt;
        let root = TestDirectory::new();
        let fifo = root.0.join("blocked.flac");
        let status = std::process::Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .unwrap();
        assert!(status.success());
        let registry = SessionFileRegistry::default();
        assert!(registry.register(&fifo).unwrap_err().contains("regular"));
        let invalid = root
            .0
            .join(std::ffi::OsString::from_vec(b"bad\xff.mp3".to_vec()));
        let sibling = root.0.join("bad\u{fffd}.mp3");
        fs::write(&sibling, b"sibling").unwrap();
        assert!(registry
            .register(&invalid)
            .unwrap_err()
            .contains("unsupported text"));
        assert!(registry.authorize(&sibling).is_err());
        assert_eq!(fs::read(sibling).unwrap(), b"sibling");
    }

    #[test]
    fn zero_track_filename_saves_preserve_every_format_byte_for_byte() {
        let root = TestDirectory::new();
        for extension in ["mp3", "m4a", "flac"] {
            let name = format!("zero.{extension}");
            let path = root.0.join(&name);
            match extension {
                "mp3" => {
                    fs::write(&path, test_audio_payload()).unwrap();
                    let mut tag = Tag::new();
                    tag.set_track(0);
                    tag.write_to_path(&path, Version::Id3v23).unwrap();
                }
                "m4a" => {
                    write_m4a_fixture(&path, false);
                    let mut tag = Mp4Tag::read_from_path(&path).unwrap();
                    tag.set_track_number(0);
                    tag.write_to_path(&path).unwrap();
                }
                _ => {
                    write_flac_fixture(&path);
                    let mut tag = FlacTag::read_from_path(&path).unwrap();
                    tag.set_vorbis("TRACKNUMBER", vec!["0"]);
                    tag.save().unwrap();
                }
            }
            let before = fs::read(&path).unwrap();
            let imported = track_info(path.clone());
            let mut track = track_to_save(&root.0, &name);
            track.title = imported.title;
            track.artist = imported.artist;
            track.album = imported.album;
            track.album_artist = imported.album_artist;
            track.genre = imported.genre;
            track.filename = format!("renamed.{extension}");
            assert_eq!(imported.track_number, "");
            let prepared = prepare_save(0, &track).unwrap();
            assert_eq!(fs::read(&prepared.staged).unwrap(), before);
            assert_eq!(fs::read(&path).unwrap(), before);
        }
    }

    #[test]
    fn flac_preparation_writes_only_the_manifest_owned_path() {
        let root = TestDirectory::new();
        let path = root.0.join("source.flac");
        let audio = write_flac_fixture(&path);
        let original = fs::read(&path).unwrap();
        let mut track = track_to_save(&root.0, "source.flac");
        track.title = "Changed".to_string();
        let staged = root.0.join("recorded.staged");
        let manifest =
            super::create_save_preparation_manifest(&root.0, vec![staged.clone()]).unwrap();
        let result =
            super::prepare_save_at(0, &track, staged.clone(), root.0.join("backup")).unwrap();
        assert_eq!(flac_audio_payload(&result.staged), audio);
        assert_eq!(fs::read(&path).unwrap(), original);
        assert!(!fs::read_dir(&root.0).unwrap().any(|entry| entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".vauta-flac-write")));
        super::cleanup_save_preparation(&manifest, &[]).unwrap();
        assert!(!staged.exists());
    }

    #[test]
    fn shared_save_errors_do_not_multiply_large_recovery_details() {
        let root = TestDirectory::new();
        let tracks: Vec<_> = (0..100)
            .map(|i| track_to_save(&root.0, &format!("{i}.mp3")))
            .collect();
        let prepared: Vec<_> = (0..100)
            .map(|i| prepared_save(&root.0, i, &format!("{i}.mp3")))
            .collect();
        let result =
            transaction_failure_result(&tracks, &prepared, vec![], None, "x".repeat(131072));
        assert_eq!(result.failed.len(), 100);
        assert!(
            result
                .failed
                .iter()
                .map(|failure| failure.error.len())
                .sum::<usize>()
                < 32768
        );
        for character in ['\u{7f}', '\u{85}', '\u{9f}'] {
            assert!(describe_filename_problem(&format!("bad{character}.mp3"))
                .unwrap()
                .contains("control"));
        }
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

    #[cfg(unix)]
    #[test]
    fn folder_scan_exposes_file_directory_and_dangling_symlinks_without_following() {
        use std::os::unix::fs::symlink;
        let root = TestDirectory::new();
        let scanned = root.0.join("scan");
        fs::create_dir(&scanned).unwrap();
        let target = root.0.join("audio.mp3");
        fs::write(&target, b"audio").unwrap();
        symlink(&target, scanned.join("audio.mp3")).unwrap();
        symlink(root.0.join("missing"), scanned.join("dangling.mp3")).unwrap();
        symlink(&root.0, scanned.join("directory")).unwrap();
        let entries = super::scan_folder_entries(&scanned)
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(entries.len(), 3);
        assert!(entries.iter().all(|(_, symlink)| *symlink));
        assert!(SessionFileRegistry::default()
            .register(&scanned.join("audio.mp3"))
            .is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn picker_paths_report_non_unicode_selections_instead_of_dropping_them() {
        use std::os::unix::ffi::OsStringExt;
        let valid = PathBuf::from("/music/valid.mp3");
        let invalid = PathBuf::from(std::ffi::OsString::from_vec(b"/music/bad\xff.mp3".to_vec()));
        assert!(super::selected_paths_for_ipc(None).unwrap().is_none());
        assert_eq!(
            super::selected_paths_for_ipc(Some(vec![valid.clone()]))
                .unwrap()
                .unwrap(),
            vec!["/music/valid.mp3"]
        );
        let error = super::selected_paths_for_ipc(Some(vec![valid, invalid])).unwrap_err();
        assert!(error.contains("1 selected path contains unsupported text"));
        assert!(error.contains("Nothing from this selection was added"));
    }
}
