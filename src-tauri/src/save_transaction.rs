//! The save transaction: request types and admission, source fingerprints, the
//! preparation manifest, per-track staging, installation, rollback, committed
//! cleanup, the save half of startup recovery, and the `save_tracks` command.
//!
//! The protocol is one unit: preparation, the journal, installation, rollback,
//! cleanup, and recovery share record formats and ordering rules, so they and
//! their tests live together. `journal.rs` holds the record mechanics shared with
//! the filename rename transaction, and `fs_durable.rs` holds the durable
//! filesystem primitives.
//!
//! Deliberate choices about what stayed in `lib.rs`:
//! - `validate_track_text` and `validate_request_strings`, which the metadata
//!   readers, drop admission, the formatter, and the artwork commands also use.
//! - `contain_mutation_panic`, which the filename rename apply also calls.
//! - `bounded_recovery_message` and `transaction_data_dir`, which journal errors,
//!   filename reasons, and the formatter share.
//! - `E2E_COMMIT_FAILURE` and `set_e2e_commit_failure`, because `journal.rs`
//!   reads the flag for both transactions.
//! - `MAX_IMPORTED_TRACKS`, a count bound that imports, drops, recovery records,
//!   and saves share.

use crate::{
    artwork::{cover_mime_type, read_artwork_file, session_cover_source},
    audio_metadata::AudioMetadata,
    bounded_recovery_message, contain_mutation_panic,
    filename_rules::{
        describe_filename_problem, filename_conflict_reasons, inspect_destination,
        preserves_original_extension,
    },
    fs_durable::{
        remove_file_if_exists, remove_interrupted_placeholder, rename_without_replace,
        sync_directory, transaction_path,
    },
    journal::{
        create_durable_file, create_journal, create_transaction_marker,
        deserialize_recovery_entries, finish_journal, list_record_paths, read_record,
        read_recovery_record, record_recovery_error, recover_journals, revoke_transaction_commit,
        serialize_recovery_record, sync_original_directories, transaction_marker_path,
        MAX_STARTUP_RECOVERY_ISSUES,
    },
    recovery::{block_on_unresolved_transactions, RuntimeRollbackGuard, StartupRecoveryState},
    session::{
        replace_registered_files_after_commit, FileMutationCoordinator, FileMutationGuard,
        FileMutationKind, SessionFileRegistry,
    },
    tag_cache::ParsedTagCacheInvalidator,
    tag_fields::{canonical_value, TagField, TagValues},
    transaction_data_dir, validate_request_strings, validate_track_text, MAX_IMPORTED_TRACKS,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
#[cfg(feature = "e2e")]
use std::sync::atomic::AtomicU64;
use std::{
    collections::{HashMap, HashSet},
    fs::{self, OpenOptions},
    io::ErrorKind,
    path::{Path, PathBuf},
    sync::{atomic::Ordering, Mutex},
    time::{Duration, Instant, SystemTime},
};
use tauri::{Emitter, Manager};

#[cfg(feature = "e2e")]
static E2E_SAVE_DELAY_MS: AtomicU64 = AtomicU64::new(0);

#[cfg(feature = "e2e")]
#[tauri::command]
pub(crate) fn set_e2e_save_delay(milliseconds: u64) -> Result<(), String> {
    if milliseconds > 2_000 {
        return Err("The end-to-end save delay is too long".to_string());
    }
    E2E_SAVE_DELAY_MS.store(milliseconds, Ordering::Release);
    Ok(())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TrackSaveInfo {
    pub(crate) path: String,
    pub(crate) source_revision: Option<String>,
    pub(crate) overwrite_source_revision: Option<String>,
    pub(crate) filename: String,
    #[serde(flatten)]
    pub(crate) tags: TagValues,
    pub(crate) cover_path: Option<String>,
    pub(crate) cover_changed: bool,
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

impl SaveFailure {
    fn other(index: usize, filename: impl Into<String>, error: impl Into<String>) -> Self {
        Self {
            kind: SaveFailureKind::Other,
            observed_source_revision: None,
            index,
            filename: filename.into(),
            error: error.into(),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SaveResult {
    successful: Vec<SaveSuccess>,
    failed: Vec<SaveFailure>,
}

impl SaveResult {
    /// Nothing was saved, and every track has the same reason.
    fn all_failed(tracks: &[TrackSaveInfo], error: String) -> Self {
        Self {
            successful: Vec::new(),
            failed: tracks
                .iter()
                .enumerate()
                .map(|(index, track)| SaveFailure::other(index, &track.filename, &error))
                .collect(),
        }
    }
}

/// `Preparing` counts attempted staged copies, before any original changes.
/// `Installing` counts originals replaced.
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
enum SavePhase {
    Preparing,
    Installing,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SaveProgress {
    job_id: String,
    phase: SavePhase,
    completed: usize,
    total: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SaveSourceFingerprint {
    pub(crate) length: u64,
    pub(crate) modified: SystemTime,
    /// The volume and the file on it, so a different file at the same path never matches.
    pub(crate) identity: (u64, u64),
}
impl SaveSourceFingerprint {
    pub(crate) fn revision(&self) -> String {
        // An opaque token avoids losing u64 inode/timestamp precision in JavaScript.
        crate::artwork::lower_hex(&Sha256::digest(format!("{self:?}").as_bytes()))
    }

    pub(crate) fn read(path: &Path) -> Result<Self, String> {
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
            #[cfg(windows)]
            identity: windows_file_identity(path)
                .map_err(|error| format!("Could not inspect the source file: {error}"))?,
        })
    }
    pub(crate) fn verify(&self, path: &Path) -> Result<(), String> {
        if Self::read(path)? != *self {
            return Err(
                "The source file changed during this operation. Try again to check its current state."
                    .to_string(),
            );
        }
        Ok(())
    }
}

#[cfg(windows)]
fn windows_file_identity(path: &Path) -> std::io::Result<(u64, u64)> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    // Asking for no access works even while a player has the file open.
    let file = fs::OpenOptions::new().access_mode(0).open(path)?;
    let mut information = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the handle and the output both outlive the call.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut information) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    let index = u64::from(information.nFileIndexHigh) << 32 | u64::from(information.nFileIndexLow);
    Ok((u64::from(information.dwVolumeSerialNumber), index))
}

pub(crate) struct PreparedSave {
    has_artwork: bool,
    fingerprint: SaveSourceFingerprint,
    replacement_revision: String,
    index: usize,
    original: PathBuf,
    target: PathBuf,
    pub(crate) staged: PathBuf,
    backup: PathBuf,
}

pub(crate) const SAVE_TRANSACTION_DIR: &str = "save-transactions";
pub(crate) const SAVE_PREPARATION_DIR: &str = "save-preparations";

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

pub(crate) fn recover_save_preparations(app_data_dir: &Path) -> Result<(), String> {
    let (paths, mut errors) = list_record_paths(
        &app_data_dir.join(SAVE_PREPARATION_DIR),
        "preparation",
        "save preparation",
    )?;
    for path in paths {
        let result = read_record::<SavePreparationManifest>(&path, "save preparation").and_then(
            |manifest| {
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
            },
        );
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

fn sync_transaction_directories(journal: &SaveJournal) -> Result<(), String> {
    sync_original_directories(journal.entries.iter().map(|entry| entry.original.as_path()))
}

fn create_save_journal(app_data_dir: &Path, journal: &SaveJournal) -> Result<PathBuf, String> {
    create_journal(app_data_dir, SAVE_TRANSACTION_DIR, "save", journal)
}

fn finish_save_journal(journal_path: &Path) -> Result<(), String> {
    finish_journal(journal_path, &["installing", "commit", "restoring"])
}

fn rollback_save_transaction(journal_path: &Path, journal: &SaveJournal) -> Result<(), String> {
    revoke_transaction_commit(journal_path)?;
    let installing = transaction_marker_path(journal_path, "installing").exists();
    let restoring = transaction_marker_path(journal_path, "restoring").exists();
    let mut errors = Vec::new();

    // On filesystems without an exclusive rename, a crash can leave an empty
    // file where the interrupted rename was about to put this one.
    for entry in &journal.entries {
        if restoring {
            remove_interrupted_placeholder(&entry.backup, &entry.original)?;
        } else if installing {
            remove_interrupted_placeholder(&entry.staged, &entry.target)?;
        }
    }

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

pub(crate) fn recover_save_transactions_with_decisions(
    app_data_dir: &Path,
    pending: &mut HashSet<PathBuf>,
) -> Result<(), String> {
    recover_journals(
        app_data_dir,
        SAVE_TRANSACTION_DIR,
        "save",
        pending,
        |journal: &SaveJournal| journal.entries.len(),
        cleanup_committed_transaction,
        rollback_save_transaction,
    )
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
        SaveFailure::other(save.index, &tracks[save.index].filename, error)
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

/// Writes the requested tag values to `metadata` and returns whether any
/// changed. Only fields that differ from the file are written, so a value read
/// from the file is always accepted back unchanged. Every field is then read
/// back: the result must equal what the frontend will record as its saved
/// baseline.
fn apply_tag_values(metadata: &mut AudioMetadata, tags: &TagValues) -> Result<bool, String> {
    let changed: Vec<TagField> = TagField::ALL
        .into_iter()
        .filter(|field| metadata.field(*field) != tags[*field])
        .collect();
    for field in &changed {
        metadata.set_field(*field, &tags[*field])?;
    }
    // Before the check below, which confirms the move kept every shown value.
    metadata.move_legacy_dates();
    for field in TagField::ALL {
        let expected = if changed.contains(&field) {
            canonical_value(field, &tags[field])?
        } else {
            tags[field].clone()
        };
        if metadata.field(field) == expected {
            continue;
        }
        let number = match field {
            TagField::TrackTotal => Some(TagField::TrackNumber),
            TagField::DiscTotal => Some(TagField::DiscNumber),
            _ => None,
        };
        return Err(match number {
            Some(number) if metadata.field(number).is_empty() => format!(
                "Clearing {} also clears {}. Clear both, or keep the {}.",
                number.label(),
                field.label(),
                number.label()
            ),
            _ => format!("{} could not be saved as entered.", field.label()),
        });
    }
    Ok(!changed.is_empty())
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
    validate_track_text(TagField::ALL.into_iter().zip(track.tags.strs()))?;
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
    let tags_changed = apply_tag_values(&mut metadata, &track.tags)?;

    // A rename-only save changes no metadata. Prefer a sibling hard link for
    // regular files, but preserve the exact source bytes with a normal copy when
    // hard links are unavailable or the source is a symlink. Neither path may
    // rewrite or normalize the ID3 tag.
    if !tags_changed && !track.cover_changed {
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

    if track.cover_changed {
        // A new cover replaces only the shown one. Clearing removes every picture.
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
pub(crate) fn prepare_save(index: usize, track: &TrackSaveInfo) -> Result<PreparedSave, String> {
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

/// Stages each file before its original moves. A failure here affects only that
/// track; the remaining safely staged tracks can still be saved. Staging is
/// disk-bound and independent per track, so it runs on bounded worker threads;
/// results stay index-ordered so conflict resolution can rely on deterministic
/// ordering. `on_attempted` receives the number of tracks attempted so far,
/// failures included, one call at a time and in increasing order.
fn stage_tracks(
    tracks: &[TrackSaveInfo],
    planned_paths: &[(PathBuf, PathBuf)],
    on_attempted: impl FnMut(usize) + Send,
) -> Vec<Result<PreparedSave, SaveFailure>> {
    let worker_count = std::thread::available_parallelism()
        .map(|parallelism| parallelism.get())
        .unwrap_or(1)
        .clamp(1, 8);
    let results = Mutex::new((0..tracks.len()).map(|_| None).collect::<Vec<_>>());
    let attempted = Mutex::new((0_usize, on_attempted));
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
                let mut attempted = attempted
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                attempted.0 += 1;
                let completed = attempted.0;
                (attempted.1)(completed);
            });
        }
    });
    results
        .into_inner()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .into_iter()
        .flatten()
        .collect()
}

const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(100);

fn emit_save_progress(
    app: &tauri::AppHandle,
    job_id: &str,
    phase: SavePhase,
    completed: usize,
    total: usize,
) {
    let _ = app.emit(
        "track-save-progress",
        SaveProgress {
            job_id: job_id.to_string(),
            phase,
            completed,
            total,
        },
    );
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
            return SaveResult::all_failed(
                &tracks,
                format!("Could not prepare the save recovery record: {error}"),
            )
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
            return SaveResult::all_failed(
                &tracks,
                format!("Could not reserve temporary files for saving: {error}"),
            )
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
            return SaveResult::all_failed(
                &tracks,
                format!("Could not prepare the save recovery record: {error}"),
            )
        }
    };
    let mut preparation_guard = SavePreparationGuard(Some(preparation_path));

    let mut last_staging_emit = Instant::now();
    let staged = stage_tracks(&tracks, &planned_paths, |completed| {
        if last_staging_emit.elapsed() >= PROGRESS_EMIT_INTERVAL {
            emit_save_progress(&app, &job_id, SavePhase::Preparing, completed, tracks.len());
            last_staging_emit = Instant::now();
        }
    });
    for result in staged {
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
            failed.push(SaveFailure::other(
                save.index,
                &tracks[save.index].filename,
                error.clone(),
            ));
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
    emit_save_progress(&app, &job_id, SavePhase::Installing, 0, install_total);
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
            || last_install_emit.elapsed() >= PROGRESS_EMIT_INTERVAL
        {
            emit_save_progress(
                &app,
                &job_id,
                SavePhase::Installing,
                installed + 1,
                install_total,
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
            Err(error) => admission
                .failed
                .push(SaveFailure::other(index, track.filename, error)),
        }
    }
    for (index, track) in candidates {
        if counts[&track.path] > 1 {
            admission.failed.push(SaveFailure::other(
                index,
                track.filename,
                "The same file was included more than once in this save.",
            ));
        } else {
            admission.indexes.push(index);
            admission.tracks.push(track);
        }
    }
    admission
}

#[tauri::command]
pub(crate) async fn save_tracks(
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
                ]
                .into_iter()
                .chain(track.tags.strs())
                .chain([track.cover_path.as_deref().unwrap_or("")])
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

#[cfg(test)]
mod tests {
    use super::{
        cleanup_committed_transaction, committed_save_result, create_save_journal,
        create_save_preparation_manifest, create_transaction_marker, describe_filename_problem,
        prepare_save, recover_save_preparations, recover_save_transactions, rename_without_replace,
        stage_rename_only_with, sync_transaction_directories, transaction_failure_result,
        PreparedSave, SaveFailure, SaveFailureKind, SaveJournal, SaveJournalEntry,
        SavePreparationGuard, SessionFileRegistry, TrackSaveInfo,
    };
    use crate::artwork::artwork_cache_key;
    use crate::audio_metadata::AudioMetadata;
    use crate::import::track_info;
    use crate::recovery::{recover_startup_transactions, StartupRecoveryState};
    use crate::session::FileMutationCoordinator;
    use crate::tag_cache::parsed_tag_from_cache;
    use crate::tag_fields::{TagField, TagValues};
    use crate::test_support::{
        audio_payload, front_cover, id3v1_tag_bytes, jpeg_bytes, test_audio_payload, write,
        write_tagged_mp3, TestDirectory,
    };
    use crate::{
        retained_bytes::retained_audio_metadata_bytes, MAX_MULTILINE_FIELD_CODE_UNITS,
        MAX_STARTUP_RECOVERY_MESSAGE_BYTES, MAX_TRACK_FIELD_CODE_UNITS,
    };
    use id3::{
        frame::{Picture, PictureType},
        v1, v1v2, Encoder, Tag, TagLike, Version,
    };
    use metaflac::{
        block::PictureType as FlacPictureType, BlockType as FlacBlockType, Tag as FlacTag,
    };
    use mp4ameta::{
        Chapter as Mp4Chapter, Data as Mp4Data, FreeformIdent, Img as Mp4Image, Tag as Mp4Tag,
    };
    use std::{
        fs::{self, OpenOptions},
        io::Write,
        path::Path,
        sync::Arc,
        time::Duration,
    };

    #[test]
    fn resource_track_text_checks_utf16_and_rejects_save_before_staging() {
        let maximum = "😀".repeat(MAX_TRACK_FIELD_CODE_UNITS / 2);
        let title = |value: &str| super::validate_track_text([(TagField::Title, value)]);
        assert!(title(&maximum).is_ok());
        assert_eq!(
            title(&format!("{maximum}x")).unwrap_err(),
            "Title is too long.\nLimit: 65,536 UTF-16 code units."
        );
        // Comment and Lyrics allow a longer value.
        let lyrics = |value: &str| super::validate_track_text([(TagField::Lyrics, value)]);
        assert!(lyrics(&format!("{maximum}x")).is_ok());
        assert!(lyrics(&"x".repeat(MAX_MULTILINE_FIELD_CODE_UNITS)).is_ok());
        assert_eq!(
            lyrics(&"x".repeat(MAX_MULTILINE_FIELD_CODE_UNITS + 1)).unwrap_err(),
            "Lyrics is too long.\nLimit: 262,144 UTF-16 code units."
        );
        let root = TestDirectory::new();
        let path = root.0.join("track.mp3");
        write_tagged_mp3(&path, Vec::new());
        let original = fs::read(&path).unwrap();
        let mut track = track_to_save(&root.0, "track.mp3");
        track.tags[TagField::Title] = "x".repeat(MAX_TRACK_FIELD_CODE_UNITS + 1);
        assert!(prepare_save(0, &track)
            .err()
            .expect("oversized field must fail")
            .contains("65,536"));
        assert_eq!(fs::read(&path).unwrap(), original);
        assert_eq!(fs::read_dir(&root.0).unwrap().count(), 1);
        let mut tag = Tag::read_from_path(&path).unwrap();
        tag.set_album_artist(&track.tags[TagField::Title]);
        tag.write_to_path(&path, Version::Id3v24).unwrap();
        let imported = track_info(path);
        assert!(imported
            .tag_error
            .unwrap()
            .starts_with("Album Artist is too long."));
        assert!(imported.tags[TagField::AlbumArtist].is_empty());
        assert!(imported.source_revision.is_none());
    }

    #[test]
    fn lyrics_longer_than_a_one_line_field_import_and_save() {
        let root = TestDirectory::new();
        let path = root.0.join("lyrics.mp3");
        write_tagged_mp3(&path, Vec::new());
        let long = "la ".repeat(MAX_TRACK_FIELD_CODE_UNITS);
        let mut tag = Tag::read_from_path(&path).unwrap();
        tag.add_frame(id3::frame::Lyrics {
            lang: "eng".to_string(),
            description: String::new(),
            text: long.clone(),
        });
        tag.write_to_path(&path, Version::Id3v24).unwrap();

        let imported = track_info(path.clone());
        assert_eq!(imported.tag_error, None);
        assert_eq!(imported.tags[TagField::Lyrics], long);
        let mut track = track_matching_disk(&root.0, "lyrics.mp3");
        track.tags[TagField::Title] = "New title".to_string();
        let prepared = prepare_save(0, &track).expect("a file with long lyrics should save");
        let staged = Tag::read_from_path(&prepared.staged).unwrap();
        assert_eq!(staged.title(), Some("New title"));
        assert_eq!(
            staged.lyrics().next().map(|lyrics| lyrics.text.as_str()),
            Some(long.as_str())
        );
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

    fn prepared_save(root: &Path, index: usize, filename: &str) -> PreparedSave {
        PreparedSave {
            has_artwork: false,
            replacement_revision: "test-revision".to_string(),
            fingerprint: super::SaveSourceFingerprint {
                length: 0,
                modified: std::time::SystemTime::UNIX_EPOCH,
                identity: (0, 0),
            },
            index,
            original: root.join(format!("original-{filename}")),
            target: root.join(filename),
            staged: root.join(format!("staged-{filename}")),
            backup: root.join(format!("backup-{filename}")),
        }
    }

    /// A save request whose tags match the file on disk, as an import reports
    /// them. Tests then change only the fields they edit.
    fn track_matching_disk(root: &Path, filename: &str) -> TrackSaveInfo {
        let mut track = track_to_save(root, filename);
        track.tags = track_info(root.join(filename)).tags;
        track
    }

    fn track_to_save(root: &Path, filename: &str) -> TrackSaveInfo {
        TrackSaveInfo {
            overwrite_source_revision: None,
            source_revision: super::SaveSourceFingerprint::read(&root.join(filename))
                .ok()
                .map(|fingerprint| fingerprint.revision()),
            path: root.join(filename).to_string_lossy().to_string(),
            filename: filename.to_string(),
            tags: TagValues::default(),
            cover_path: None,
            cover_changed: false,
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
    fn saving_a_track_number_of_zero_clears_it_without_erroring() {
        let root = TestDirectory::new();
        let path = root.0.join("zero.mp3");
        write_tagged_mp3(&path, Vec::new());
        let mut track = track_to_save(&root.0, "zero.mp3");
        track.tags[TagField::Title] = "Updated title".to_string();
        track.tags[TagField::TrackNumber] = "0".to_string();

        let prepared = prepare_save(0, &track).expect("a track number of 0 must not fail staging");

        let staged = Tag::read_from_path(&prepared.staged).unwrap();
        assert_eq!(staged.title(), Some("Updated title"));
        assert_eq!(staged.track(), None);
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
        assert_eq!(imported.tags[TagField::Title], "Original title");
        assert_eq!(imported.tags[TagField::Artist], "Original artist");
        assert_eq!(imported.tags[TagField::Album], "Original album");
        assert_eq!(
            imported.tags[TagField::AlbumArtist],
            "Original album artist"
        );
        assert_eq!(imported.tags[TagField::Genre], "Original genre");
        assert_eq!(imported.tags[TagField::TrackNumber], "3");
        assert!(imported.has_artwork);
        assert!(imported.cover_path.is_none());
        assert!(imported.tag_error.is_none());

        let mut track = track_matching_disk(&root.0, "track.m4a");
        track.tags[TagField::Title] = "Updated title".to_string();
        track.tags[TagField::Artist] = "Updated artist".to_string();
        track.tags[TagField::Album] = "Updated album".to_string();
        track.tags[TagField::AlbumArtist] = "Updated album artist".to_string();
        track.tags[TagField::Genre] = "Updated genre".to_string();
        track.tags[TagField::TrackNumber] = "4".to_string();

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

        track.tags[TagField::TrackNumber].clear();
        track.tags[TagField::TrackTotal].clear();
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
        track.tags[TagField::Title] = "Original title".to_string();
        track.tags[TagField::Artist] = "Original artist".to_string();
        track.tags[TagField::Album] = "Original album".to_string();
        track.tags[TagField::AlbumArtist] = "Original album artist".to_string();
        track.tags[TagField::Genre] = "Original genre".to_string();
        track.tags[TagField::TrackNumber] = "3".to_string();
        track.cover_changed = true;
        track.cover_path = Some(replacement_path.to_string_lossy().to_string());

        let prepared = prepare_save(0, &track).expect("M4A artwork should be staged");

        assert_eq!(mdat_payloads(&prepared.staged), original_media);
        let staged = Mp4Tag::read_from_path(&prepared.staged).unwrap();
        assert_eq!(staged.artworks().count(), 1);
        assert_eq!(staged.artwork().unwrap().data, replacement);

        track.tags[TagField::TrackNumber] = "65536".to_string();
        let error = prepare_save(1, &track)
            .err()
            .expect("an out-of-range M4A track number must fail");
        assert!(error.contains("65,535"), "{error}");
    }

    /// Writes an audio fixture of the given format and returns a function that
    /// reads its audio payload, so tests can prove saves leave audio alone.
    fn write_fixture(path: &Path, extension: &str) -> fn(&Path) -> Vec<u8> {
        match extension {
            "mp3" => {
                write_tagged_mp3(path, Vec::new());
                audio_payload
            }
            "m4a" => {
                write_m4a_fixture(path, false);
                |path| mdat_payloads(path).concat()
            }
            _ => {
                write_flac_fixture(path);
                flac_audio_payload
            }
        }
    }

    /// Reads a staged file, whose `.staged` name hides its format, through a
    /// copy named for the format.
    fn staged_metadata(staged: &Path, extension: &str) -> AudioMetadata {
        let copy = staged.with_extension(format!("check.{extension}"));
        fs::copy(staged, &copy).unwrap();
        let metadata = AudioMetadata::read_from_path(&copy).unwrap();
        fs::remove_file(copy).unwrap();
        metadata
    }

    const EVERY_FIELD: [(TagField, &str); TagField::COUNT] = [
        (TagField::Title, "Song"),
        (TagField::Artist, "First; Second"),
        (TagField::AlbumArtist, "Band"),
        (TagField::Album, "Record"),
        (TagField::Genre, "Jazz; Funk"),
        (TagField::Year, "1997-05-12"),
        (TagField::TrackNumber, "4"),
        (TagField::TrackTotal, "11"),
        (TagField::DiscNumber, "2"),
        (TagField::DiscTotal, "3"),
        (TagField::Composer, "Writer"),
        (TagField::Conductor, "Leader"),
        (TagField::Lyricist, "Poet; Second poet"),
        (TagField::Grouping, "Session"),
        (TagField::Comment, "Ripped from vinyl"),
        (TagField::Lyrics, "First line\nSecond line"),
        (TagField::Compilation, "Yes"),
        (TagField::Bpm, "128"),
        (TagField::OriginalYear, "1975"),
        (TagField::Label, "Imprint"),
        (TagField::Copyright, "2001 Someone"),
        (TagField::Isrc, "USABC9700001"),
        (TagField::TitleSort, "Song, The"),
        (TagField::ArtistSort, "First, The"),
        (TagField::AlbumSort, "Record, A"),
        (TagField::AlbumArtistSort, "Band, The"),
    ];

    #[test]
    fn every_tag_field_saves_reads_back_and_clears_in_every_format() {
        let root = TestDirectory::new();
        for extension in ["mp3", "m4a", "flac"] {
            let name = format!("fields.{extension}");
            let path = root.0.join(&name);
            let payload = write_fixture(&path, extension);
            let audio = payload(&path);

            let mut track = track_matching_disk(&root.0, &name);
            for (field, value) in EVERY_FIELD {
                track.tags[field] = value.to_string();
            }
            let prepared =
                prepare_save(0, &track).unwrap_or_else(|error| panic!("{extension}: {error}"));
            assert_eq!(
                payload(&prepared.staged),
                audio,
                "{extension}: audio changed"
            );
            let staged = staged_metadata(&prepared.staged, extension);
            for (field, value) in EVERY_FIELD {
                assert_eq!(staged.field(field), value, "{extension}: {field:?}");
            }

            // Install the staged file so the next request starts from it.
            fs::rename(&prepared.staged, &path).unwrap();
            let mut cleared = track_matching_disk(&root.0, &name);
            for field in TagField::ALL {
                cleared.tags[field].clear();
            }
            let prepared =
                prepare_save(1, &cleared).unwrap_or_else(|error| panic!("{extension}: {error}"));
            assert_eq!(
                payload(&prepared.staged),
                audio,
                "{extension}: audio changed"
            );
            let staged = staged_metadata(&prepared.staged, extension);
            for field in TagField::ALL {
                assert_eq!(
                    staged.field(field),
                    "",
                    "{extension}: {field:?} was not cleared"
                );
            }
        }
    }

    #[test]
    fn text_fields_save_one_value_exactly_as_typed() {
        // Spotify and Apple Music show only the first of several values, so
        // "A, B" or "A; B" is saved as one string.
        let root = TestDirectory::new();
        for extension in ["mp3", "m4a", "flac"] {
            let name = format!("single.{extension}");
            let path = root.0.join(&name);
            write_fixture(&path, extension);
            let mut track = track_matching_disk(&root.0, &name);
            track.tags[TagField::Artist] = "One; Two".to_string();
            track.tags[TagField::Genre] = "Rock, Pop".to_string();
            let prepared = prepare_save(0, &track).unwrap();
            match extension {
                "mp3" => {
                    let tag = Tag::read_from_path(&prepared.staged).unwrap();
                    assert_eq!(tag.artists(), Some(vec!["One; Two"]));
                    assert_eq!(tag.genres(), Some(vec!["Rock, Pop"]));
                }
                "m4a" => {
                    let tag = Mp4Tag::read_from_path(&prepared.staged).unwrap();
                    assert_eq!(tag.artists().collect::<Vec<_>>(), ["One; Two"]);
                    assert_eq!(tag.genres().collect::<Vec<_>>(), ["Rock, Pop"]);
                }
                _ => {
                    let tag = FlacTag::read_from_path(&prepared.staged).unwrap();
                    assert_eq!(
                        tag.get_vorbis("ARTIST").unwrap().collect::<Vec<_>>(),
                        ["One; Two"]
                    );
                    assert_eq!(
                        tag.get_vorbis("GENRE").unwrap().collect::<Vec<_>>(),
                        ["Rock, Pop"]
                    );
                }
            }
        }
    }

    #[test]
    fn a_total_needs_its_number_in_every_format() {
        let root = TestDirectory::new();
        // A refused save leaves the file as it was and stages nothing.
        let unchanged = |path: &Path, expected: &[u8], fixtures: usize, extension: &str| {
            assert_eq!(fs::read(path).unwrap(), expected, "{extension}");
            assert_eq!(
                fs::read_dir(&root.0).unwrap().count(),
                fixtures,
                "{extension}"
            );
        };
        for (index, extension) in ["mp3", "m4a", "flac"].into_iter().enumerate() {
            let name = format!("totals.{extension}");
            let path = root.0.join(&name);
            write_fixture(&path, extension);
            let before = fs::read(&path).unwrap();
            let mut track = track_matching_disk(&root.0, &name);
            track.tags[TagField::DiscNumber].clear();
            track.tags[TagField::DiscTotal] = "2".to_string();
            let error = prepare_save(0, &track).err().unwrap();
            assert_eq!(error, "Enter a Disc # before a Disc Total.", "{extension}");
            unchanged(&path, &before, index + 1, extension);

            let mut track = track_matching_disk(&root.0, &name);
            track.tags[TagField::TrackNumber] = "5".to_string();
            track.tags[TagField::TrackTotal] = "9".to_string();
            let prepared = prepare_save(1, &track).unwrap();
            fs::rename(&prepared.staged, &path).unwrap();
            let saved = fs::read(&path).unwrap();
            // Clearing Track # while keeping its total would leave the saved
            // baseline out of step with the file, so the save is refused.
            let mut track = track_matching_disk(&root.0, &name);
            track.tags[TagField::TrackNumber].clear();
            let error = prepare_save(2, &track).err().unwrap();
            assert_eq!(
                error, "Clearing Track # also clears Track Total. Clear both, or keep the Track #.",
                "{extension}"
            );
            unchanged(&path, &saved, index + 1, extension);
        }
    }

    #[test]
    fn a_total_stored_without_its_number_is_shown_and_kept_when_a_number_is_added() {
        let root = TestDirectory::new();
        for extension in ["mp3", "m4a", "flac"] {
            let name = format!("total-only.{extension}");
            let path = root.0.join(&name);
            write_fixture(&path, extension);
            match extension {
                "mp3" => {
                    let mut tag = Tag::read_from_path(&path).unwrap();
                    tag.set_text("TRCK", "0/12");
                    tag.write_to_path(&path, Version::Id3v24).unwrap();
                }
                "m4a" => {
                    let mut tag = Mp4Tag::read_from_path(&path).unwrap();
                    tag.set_track(0, 12);
                    tag.write_to_path(&path).unwrap();
                }
                _ => {
                    let mut tag = FlacTag::read_from_path(&path).unwrap();
                    tag.remove_vorbis("TRACKNUMBER");
                    tag.set_vorbis("TRACKTOTAL", vec!["12"]);
                    tag.save().unwrap();
                }
            }
            let imported = track_info(path.clone());
            assert_eq!(imported.tags[TagField::TrackNumber], "", "{extension}");
            assert_eq!(imported.tags[TagField::TrackTotal], "12", "{extension}");

            let mut track = track_matching_disk(&root.0, &name);
            track.tags[TagField::TrackNumber] = "3".to_string();
            let prepared =
                prepare_save(0, &track).unwrap_or_else(|error| panic!("{extension}: {error}"));
            let staged = staged_metadata(&prepared.staged, extension);
            assert_eq!(staged.field(TagField::TrackNumber), "3", "{extension}");
            assert_eq!(staged.field(TagField::TrackTotal), "12", "{extension}");
        }
    }

    #[test]
    fn an_mp3_total_without_a_parsable_number_is_shown_and_kept() {
        let root = TestDirectory::new();
        for (index, stored) in ["/12", " / 12", "x/12"].into_iter().enumerate() {
            let name = format!("total-{index}.mp3");
            let path = root.0.join(&name);
            write_tagged_mp3(&path, Vec::new());
            let mut tag = Tag::read_from_path(&path).unwrap();
            tag.set_text("TRCK", stored);
            tag.set_text("TPOS", stored);
            tag.write_to_path(&path, Version::Id3v24).unwrap();
            let imported = track_info(path.clone());
            assert_eq!(imported.tags[TagField::TrackNumber], "", "{stored:?}");
            assert_eq!(imported.tags[TagField::TrackTotal], "12", "{stored:?}");
            assert_eq!(imported.tags[TagField::DiscTotal], "12", "{stored:?}");

            let mut track = track_matching_disk(&root.0, &name);
            track.tags[TagField::TrackNumber] = "3".to_string();
            track.tags[TagField::DiscNumber] = "1".to_string();
            let prepared =
                prepare_save(index, &track).unwrap_or_else(|error| panic!("{stored:?}: {error}"));
            let staged = Tag::read_from_path(&prepared.staged).unwrap();
            assert_eq!(staged.get("TRCK").unwrap().content().text(), Some("3/12"));
            assert_eq!(staged.get("TPOS").unwrap().content().text(), Some("1/12"));

            // Clearing the shown total removes the frame.
            let mut track = track_matching_disk(&root.0, &name);
            track.tags[TagField::TrackTotal].clear();
            let prepared = prepare_save(10 + index, &track)
                .unwrap_or_else(|error| panic!("{stored:?}: {error}"));
            assert!(Tag::read_from_path(&prepared.staged)
                .unwrap()
                .get("TRCK")
                .is_none());
        }
    }

    #[test]
    fn a_text_bpm_reads_as_a_number_and_other_text_is_kept() {
        let root = TestDirectory::new();
        for (index, (stored, shown)) in [("0", ""), (" 0128 ", "128"), ("120.5", "120.5")]
            .into_iter()
            .enumerate()
        {
            for extension in ["mp3", "flac"] {
                let name = format!("bpm-{index}.{extension}");
                let path = root.0.join(&name);
                write_fixture(&path, extension);
                if extension == "mp3" {
                    let mut tag = Tag::read_from_path(&path).unwrap();
                    tag.set_text("TBPM", stored);
                    tag.write_to_path(&path, Version::Id3v24).unwrap();
                } else {
                    let mut tag = FlacTag::read_from_path(&path).unwrap();
                    tag.set_vorbis("BPM", vec![stored]);
                    tag.save().unwrap();
                }
                assert_eq!(
                    track_info(path).tags[TagField::Bpm],
                    shown,
                    "{extension} {stored:?}"
                );

                // An unrelated edit saves and keeps the stored text.
                let mut track = track_matching_disk(&root.0, &name);
                track.tags[TagField::Title] = "New title".to_string();
                let prepared = prepare_save(index, &track)
                    .unwrap_or_else(|error| panic!("{extension} {stored:?}: {error}"));
                let staged = staged_metadata(&prepared.staged, extension);
                assert_eq!(staged.field(TagField::Bpm), shown, "{extension} {stored:?}");
            }
        }
    }

    #[test]
    fn an_unrelated_save_moves_id3v23_dates_to_id3v24_frames() {
        let root = TestDirectory::new();
        // Stored frames, the shown Year, and the frames that stay.
        type Case<'a> = (&'a [(&'a str, &'a str)], &'a str, &'a [&'a str]);
        let cases: [Case; 3] = [
            (&[("TYER", "1997")], "1997", &[]),
            (
                &[("TYER", "1997"), ("TDAT", "1205"), ("TIME", "0730")],
                "1997-05-12T07:30",
                &[],
            ),
            // An invalid day and month is not part of the date and is kept.
            (&[("TYER", "1997"), ("TDAT", "3102")], "1997", &["TDAT"]),
        ];
        for (index, (frames, shown, kept)) in cases.into_iter().enumerate() {
            let name = format!("v23-{index}.mp3");
            let path = root.0.join(&name);
            write_tagged_mp3(&path, Vec::new());
            let mut tag = Tag::read_from_path(&path).unwrap();
            for (frame, value) in frames {
                tag.set_text(*frame, *value);
            }
            tag.set_text("TORY", "1990");
            tag.write_to_path(&path, Version::Id3v23).unwrap();
            let imported = track_info(path.clone());
            assert_eq!(imported.tags[TagField::Year], shown, "{frames:?}");
            assert_eq!(imported.tags[TagField::OriginalYear], "1990");

            let mut track = track_matching_disk(&root.0, &name);
            track.tags[TagField::Title] = "New title".to_string();
            let prepared =
                prepare_save(index, &track).unwrap_or_else(|error| panic!("{frames:?}: {error}"));
            let staged = Tag::read_from_path(&prepared.staged).unwrap();
            assert_eq!(
                staged.get("TDRC").and_then(|frame| frame.content().text()),
                Some(shown)
            );
            assert_eq!(
                staged.get("TDOR").and_then(|frame| frame.content().text()),
                Some("1990")
            );
            for frame in ["TYER", "TDAT", "TIME", "TORY"] {
                assert_eq!(
                    staged.get(frame).is_some(),
                    kept.contains(&frame),
                    "{frames:?} {frame}"
                );
            }
        }

        // A file that already has TDRC keeps its older frames.
        let path = root.0.join("both.mp3");
        write_tagged_mp3(&path, Vec::new());
        let mut tag = Tag::read_from_path(&path).unwrap();
        tag.set_text("TDRC", "2001");
        tag.set_text("TYER", "1997");
        tag.write_to_path(&path, Version::Id3v24).unwrap();
        let mut track = track_matching_disk(&root.0, "both.mp3");
        track.tags[TagField::Title] = "New title".to_string();
        let prepared = prepare_save(9, &track).unwrap();
        let staged = Tag::read_from_path(&prepared.staged).unwrap();
        assert_eq!(
            staged.get("TDRC").and_then(|frame| frame.content().text()),
            Some("2001")
        );
        assert_eq!(
            staged.get("TYER").and_then(|frame| frame.content().text()),
            Some("1997")
        );
    }

    #[test]
    fn lyrics_keep_their_lines_and_mp3_timed_lyrics_are_untouched() {
        let root = TestDirectory::new();
        let path = root.0.join("lyrics.mp3");
        write_tagged_mp3(&path, Vec::new());
        let mut tag = Tag::read_from_path(&path).unwrap();
        tag.add_frame(id3::frame::Lyrics {
            lang: "deu".to_string(),
            description: "Text".to_string(),
            text: "Erste Zeile\nZweite Zeile".to_string(),
        });
        let timed = id3::frame::SynchronisedLyrics {
            lang: "eng".to_string(),
            timestamp_format: id3::frame::TimestampFormat::Ms,
            content_type: id3::frame::SynchronisedLyricsType::Lyrics,
            description: String::new(),
            content: vec![(0, "Timed".to_string())],
        };
        tag.add_frame(timed.clone());
        tag.write_to_path(&path, Version::Id3v24).unwrap();
        assert_eq!(
            track_info(path.clone()).tags[TagField::Lyrics],
            "Erste Zeile\nZweite Zeile"
        );

        let mut track = track_matching_disk(&root.0, "lyrics.mp3");
        track.tags[TagField::Lyrics] = "New first\nNew second".to_string();
        let prepared = prepare_save(0, &track).unwrap();
        let staged = Tag::read_from_path(&prepared.staged).unwrap();
        let lyrics: Vec<_> = staged
            .lyrics()
            .map(|lyrics| {
                (
                    lyrics.lang.as_str(),
                    lyrics.description.as_str(),
                    lyrics.text.as_str(),
                )
            })
            .collect();
        assert_eq!(lyrics, [("deu", "", "New first\nNew second")]);
        assert_eq!(staged.synchronised_lyrics().collect::<Vec<_>>(), [&timed]);
    }

    #[test]
    fn mp3_grouping_follows_the_frame_the_file_already_uses() {
        let root = TestDirectory::new();
        let save = |name: &str, frames: &[(&str, &str)], grouping: &str| {
            let path = root.0.join(name);
            write_tagged_mp3(&path, Vec::new());
            let mut tag = Tag::read_from_path(&path).unwrap();
            for (id, text) in frames {
                tag.set_text(*id, *text);
            }
            tag.write_to_path(&path, Version::Id3v24).unwrap();
            let before = track_info(path.clone()).tags[TagField::Grouping].clone();
            let mut track = track_matching_disk(&root.0, name);
            track.tags[TagField::Grouping] = grouping.to_string();
            let staged = Tag::read_from_path(&prepare_save(0, &track).unwrap().staged).unwrap();
            let text = |id| {
                staged
                    .get(id)
                    .and_then(|frame| frame.content().text())
                    .map(str::to_string)
            };
            (before, text("TIT1"), text("GRP1"))
        };
        // No grouping yet: GRP1, as Mp3tag and Apple Music show it.
        assert_eq!(
            save("none.mp3", &[], "Set"),
            (String::new(), None, Some("Set".into()))
        );
        // Picard- or foobar2000-style TIT1 stays where those apps read it.
        assert_eq!(
            save("tit1.mp3", &[("TIT1", "Old")], "Set"),
            ("Old".into(), Some("Set".into()), None)
        );
        assert_eq!(
            save("tit1-cleared.mp3", &[("TIT1", "Old")], ""),
            ("Old".into(), None, None)
        );
        // iTunes-style GRP1: Grouping stays in GRP1 and TIT1 (Work) is kept.
        assert_eq!(
            save("grp1.mp3", &[("GRP1", "Old"), ("TIT1", "Work")], "Set"),
            ("Old".into(), Some("Work".into()), Some("Set".into()))
        );
        // Clearing it keeps Work from reading as Grouping.
        assert_eq!(
            save("cleared.mp3", &[("GRP1", "Old"), ("TIT1", "Work")], ""),
            ("Old".into(), Some("Work".into()), Some(String::new()))
        );
        assert_eq!(
            save("grp1-only.mp3", &[("GRP1", "Old")], ""),
            ("Old".into(), None, None)
        );
    }

    #[test]
    fn mp3_comments_in_every_language_are_shown_and_replaced_together() {
        let root = TestDirectory::new();
        let path = root.0.join("languages.mp3");
        write_tagged_mp3(&path, Vec::new());
        let mut tag = Tag::read_from_path(&path).unwrap();
        for (lang, text) in [("eng", "English"), ("deu", "Deutsch")] {
            tag.add_frame(id3::frame::Comment {
                lang: lang.to_string(),
                description: String::new(),
                text: text.to_string(),
            });
        }
        tag.write_to_path(&path, Version::Id3v24).unwrap();
        assert_eq!(
            track_info(path.clone()).tags[TagField::Comment],
            "English; Deutsch"
        );

        let mut track = track_matching_disk(&root.0, "languages.mp3");
        track.tags[TagField::Comment] = "One".to_string();
        let prepared = prepare_save(0, &track).unwrap();
        let staged = Tag::read_from_path(&prepared.staged).unwrap();
        let comments: Vec<_> = staged
            .comments()
            .map(|comment| (comment.lang.as_str(), comment.text.as_str()))
            .collect();
        assert_eq!(comments, [("eng", "One")]);
    }

    #[test]
    fn mp3_year_replaces_legacy_frames_and_comment_keeps_described_comments() {
        let root = TestDirectory::new();
        let path = root.0.join("legacy.mp3");
        write_tagged_mp3(&path, Vec::new());
        let mut tag = Tag::read_from_path(&path).unwrap();
        tag.set_text("TYER", "1988");
        tag.set_text("TORY", "1970");
        tag.add_frame(id3::frame::Comment {
            lang: "eng".to_string(),
            description: "iTunNORM".to_string(),
            text: "00000A".to_string(),
        });
        tag.add_frame(id3::frame::Comment {
            lang: "deu".to_string(),
            description: String::new(),
            text: "Alt".to_string(),
        });
        tag.write_to_path(&path, Version::Id3v24).unwrap();

        let imported = track_info(path.clone());
        assert_eq!(imported.tags[TagField::Year], "1988");
        assert_eq!(imported.tags[TagField::OriginalYear], "1970");
        assert_eq!(imported.tags[TagField::Comment], "Alt");

        let mut track = track_matching_disk(&root.0, "legacy.mp3");
        track.tags[TagField::Year] = "1989".to_string();
        track.tags[TagField::OriginalYear] = "1971".to_string();
        track.tags[TagField::Comment] = "New".to_string();
        let prepared = prepare_save(0, &track).unwrap();
        let staged = Tag::read_from_path(&prepared.staged).unwrap();
        assert!(staged.get("TYER").is_none());
        assert!(staged.get("TORY").is_none());
        assert_eq!(
            staged.get("TDRC").and_then(|frame| frame.content().text()),
            Some("1989")
        );
        assert_eq!(
            staged.get("TDOR").and_then(|frame| frame.content().text()),
            Some("1971")
        );
        let comments: Vec<_> = staged
            .comments()
            .map(|comment| {
                (
                    comment.lang.as_str(),
                    comment.description.as_str(),
                    comment.text.as_str(),
                )
            })
            .collect();
        assert_eq!(
            comments,
            [("eng", "iTunNORM", "00000A"), ("deu", "", "New")]
        );
    }

    #[test]
    fn m4a_uses_itunes_atoms_and_freeform_items() {
        let root = TestDirectory::new();
        let path = root.0.join("items.m4a");
        write_m4a_fixture(&path, false);
        let mut track = track_matching_disk(&root.0, "items.m4a");
        track.tags[TagField::Compilation] = "Yes".to_string();
        track.tags[TagField::Bpm] = "70000".to_string();
        let error = prepare_save(0, &track).err().unwrap();
        assert_eq!(
            error,
            "For M4A files, BPM must be blank or between 1 and 65,535."
        );

        track.tags[TagField::Bpm] = "96".to_string();
        track.tags[TagField::Label] = "Imprint".to_string();
        track.tags[TagField::Grouping] = "Set".to_string();
        let prepared = prepare_save(1, &track).unwrap();
        let tag = Mp4Tag::read_from_path(&prepared.staged).unwrap();
        assert!(tag.compilation());
        assert_eq!(tag.bpm(), Some(96));
        assert_eq!(tag.grouping(), Some("Set"));
        assert_eq!(
            tag.strings_of(&FreeformIdent::new_static("com.apple.iTunes", "LABEL"))
                .collect::<Vec<_>>(),
            ["Imprint"]
        );
    }

    #[test]
    fn invalid_values_are_refused_before_staging() {
        let root = TestDirectory::new();
        write_tagged_mp3(&root.0.join("invalid.mp3"), Vec::new());
        for (field, value, expected) in [
            (
                TagField::Year,
                "May 1997",
                "Year must be blank, a year such as 1997, or a date such as 1997-05-12.",
            ),
            (
                TagField::Compilation,
                "maybe",
                "Compilation must be Yes or blank.",
            ),
            (
                TagField::Bpm,
                "fast",
                "BPM must be blank or a positive whole number. Entering 0 clears it.",
            ),
            (
                TagField::Comment,
                "a\0b",
                "Comment cannot contain a null character.",
            ),
        ] {
            let mut track = track_matching_disk(&root.0, "invalid.mp3");
            track.tags[field] = value.to_string();
            assert_eq!(prepare_save(0, &track).err().as_deref(), Some(expected));
            assert_eq!(
                fs::read_dir(&root.0).unwrap().count(),
                1,
                "nothing was staged"
            );
        }
    }

    #[test]
    fn alac_m4a_filename_only_save_is_byte_identical() {
        let root = TestDirectory::new();
        let path = root.0.join("lossless.M4A");
        write_m4a_fixture(&path, true);
        let original = fs::read(&path).unwrap();
        let mut track = track_matching_disk(&root.0, "lossless.M4A");
        track.filename = "renamed.M4A".to_string();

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
        assert_eq!(imported.tags[TagField::Title], "Original title");
        assert_eq!(
            imported.tags[TagField::Artist],
            "Original artist; Second artist"
        );
        assert_eq!(
            imported.tags[TagField::AlbumArtist],
            "Original album artist"
        );
        assert_eq!(imported.tags[TagField::Album], "Original album");
        assert_eq!(imported.tags[TagField::Genre], "Original genre");
        assert_eq!(imported.tags[TagField::TrackNumber], "3");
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

        let mut track = track_matching_disk(&root.0, "track.flac");
        track.tags[TagField::Title] = "Updated title".to_string();
        track.tags[TagField::Artist] = "Updated artist".to_string();
        track.tags[TagField::AlbumArtist] = "Updated album artist".to_string();
        track.tags[TagField::Album] = "Updated album".to_string();
        track.tags[TagField::Genre] = "Updated genre".to_string();
        track.tags[TagField::TrackNumber] = "4".to_string();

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
        assert_eq!(metadata.field(TagField::AlbumArtist), "Alias artist");
        let retained = retained_audio_metadata_bytes(&metadata).unwrap();
        assert!(retained > std::mem::size_of::<AudioMetadata>());

        let replacement = jpeg_bytes(32, 32);
        let replacement_path = root.0.join("replacement.jpg");
        fs::write(&replacement_path, &replacement).unwrap();
        let mut track = track_matching_disk(&root.0, "artwork.FLAC");
        track.tags[TagField::Title] = "Original title".to_string();
        track.tags[TagField::Artist] = "Original artist".to_string();
        track.tags[TagField::AlbumArtist] = "Canonical artist".to_string();
        track.tags[TagField::Album] = "Original album".to_string();
        track.tags[TagField::Genre] = "Original genre".to_string();
        track.tags[TagField::TrackNumber] = "4".to_string();
        track.cover_changed = true;
        track.cover_path = Some(replacement_path.to_string_lossy().to_string());

        let prepared = prepare_save(0, &track).expect("FLAC artwork should be staged");
        assert_eq!(flac_audio_payload(&prepared.staged), original_audio);
        let staged = FlacTag::read_from_path(&prepared.staged).unwrap();
        let pictures = staged.pictures().collect::<Vec<_>>();
        assert_eq!(pictures.len(), 2);
        assert_eq!(pictures[0].picture_type, FlacPictureType::CoverFront);
        assert_eq!(pictures[0].data, replacement);
        // The fixture's back cover survives the front cover's replacement.
        assert_eq!(pictures[1].picture_type, FlacPictureType::CoverBack);
        assert_eq!(Some(pictures[1]), source.pictures().nth(1));
        assert_eq!(
            staged.get_vorbis("ALBUMARTIST").unwrap().next(),
            Some("Canonical artist")
        );
        assert!(staged.get_vorbis("ALBUM ARTIST").is_none());
        assert_eq!(staged.get_vorbis("TRACKNUMBER").unwrap().next(), Some("4"));
        assert_eq!(staged.get_vorbis("TRACKTOTAL").unwrap().next(), Some("12"));

        track.tags[TagField::TrackNumber].clear();
        track.tags[TagField::TrackTotal].clear();
        track.cover_changed = false;
        let cleared = prepare_save(1, &track).expect("FLAC Track # should clear");
        let cleared = FlacTag::read_from_path(&cleared.staged).unwrap();
        assert!(cleared.get_vorbis("TRACKNUMBER").is_none());
        assert!(cleared.get_vorbis("TRACKTOTAL").is_none());
        assert!(cleared.get_vorbis("TOTALTRACKS").is_none());
    }

    #[test]
    fn flac_values_under_two_spellings_read_once_and_save_under_one() {
        let root = TestDirectory::new();
        let path = root.0.join("spellings.flac");
        let original_audio = write_flac_fixture(&path);
        let mut source = FlacTag::read_from_path(&path).unwrap();
        source.set_vorbis("ALBUMARTIST", vec!["Same artist"]);
        source.set_vorbis("ALBUM ARTIST", vec!["Same artist"]);
        source.set_vorbis("DATE", vec!["1997"]);
        source.set_vorbis("YEAR", vec!["1997"]);
        source.set_vorbis("LYRICS", vec![""]);
        source.set_vorbis("UNSYNCEDLYRICS", vec!["Only here"]);
        source.write_to_path(&path).unwrap();

        let metadata = AudioMetadata::read_from_path(&path).unwrap();
        assert_eq!(metadata.field(TagField::AlbumArtist), "Same artist");
        assert_eq!(metadata.field(TagField::Year), "1997");
        // An empty value under the first spelling does not hide a later one.
        assert_eq!(metadata.field(TagField::Lyrics), "Only here");

        // Unchanged fields keep both spellings.
        let mut track = track_matching_disk(&root.0, "spellings.flac");
        track.tags[TagField::Title] = "New title".to_string();
        let prepared = prepare_save(0, &track).expect("an unrelated edit should save");
        let staged = FlacTag::read_from_path(&prepared.staged).unwrap();
        assert_eq!(staged.get_vorbis("YEAR").unwrap().next(), Some("1997"));
        assert_eq!(
            staged.get_vorbis("ALBUM ARTIST").unwrap().next(),
            Some("Same artist")
        );

        // An edited field is saved once, under its first spelling.
        track.tags[TagField::Year] = "2001".to_string();
        let prepared = prepare_save(1, &track).expect("a Year edit should save");
        assert_eq!(flac_audio_payload(&prepared.staged), original_audio);
        let staged = FlacTag::read_from_path(&prepared.staged).unwrap();
        assert_eq!(
            staged.get_vorbis("DATE").unwrap().collect::<Vec<_>>(),
            ["2001"]
        );
        assert!(staged.get_vorbis("YEAR").is_none());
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
        track.tags[TagField::Title] = "New title".to_string();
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
        let mut track = track_matching_disk(&root.0, "lossless.FLAC");
        track.filename = "renamed.FLAC".to_string();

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
        let mut track = track_matching_disk(&root.0, "track.mp3");
        track.tags[TagField::Title] = "Original title".to_string();
        track.tags[TagField::Artist] = "Original artist".to_string();
        track.tags[TagField::Album] = "Original album".to_string();
        track.tags[TagField::AlbumArtist] = "Updated album artist".to_string();
        track.tags[TagField::Genre] = "Updated genre".to_string();
        track.tags[TagField::TrackNumber] = "4".to_string();

        let prepared = prepare_save(0, &track).expect("Apple metadata should be staged");

        assert_eq!(audio_payload(&prepared.staged), audio);
        let staged_tag = Tag::read_from_path(&prepared.staged).unwrap();
        assert_eq!(staged_tag.album_artist(), Some("Updated album artist"));
        assert_eq!(staged_tag.genre(), Some("Updated genre"));
        assert_eq!(staged_tag.track(), Some(4));
        assert_eq!(staged_tag.total_tracks(), Some(12));

        track.tags[TagField::AlbumArtist].clear();
        track.tags[TagField::Genre].clear();
        track.tags[TagField::TrackNumber].clear();
        track.tags[TagField::TrackTotal].clear();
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
            track.tags[TagField::TrackNumber] = value.to_string();
            let error = prepare_save(0, &track)
                .err()
                .expect("invalid track number must not be staged");
            assert_eq!(error, expected);
            assert_eq!(fs::read_dir(&root.0).unwrap().count(), 1);
            assert_eq!(fs::read(&path).unwrap(), before);
        }
        assert_eq!(
            crate::tag_fields::requested_number(TagField::TrackNumber, ""),
            Ok(None)
        );
        assert_eq!(
            crate::tag_fields::requested_number(TagField::TrackNumber, "0"),
            Ok(None)
        );
        assert_eq!(
            crate::tag_fields::requested_number(TagField::TrackNumber, "1"),
            Ok(Some(1))
        );
        assert_eq!(
            crate::tag_fields::requested_number(TagField::TrackNumber, "4294967295"),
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
        track.tags[TagField::Title] = "Updated title".to_string();
        track.tags[TagField::Artist] = "Updated artist".to_string();
        track.tags[TagField::Album] = "Updated album".to_string();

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
        track.tags[TagField::Title] = "Edited".to_string();
        track.tags[TagField::Artist] = "Original artist".to_string();
        track.tags[TagField::Album] = "Original album".to_string();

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
        track.tags[TagField::Title] = "x".repeat(6000);
        track.tags[TagField::Artist] = "Original artist".to_string();
        track.tags[TagField::Album] = "Original album".to_string();

        let prepared = prepare_save(0, &track).expect("save should be staged");

        let region = id3v2_region_length(&prepared.staged);
        assert_eq!(region, unpadded_tag_length(&prepared.staged) + 2048);
        assert_eq!(audio_payload(&prepared.staged), audio);
        assert_eq!(fs::read(&prepared.staged).unwrap()[region..], audio[..]);
        assert_eq!(
            Tag::read_from_path(&prepared.staged).unwrap().title(),
            Some(track.tags[TagField::Title].as_str())
        );
    }

    #[test]
    fn saving_an_unpadded_mp3_keeps_its_length_when_the_tag_shrinks() {
        let root = TestDirectory::new();
        let path = root.0.join("track.mp3");
        let audio = write_mp3_with_padding(&path, None);
        let original_length = fs::metadata(&path).unwrap().len();
        let mut track = track_to_save(&root.0, "track.mp3");
        track.tags[TagField::Title] = "Short".to_string();
        track.tags[TagField::Artist] = "Original artist".to_string();
        track.tags[TagField::Album] = "Original album".to_string();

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
        track.tags[TagField::Title] = "A much longer title than the original one".to_string();
        track.tags[TagField::Artist] = "Original artist".to_string();
        track.tags[TagField::Album] = "Original album".to_string();

        let prepared = prepare_save(0, &track).expect("save should be staged");

        let region = id3v2_region_length(&prepared.staged);
        assert_eq!(region, unpadded_tag_length(&prepared.staged) + 2048);
        assert_eq!(audio_payload(&prepared.staged), audio);
        assert_eq!(fs::read(&prepared.staged).unwrap()[region..], audio[..]);
        assert_eq!(
            Tag::read_from_path(&prepared.staged).unwrap().title(),
            Some(track.tags[TagField::Title].as_str())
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
        track.tags[TagField::Title] = title.to_string();
        track.tags[TagField::Artist] = "Original artist".to_string();
        track.tags[TagField::Album] = "Original album".to_string();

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
        track.tags[TagField::Title] = "Edited".to_string();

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

    /// ID3/FLAC picture type, description, and data. M4A images have neither a
    /// type nor a description.
    type EmbeddedPicture = (u8, String, Vec<u8>);

    fn embedded_pictures(path: &Path, extension: &str) -> Vec<EmbeddedPicture> {
        match extension {
            // The plain ID3 reader drops pictures that share a type.
            "mp3" => crate::id3_limits::read(path)
                .unwrap()
                .unwrap()
                .pictures()
                .map(|picture| {
                    (
                        picture.picture_type.into(),
                        picture.description.clone(),
                        picture.data.clone(),
                    )
                })
                .collect(),
            "m4a" => Mp4Tag::read_from_path(path)
                .unwrap()
                .artworks()
                .map(|image| (0, String::new(), image.data.to_vec()))
                .collect(),
            _ => FlacTag::read_from_path(path)
                .unwrap()
                .pictures()
                .map(|picture| {
                    (
                        picture.picture_type as u8,
                        picture.description.clone(),
                        picture.data.clone(),
                    )
                })
                .collect(),
        }
    }

    /// Saves a cover change to a file holding `pictures`, once with a new cover
    /// and once cleared. Returns the new cover and the pictures left after it.
    fn change_and_clear_cover(
        extension: &str,
        pictures: &[EmbeddedPicture],
    ) -> (Vec<u8>, Vec<EmbeddedPicture>) {
        let root = TestDirectory::new();
        let name = format!("pictures.{extension}");
        let path = root.0.join(&name);
        match extension {
            "mp3" => {
                fs::write(&path, test_audio_payload()).unwrap();
                let mut tag = Tag::new();
                // `add_frame` would drop pictures that share a type.
                tag.extend(pictures.iter().map(|(kind, description, data)| {
                    id3::Frame::from(Picture {
                        mime_type: "image/jpeg".to_string(),
                        picture_type: match kind {
                            3 => PictureType::CoverFront,
                            4 => PictureType::CoverBack,
                            5 => PictureType::Leaflet,
                            8 => PictureType::Artist,
                            _ => panic!("unexpected picture type"),
                        },
                        description: description.clone(),
                        data: data.clone(),
                    })
                }));
                tag.write_to_path(&path, Version::Id3v24).unwrap();
            }
            "m4a" => {
                write_m4a_fixture(&path, false);
                let mut tag = Mp4Tag::read_from_path(&path).unwrap();
                tag.set_artworks(
                    pictures
                        .iter()
                        .map(|(_, _, data)| mp4ameta::Img::jpeg(data.clone())),
                );
                tag.write_to_path(&path).unwrap();
            }
            _ => {
                write_flac_fixture(&path);
                let mut tag = FlacTag::read_from_path(&path).unwrap();
                tag.remove_blocks(FlacBlockType::Picture);
                for (kind, description, data) in pictures {
                    let mut picture = metaflac::block::Picture::new();
                    picture.mime_type = "image/jpeg".to_string();
                    picture.picture_type = match kind {
                        3 => FlacPictureType::CoverFront,
                        4 => FlacPictureType::CoverBack,
                        5 => FlacPictureType::Leaflet,
                        8 => FlacPictureType::Artist,
                        _ => panic!("unexpected picture type"),
                    };
                    picture.description = description.clone();
                    picture.data = data.clone();
                    tag.push_block(metaflac::Block::Picture(picture));
                }
                tag.write_to_path(&path).unwrap();
            }
        }
        assert_eq!(embedded_pictures(&path, extension), pictures);
        let payload = |path: &Path| match extension {
            "mp3" => vec![audio_payload(path)],
            "m4a" => mdat_payloads(path),
            _ => vec![flac_audio_payload(path)],
        };
        let audio = payload(&path);

        let cover = jpeg_bytes(32, 32);
        let cover_path = root.0.join("replacement.jpg");
        fs::write(&cover_path, &cover).unwrap();
        let mut track = track_matching_disk(&root.0, &name);
        track.cover_changed = true;
        track.cover_path = Some(cover_path.to_string_lossy().to_string());
        let changed = prepare_save(0, &track).expect("cover change should be staged");
        assert!(changed.has_artwork);
        assert_eq!(payload(&changed.staged), audio);
        let readable = root.0.join(format!("changed.{extension}"));
        fs::copy(&changed.staged, &readable).unwrap();
        assert_eq!(
            super::AudioMetadata::read_from_path(&readable)
                .unwrap()
                .artwork(),
            Some(cover.as_slice())
        );
        let after_change = embedded_pictures(&changed.staged, extension);

        track.cover_path = None;
        let cleared = prepare_save(1, &track).expect("cover removal should be staged");
        assert!(!cleared.has_artwork);
        assert_eq!(payload(&cleared.staged), audio);
        assert!(embedded_pictures(&cleared.staged, extension).is_empty());

        (cover, after_change)
    }

    fn embedded_picture(kind: u8, description: &str, size: u32) -> EmbeddedPicture {
        (kind, description.to_string(), jpeg_bytes(size, size))
    }

    #[test]
    fn changing_a_cover_keeps_other_pictures_and_clearing_removes_them_all() {
        for extension in ["mp3", "flac"] {
            let artist = embedded_picture(8, "Artist", 8);
            let front = embedded_picture(3, "Front", 16);
            let back = embedded_picture(4, "Back", 24);
            let (cover, after) =
                change_and_clear_cover(extension, &[artist.clone(), front, back.clone()]);
            assert_eq!(after, [(3, String::new(), cover), artist, back]);
        }
    }

    #[test]
    fn changing_an_m4a_cover_replaces_the_first_image_and_keeps_the_rest_in_order() {
        let image = |size| embedded_picture(0, "", size);
        let (cover, after) = change_and_clear_cover("m4a", &[image(8), image(16), image(24)]);
        assert_eq!(after, [(0, String::new(), cover), image(16), image(24)]);
    }

    #[test]
    fn an_m4a_cover_without_an_image_format_is_shown_kept_replaced_and_cleared() {
        use mp4ameta::{Data, Fourcc};
        let covr = Fourcc(*b"covr");
        let old = jpeg_bytes(8, 8);
        let other = jpeg_bytes(16, 16);
        // Type 0 names no format. Type 12 is GIF, which mp4ameta does not know.
        for unlabeled in [
            Data::Reserved(old.clone()),
            Data::Unknown {
                code: 12,
                data: old.clone(),
            },
        ] {
            let root = TestDirectory::new();
            let path = root.0.join("unlabeled.m4a");
            let audio = write_m4a_fixture(&path, false);
            let mut tag = Mp4Tag::read_from_path(&path).unwrap();
            let images = [unlabeled, Data::Jpeg(other.clone())];
            tag.set_all_data(covr, images.clone());
            tag.write_to_path(&path).unwrap();

            assert!(track_info(path.clone()).has_artwork);
            assert_eq!(
                super::AudioMetadata::read_from_path(&path)
                    .unwrap()
                    .artwork(),
                Some(old.as_slice())
            );
            let saved_images = |staged: &Path| {
                assert_eq!(mdat_payloads(staged), audio);
                let tag = Mp4Tag::read_from_path(staged).unwrap();
                tag.data_of(&covr).cloned().collect::<Vec<_>>()
            };

            let mut track = track_matching_disk(&root.0, "unlabeled.m4a");
            track.tags[TagField::Title] = "New title".to_string();
            let edited = prepare_save(0, &track).unwrap();
            assert!(edited.has_artwork);
            assert_eq!(saved_images(&edited.staged), images);

            let cover = jpeg_bytes(32, 32);
            let cover_path = root.0.join("replacement.jpg");
            fs::write(&cover_path, &cover).unwrap();
            track.cover_changed = true;
            track.cover_path = Some(cover_path.to_string_lossy().to_string());
            let changed = prepare_save(1, &track).unwrap();
            assert_eq!(
                saved_images(&changed.staged),
                [Data::Jpeg(cover), Data::Jpeg(other.clone())]
            );

            track.cover_path = None;
            let cleared = prepare_save(2, &track).unwrap();
            assert!(!cleared.has_artwork);
            assert!(saved_images(&cleared.staged).is_empty());
        }
    }

    #[test]
    fn changing_a_cover_replaces_the_shown_picture_when_there_is_no_front_cover() {
        for extension in ["mp3", "flac"] {
            let artist = embedded_picture(8, "Artist", 8);
            let back = embedded_picture(4, "Back", 24);
            let (cover, after) = change_and_clear_cover(extension, &[artist, back.clone()]);
            assert_eq!(after, [(3, String::new(), cover), back]);
        }
    }

    #[test]
    fn changing_a_cover_replaces_every_front_cover_and_keeps_every_booklet_page() {
        for extension in ["mp3", "flac"] {
            let first = embedded_picture(5, "Page 1", 8);
            let second = embedded_picture(5, "Page 2", 24);
            let (cover, after) = change_and_clear_cover(
                extension,
                &[
                    embedded_picture(3, "Front", 16),
                    first.clone(),
                    embedded_picture(3, "Another front", 12),
                    second.clone(),
                ],
            );
            assert_eq!(after, [(3, String::new(), cover), first, second]);
        }
    }

    #[test]
    fn saving_mp3_text_keeps_every_picture_and_timed_lyrics_of_the_same_type() {
        let root = TestDirectory::new();
        let path = root.0.join("booklet.mp3");
        let audio = write_tagged_mp3(&path, Vec::new());
        let mut tag = Tag::read_from_path(&path).unwrap();
        tag.extend(
            [(8, "Page 1"), (12, "Page 2"), (16, "Page 3")].map(|(size, name)| {
                id3::Frame::from(Picture {
                    mime_type: "image/jpeg".to_string(),
                    picture_type: PictureType::Leaflet,
                    description: name.to_string(),
                    data: jpeg_bytes(size, size),
                })
            }),
        );
        let timed_lyrics = ["Album", "Live"].map(|description| id3::frame::SynchronisedLyrics {
            lang: "eng".to_string(),
            timestamp_format: id3::frame::TimestampFormat::Ms,
            content_type: id3::frame::SynchronisedLyricsType::Lyrics,
            description: description.to_string(),
            content: vec![(1000, "Line".to_string())],
        });
        tag.extend(timed_lyrics.clone().map(id3::Frame::from));
        tag.write_to_path(&path, Version::Id3v24).unwrap();
        let mut track = track_matching_disk(&root.0, "booklet.mp3");
        track.tags[TagField::Title] = "New title".to_string();

        let prepared = prepare_save(0, &track).expect("save should be staged");

        assert_eq!(audio_payload(&prepared.staged), audio);
        assert_eq!(
            embedded_pictures(&prepared.staged, "mp3"),
            [
                embedded_picture(5, "Page 1", 8),
                embedded_picture(5, "Page 2", 12),
                embedded_picture(5, "Page 3", 16),
            ]
        );
        let staged = crate::id3_limits::read(&prepared.staged).unwrap().unwrap();
        assert_eq!(staged.title(), Some("New title"));
        assert!(staged.synchronised_lyrics().eq(&timed_lyrics));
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
        track.tags[TagField::Title] = "New title".to_string();
        track.tags[TagField::Artist] = "New artist".to_string();
        track.tags[TagField::Album] = "New album".to_string();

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
        let mut track = track_matching_disk(&root.0, "track.mp3");
        track.filename = "renamed.mp3".to_string();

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
        track.tags[TagField::Title] = "Original title".to_string();
        track.tags[TagField::Artist] = "Original artist".to_string();
        track.tags[TagField::Album] = "Original album".to_string();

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
        track.tags[TagField::Title] = "Updated title".to_string();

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
        track.tags[TagField::Title] = "Updated Title".to_string();
        track.tags[TagField::Artist] = "Updated Artist".to_string();
        track.tags[TagField::Album] = "Updated Album".to_string();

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

        let mut track = track_matching_disk(&root.0, "v1_track.mp3");
        track.filename = "renamed_v1.mp3".to_string();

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
        track.tags[TagField::Title] = "Original title".to_string();
        track.tags[TagField::Artist] = "Original artist".to_string();
        track.tags[TagField::Album] = "Original album".to_string();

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
        track.tags[TagField::Title] = "Original title".to_string();
        track.tags[TagField::Artist] = "Original artist".to_string();
        track.tags[TagField::Album] = "Original album".to_string();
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
        track.tags[TagField::Title] = "Original title".to_string();
        track.tags[TagField::Artist] = "Original artist".to_string();
        track.tags[TagField::Album] = "Original album".to_string();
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

    // Filesystems without an exclusive rename claim the destination with an
    // empty file first, so a crash can leave that file beside the staged save.
    #[test]
    fn recovers_a_crash_that_left_an_empty_placeholder() {
        for restoring in [false, true] {
            let root = TestDirectory::new();
            let music = root.0.join("music");
            let app_data = root.0.join("app-data");
            fs::create_dir_all(&music).unwrap();
            let path = music.join("track.mp3");
            write_tagged_mp3(&path, Vec::new());
            let original_bytes = fs::read(&path).unwrap();
            let mut track = track_to_save(&music, "track.mp3");
            track.tags[TagField::Title] = "New title".to_string();
            let prepared = prepare_save(0, &track).unwrap();
            let journal = SaveJournal::from_prepared(std::slice::from_ref(&prepared));
            let journal_path = create_save_journal(&app_data, &journal).unwrap();

            fs::rename(&prepared.original, &prepared.backup).unwrap();
            create_transaction_marker(&journal_path, "installing").unwrap();
            if restoring {
                create_transaction_marker(&journal_path, "restoring").unwrap();
            }
            // The track keeps its name, so both renames end at the same path.
            fs::write(&prepared.target, "").unwrap();
            recover_save_transactions(&app_data).unwrap();

            assert_eq!(fs::read(&path).unwrap(), original_bytes);
            assert!(!prepared.backup.exists());
            assert!(!prepared.staged.exists());
            assert!(!journal_path.exists());
        }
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
        track.tags[TagField::Title] = "Original title".to_string();
        track.tags[TagField::Artist] = "Original artist".to_string();
        track.tags[TagField::Album] = "Original album".to_string();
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
        first.tags[TagField::Title] = "Title A".to_string();
        let mut second = track_to_save(&music, "B.mp3");
        second.filename = "A.mp3".to_string();
        second.tags[TagField::Title] = "Title B".to_string();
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
    fn staging_reports_every_attempt_in_order_and_keeps_results_index_ordered() {
        let root = TestDirectory::new();
        let mut tracks = Vec::new();
        for index in 0..24 {
            let filename = format!("track-{index}.mp3");
            if index != 5 {
                write_tagged_mp3(&root.0.join(&filename), Vec::new());
            }
            tracks.push(track_to_save(&root.0, &filename));
        }
        let planned = tracks
            .iter()
            .map(|_| {
                (
                    super::transaction_path(&root.0, ".staged").unwrap(),
                    super::transaction_path(&root.0, ".backup").unwrap(),
                )
            })
            .collect::<Vec<_>>();
        let mut reported = Vec::new();

        let staged = super::stage_tracks(&tracks, &planned, |completed| reported.push(completed));

        assert_eq!(reported, (1..=24).collect::<Vec<_>>());
        let indexes = staged
            .iter()
            .map(|result| match result {
                Ok(save) => (save.index, true),
                Err(failure) => (failure.index, false),
            })
            .collect::<Vec<_>>();
        assert_eq!(
            indexes,
            (0..24).map(|index| (index, index != 5)).collect::<Vec<_>>()
        );
    }

    #[test]
    fn committed_result_keeps_partial_preparation_failures_separate() {
        let root = TestDirectory::new();
        let prepared = vec![
            prepared_save(&root.0, 0, "saved-a.mp3"),
            prepared_save(&root.0, 2, "saved-b.mp3"),
        ];
        let failed = vec![SaveFailure::other(1, "failed.mp3", "Could not stage file")];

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
        let failed = vec![SaveFailure::other(
            0,
            &tracks[0].filename,
            "Could not stage file",
        )];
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
    fn clearing_mp3_text_removes_frames_without_changing_audio() {
        let root = TestDirectory::new();
        let path = root.0.join("track.mp3");
        let audio = write_tagged_mp3(&path, Vec::new());
        let mut track = track_to_save(&root.0, "track.mp3");
        track.tags[TagField::Title].clear();
        track.tags[TagField::Artist].clear();
        track.tags[TagField::Album].clear();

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
        assert!(
            crate::recovery::recover_startup_transactions_with_decisions(&data, &mut pending)
                .blocked
        );
        assert!(pending.contains(&path));
        fs::remove_dir(&marker).unwrap();
        create_transaction_marker(&path, "commit").unwrap();
        assert!(
            !crate::recovery::recover_startup_transactions_with_decisions(&data, &mut pending)
                .blocked
        );
        assert!(pending.is_empty());
        for (i, entry) in journal.entries.iter().enumerate() {
            assert_eq!(
                fs::read_to_string(&entry.original).unwrap(),
                format!("original {i}")
            );
        }
        assert!(
            !crate::recovery::recover_startup_transactions_with_decisions(&data, &mut pending)
                .blocked
        );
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
            let imported = serde_json::to_value(track_info(source.clone())).unwrap();
            assert_eq!(imported["sourceRevision"].as_str().unwrap().len(), 64);
            let mut request = imported.clone();
            request["path"] = source.to_str().unwrap().into();
            request["filename"] = format!("new.{extension}").into();
            request["title"] = "My edit".into();
            request["coverChanged"] = false.into();
            // Another editor modifies a field Vauta's user never edited.
            let mut external = super::AudioMetadata::read_from_path(&source).unwrap();
            external
                .set_field(TagField::Artist, "External artist")
                .unwrap();
            let edited = fs::metadata(&source).unwrap().modified().unwrap();
            external.write_to_path(&source).unwrap();
            // The M4A edit keeps the file's size, and both writes can fall within one
            // tick of the clock behind its timestamp.
            fs::File::options()
                .write(true)
                .open(&source)
                .unwrap()
                .set_modified(edited + Duration::from_secs(1))
                .unwrap();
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
            request.tags[TagField::Title] = "Vauta title".to_string();
            request.tags[TagField::Artist] = "Vauta artist".to_string();
            request.tags[TagField::AlbumArtist] = "Vauta hidden value".to_string();
            // An external edit also changes artwork and a hidden text field.
            let mut external = super::AudioMetadata::read_from_path(&source).unwrap();
            external
                .set_field(TagField::Artist, "External artist")
                .unwrap();
            external
                .set_field(TagField::Genre, "External genre")
                .unwrap();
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
            external
                .set_field(TagField::Album, "External album changed again")
                .unwrap();
            external.write_to_path(&source).unwrap();
            // The edit keeps the length, and Windows can stamp both edits with the same time.
            let source_file = fs::File::options().write(true).open(&source).unwrap();
            let edited = source_file.metadata().unwrap().modified().unwrap();
            source_file
                .set_modified(edited + Duration::from_secs(1))
                .unwrap();
            drop(source_file);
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
            assert_eq!(saved.field(TagField::Title), "Vauta title");
            assert_eq!(saved.field(TagField::Artist), "Vauta artist");
            assert_eq!(saved.field(TagField::AlbumArtist), "Vauta hidden value");
            assert_eq!(saved.field(TagField::Genre), "");
            assert_eq!(saved.field(TagField::Album), "");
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
            external
                .set_field(TagField::Title, "Another write during preparation")
                .unwrap();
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
            request.tags[TagField::Title] = "Private edit".to_string();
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

    #[cfg(unix)]
    #[test]
    fn saving_keeps_file_manager_tags_in_every_format() {
        use std::os::unix::ffi::OsStrExt;
        let name = if cfg!(target_os = "macos") {
            c"com.vauta.test"
        } else {
            c"user.vauta.test"
        };
        let c_path = |path: &Path| std::ffi::CString::new(path.as_os_str().as_bytes()).unwrap();
        let root = TestDirectory::new();
        for extension in ["mp3", "m4a", "flac"] {
            let filename = format!("tagged.{extension}");
            let source = root.0.join(&filename);
            match extension {
                "mp3" => fs::write(&source, test_audio_payload()).unwrap(),
                "m4a" => {
                    write_m4a_fixture(&source, false);
                }
                _ => {
                    write_flac_fixture(&source);
                }
            }
            let path = c_path(&source);
            // SAFETY: the path, name, and value are valid for the call.
            let set = unsafe {
                libc::setxattr(
                    path.as_ptr(),
                    name.as_ptr(),
                    b"five stars".as_ptr().cast(),
                    10,
                    #[cfg(target_os = "macos")]
                    0,
                    0,
                )
            };
            if set != 0 {
                let error = std::io::Error::last_os_error();
                assert_eq!(error.kind(), std::io::ErrorKind::Unsupported, "{error}");
                eprintln!("The temporary folder cannot hold file manager tags.");
                return;
            }
            let mut request = track_to_save(&root.0, &filename);
            request.tags[TagField::Title] = "Edited".to_string();
            let prepared = prepare_save(0, &request).unwrap();
            let path = c_path(&prepared.staged);
            let mut value = [0_u8; 32];
            // SAFETY: the path, name, and buffer are valid for the call.
            let length = unsafe {
                libc::getxattr(
                    path.as_ptr(),
                    name.as_ptr(),
                    value.as_mut_ptr().cast(),
                    value.len(),
                    #[cfg(target_os = "macos")]
                    0,
                    #[cfg(target_os = "macos")]
                    0,
                )
            };
            assert_eq!(length, 10, "{extension}");
            assert_eq!(&value[..10], b"five stars", "{extension}");
        }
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
        metadata.set_vorbis("NOTES", vec!["x".repeat(0x00ff_ffff - 1024)]);
        metadata.write_to_path(&path).unwrap();
        let original = fs::read(&path).unwrap();
        let mut track = track_to_save(&root.0, "source.flac");
        track.tags[TagField::Title] = "x".repeat(MAX_TRACK_FIELD_CODE_UNITS);
        assert!(prepare_save(0, &track)
            .err()
            .unwrap()
            .contains("16,777,215 bytes"));
        assert_eq!(fs::read(&path).unwrap(), original);
        assert_eq!(flac_audio_payload(&path), audio);
    }

    #[test]
    fn retained_preparations_and_uncertain_commits_block_new_mutations() {
        let root = TestDirectory::new();
        assert!(!crate::recovery::has_unresolved_transactions(&root.0));
        let manifest = create_save_preparation_manifest(&root.0, Vec::new()).unwrap();
        assert!(crate::recovery::has_unresolved_transactions(&root.0));
        super::finish_save_preparation_manifest(&manifest).unwrap();
        assert!(!crate::recovery::has_unresolved_transactions(&root.0));
        let path = create_save_journal(
            &root.0,
            &SaveJournal {
                entries: Vec::new(),
            },
        )
        .unwrap();
        create_transaction_marker(&path, "commit").unwrap();
        assert!(crate::recovery::has_unresolved_transactions(&root.0));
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
        assert!(crate::recovery::has_unresolved_transactions(&root.0));
        drop(guard);
        assert!(coordinator.inner.lock().is_ok());
        assert!(!recover_startup_transactions(&root.0).blocked);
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
            track.tags = imported.tags.clone();
            track.filename = format!("renamed.{extension}");
            assert_eq!(imported.tags[TagField::TrackNumber], "");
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
        track.tags[TagField::Title] = "Changed".to_string();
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
}
