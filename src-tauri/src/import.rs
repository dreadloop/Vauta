//! Import pipeline: the FIFO import queue and its coordinator, folder and file
//! scanning, parallel tag reads (`track_info`), progress events, and the file and
//! folder pickers.
//!
//! Imports run one request at a time. The coordinator bounds waiting requests and
//! unique tracks, the scan and the workers use bounded channels, and a reorder
//! window keeps results in scan order.
//!
//! Deliberate choices about what stayed in `lib.rs`:
//! - `MAX_IMPORTED_TRACKS` is a shared count bound. Drop admission, the formatter,
//!   and recovery records also use it.
//! - `is_ignored_discovered_entry`, which the formatter's discovery shares with
//!   `scan_folder_entries`.
//! - The retained-byte accounting and `validate_request_strings`, which saves and
//!   the metadata readers share.
//! - Tests that cover imports together with the session registry.
//!
//! `SaveSourceFingerprint` lives in `save_transaction.rs`; imports read it to
//! stamp each track's source revision.
//!
//! The OS-open queue in `session.rs` forwards launch paths to the frontend and
//! never enters this queue directly.

use super::{
    audio_metadata::{is_supported_audio, AudioMetadata},
    filename_rules::portable_path_key,
    is_ignored_discovered_entry,
    recovery::StartupRecoveryState,
    save_transaction::SaveSourceFingerprint,
    session::{FileMutationCoordinator, SessionFileRegistry},
    validate_request_strings, MAX_IMPORTED_TRACKS,
};
use rfd::FileDialog;
use serde::Serialize;
use std::{
    collections::{BTreeMap, HashSet, VecDeque},
    fs,
    path::{Path, PathBuf},
    sync::{
        mpsc::{self, RecvTimeoutError},
        Arc, Condvar, Mutex,
    },
    time::{Duration, Instant},
};
use tauri::Emitter;
use walkdir::WalkDir;

const MAX_PENDING_IMPORT_REQUESTS: usize = 32;
const MAX_IMPORT_ISSUE_DETAILS: usize = 100;

#[derive(Default)]
pub(crate) struct ImportQueueState {
    pending: VecDeque<ImportRequest>,
    running: bool,
    pub(crate) counted_paths: HashSet<String>,
}

#[derive(Clone, Default)]
pub(crate) struct ImportCoordinator {
    pub(crate) inner: Arc<Mutex<ImportQueueState>>,
}

pub(crate) struct ImportRequest {
    pub(crate) paths: Vec<String>,
    pub(crate) job_id: String,
}

impl ImportCoordinator {
    pub(crate) fn enqueue(&self, request: ImportRequest) -> Result<bool, String> {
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

    pub(crate) fn next_request(&self) -> Result<Option<ImportRequest>, String> {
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

    pub(crate) fn is_busy(&self) -> Result<bool, String> {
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

/// Returns the registered canonical path, or `None` when the import limit
/// leaves no room for the track.
pub(crate) fn reserve_import_candidate(
    registry: &SessionFileRegistry,
    coordinator: &ImportCoordinator,
    candidate: &Path,
) -> Result<Option<PathBuf>, String> {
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
        Ok(true) => Ok(Some(canonical)),
        Ok(false) => {
            revoke();
            Ok(None)
        }
        Err(error) => {
            revoke();
            Err(error)
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TrackInfo {
    path: String,
    canonical_path: String,
    pub(crate) source_revision: Option<String>,
    filename: String,
    pub(crate) title: String,
    pub(crate) artist: String,
    pub(crate) album_artist: String,
    pub(crate) album: String,
    pub(crate) genre: String,
    pub(crate) track_number: String,
    pub(crate) cover_path: Option<String>,
    pub(crate) has_artwork: bool,
    pub(crate) tag_error: Option<String>,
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

/// Reads a track as an import would, resolving its canonical path here.
#[cfg(test)]
pub(crate) fn track_info(path: PathBuf) -> TrackInfo {
    let canonical_path = path.canonicalize().unwrap_or_else(|_| path.clone());
    track_info_at(path, &canonical_path)
}

/// Reads a track whose canonical path is already known. Import registration
/// resolves it on the scanning thread, so workers do not resolve it again.
fn track_info_at(path: PathBuf, canonical_path: &Path) -> TrackInfo {
    let canonical_path = canonical_path.to_string_lossy().to_string();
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

const BATCH_SIZE: usize = 512;
const EMIT_INTERVAL: Duration = Duration::from_millis(100);

fn import_worker_count(available_parallelism: usize) -> usize {
    available_parallelism.clamp(1, 8)
}

fn process_import_request(
    paths: Vec<String>,
    job_id: String,
    app: &tauri::AppHandle,
    coordinator: &ImportCoordinator,
    registry: &SessionFileRegistry,
) {
    const SCAN_SIGNAL_INTERVAL: usize = 256;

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

    let worker_count = import_worker_count(
        std::thread::available_parallelism()
            .map(|parallelism| parallelism.get())
            .unwrap_or(1),
    );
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
                        let canonical = match reserve_import_candidate(
                            &producer_registry,
                            &producer_coordinator,
                            &candidate,
                        ) {
                            Ok(Some(canonical)) => canonical,
                            Ok(None) => {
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
                        };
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
                        if work_sender.send((tracks, candidate, canonical)).is_err() {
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
                let Ok((index, path, canonical)) = work else {
                    break;
                };
                if worker_messages
                    .send(ImportMessage::Track(
                        index,
                        Box::new(track_info_contained(path, |path| {
                            track_info_at(path, &canonical)
                        })),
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
pub(crate) fn load_tracks_incrementally(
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
pub(crate) fn select_directories() -> Result<Option<Vec<String>>, String> {
    selected_paths_for_ipc(FileDialog::new().pick_folders())
}

const AUDIO_FILE_PICKER_EXTENSIONS: [&str; 3] = ["mp3", "m4a", "flac"];

#[tauri::command]
pub(crate) fn select_audio_files() -> Result<Option<Vec<String>>, String> {
    selected_paths_for_ipc(
        FileDialog::new()
            .add_filter("Audio files", &AUDIO_FILE_PICKER_EXTENSIONS)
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
pub(crate) fn select_music_paths() -> Result<Option<Vec<String>>, String> {
    #[cfg(target_os = "macos")]
    {
        Ok(select_music_paths_on_macos())
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("A combined file and folder picker is only available on macOS.".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{id3v1_tag_bytes, jpeg_bytes, test_audio_payload, TestDirectory};
    use id3::{
        frame::{Picture, PictureType},
        Tag, TagLike, Version,
    };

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
    fn import_reader_panic_returns_an_ordered_error_result() {
        let result = super::track_info_contained(PathBuf::from("/isolated/panic.mp3"), |_| {
            panic!("injected reader panic")
        });
        assert_eq!(result.filename, "panic.mp3");
        assert!(result.tag_error.unwrap().contains("unexpected error"));
        assert!(!result.has_artwork);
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

    #[test]
    fn folder_scan_skips_ignored_entries_but_never_the_chosen_root() {
        let root = TestDirectory::new();
        // A hidden name on the chosen folder itself must not hide its contents.
        let chosen = root.0.join(".chosen");
        for directory in [".Trashes", "__MACOSX", "album"] {
            fs::create_dir_all(chosen.join(directory)).unwrap();
        }
        for file in [
            "keep.mp3",
            "album/inside.flac",
            ".hidden.mp3",
            "Thumbs.db",
            ".Trashes/dropped.mp3",
            "__MACOSX/dropped.mp3",
        ] {
            fs::write(chosen.join(file), b"audio").unwrap();
        }

        let mut found = super::scan_folder_entries(&chosen)
            .map(|entry| {
                let (path, symlink) = entry.unwrap();
                assert!(!symlink);
                path.strip_prefix(&chosen)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/")
            })
            .collect::<Vec<_>>();
        found.sort();

        assert_eq!(found, ["album/inside.flac", "keep.mp3"]);
    }

    #[test]
    fn folder_scan_reports_an_unreadable_root_instead_of_skipping_it() {
        let root = TestDirectory::new();
        let entries = super::scan_folder_entries(&root.0.join("missing")).collect::<Vec<_>>();

        assert_eq!(entries.len(), 1);
        assert!(entries[0].is_err());
    }

    #[test]
    fn import_batching_and_worker_limits_are_bounded() {
        assert_eq!(BATCH_SIZE, 512);
        assert_eq!(EMIT_INTERVAL, Duration::from_millis(100));
        assert_eq!(import_worker_count(0), 1);
        assert_eq!(import_worker_count(1), 1);
        assert_eq!(import_worker_count(4), 4);
        assert_eq!(import_worker_count(8), 8);
        assert_eq!(import_worker_count(64), 8);
    }

    #[test]
    fn audio_file_picker_offers_exactly_the_supported_extensions() {
        for extension in ["mp3", "m4a", "flac", "wav", "ogg", "aac", "opus", "txt"] {
            assert_eq!(
                AUDIO_FILE_PICKER_EXTENSIONS.contains(&extension),
                is_supported_audio(Path::new(&format!("track.{extension}"))),
                "{extension} picker and import support disagree"
            );
        }
    }

    #[test]
    fn import_limits_match_the_documented_runtime_limits() {
        // README.md and docs/ARCHITECTURE.md list these values under "Runtime limits".
        assert_eq!(MAX_IMPORTED_TRACKS, 50_000);
        assert_eq!(MAX_PENDING_IMPORT_REQUESTS, 32);
        assert_eq!(MAX_IMPORT_ISSUE_DETAILS, 100);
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
