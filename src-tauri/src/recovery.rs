//! Startup recovery state, the routine that runs both journal protocols' recovery
//! at launch, and the recovery commands the frontend calls.
//!
//! - `StartupRecoveryState` holds the recovery folder, the latest status, and the
//!   live-session rollback decisions (`RuntimeRollbackGuard`). `ensure_ready` is
//!   the gate that saves, imports, drops, and the formatter check first.
//! - `recover_startup_transactions` attempts the save, save-preparation, and
//!   filename-rename recoveries and blocks editing if any of them fails.
//! - `block_on_unresolved_transactions` raises the same block when a live
//!   operation leaves a record behind.
//!
//! The save protocol's half of recovery (the journal and preparation record types,
//! `recover_save_transactions_with_decisions`, `recover_save_preparations`,
//! rollback, and committed cleanup) is in `save_transaction.rs`. The filename
//! formatter's rename recovery stays in `filename_formatter.rs`.
//!
//! Deliberate choices about what stayed in `lib.rs`:
//! - `bounded_recovery_message` and its byte limit, which journal errors, filename
//!   reasons, and save failures also use.
//! - `transaction_data_dir`, which saves and the formatter use to place their
//!   journals, and `run()`, which registers the state and runs recovery first.

use super::{
    bounded_recovery_message, filename_formatter,
    journal::MAX_STARTUP_RECOVERY_ISSUES,
    save_transaction::{recover_save_preparations, recover_save_transactions_with_decisions},
    session::FileMutationCoordinator,
};
use serde::Serialize;
use std::{
    collections::HashSet,
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, Mutex},
};
use tauri::{Emitter, Manager};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StartupRecoveryIssue {
    pub(crate) workflow: &'static str,
    pub(crate) message: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StartupRecoveryStatus {
    pub(crate) blocked: bool,
    pub(crate) issues: Vec<StartupRecoveryIssue>,
    pub(crate) omitted_issue_count: usize,
    pub(crate) recovery_directory: String,
}

#[derive(Clone, Default)]
pub(crate) struct StartupRecoveryState {
    inner: Arc<Mutex<Option<(PathBuf, StartupRecoveryStatus)>>>,
    // Failed operations in this live session must resolve as rollbacks. A fresh
    // process has no retained editing identities and uses the durable markers.
    pub(crate) pending_rollbacks: Arc<Mutex<HashSet<PathBuf>>>,
}

impl StartupRecoveryState {
    pub(crate) fn initialize(
        &self,
        directory: PathBuf,
        status: StartupRecoveryStatus,
    ) -> Result<(), String> {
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

    pub(crate) fn directory(&self) -> Result<PathBuf, String> {
        self.inner
            .lock()
            .map_err(|_| "Vauta cannot read its recovery state.".to_string())?
            .as_ref()
            .map(|(directory, _)| directory.clone())
            .ok_or_else(|| "Vauta has not finished setting up recovery.".to_string())
    }

    pub(crate) fn replace_status(&self, status: StartupRecoveryStatus) -> Result<(), String> {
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

pub(crate) struct RuntimeRollbackGuard {
    pending: Arc<Mutex<HashSet<PathBuf>>>,
    journal: PathBuf,
}
impl RuntimeRollbackGuard {
    pub(crate) fn new(recovery: &StartupRecoveryState, journal: &Path) -> Self {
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
    pub(crate) fn committed(&self) {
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

pub(crate) fn recover_startup_transactions(app_data_dir: &Path) -> StartupRecoveryStatus {
    recover_startup_transactions_with_decisions(app_data_dir, &mut HashSet::new())
}

pub(crate) fn recover_startup_transactions_with_decisions(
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

#[tauri::command]
pub(crate) fn startup_recovery_status(
    recovery: tauri::State<'_, StartupRecoveryState>,
) -> Result<StartupRecoveryStatus, String> {
    recovery.status()
}

#[tauri::command]
pub(crate) async fn retry_startup_recovery(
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
pub(crate) fn show_startup_recovery_files(
    recovery: tauri::State<'_, StartupRecoveryState>,
) -> Result<(), String> {
    let directory = recovery.directory()?;
    fs::create_dir_all(&directory)
        .map_err(|error| format!("Could not create the recovery folder: {error}"))?;
    open_directory_in_file_manager(&directory)
}

pub(crate) fn has_unresolved_transactions(directory: &Path) -> bool {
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

pub(crate) fn block_on_unresolved_transactions(app: &tauri::AppHandle) {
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        save_transaction::{SAVE_PREPARATION_DIR, SAVE_TRANSACTION_DIR},
        test_support::TestDirectory,
    };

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
    fn live_recovery_cannot_unlock_after_its_journal_disappears() {
        let root = TestDirectory::new();
        let mut pending = std::collections::HashSet::from([root.0.join("missing.json")]);
        let status = super::recover_startup_transactions_with_decisions(&root.0, &mut pending);
        assert!(status.blocked);
        assert!(status.issues[0]
            .message
            .contains("recovery record for an unfinished file operation is missing"));
    }
}
