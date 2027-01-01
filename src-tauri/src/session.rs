//! Session state shared by the native commands: the file authority registry, the
//! file-mutation coordinator and its exit deferral, exit approval, and the queue
//! that holds OS-open paths until the frontend is ready.
//!
//! Deliberate choices about what stayed in `lib.rs`:
//! - `MAX_IMPORTED_TRACKS` is a shared count bound. Drop admission, the formatter,
//!   recovery records, and the OS-open queue here all use it.
//! - `run()` and the window commands, which register this state and wire the
//!   single-instance and open-file hooks to `forward_open_paths`.
//! - Tests that combine the registry with import reservations. Tests that combine
//!   the registry or the coordinator with saves are in `save_transaction.rs`.

use super::{
    audio_metadata::is_supported_audio,
    import::{ImportCoordinator, ImportRequest},
    MAX_IMPORTED_TRACKS,
};
use std::{
    collections::HashSet,
    ffi::OsStr,
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};
use tauri::{Emitter, Manager};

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
pub(crate) struct OpenPathState {
    handoff: Mutex<OpenPathHandoff>,
}

impl OpenPathState {
    pub(crate) fn accept(&self, paths: Vec<String>) -> Option<Vec<String>> {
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

    pub(crate) fn reject(&self, count: usize) {
        if count == 0 {
            return;
        }
        let mut handoff = self
            .handoff
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        handoff.rejected = handoff.rejected.saturating_add(count);
    }

    pub(crate) fn mark_frontend_ready_and_take_pending(&self) -> Vec<String> {
        let mut handoff = self
            .handoff
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        handoff.frontend_ready = true;
        handoff.pending_bytes = 0;
        std::mem::take(&mut handoff.pending)
    }

    pub(crate) fn take_rejected_count(&self) -> usize {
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

#[derive(Clone, Default)]
pub(crate) struct SessionFileRegistry {
    pub(crate) paths: Arc<Mutex<HashSet<PathBuf>>>,
}

impl SessionFileRegistry {
    #[cfg(test)]
    pub(crate) fn register(&self, path: &Path) -> Result<PathBuf, String> {
        self.register_tracking_new(path)
            .map(|(canonical, _)| canonical)
    }

    /// Registers `path` and reports whether this call added it, so a caller
    /// that must undo the registration never revokes one it did not create.
    pub(crate) fn register_tracking_new(&self, path: &Path) -> Result<(PathBuf, bool), String> {
        let canonical = validate_audio_source(path)?;
        let added = self
            .paths
            .lock()
            .map_err(|_| "Vauta cannot access its list of open files.".to_string())?
            .insert(canonical.clone());
        Ok((canonical, added))
    }

    pub(crate) fn authorize(&self, path: &Path) -> Result<PathBuf, String> {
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
    pub(crate) fn revoke(&self, canonical: &Path) {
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

pub(crate) fn validate_audio_source(path: &Path) -> Result<PathBuf, String> {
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

pub(crate) struct LaunchOpenPaths {
    pub(crate) paths: Vec<String>,
    /// Arguments that name a path but cannot be passed to the frontend as text.
    pub(crate) rejected: usize,
}

pub(crate) fn launch_open_paths<S: AsRef<OsStr>>(args: &[S], cwd: &Path) -> LaunchOpenPaths {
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

pub(crate) fn forward_open_paths(app: &tauri::AppHandle, paths: Vec<String>, rejected: usize) {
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
pub(crate) struct ExitApproval {
    pub(crate) approved: AtomicBool,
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
    pub(crate) inner: Arc<Mutex<()>>,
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
    pub(crate) fn enqueue_import(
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

    /// Whether a save or rename is running. A poisoned lock counts as busy.
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    pub(crate) fn is_busy(&self) -> bool {
        self.lifecycle
            .lock()
            .map_or(true, |lifecycle| lifecycle.active.is_some())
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

#[tauri::command]
pub(crate) fn take_pending_open_paths(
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
pub(crate) fn quit_application(
    app: tauri::AppHandle,
    exit_approval: tauri::State<'_, ExitApproval>,
    mutations: tauri::State<'_, FileMutationCoordinator>,
) -> Result<(), String> {
    if mutations.request_exit()? {
        // The exit waits for the active save or rename, so macOS must not.
        decline_quit(app);
        return Ok(());
    }
    exit_approval.approved.store(true, Ordering::Release);
    app.exit(0);
    Ok(())
}

/// The frontend is keeping the app open for now, to show the unsaved-change
/// prompt or to finish an operation first. macOS may be waiting for that answer
/// before it quits the app, logs out, or restarts.
#[tauri::command]
pub(crate) fn decline_quit(app: tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    crate::quit_macos::decline(&app);
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{write, TestDirectory};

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
}
