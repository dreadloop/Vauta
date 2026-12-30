use super::{
    audio_metadata::{is_supported_audio, AudioMetadata},
    is_ignored_discovered_entry,
    journal::{
        create_journal, create_transaction_marker, finish_journal, record_recovery_error,
        recover_journals, revoke_transaction_commit, sync_original_directories,
        transaction_marker_path,
    },
    recovery::{block_on_unresolved_transactions, StartupRecoveryState},
    session::{
        replace_registered_files_after_commit, FileMutationCoordinator, FileMutationGuard,
        FileMutationKind, SessionFileRegistry,
    },
    tag_fields::{trim_like_js, TagField},
    transaction_data_dir, ImportCoordinator, MAX_IMPORTED_TRACKS,
};
use crate::filename_rules::{
    describe_filename_problem, filename_conflict_reasons, inspect_destination, portable_path_key,
};
use crate::fs_durable::{
    remove_interrupted_placeholder, rename_without_replace, sync_directory, transaction_path,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{Emitter, Manager};
use unicode_normalization::UnicodeNormalization;
use walkdir::WalkDir;

const RENAME_TRANSACTION_DIR: &str = "filename-rename-transactions";
const MAX_SCHEME_UTF16: usize = 256;
const PLAN_PROGRESS_INTERVAL: usize = 128;

static PLAN_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Default)]
pub(crate) struct FilenameRenamePlanStore {
    state: Arc<Mutex<FilenameRenamePlanState>>,
}

#[derive(Default)]
struct FilenameRenamePlanState {
    generation: u64,
    plan: Option<StoredRenamePlan>,
}

impl FilenameRenamePlanStore {
    fn begin_preview(&self) -> Result<u64, String> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| "Vauta cannot access the filename preview.".to_string())?;
        state.generation = state
            .generation
            .checked_add(1)
            .ok_or_else(|| "Vauta cannot start another filename preview.".to_string())?;
        state.plan = None;
        Ok(state.generation)
    }

    pub(crate) fn invalidate(&self) -> Result<(), String> {
        self.begin_preview().map(|_| ())
    }

    fn publish(&self, generation: u64, plan: StoredRenamePlan) -> Result<(), String> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| "Vauta cannot access the filename preview.".to_string())?;
        // A closed window's worker can finish after a reopened window starts a
        // new preview. Admission, invalidation, and publication share this lock.
        if state.generation != generation {
            return Err("The filename preview is no longer current.".to_string());
        }
        state.plan = Some(plan);
        Ok(())
    }

    fn take(&self, plan_id: &str) -> Result<StoredRenamePlan, String> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| "Vauta cannot access the filename preview.".to_string())?;
        match state.plan.as_ref() {
            Some(plan) if plan.id == plan_id => Ok(state.plan.take().unwrap()),
            Some(_) => {
                Err("The filename preview is no longer current. Retry problem files.".to_string())
            }
            None => {
                Err("The filename preview is no longer available. Retry problem files.".to_string())
            }
        }
    }
}

#[derive(Clone)]
enum PatternPart {
    Literal(String),
    Field(TagField),
}

/// Each `{Token}` a filename pattern accepts and the tag field it reads.
const PATTERN_FIELDS: [(&str, TagField); 8] = [
    ("Artist", TagField::Artist),
    ("Title", TagField::Title),
    ("Album", TagField::Album),
    ("AlbumArtist", TagField::AlbumArtist),
    ("Genre", TagField::Genre),
    ("TrackNumber", TagField::TrackNumber),
    ("DiscNumber", TagField::DiscNumber),
    ("Year", TagField::Year),
];
const PATTERN_FIELD_LIST: &str =
    "Artist, Title, Album, AlbumArtist, Genre, TrackNumber, DiscNumber, or Year";

/// The text a field contributes to a filename: the grid's value, except that
/// track numbers are padded to two digits so files sort in order and Year
/// keeps only the year of a full date.
fn pattern_value(field: TagField, metadata: &AudioMetadata) -> String {
    let value = metadata.field(field);
    match field {
        TagField::TrackNumber if !value.is_empty() => format!("{value:0>2}"),
        // Trimmed like the grid's values, which also drops a leading U+FEFF
        // that would otherwise stay in the filename.
        TagField::Year => {
            let year = trim_like_js(&value);
            match year.get(..4) {
                Some(digits)
                    if digits.bytes().all(|byte| byte.is_ascii_digit())
                        && !year[4..].starts_with(|character: char| character.is_ascii_digit()) =>
                {
                    digits.to_string()
                }
                _ => value,
            }
        }
        _ => value,
    }
}

#[derive(Debug, Clone)]
struct FileFingerprint {
    length: u64,
    modified: Option<SystemTime>,
}

impl FileFingerprint {
    fn read(path: &Path) -> Result<Self, String> {
        let metadata =
            fs::metadata(path).map_err(|error| format!("Could not inspect the file: {error}"))?;
        if !metadata.is_file() {
            return Err("The selected path is not a file".to_string());
        }
        Ok(Self {
            length: metadata.len(),
            modified: metadata.modified().ok(),
        })
    }

    fn still_matches(&self, path: &Path) -> bool {
        Self::read(path)
            .is_ok_and(|current| current.length == self.length && current.modified == self.modified)
    }
}

#[derive(Clone)]
struct PlannedRename {
    preview_index: usize,
    source: PathBuf,
    target: PathBuf,
    current_filename: String,
    proposed_filename: String,
    fingerprint: FileFingerprint,
}

struct StoredRenamePlan {
    id: String,
    renames: Vec<PlannedRename>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RenamePreviewEntry {
    source_path: String,
    current_filename: String,
    proposed_filename: Option<String>,
    status: String,
    reason: Option<String>,
}

impl RenamePreviewEntry {
    fn failed(path: &Path, filename: String, reason: String) -> Self {
        Self {
            source_path: path.to_string_lossy().to_string(),
            current_filename: filename,
            proposed_filename: None,
            status: "failed".to_string(),
            reason: Some(reason),
        }
    }
}

struct RenameCandidate {
    preview: RenamePreviewEntry,
    planned: Option<PlannedRename>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FilenameRenamePreview {
    plan_id: String,
    entries: Vec<RenamePreviewEntry>,
    ready_count: usize,
    unchanged_count: usize,
    failed_count: usize,
    limit_reached: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FilenameSources {
    entries: Vec<RenamePreviewEntry>,
    limit_reached: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct FilenameRenameProgress {
    job_id: String,
    completed: usize,
    total: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FilenameRenameMapping {
    old_path: String,
    new_path: String,
    filename: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FilenameRenameFailure {
    preview_index: usize,
    source_path: String,
    current_filename: String,
    proposed_filename: String,
    error: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FilenameRenameResult {
    renamed: Vec<FilenameRenameMapping>,
    failed: Vec<FilenameRenameFailure>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct EditorPathsRequest {
    request_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct EditorPathsResponse {
    request_id: String,
    paths: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct RenameJournalEntry {
    original: PathBuf,
    target: PathBuf,
    temporary: PathBuf,
}

#[derive(Debug, Serialize, Deserialize)]
struct RenameJournal {
    #[serde(deserialize_with = "crate::journal::deserialize_recovery_entries")]
    entries: Vec<RenameJournalEntry>,
}

struct PreparedRename {
    planned: PlannedRename,
    temporary: PathBuf,
}

fn parse_scheme(scheme: &str) -> Result<Vec<PatternPart>, String> {
    if scheme.trim().is_empty() {
        return Err("Enter a filename pattern".to_string());
    }
    if scheme.encode_utf16().count() > MAX_SCHEME_UTF16 {
        return Err(
            "The filename pattern is too long. Shorten it.\nLimit: 256 UTF-16 code units."
                .to_string(),
        );
    }

    let bytes = scheme.as_bytes();
    let mut parts = Vec::new();
    let mut literal = String::new();
    let mut index = 0;
    let mut field_count = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'{' if bytes.get(index + 1) == Some(&b'{') => {
                literal.push('{');
                index += 2;
            }
            b'}' if bytes.get(index + 1) == Some(&b'}') => {
                literal.push('}');
                index += 2;
            }
            b'{' => {
                if !literal.is_empty() {
                    parts.push(PatternPart::Literal(std::mem::take(&mut literal)));
                }
                let remainder = &scheme[index + 1..];
                let Some(relative_end) = remainder.find('}') else {
                    return Err("The filename pattern contains an unmatched '{'".to_string());
                };
                let token = &remainder[..relative_end];
                let field = match PATTERN_FIELDS.iter().find(|(name, _)| *name == token) {
                    Some((_, field)) => *field,
                    None if token.is_empty() => {
                        return Err(format!("Enter {PATTERN_FIELD_LIST} inside the braces."))
                    }
                    None => {
                        return Err(format!(
                            "Unknown field '{{{token}}}'. Use {PATTERN_FIELD_LIST}"
                        ))
                    }
                };
                parts.push(PatternPart::Field(field));
                field_count += 1;
                index += relative_end + 2;
            }
            b'}' => {
                return Err("The filename pattern contains an unmatched '}'".to_string());
            }
            _ => {
                let character = scheme[index..]
                    .chars()
                    .next()
                    .expect("index remains on a UTF-8 boundary");
                literal.push(character);
                index += character.len_utf8();
            }
        }
    }
    if !literal.is_empty() {
        parts.push(PatternPart::Literal(literal));
    }
    if field_count == 0 {
        return Err("The filename pattern must include at least one tag field".to_string());
    }
    Ok(parts)
}

fn sanitize_generated_stem(value: &str) -> String {
    value
        .chars()
        .filter(|character| {
            !character.is_control()
                && !matches!(
                    character,
                    '/' | '\\' | '<' | '>' | ':' | '"' | '|' | '?' | '*'
                )
        })
        .collect::<String>()
        .trim_matches(|character: char| character.is_whitespace() || character == '.')
        .to_string()
}

fn render_scheme(parts: &[PatternPart], metadata: &AudioMetadata) -> Result<String, String> {
    let mut missing = Vec::new();
    let mut rendered = String::new();
    for part in parts {
        match part {
            PatternPart::Literal(value) => rendered.push_str(value),
            PatternPart::Field(field) => {
                let value = pattern_value(*field, metadata);
                if value.trim().is_empty() {
                    if !missing.contains(field) {
                        missing.push(*field);
                    }
                } else {
                    rendered.push_str(&value);
                }
            }
        }
    }
    if !missing.is_empty() {
        return Err(format!(
            "{} {} empty",
            missing
                .iter()
                .map(|field| field.label())
                .collect::<Vec<_>>()
                .join(" and "),
            if missing.len() == 1 { "is" } else { "are" }
        ));
    }
    Ok(sanitize_generated_stem(&rendered))
}

fn filename_for_path(path: &Path) -> String {
    path.file_name()
        .and_then(|filename| filename.to_str())
        .unwrap_or_default()
        .to_string()
}

fn plan_one(path: PathBuf, parts: &[PatternPart], preview_index: usize) -> RenameCandidate {
    let current_filename = filename_for_path(&path);
    let fail = |reason| RenameCandidate {
        preview: RenamePreviewEntry::failed(&path, current_filename.clone(), reason),
        planned: None,
    };
    let extension = match path.extension().and_then(|extension| extension.to_str()) {
        Some(extension)
            if extension.eq_ignore_ascii_case("mp3")
                || extension.eq_ignore_ascii_case("m4a")
                || extension.eq_ignore_ascii_case("flac") =>
        {
            extension.to_string()
        }
        _ => return fail("Only MP3, M4A, and FLAC files can be renamed".to_string()),
    };
    let fingerprint = match FileFingerprint::read(&path) {
        Ok(fingerprint) => fingerprint,
        Err(error) => return fail(error),
    };
    let metadata = match AudioMetadata::read_from_path(&path) {
        Ok(metadata) => metadata,
        Err(error) => return fail(error),
    };
    let stem = match render_scheme(parts, &metadata) {
        Ok(stem) if !stem.is_empty() => stem,
        Ok(_) => {
            return fail(
                "The generated filename is empty. Edit the tags or filename pattern.".to_string(),
            )
        }
        Err(error) => return fail(error),
    };
    let proposed_filename = format!("{stem}.{extension}");
    if proposed_filename.len() > 255 || proposed_filename.encode_utf16().count() > 255 {
        return fail(
            "The generated filename is too long. Shorten the tags or filename pattern.\nLimit: 255 bytes.".to_string(),
        );
    }
    if let Some(reason) = describe_filename_problem(&proposed_filename) {
        return fail(reason.replacen("The filename", "The generated filename", 1));
    }
    let parent = match path.parent() {
        Some(parent) => parent,
        None => return fail("The file has no parent folder".to_string()),
    };
    let target = parent.join(&proposed_filename);
    // Compare canonical forms so an NFD name from the disk (HFS+ and some
    // archives) does not look different from the NFC name built from tags.
    // Case is deliberately compared as written: a case-only change is a rename.
    if proposed_filename.nfc().eq(current_filename.nfc()) {
        return RenameCandidate {
            preview: RenamePreviewEntry {
                source_path: path.to_string_lossy().to_string(),
                current_filename,
                proposed_filename: Some(proposed_filename),
                status: "unchanged".to_string(),
                reason: Some("Already formatted".to_string()),
            },
            planned: None,
        };
    }

    RenameCandidate {
        preview: RenamePreviewEntry {
            source_path: path.to_string_lossy().to_string(),
            current_filename: current_filename.clone(),
            proposed_filename: Some(proposed_filename.clone()),
            status: "ready".to_string(),
            reason: None,
        },
        planned: Some(PlannedRename {
            preview_index,
            source: path,
            target,
            current_filename,
            proposed_filename,
            fingerprint,
        }),
    }
}

fn accept_music_path(
    candidate: PathBuf,
    paths: &mut Vec<PathBuf>,
    failures: &mut Vec<RenamePreviewEntry>,
    seen: &mut HashSet<String>,
) -> bool {
    if paths.len() + failures.len() >= MAX_IMPORTED_TRACKS {
        return true;
    }
    let canonical = match crate::session::validate_audio_source(&candidate) {
        Ok(path) => path,
        Err(error) => {
            failures.push(RenamePreviewEntry::failed(
                &candidate,
                filename_for_path(&candidate),
                format!("Could not access the file: {error}"),
            ));
            return false;
        }
    };
    if seen.insert(portable_path_key(&canonical)) {
        paths.push(canonical);
    }
    paths.len() + failures.len() >= MAX_IMPORTED_TRACKS
}

fn collect_audio_paths(inputs: Vec<String>) -> (Vec<PathBuf>, Vec<RenamePreviewEntry>, bool) {
    let mut paths = Vec::new();
    let mut failures = Vec::new();
    let mut seen = HashSet::new();
    let mut limit_reached = false;

    for input in inputs {
        if limit_reached || paths.len() + failures.len() >= MAX_IMPORTED_TRACKS {
            limit_reached = true;
            break;
        }
        let path = PathBuf::from(input);
        if path.is_dir() {
            for entry in WalkDir::new(&path)
                .follow_links(false)
                .into_iter()
                .filter_entry(|entry| {
                    entry.depth() == 0
                        || !is_ignored_discovered_entry(entry.path(), entry.file_type().is_dir())
                })
            {
                if limit_reached || paths.len() + failures.len() >= MAX_IMPORTED_TRACKS {
                    limit_reached = true;
                    break;
                }
                match entry {
                    Ok(entry) if entry.file_type().is_file() => {
                        if is_supported_audio(entry.path()) {
                            limit_reached = accept_music_path(
                                entry.into_path(),
                                &mut paths,
                                &mut failures,
                                &mut seen,
                            );
                        }
                    }
                    Ok(entry) if entry.file_type().is_symlink() => {
                        failures.push(RenamePreviewEntry::failed(
                            entry.path(),
                            filename_for_path(entry.path()),
                            "Symbolic link skipped. Select the file directly to use its target."
                                .to_string(),
                        ));
                    }
                    Ok(_) => {}
                    Err(error) => {
                        let error_path = error.path().unwrap_or(&path);
                        failures.push(RenamePreviewEntry::failed(
                            error_path,
                            filename_for_path(error_path),
                            format!("Could not scan this path: {error}"),
                        ));
                    }
                }
            }
        } else if is_supported_audio(&path) {
            limit_reached = accept_music_path(path, &mut paths, &mut failures, &mut seen);
        } else {
            failures.push(RenamePreviewEntry::failed(
                &path,
                filename_for_path(&path),
                "Only MP3, M4A, and FLAC files and folders can be added".to_string(),
            ));
        }
    }
    (paths, failures, limit_reached)
}

fn collect_filename_sources_blocking(inputs: Vec<String>) -> FilenameSources {
    let (paths, failures, limit_reached) = collect_audio_paths(inputs);
    let mut entries = paths
        .into_iter()
        .map(|path| RenamePreviewEntry {
            current_filename: filename_for_path(&path),
            source_path: path.to_string_lossy().to_string(),
            proposed_filename: None,
            status: "pending".to_string(),
            reason: None,
        })
        .collect::<Vec<_>>();
    entries.extend(failures);
    FilenameSources {
        entries,
        limit_reached,
    }
}

#[tauri::command]
pub(crate) async fn collect_filename_sources(
    paths: Vec<String>,
    recovery: tauri::State<'_, StartupRecoveryState>,
) -> Result<FilenameSources, String> {
    recovery.ensure_ready()?;
    if paths.len() > MAX_IMPORTED_TRACKS {
        return Err(format!(
            "Add at most {MAX_IMPORTED_TRACKS} selected files or folders at once."
        ));
    }
    crate::validate_request_strings(paths.iter().map(String::as_str))?;
    tauri::async_runtime::spawn_blocking(move || collect_filename_sources_blocking(paths))
        .await
        .map_err(|error| format!("Finding filename sources stopped unexpectedly: {error}"))
}

fn conflict_reasons(
    renames: &[&PlannedRename],
    inspect: impl FnMut(&Path) -> Result<bool, String>,
) -> HashMap<usize, String> {
    let changes: Vec<_> = renames
        .iter()
        .map(|rename| {
            (
                rename.preview_index,
                rename.source.as_path(),
                rename.target.as_path(),
                rename.proposed_filename.as_str(),
            )
        })
        .collect();
    filename_conflict_reasons(&changes, inspect)
}

fn mark_conflicts(candidates: &mut [RenameCandidate]) {
    let renames: Vec<_> = candidates
        .iter()
        .filter_map(|candidate| candidate.planned.as_ref())
        .collect();
    let reasons = conflict_reasons(&renames, inspect_destination);
    for candidate in candidates {
        if let Some(reason) = candidate
            .planned
            .as_ref()
            .and_then(|rename| reasons.get(&rename.preview_index))
        {
            candidate.preview.status = "failed".to_string();
            candidate.preview.reason = Some(reason.clone());
            candidate.planned = None;
        }
    }
}

fn next_plan_id() -> String {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let count = PLAN_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{stamp}-{count}")
}

fn plan_filename_renames_blocking(
    inputs: Vec<String>,
    scheme: String,
    job_id: String,
    app: tauri::AppHandle,
    store: &FilenameRenamePlanStore,
    generation: u64,
) -> Result<FilenameRenamePreview, String> {
    let parts = Arc::new(parse_scheme(&scheme)?);
    let (paths, scan_failures, limit_reached) = collect_audio_paths(inputs);
    let total = paths.len();
    let worker_count = std::thread::available_parallelism()
        .map(|count| count.get())
        .unwrap_or(1)
        .clamp(1, 8)
        .min(total.max(1));
    let paths = Arc::new(paths);
    let next = AtomicUsize::new(0);
    let completed = AtomicUsize::new(0);
    let results = Mutex::new(
        std::iter::repeat_with(|| None)
            .take(total)
            .collect::<Vec<Option<RenameCandidate>>>(),
    );
    std::thread::scope(|scope| {
        for _ in 0..worker_count {
            let paths = paths.clone();
            let parts = parts.clone();
            let app = app.clone();
            let job_id = job_id.clone();
            let next = &next;
            let completed = &completed;
            let results = &results;
            scope.spawn(move || loop {
                let index = next.fetch_add(1, Ordering::Relaxed);
                let Some(path) = paths.get(index) else { break };
                let candidate = plan_one(path.clone(), &parts, index);
                results
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)[index] = Some(candidate);
                let finished = completed.fetch_add(1, Ordering::Relaxed) + 1;
                if finished == total || finished.is_multiple_of(PLAN_PROGRESS_INTERVAL) {
                    let _ = app.emit(
                        "filename-rename-plan-progress",
                        FilenameRenameProgress {
                            job_id: job_id.clone(),
                            completed: finished,
                            total,
                        },
                    );
                }
            });
        }
    });

    let mut candidates = results
        .into_inner()
        .map_err(|_| "Vauta could not read the filename preview results.".to_string())?
        .into_iter()
        .map(|candidate| candidate.expect("every queued path receives a result"))
        .collect::<Vec<_>>();
    mark_conflicts(&mut candidates);
    let plan_id = next_plan_id();
    let renames = candidates
        .iter()
        .filter_map(|candidate| candidate.planned.clone())
        .collect::<Vec<_>>();
    let ready_count = renames.len();
    let mut entries = candidates
        .into_iter()
        .map(|candidate| candidate.preview)
        .collect::<Vec<_>>();
    entries.extend(scan_failures);
    let unchanged_count = entries
        .iter()
        .filter(|entry| entry.status == "unchanged")
        .count();
    let failed_count = entries
        .iter()
        .filter(|entry| entry.status == "failed")
        .count();
    store.publish(
        generation,
        StoredRenamePlan {
            id: plan_id.clone(),
            renames,
        },
    )?;
    Ok(FilenameRenamePreview {
        plan_id,
        entries,
        ready_count,
        unchanged_count,
        failed_count,
        limit_reached,
    })
}

#[tauri::command]
pub(crate) async fn plan_filename_renames(
    paths: Vec<String>,
    scheme: String,
    job_id: String,
    app: tauri::AppHandle,
    store: tauri::State<'_, FilenameRenamePlanStore>,
    recovery: tauri::State<'_, StartupRecoveryState>,
) -> Result<FilenameRenamePreview, String> {
    recovery.ensure_ready()?;
    if paths.is_empty() {
        return Err("Add files or folders before previewing filenames".to_string());
    }
    if paths.len() > MAX_IMPORTED_TRACKS {
        return Err(format!(
            "Preview at most {MAX_IMPORTED_TRACKS} selected files or folders at once."
        ));
    }
    crate::validate_request_strings(
        paths
            .iter()
            .map(String::as_str)
            .chain([scheme.as_str(), job_id.as_str()]),
    )?;
    let store = store.inner().clone();
    let generation = store.begin_preview()?;
    tauri::async_runtime::spawn_blocking(move || {
        plan_filename_renames_blocking(paths, scheme, job_id, app, &store, generation)
    })
    .await
    .map_err(|error| format!("Filename preview stopped unexpectedly: {error}"))?
}

fn sync_rename_directories(journal: &RenameJournal) -> Result<(), String> {
    sync_original_directories(journal.entries.iter().map(|entry| entry.original.as_path()))
}

fn create_rename_journal(app_data_dir: &Path, journal: &RenameJournal) -> Result<PathBuf, String> {
    let path = create_journal(app_data_dir, RENAME_TRANSACTION_DIR, "filename", journal)?;
    create_transaction_marker(&path, "rollback-v2")?;
    Ok(path)
}

fn finish_rename_journal(journal_path: &Path) -> Result<(), String> {
    finish_journal(
        journal_path,
        &["installing", "commit", "restoring", "rollback-v2"],
    )
}

fn rollback_rename_transaction(journal_path: &Path, journal: &RenameJournal) -> Result<(), String> {
    revoke_transaction_commit(journal_path)?;
    let installing = transaction_marker_path(journal_path, "installing").exists();
    let restoring = transaction_marker_path(journal_path, "restoring").exists();
    let modern = transaction_marker_path(journal_path, "rollback-v2").exists();
    let mut errors = Vec::new();
    // On filesystems without an exclusive rename, a crash can leave an empty
    // file where the interrupted rename was about to put this one.
    for entry in &journal.entries {
        if restoring {
            remove_interrupted_placeholder(&entry.temporary, &entry.original)?;
        } else if installing {
            remove_interrupted_placeholder(&entry.temporary, &entry.target)?;
            remove_interrupted_placeholder(&entry.target, &entry.temporary)?;
        } else {
            remove_interrupted_placeholder(&entry.original, &entry.temporary)?;
        }
    }
    if installing && !restoring {
        let targets = journal
            .entries
            .iter()
            .map(|entry| portable_path_key(&entry.target))
            .collect::<HashSet<_>>();
        // Only the modern protocol guarantees that no original has been restored
        // yet. In that protocol an occupied original is legitimate for a swap,
        // but an unrelated occupant must still block recovery before any move.
        for entry in &journal.entries {
            if !entry.temporary.exists()
                && entry.target.exists()
                && entry.original.exists()
                && (!modern || !targets.contains(&portable_path_key(&entry.original)))
            {
                return Err(format!(
                    "Could not recover '{}' because both its original and target paths exist",
                    entry.original.display()
                ));
            }
        }
        for entry in &journal.entries {
            if entry.temporary.exists() {
                continue;
            }
            if entry.target.exists() {
                if let Err(error) = rename_without_replace(&entry.target, &entry.temporary) {
                    record_recovery_error(
                        &mut errors,
                        format!(
                            "Could not recover '{}' from '{}': {error}",
                            entry.original.display(),
                            entry.target.display()
                        ),
                    );
                }
            } else if !entry.original.exists() {
                record_recovery_error(&mut errors, format!(
                    "Could not recover '{}' because its original, temporary, and target paths are all missing",
                    entry.original.display()
                ));
            }
        }
    }
    if errors.is_empty() {
        if !restoring {
            sync_rename_directories(journal)?;
            create_transaction_marker(journal_path, "restoring")?;
        }
        if let Some(parent) = journal_path.parent() {
            sync_directory(parent)?;
        }
        for entry in journal.entries.iter().rev() {
            if !entry.temporary.exists() {
                if !entry.original.exists() {
                    record_recovery_error(
                        &mut errors,
                        format!(
                            "Original and temporary file are both missing: '{}'",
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
            if let Err(error) = rename_without_replace(&entry.temporary, &entry.original) {
                record_recovery_error(
                    &mut errors,
                    format!(
                        "Could not restore '{}' from '{}': {error}",
                        entry.original.display(),
                        entry.temporary.display()
                    ),
                );
            }
        }
    }
    if let Err(error) = sync_rename_directories(journal) {
        record_recovery_error(&mut errors, error);
    }
    if errors.is_empty() {
        finish_rename_journal(journal_path)
    } else {
        Err(errors.join("; "))
    }
}

fn cleanup_committed_rename(journal_path: &Path, journal: &RenameJournal) -> Result<(), String> {
    let missing = journal
        .entries
        .iter()
        .filter(|entry| !entry.target.exists())
        .take(crate::journal::MAX_STARTUP_RECOVERY_ISSUES)
        .map(|entry| entry.target.display().to_string())
        .collect::<Vec<_>>();
    if !missing.is_empty() {
        return Err(format!("Renamed files are missing: {}", missing.join(", ")));
    }
    finish_rename_journal(journal_path)
}

#[cfg(test)]
pub(crate) fn recover_filename_rename_transactions(app_data_dir: &Path) -> Result<(), String> {
    recover_filename_rename_transactions_with_decisions(app_data_dir, &mut HashSet::new())
}

pub(crate) fn recover_filename_rename_transactions_with_decisions(
    app_data_dir: &Path,
    pending: &mut HashSet<PathBuf>,
) -> Result<(), String> {
    recover_journals(
        app_data_dir,
        RENAME_TRANSACTION_DIR,
        "filename",
        pending,
        |journal: &RenameJournal| journal.entries.len(),
        cleanup_committed_rename,
        rollback_rename_transaction,
    )
}

fn failure_for(rename: &PlannedRename, error: String) -> FilenameRenameFailure {
    FilenameRenameFailure {
        preview_index: rename.preview_index,
        source_path: rename.source.to_string_lossy().to_string(),
        current_filename: rename.current_filename.clone(),
        proposed_filename: rename.proposed_filename.clone(),
        error,
    }
}

fn mark_apply_conflicts(
    prepared: &mut Vec<PreparedRename>,
    failed: &mut Vec<FilenameRenameFailure>,
) {
    let renames: Vec<_> = prepared.iter().map(|rename| &rename.planned).collect();
    let reasons = conflict_reasons(&renames, inspect_destination);
    prepared.retain(|rename| {
        if let Some(reason) = reasons.get(&rename.planned.preview_index) {
            failed.push(failure_for(&rename.planned, reason.clone()));
            false
        } else {
            true
        }
    });
}

fn transaction_failure(
    prepared: &[PreparedRename],
    mut failed: Vec<FilenameRenameFailure>,
    root_index: Option<usize>,
    root_error: String,
) -> FilenameRenameResult {
    let root_index =
        root_index.or_else(|| prepared.first().map(|rename| rename.planned.preview_index));
    let root_error = crate::bounded_recovery_message(root_error);
    failed.extend(prepared.iter().map(|rename| {
        let error = if root_index.is_some_and(|index| index != rename.planned.preview_index) {
            "Not renamed because the batch failed. See the detailed failure.".to_string()
        } else {
            root_error.clone()
        };
        failure_for(&rename.planned, error)
    }));
    FilenameRenameResult {
        renamed: Vec::new(),
        failed,
    }
}

fn abort_rename_transaction(journal_path: &Path, journal: &RenameJournal, error: String) -> String {
    match rollback_rename_transaction(journal_path, journal) {
        Ok(()) => error,
        Err(rollback_error) => format!(
            "{error}. Some files could not be restored: {rollback_error}. Retry recovery in Vauta. Recovery will also be checked at the next launch."
        ),
    }
}

fn apply_plan_blocking(plan: StoredRenamePlan, app: &tauri::AppHandle) -> FilenameRenameResult {
    let mut failed = Vec::new();
    let mut prepared = Vec::new();
    for rename in plan.renames {
        if !rename.fingerprint.still_matches(&rename.source) {
            failed.push(failure_for(
                &rename,
                "The file changed or moved since the preview. Retry problem files.".to_string(),
            ));
            continue;
        }
        let Some(parent) = rename.source.parent() else {
            failed.push(failure_for(
                &rename,
                "The file has no parent folder".to_string(),
            ));
            continue;
        };
        match transaction_path(parent, ".rename") {
            Ok(temporary) => prepared.push(PreparedRename {
                planned: rename,
                temporary,
            }),
            Err(error) => failed.push(failure_for(&rename, error)),
        }
    }
    mark_apply_conflicts(&mut prepared, &mut failed);
    if prepared.is_empty() {
        return FilenameRenameResult {
            renamed: Vec::new(),
            failed,
        };
    }

    let journal = RenameJournal {
        entries: prepared
            .iter()
            .map(|rename| RenameJournalEntry {
                original: rename.planned.source.clone(),
                target: rename.planned.target.clone(),
                temporary: rename.temporary.clone(),
            })
            .collect(),
    };
    let journal_path = match transaction_data_dir(app)
        .and_then(|directory| create_rename_journal(&directory, &journal))
    {
        Ok(path) => path,
        Err(error) => {
            return transaction_failure(
                &prepared,
                failed,
                None,
                format!("Could not start the filename recovery record: {error}"),
            )
        }
    };

    let runtime_rollback = crate::recovery::RuntimeRollbackGuard::new(
        &app.state::<StartupRecoveryState>(),
        &journal_path,
    );
    for rename in &prepared {
        if let Err(error) = rename_without_replace(&rename.planned.source, &rename.temporary) {
            let root_error = abort_rename_transaction(
                &journal_path,
                &journal,
                format!("Could not prepare the original file for renaming: {error}"),
            );
            return transaction_failure(
                &prepared,
                failed,
                Some(rename.planned.preview_index),
                root_error,
            );
        }
    }
    if let Err(error) = sync_rename_directories(&journal) {
        let root_error = abort_rename_transaction(
            &journal_path,
            &journal,
            format!("Could not confirm the temporary filenames on disk: {error}"),
        );
        return transaction_failure(&prepared, failed, None, root_error);
    }
    if let Err(error) = create_transaction_marker(&journal_path, "installing") {
        let root_error = abort_rename_transaction(
            &journal_path,
            &journal,
            format!("Could not record that final renaming is starting: {error}"),
        );
        return transaction_failure(&prepared, failed, None, root_error);
    }
    for rename in &prepared {
        if let Err(error) = rename_without_replace(&rename.temporary, &rename.planned.target) {
            let message = if error.kind() == ErrorKind::AlreadyExists {
                format!(
                    "A file named '{}' appeared before renaming could finish",
                    rename.planned.proposed_filename
                )
            } else {
                format!("Could not move the file to its new name: {error}")
            };
            let root_error = abort_rename_transaction(&journal_path, &journal, message);
            return transaction_failure(
                &prepared,
                failed,
                Some(rename.planned.preview_index),
                root_error,
            );
        }
    }
    if let Err(error) = sync_rename_directories(&journal) {
        let root_error = abort_rename_transaction(
            &journal_path,
            &journal,
            format!("Could not confirm the renamed files on disk: {error}"),
        );
        return transaction_failure(&prepared, failed, None, root_error);
    }
    if let Err(error) = create_transaction_marker(&journal_path, "commit") {
        let root_error = abort_rename_transaction(
            &journal_path,
            &journal,
            format!("Could not record that renaming completed: {error}"),
        );
        return transaction_failure(&prepared, failed, None, root_error);
    }
    runtime_rollback.committed();
    if let Err(error) = cleanup_committed_rename(&journal_path, &journal) {
        eprintln!("Could not finish filename transaction cleanup: {error}");
    }

    FilenameRenameResult {
        renamed: prepared
            .iter()
            .map(|rename| FilenameRenameMapping {
                old_path: rename.planned.source.to_string_lossy().to_string(),
                new_path: rename.planned.target.to_string_lossy().to_string(),
                filename: rename.planned.proposed_filename.clone(),
            })
            .collect(),
        failed,
    }
}

#[tauri::command]
pub(crate) async fn apply_filename_rename_plan(
    plan_id: String,
    app: tauri::AppHandle,
    store: tauri::State<'_, FilenameRenamePlanStore>,
    mutations: tauri::State<'_, FileMutationCoordinator>,
    imports: tauri::State<'_, ImportCoordinator>,
    registry: tauri::State<'_, SessionFileRegistry>,
    recovery: tauri::State<'_, StartupRecoveryState>,
) -> Result<FilenameRenameResult, String> {
    recovery.ensure_ready()?;
    let mutation_coordinator = mutations.inner().clone();
    mutation_coordinator.begin_filename_rename(imports.inner())?;
    // The guard exists before anything else can fail or the task can be
    // dropped unstarted, so the claim is always released.
    let active = FileMutationGuard::new(
        mutation_coordinator.clone(),
        FileMutationKind::FilenameRename,
        app.clone(),
    );
    let plan = store.take(&plan_id)?;
    let mutation_lock = mutation_coordinator.inner.clone();
    let registry = registry.inner().clone();
    let recovery = recovery.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _active = active;
        let guard = mutation_lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        block_on_unresolved_transactions(&app);
        recovery.ensure_ready()?;
        let _ = app.emit("filename-rename-started", ());
        let operation = crate::contain_mutation_panic(|| apply_plan_blocking(plan, &app));
        block_on_unresolved_transactions(&app);
        let result = match operation {
            Ok(result) => result,
            Err(error) => {
                let _ = app.emit(
                    "filename-rename-finished",
                    FilenameRenameResult {
                        renamed: Vec::new(),
                        failed: Vec::new(),
                    },
                );
                return Err(error);
            }
        };
        let mappings = result
            .renamed
            .iter()
            .map(|mapping| {
                (
                    PathBuf::from(&mapping.old_path),
                    PathBuf::from(&mapping.new_path),
                )
            })
            .collect::<Vec<_>>();
        if let Err(error) = replace_registered_files_after_commit(&registry, &mappings) {
            eprintln!("Could not update session registry after rename: {error}");
        }
        let _ = app.emit("filename-rename-finished", result.clone());
        drop(guard);
        Ok::<_, String>(result)
    })
    .await
    .map_err(|error| format!("Filename renaming stopped unexpectedly: {error}"))?
}

#[tauri::command]
pub(crate) fn request_editor_paths(
    request_id: String,
    app: tauri::AppHandle,
) -> Result<(), String> {
    if request_id.len() > 128 {
        return Err("The request for open files is invalid.".to_string());
    }
    app.emit_to(
        "main",
        "formatter-paths-request",
        EditorPathsRequest { request_id },
    )
    .map_err(|error| format!("Could not request files from the editor: {error}"))
}

#[tauri::command]
pub(crate) fn provide_editor_paths(
    request_id: String,
    paths: Vec<String>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    if request_id.len() > 128 || paths.len() > MAX_IMPORTED_TRACKS {
        return Err("The editor returned an invalid file list".to_string());
    }
    crate::validate_request_strings(
        paths
            .iter()
            .map(String::as_str)
            .chain(std::iter::once(request_id.as_str())),
    )?;
    app.emit_to(
        "filename-formatter",
        "editor-paths-response",
        EditorPathsResponse { request_id, paths },
    )
    .map_err(|error| format!("Could not send files to the formatter: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use id3::{Tag, TagLike, Version};
    use std::{
        fs,
        sync::atomic::{AtomicU64, Ordering},
    };

    static TEST_COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let count = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "vauta-filename-formatter-test-{}-{count}",
                std::process::id()
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn tagged_mp3(path: &Path, artist: &str, title: &str, album: &str) -> Vec<u8> {
        let audio = b"\xff\xfb\x90\x64formatter-audio-payload";
        fs::write(path, audio).unwrap();
        let mut tag = Tag::new();
        tag.set_artist(artist);
        tag.set_title(title);
        tag.set_album(album);
        tag.write_to_path(path, Version::Id3v24).unwrap();
        fs::read(path).unwrap()
    }

    fn empty_plan(id: &str) -> StoredRenamePlan {
        StoredRenamePlan {
            id: id.to_string(),
            renames: Vec::new(),
        }
    }

    #[test]
    fn newest_preview_survives_out_of_order_native_completion() {
        let store = FilenameRenamePlanStore::default();
        let old_worker = store.clone();
        let old_generation = old_worker.begin_preview().unwrap();
        let latest_generation = store.begin_preview().unwrap();

        assert!(old_worker
            .publish(old_generation, empty_plan("old-before-latest"))
            .is_err());
        store
            .publish(latest_generation, empty_plan("latest"))
            .unwrap();
        assert!(old_worker
            .publish(old_generation, empty_plan("old-after-latest"))
            .is_err());
        assert_eq!(store.take("latest").unwrap().id, "latest");
    }

    #[test]
    fn formatter_close_invalidates_stored_and_in_flight_previews_across_reopen() {
        let store = FilenameRenamePlanStore::default();
        let installed_generation = store.begin_preview().unwrap();
        store
            .publish(installed_generation, empty_plan("installed"))
            .unwrap();
        store.invalidate().unwrap();
        assert!(store.take("installed").is_err());

        let old_worker = store.clone();
        let pending_generation = old_worker.begin_preview().unwrap();
        store.invalidate().unwrap();
        assert!(old_worker
            .publish(pending_generation, empty_plan("closed"))
            .is_err());

        let reopened_generation = store.begin_preview().unwrap();
        store
            .publish(reopened_generation, empty_plan("reopened"))
            .unwrap();
        assert!(old_worker
            .publish(pending_generation, empty_plan("closed-after-reopen"))
            .is_err());
        assert_eq!(store.take("reopened").unwrap().id, "reopened");
    }

    #[test]
    fn preview_admission_revokes_previous_plan_and_consumption_remains_single_use() {
        let store = FilenameRenamePlanStore::default();
        let first_generation = store.begin_preview().unwrap();
        store
            .publish(first_generation, empty_plan("first"))
            .unwrap();
        let second_generation = store.begin_preview().unwrap();
        assert!(store.take("first").is_err());
        store
            .publish(second_generation, empty_plan("second"))
            .unwrap();
        assert!(store.take("wrong-id").is_err());
        assert_eq!(store.take("second").unwrap().id, "second");
        assert!(store.take("second").is_err());
    }

    #[test]
    fn transaction_errors_retain_one_bounded_detail_and_short_peer_references() {
        let root = TempDir::new();
        let parts = parse_scheme("{Title}").unwrap();
        let prepared: Vec<_> = (0..3)
            .map(|index| {
                let source = root.0.join(format!("source-{index}.mp3"));
                tagged_mp3(&source, "Artist", "Target", "Album");
                PreparedRename {
                    planned: plan_one(source, &parts, index).planned.unwrap(),
                    temporary: root.0.join(format!("temp-{index}")),
                }
            })
            .collect();
        for detail in [
            "é".repeat(40_000),
            "Renaming failed. Some files could not be restored: permission denied.".to_string(),
        ] {
            for root_index in [None, Some(2)] {
                let result = transaction_failure(&prepared, vec![], root_index, detail.clone());
                let detailed = root_index.unwrap_or(0);
                assert!(result.renamed.is_empty());
                assert_eq!(result.failed.len(), 3);
                for failure in result.failed {
                    if failure.preview_index == detailed {
                        assert_eq!(
                            failure.error,
                            crate::bounded_recovery_message(detail.clone())
                        );
                        assert!(failure.error.len() <= crate::MAX_STARTUP_RECOVERY_MESSAGE_BYTES);
                        if detail.len() > crate::MAX_STARTUP_RECOVERY_MESSAGE_BYTES {
                            assert!(failure.error.ends_with('…'));
                        }
                    } else {
                        assert!(failure.error.len() < 128);
                        assert_eq!(
                            failure.error,
                            "Not renamed because the batch failed. See the detailed failure."
                        );
                    }
                }
            }
        }
    }

    fn tagged_m4a(path: &Path) -> Vec<u8> {
        let digits = include_str!("../test-fixtures/m4a/aac.m4a.hex")
            .bytes()
            .filter(|byte| !byte.is_ascii_whitespace())
            .collect::<Vec<_>>();
        let bytes = digits
            .as_chunks::<2>()
            .0
            .iter()
            .map(|pair| {
                let digit = |byte: u8| match byte {
                    b'0'..=b'9' => byte - b'0',
                    b'a'..=b'f' => byte - b'a' + 10,
                    _ => panic!("invalid fixture hex"),
                };
                digit(pair[0]) << 4 | digit(pair[1])
            })
            .collect::<Vec<_>>();
        fs::write(path, &bytes).unwrap();
        bytes
    }

    fn tagged_flac(path: &Path) -> Vec<u8> {
        let digits = include_str!("../test-fixtures/flac/tagged.flac.hex")
            .bytes()
            .filter(|byte| !byte.is_ascii_whitespace())
            .collect::<Vec<_>>();
        let bytes = digits
            .as_chunks::<2>()
            .0
            .iter()
            .map(|pair| {
                let digit = |byte: u8| match byte {
                    b'0'..=b'9' => byte - b'0',
                    b'a'..=b'f' => byte - b'a' + 10,
                    _ => panic!("invalid fixture hex"),
                };
                digit(pair[0]) << 4 | digit(pair[1])
            })
            .collect::<Vec<_>>();
        fs::write(path, &bytes).unwrap();
        bytes
    }

    #[test]
    fn parses_fields_and_escaped_braces() {
        let parts = parse_scheme("{{{Artist}}} - {Title}").unwrap();
        let mut tag = Tag::new();
        tag.set_artist("Artist");
        tag.set_title("Title");
        let metadata = AudioMetadata::Mp3(Some(tag));
        assert_eq!(
            render_scheme(&parts, &metadata).unwrap(),
            "{Artist} - Title"
        );
        assert!(parse_scheme("{Unknown}").is_err());
        assert!(parse_scheme("literal only").is_err());
    }

    #[test]
    fn track_number_patterns_pad_without_truncating_or_using_totals() {
        let parts = parse_scheme("{TrackNumber} - {Title}").unwrap();
        for (stored, expected) in [
            ("1/12", "01"),
            ("9", "09"),
            ("10", "10"),
            ("123", "123"),
            ("4294967295", "4294967295"),
        ] {
            let mut tag = Tag::new();
            tag.set_title("Title");
            tag.set_text("TRCK", stored);
            assert_eq!(
                render_scheme(&parts, &AudioMetadata::Mp3(Some(tag))).unwrap(),
                format!("{expected} - Title")
            );
        }
        for stored in ["", "0", "0/12", "invalid", "4294967296"] {
            let mut tag = Tag::new();
            tag.set_title("Title");
            tag.set_text("TRCK", stored);
            assert_eq!(
                render_scheme(&parts, &AudioMetadata::Mp3(Some(tag))).unwrap_err(),
                "Track # is empty"
            );
        }
    }

    #[test]
    fn new_pattern_fields_require_their_own_nonempty_values() {
        let mut tag = Tag::new();
        tag.set_artist("Artist must not substitute for Album Artist");
        tag.set_album_artist("  ");
        tag.set_genre("  ");
        let metadata = AudioMetadata::Mp3(Some(tag));
        for (scheme, expected) in [
            ("{AlbumArtist}", "Album Artist is empty"),
            ("{Genre}", "Genre is empty"),
            ("{TrackNumber}", "Track # is empty"),
            (
                "{AlbumArtist} {Genre} {TrackNumber} {AlbumArtist}",
                "Album Artist and Genre and Track # are empty",
            ),
        ] {
            assert_eq!(
                render_scheme(&parse_scheme(scheme).unwrap(), &metadata).unwrap_err(),
                expected
            );
        }
        assert_eq!(
            render_scheme(&parse_scheme("{Artist}").unwrap(), &metadata).unwrap(),
            "Artist must not substitute for Album Artist"
        );
    }

    #[test]
    fn disc_and_year_tokens_render_the_disc_and_the_year_of_a_date() {
        let root = TempDir::new();
        let source = root.0.join("Original.mp3");
        tagged_mp3(&source, "One", "Title", "Album");
        let mut metadata = AudioMetadata::read_from_path(&source).unwrap();
        metadata.set_field(TagField::Artist, "One; Two").unwrap();
        metadata.set_field(TagField::Year, "1997-05-12").unwrap();
        metadata.set_field(TagField::DiscNumber, "2").unwrap();
        metadata.set_field(TagField::TrackNumber, "4").unwrap();
        let parts = parse_scheme("{Artist} ({Year}) {DiscNumber}-{TrackNumber} {Title}").unwrap();
        assert_eq!(
            render_scheme(&parts, &metadata).unwrap(),
            "One; Two (1997) 2-04 Title"
        );

        // A year that does not start a date is used as written.
        let mut tag = Tag::new();
        tag.set_text("TDRC", "Spring 97");
        let metadata = AudioMetadata::Mp3(Some(tag));
        assert_eq!(
            render_scheme(&parse_scheme("{Year}").unwrap(), &metadata).unwrap(),
            "Spring 97"
        );
        let mut tag = Tag::new();
        tag.set_text("TDRC", "\u{feff}1997-05-12");
        let metadata = AudioMetadata::Mp3(Some(tag));
        assert_eq!(
            render_scheme(&parse_scheme("{Year}").unwrap(), &metadata).unwrap(),
            "1997"
        );
        assert_eq!(
            render_scheme(&parse_scheme("{DiscNumber}").unwrap(), &metadata).unwrap_err(),
            "Disc # is empty"
        );
    }

    #[test]
    fn extended_patterns_read_saved_tags_without_modifying_any_audio_format() {
        let root = TempDir::new();
        let parts =
            parse_scheme("{AlbumArtist} - {Album} - {TrackNumber} - {Title} - {Genre}").unwrap();
        for extension in ["mp3", "M4A", "FLAC"] {
            let source = root.0.join(format!("Original.{extension}"));
            match extension {
                "mp3" => {
                    tagged_mp3(&source, "Performer", "Title", "Album");
                }
                "M4A" => {
                    tagged_m4a(&source);
                }
                "FLAC" => {
                    tagged_flac(&source);
                }
                _ => unreachable!(),
            }
            let mut metadata = AudioMetadata::read_from_path(&source).unwrap();
            metadata
                .set_field(TagField::AlbumArtist, "Album Artist")
                .unwrap();
            metadata.set_field(TagField::Album, "Album").unwrap();
            metadata.set_field(TagField::Title, "Title").unwrap();
            metadata.set_field(TagField::Genre, "Jazz/Funk").unwrap();
            metadata.set_field(TagField::TrackNumber, "7").unwrap();
            metadata.write_to_path(&source).unwrap();
            // Planning must read the saved values, even if an editor has pending edits.
            metadata
                .set_field(TagField::AlbumArtist, "Unsaved Album Artist")
                .unwrap();
            metadata
                .set_field(TagField::Genre, "Unsaved Genre")
                .unwrap();
            metadata.set_field(TagField::TrackNumber, "99").unwrap();
            let before = fs::read(&source).unwrap();
            let candidate = plan_one(source.clone(), &parts, 0);
            assert_eq!(candidate.preview.status, "ready");
            assert_eq!(
                candidate.preview.proposed_filename,
                Some(format!(
                    "Album Artist - Album - 07 - Title - JazzFunk.{extension}"
                ))
            );
            assert!(candidate.planned.is_some());
            assert_eq!(fs::read(&source).unwrap(), before);
            let saved = AudioMetadata::read_from_path(&source).unwrap();
            assert_eq!(saved.field(TagField::AlbumArtist), "Album Artist");
            assert_eq!(saved.field(TagField::Genre), "Jazz/Funk");
            assert_eq!(saved.field(TagField::TrackNumber), "7");

            metadata.set_field(TagField::AlbumArtist, "").unwrap();
            metadata.set_field(TagField::Genre, "").unwrap();
            metadata.set_field(TagField::TrackNumber, "").unwrap();
            metadata.write_to_path(&source).unwrap();
            let before = fs::read(&source).unwrap();
            let candidate = plan_one(source.clone(), &parts, 0);
            assert_eq!(candidate.preview.status, "failed");
            assert!(candidate.planned.is_none());
            assert_eq!(
                candidate.preview.reason.as_deref(),
                Some("Album Artist and Track # and Genre are empty")
            );
            assert_eq!(fs::read(&source).unwrap(), before);
        }
    }

    #[test]
    fn invalid_patterns_retain_field_and_brace_diagnostics() {
        for (pattern, expected) in [
            ("", "Enter a filename pattern"),
            ("{Artist", "The filename pattern contains an unmatched '{'"),
            ("Title}", "The filename pattern contains an unmatched '}'"),
            (
                "{}",
                "Enter Artist, Title, Album, AlbumArtist, Genre, TrackNumber, DiscNumber, or Year inside the braces.",
            ),
            (
                "{Unknown}",
                "Unknown field '{Unknown}'. Use Artist, Title, Album, AlbumArtist, Genre, TrackNumber, DiscNumber, or Year",
            ),
            (
                "literal",
                "The filename pattern must include at least one tag field",
            ),
        ] {
            assert_eq!(parse_scheme(pattern).err().as_deref(), Some(expected));
        }
        assert_eq!(
            parse_scheme(&"x".repeat(MAX_SCHEME_UTF16 + 1))
                .err()
                .as_deref(),
            Some("The filename pattern is too long. Shorten it.\nLimit: 256 UTF-16 code units.")
        );
    }

    #[test]
    fn filename_pattern_length_counts_utf16_code_units() {
        let maximum = format!("{}{{Title}}", "🎵".repeat((MAX_SCHEME_UTF16 - 7) / 2));
        assert_eq!(maximum.encode_utf16().count(), MAX_SCHEME_UTF16 - 1);
        assert!(parse_scheme(&format!("{maximum}x")).is_ok());
        assert_eq!(
            parse_scheme(&format!("{maximum}xy")).err().unwrap(),
            "The filename pattern is too long. Shorten it.\nLimit: 256 UTF-16 code units."
        );
    }

    #[test]
    fn filename_pattern_verdicts_match_the_shared_frontend_fixture() {
        // `filenameSchemeError` in track-state.js checks the same cases.
        #[derive(Deserialize)]
        struct Case {
            scheme: String,
            valid: bool,
        }
        let cases: Vec<Case> =
            serde_json::from_str(include_str!("../test-fixtures/filename-schemes.json")).unwrap();
        assert!(cases.iter().any(|case| case.valid) && cases.iter().any(|case| !case.valid));
        for case in cases {
            assert_eq!(
                parse_scheme(&case.scheme).is_ok(),
                case.valid,
                "{:?}",
                case.scheme
            );
        }
    }

    #[test]
    fn generated_filename_length_diagnostic_reports_the_byte_limit() {
        let root = TempDir::new();
        let source = root.0.join("original.mp3");
        let parts = parse_scheme("{Title}").unwrap();
        tagged_mp3(&source, "Artist", &"é".repeat(125), "Album");
        assert_eq!(plan_one(source.clone(), &parts, 0).preview.status, "ready");
        tagged_mp3(&source, "Artist", &"é".repeat(126), "Album");
        let before = fs::read(&source).unwrap();
        let candidate = plan_one(source.clone(), &parts, 0);
        assert!(candidate.planned.is_none());
        assert_eq!(
            candidate.preview.reason.as_deref(),
            Some("The generated filename is too long. Shorten the tags or filename pattern.\nLimit: 255 bytes.")
        );
        assert_eq!(fs::read(&source).unwrap(), before);
    }

    #[test]
    fn filenames_that_differ_only_by_unicode_normalization_are_already_formatted() {
        let root = TempDir::new();
        let parts = parse_scheme("{Title}").unwrap();
        let nfd = root.0.join("Cafe\u{301}.mp3");
        tagged_mp3(&nfd, "Artist", "Caf\u{e9}", "Album");

        let candidate = plan_one(nfd, &parts, 0);

        assert_eq!(candidate.preview.status, "unchanged");
        assert!(candidate.planned.is_none());
    }

    #[test]
    fn filenames_that_differ_only_by_case_are_still_renamed() {
        let root = TempDir::new();
        let source = root.0.join("song title.mp3");
        tagged_mp3(&source, "Artist", "Song Title", "Album");

        let candidate = plan_one(source, &parse_scheme("{Title}").unwrap(), 0);

        assert_eq!(candidate.preview.status, "ready");
        assert_eq!(
            candidate.planned.unwrap().proposed_filename,
            "Song Title.mp3"
        );
    }

    #[test]
    fn generated_filename_errors_are_complete_without_repeated_subjects() {
        let root = TempDir::new();
        let source = root.0.join("original.mp3");
        tagged_mp3(&source, "Artist", "CON", "Album");
        let before = fs::read(&source).unwrap();
        let candidate = plan_one(source.clone(), &parse_scheme("{Title}").unwrap(), 0);
        assert!(candidate.planned.is_none());
        assert_eq!(
            candidate.preview.reason.as_deref(),
            Some("The generated filename uses a reserved Windows name such as CON or COM1.")
        );
        assert_eq!(fs::read(&source).unwrap(), before);
    }

    #[test]
    fn generated_names_remove_unsafe_characters_and_preserve_apostrophes() {
        assert_eq!(
            sanitize_generated_stem("  AC/DC: Singer's \"Title?\".  "),
            "ACDC Singer's Title"
        );
    }

    #[test]
    fn missing_fields_and_empty_sanitized_names_are_explained() {
        let root = TempDir::new();
        let missing = root.0.join("missing.mp3");
        tagged_mp3(&missing, "", "Title", "Album");
        let parts = parse_scheme("{Artist} - {Title}").unwrap();
        let candidate = plan_one(missing, &parts, 0);
        assert_eq!(candidate.preview.status, "failed");
        assert_eq!(candidate.preview.reason.as_deref(), Some("Artist is empty"));

        let empty = root.0.join("empty.mp3");
        tagged_mp3(&empty, "", "???", "");
        let title = parse_scheme("{Title}").unwrap();
        let candidate = plan_one(empty, &title, 0);
        assert!(candidate
            .preview
            .reason
            .as_deref()
            .unwrap()
            .contains("empty. Edit the tags or filename pattern."));
    }

    #[test]
    fn conflict_planning_rejects_duplicate_and_occupied_targets() {
        let root = TempDir::new();
        let first = root.0.join("first.mp3");
        let second = root.0.join("second.mp3");
        tagged_mp3(&first, "Same", "Name", "Album");
        tagged_mp3(&second, "Same", "Name", "Album");
        let parts = parse_scheme("{Artist} - {Title}").unwrap();
        let mut candidates = vec![plan_one(first, &parts, 0), plan_one(second, &parts, 1)];
        mark_conflicts(&mut candidates);
        assert!(candidates
            .iter()
            .all(|candidate| candidate.planned.is_none()));
        assert!(candidates.iter().all(|candidate| {
            candidate.preview.reason.as_deref()
                == Some("Another selected file generates the same filename")
        }));
    }

    #[test]
    fn m4a_planning_reads_metadata_and_preserves_the_extension() {
        let root = TempDir::new();
        let path = root.0.join("Original.M4A");
        let original = tagged_m4a(&path);
        let parts = parse_scheme("{Artist} - {Title}").unwrap();

        let candidate = plan_one(path.clone(), &parts, 0);

        assert_eq!(candidate.preview.status, "ready");
        assert_eq!(
            candidate.preview.proposed_filename.as_deref(),
            Some("Original artist - Original title.M4A")
        );
        assert!(candidate.planned.is_some());
        assert_eq!(fs::read(path).unwrap(), original);
    }

    #[test]
    fn flac_planning_reads_metadata_and_preserves_the_extension() {
        let root = TempDir::new();
        let path = root.0.join("Original.FLAC");
        let original = tagged_flac(&path);
        let parts = parse_scheme("{Artist} - {Title}").unwrap();

        let candidate = plan_one(path.clone(), &parts, 0);

        assert_eq!(candidate.preview.status, "ready");
        // The fixture stores two ARTIST comments, shown as the grid shows them.
        assert_eq!(
            candidate.preview.proposed_filename.as_deref(),
            Some("Original artist; Second artist - Original title.FLAC")
        );
        assert!(candidate.planned.is_some());
        assert_eq!(fs::read(path).unwrap(), original);
    }

    #[test]
    fn recursive_collection_prunes_ignored_entries_but_honors_explicit_paths() {
        let root = TempDir::new();
        let visible = root.0.join("Visible.mp3");
        let hidden = root.0.join(".Explicit.mp3");
        let hidden_directory = root.0.join(".metadata");
        let nested_hidden = hidden_directory.join("Nested.mp3");
        let macosx_directory = root.0.join("__MACOSX");
        let nested_macosx = macosx_directory.join("Nested.mp3");
        let ea_directory = root.0.join("@eaDir");
        tagged_mp3(&visible, "Visible", "Track", "Album");
        tagged_mp3(&hidden, "Hidden", "Track", "Album");
        fs::create_dir_all(&hidden_directory).unwrap();
        tagged_mp3(&nested_hidden, "Nested", "Track", "Album");
        fs::create_dir_all(&macosx_directory).unwrap();
        tagged_mp3(&nested_macosx, "Nested", "Track", "Album");
        fs::create_dir_all(&ea_directory).unwrap();
        tagged_mp3(&ea_directory.join("Nested.mp3"), "Nested", "Track", "Album");
        fs::write(root.0.join(".DS_Store"), "metadata").unwrap();
        fs::write(root.0.join("Thumbs.db"), "metadata").unwrap();
        fs::write(root.0.join("EHTHUMBS.DB"), "metadata").unwrap();
        fs::write(root.0.join("Desktop.INI"), "metadata").unwrap();

        let (recursive, failures, limit_reached) =
            collect_audio_paths(vec![root.0.to_string_lossy().to_string()]);
        assert_eq!(recursive, vec![visible.canonicalize().unwrap()]);
        assert!(failures.is_empty());
        assert!(!limit_reached);

        let (explicit, failures, limit_reached) =
            collect_audio_paths(vec![hidden.to_string_lossy().to_string()]);
        assert_eq!(explicit, vec![hidden.canonicalize().unwrap()]);
        assert!(failures.is_empty());
        assert!(!limit_reached);

        let (explicit_file, failures, limit_reached) =
            collect_audio_paths(vec![root.0.join("Thumbs.db").to_string_lossy().to_string()]);
        assert!(explicit_file.is_empty());
        assert_eq!(failures.len(), 1);
        assert!(!limit_reached);

        let (explicit_directory, failures, limit_reached) =
            collect_audio_paths(vec![macosx_directory.to_string_lossy().to_string()]);
        assert_eq!(
            explicit_directory,
            vec![nested_macosx.canonicalize().unwrap()]
        );
        assert!(failures.is_empty());
        assert!(!limit_reached);

        let (explicit_directory, failures, limit_reached) =
            collect_audio_paths(vec![hidden_directory.to_string_lossy().to_string()]);
        assert_eq!(
            explicit_directory,
            vec![nested_hidden.canonicalize().unwrap()]
        );
        assert!(failures.is_empty());
        assert!(!limit_reached);
    }

    #[test]
    fn source_discovery_returns_canonical_pending_files_without_reading_tags() {
        let root = TempDir::new();
        let source = root.0.join("unreadable-tags.mp3");
        let bytes = b"ID3\x04\0\0\x7f\x7f\x7f\x7f";
        fs::write(&source, bytes).unwrap();
        assert!(AudioMetadata::read_from_path(&source).is_err());

        let discovered = collect_filename_sources_blocking(vec![
            root.0.to_string_lossy().to_string(),
            source.to_string_lossy().to_string(),
            root.0
                .join(".")
                .join("unreadable-tags.mp3")
                .to_string_lossy()
                .to_string(),
        ]);
        assert_eq!(discovered.entries.len(), 1);
        assert!(!discovered.limit_reached);
        let entry = &discovered.entries[0];
        assert_eq!(
            entry.source_path,
            source.canonicalize().unwrap().to_string_lossy()
        );
        assert_eq!(entry.current_filename, "unreadable-tags.mp3");
        assert_eq!(entry.status, "pending");
        assert!(entry.proposed_filename.is_none());
        assert!(entry.reason.is_none());
        assert_eq!(fs::read(&source).unwrap(), bytes);

        let serialized = serde_json::to_value(discovered).unwrap();
        assert_eq!(serialized["limitReached"], false);
        assert_eq!(
            serialized["entries"][0]["currentFilename"],
            "unreadable-tags.mp3"
        );
        assert!(serialized["entries"][0]["proposedFilename"].is_null());
        assert!(serialized.get("planId").is_none());
    }

    #[test]
    fn source_discovery_retains_scan_failures_and_honors_the_shared_entry_limit() {
        let root = TempDir::new();
        let source = root.0.join("valid.flac");
        fs::write(&source, b"not parsed during discovery").unwrap();
        let missing = root.0.join("missing.mp3");
        let mut inputs = vec![
            source.to_string_lossy().to_string(),
            missing.to_string_lossy().to_string(),
        ];
        inputs.extend(std::iter::repeat_n(
            "unsupported.txt".to_string(),
            MAX_IMPORTED_TRACKS,
        ));
        let discovered = collect_filename_sources_blocking(inputs);
        assert_eq!(discovered.entries.len(), MAX_IMPORTED_TRACKS);
        assert!(discovered.limit_reached);
        assert_eq!(discovered.entries[0].status, "pending");
        assert!(discovered.entries[1..].iter().all(|entry| {
            entry.status == "failed" && entry.reason.is_some() && entry.proposed_filename.is_none()
        }));
        assert_eq!(discovered.entries[1].source_path, missing.to_string_lossy());
        assert!(discovered.entries[1]
            .reason
            .as_deref()
            .unwrap()
            .contains("Could not access the file"));
    }

    #[cfg(unix)]
    #[test]
    fn source_discovery_skips_recursive_symlinks_and_deduplicates_explicit_targets() {
        use std::os::unix::fs::symlink;
        let root = TempDir::new();
        let source = root.0.join("source.mp3");
        fs::write(&source, b"discovery does not need tags").unwrap();
        let link = root.0.join("linked.mp3");
        symlink(&source, &link).unwrap();
        let discovered = collect_filename_sources_blocking(vec![
            root.0.to_string_lossy().to_string(),
            link.to_string_lossy().to_string(),
        ]);
        assert_eq!(discovered.entries.len(), 2);
        assert!(!discovered.limit_reached);
        assert_eq!(
            discovered.entries[0].source_path,
            source.canonicalize().unwrap().to_string_lossy()
        );
        assert_eq!(discovered.entries[0].status, "pending");
        assert_eq!(discovered.entries[1].source_path, link.to_string_lossy());
        assert_eq!(discovered.entries[1].status, "failed");
        assert!(discovered.entries[1]
            .reason
            .as_deref()
            .unwrap()
            .contains("Symbolic link skipped"));
    }

    #[test]
    fn rename_transaction_preserves_file_bytes_and_supports_swaps() {
        let root = TempDir::new();
        let app_data = root.0.join("app-data");
        fs::create_dir_all(&app_data).unwrap();
        let a = root.0.join("A.mp3");
        let b = root.0.join("B.mp3");
        let bytes_a = tagged_mp3(&a, "B", "", "");
        let bytes_b = tagged_mp3(&b, "A", "", "");
        let journal = RenameJournal {
            entries: vec![
                RenameJournalEntry {
                    original: a.clone(),
                    target: b.clone(),
                    temporary: root.0.join("a.rename"),
                },
                RenameJournalEntry {
                    original: b.clone(),
                    target: a.clone(),
                    temporary: root.0.join("b.rename"),
                },
            ],
        };
        let journal_path = create_rename_journal(&app_data, &journal).unwrap();
        for entry in &journal.entries {
            rename_without_replace(&entry.original, &entry.temporary).unwrap();
        }
        create_transaction_marker(&journal_path, "installing").unwrap();
        for entry in &journal.entries {
            rename_without_replace(&entry.temporary, &entry.target).unwrap();
        }
        create_transaction_marker(&journal_path, "commit").unwrap();
        cleanup_committed_rename(&journal_path, &journal).unwrap();
        assert_eq!(fs::read(&a).unwrap(), bytes_b);
        assert_eq!(fs::read(&b).unwrap(), bytes_a);
    }

    #[test]
    fn startup_recovery_restores_an_interrupted_rename() {
        let root = TempDir::new();
        let app_data = root.0.join("app-data");
        fs::create_dir_all(&app_data).unwrap();
        let original = root.0.join("Original.mp3");
        let target = root.0.join("Target.mp3");
        let bytes = tagged_mp3(&original, "Artist", "Title", "Album");
        let temporary = root.0.join("temporary.rename");
        let journal = RenameJournal {
            entries: vec![RenameJournalEntry {
                original: original.clone(),
                target: target.clone(),
                temporary: temporary.clone(),
            }],
        };
        let journal_path = create_rename_journal(&app_data, &journal).unwrap();
        rename_without_replace(&original, &temporary).unwrap();
        create_transaction_marker(&journal_path, "installing").unwrap();
        rename_without_replace(&temporary, &target).unwrap();

        recover_filename_rename_transactions(&app_data).unwrap();
        assert_eq!(fs::read(&original).unwrap(), bytes);
        assert!(!target.exists());
        assert!(!journal_path.exists());
    }

    // Filesystems without an exclusive rename claim the destination with an
    // empty file first, so a crash can leave that file at any rename's end.
    #[test]
    fn startup_recovery_clears_an_empty_placeholder_from_every_phase() {
        for phase in ["moving", "installing", "returning", "restoring"] {
            let root = TempDir::new();
            let app_data = root.0.join("app-data");
            fs::create_dir_all(&app_data).unwrap();
            let original = root.0.join("Original.mp3");
            let target = root.0.join("Target.mp3");
            let temporary = root.0.join("temporary.rename");
            let bytes = tagged_mp3(&original, "Artist", "Title", "Album");
            let journal = RenameJournal {
                entries: vec![RenameJournalEntry {
                    original: original.clone(),
                    target: target.clone(),
                    temporary: temporary.clone(),
                }],
            };
            let journal_path = create_rename_journal(&app_data, &journal).unwrap();
            if phase == "moving" {
                fs::write(&temporary, "").unwrap();
            } else {
                fs::rename(&original, &temporary).unwrap();
                create_transaction_marker(&journal_path, "installing").unwrap();
                match phase {
                    "installing" => fs::write(&target, "").unwrap(),
                    "returning" => {
                        fs::rename(&temporary, &target).unwrap();
                        fs::write(&temporary, "").unwrap();
                    }
                    _ => {
                        create_transaction_marker(&journal_path, "restoring").unwrap();
                        fs::write(&original, "").unwrap();
                    }
                }
            }

            recover_filename_rename_transactions(&app_data).unwrap();
            assert_eq!(fs::read(&original).unwrap(), bytes, "{phase}");
            assert!(!target.exists(), "{phase}");
            assert!(!temporary.exists(), "{phase}");
            assert!(!journal_path.exists(), "{phase}");
        }
    }

    #[test]
    fn startup_recovery_finishes_an_interrupted_rollback() {
        let root = TempDir::new();
        let app_data = root.0.join("app-data");
        fs::create_dir_all(&app_data).unwrap();
        let first = root.0.join("First.mp3");
        let second = root.0.join("Second.mp3");
        let first_target = root.0.join("First renamed.mp3");
        let second_target = root.0.join("Second renamed.mp3");
        let first_bytes = tagged_mp3(&first, "Artist", "First", "Album");
        let second_bytes = tagged_mp3(&second, "Artist", "Second", "Album");
        let journal = RenameJournal {
            entries: vec![
                RenameJournalEntry {
                    original: first.clone(),
                    target: first_target.clone(),
                    temporary: root.0.join("first.rename"),
                },
                RenameJournalEntry {
                    original: second.clone(),
                    target: second_target.clone(),
                    temporary: root.0.join("second.rename"),
                },
            ],
        };
        let journal_path = create_rename_journal(&app_data, &journal).unwrap();
        for entry in &journal.entries {
            rename_without_replace(&entry.original, &entry.temporary).unwrap();
        }
        create_transaction_marker(&journal_path, "installing").unwrap();
        for entry in &journal.entries {
            rename_without_replace(&entry.temporary, &entry.target).unwrap();
        }

        // Simulate a crash after rollback restored one original but before the
        // remaining target was moved back through its temporary path.
        rename_without_replace(&first_target, &journal.entries[0].temporary).unwrap();
        rename_without_replace(&journal.entries[0].temporary, &first).unwrap();

        recover_filename_rename_transactions(&app_data).unwrap();
        assert_eq!(fs::read(&first).unwrap(), first_bytes);
        assert_eq!(fs::read(&second).unwrap(), second_bytes);
        assert!(!first_target.exists());
        assert!(!second_target.exists());
        assert!(!journal_path.exists());
    }
    #[test]
    fn rollback_of_a_fully_installed_swap_is_repeatable() {
        let root = TempDir::new();
        let app_data = root.0.join("app-data");
        fs::create_dir_all(&app_data).unwrap();
        let a = root.0.join("A.mp3");
        let b = root.0.join("B.mp3");
        let bytes_a = tagged_mp3(&a, "Artist", "A", "Album");
        let bytes_b = tagged_mp3(&b, "Artist", "B", "Album");
        let journal = RenameJournal {
            entries: vec![
                RenameJournalEntry {
                    original: a.clone(),
                    target: b.clone(),
                    temporary: root.0.join("a.rename"),
                },
                RenameJournalEntry {
                    original: b.clone(),
                    target: a.clone(),
                    temporary: root.0.join("b.rename"),
                },
            ],
        };
        let journal_path = create_rename_journal(&app_data, &journal).unwrap();
        for entry in &journal.entries {
            rename_without_replace(&entry.original, &entry.temporary).unwrap();
        }
        create_transaction_marker(&journal_path, "installing").unwrap();
        for entry in &journal.entries {
            rename_without_replace(&entry.temporary, &entry.target).unwrap();
        }
        recover_filename_rename_transactions(&app_data).unwrap();
        recover_filename_rename_transactions(&app_data).unwrap();
        assert_eq!(fs::read(&a).unwrap(), bytes_a);
        assert_eq!(fs::read(&b).unwrap(), bytes_b);
    }

    #[test]
    fn rename_restoration_phase_skips_already_restored_swap_members() {
        let root = TempDir::new();
        let app_data = root.0.join("app-data");
        fs::create_dir_all(&app_data).unwrap();
        let a = root.0.join("A.mp3");
        let b = root.0.join("B.mp3");
        let bytes_a = tagged_mp3(&a, "Artist", "A", "Album");
        let temporary = root.0.join("b.rename");
        let bytes_b = tagged_mp3(&temporary, "Artist", "B", "Album");
        let journal = RenameJournal {
            entries: vec![
                RenameJournalEntry {
                    original: a.clone(),
                    target: b.clone(),
                    temporary: root.0.join("a.rename"),
                },
                RenameJournalEntry {
                    original: b.clone(),
                    target: a.clone(),
                    temporary,
                },
            ],
        };
        let journal_path = create_rename_journal(&app_data, &journal).unwrap();
        create_transaction_marker(&journal_path, "installing").unwrap();
        create_transaction_marker(&journal_path, "restoring").unwrap();
        recover_filename_rename_transactions(&app_data).unwrap();
        assert_eq!(fs::read(&a).unwrap(), bytes_a);
        assert_eq!(fs::read(&b).unwrap(), bytes_b);
    }
    #[test]
    fn rename_rollback_revokes_commit_and_preserves_original_audio() {
        let root = TempDir::new();
        let app_data = root.0.join("data");
        fs::create_dir_all(&app_data).unwrap();
        let original = root.0.join("original.mp3");
        let target = root.0.join("renamed.mp3");
        let bytes = tagged_mp3(&original, "Artist", "Title", "Album");
        let temporary = root.0.join("temporary.rename");
        let journal = RenameJournal {
            entries: vec![RenameJournalEntry {
                original: original.clone(),
                target: target.clone(),
                temporary: temporary.clone(),
            }],
        };
        let path = create_rename_journal(&app_data, &journal).unwrap();
        rename_without_replace(&original, &temporary).unwrap();
        create_transaction_marker(&path, "installing").unwrap();
        rename_without_replace(&temporary, &target).unwrap();
        create_transaction_marker(&path, "commit").unwrap();
        // An occupied original prevents rollback. Commit must already be revoked
        // so startup retries rollback instead of accepting the installed rename.
        fs::write(&original, b"external occupant").unwrap();
        assert!(rollback_rename_transaction(&path, &journal).is_err());
        assert!(!transaction_marker_path(&path, "commit").exists());
        assert_eq!(fs::read(&target).unwrap(), bytes);
        fs::remove_file(&original).unwrap();
        recover_filename_rename_transactions(&app_data).unwrap();
        recover_filename_rename_transactions(&app_data).unwrap();
        assert_eq!(fs::read(&original).unwrap(), bytes);
    }

    #[test]
    fn formatter_failure_entries_share_the_plan_limit() {
        let inputs = vec!["unsupported.txt".to_string(); MAX_IMPORTED_TRACKS + 1];
        let (paths, failures, limited) = collect_audio_paths(inputs);
        assert!(paths.is_empty());
        assert_eq!(failures.len(), MAX_IMPORTED_TRACKS);
        assert!(limited);
    }
    #[test]
    fn conflict_chains_have_one_filesystem_probe_per_destination_and_keep_cycles() {
        let mut renames: Vec<_> = (0..50_000)
            .map(|index| PlannedRename {
                preview_index: index,
                source: PathBuf::from(format!("/music/{index}.mp3")),
                target: PathBuf::from(format!("/music/{}.mp3", index + 1)),
                current_filename: format!("{index}.mp3"),
                proposed_filename: format!("{}.mp3", index + 1),
                fingerprint: FileFingerprint {
                    length: 1,
                    modified: None,
                },
            })
            .collect();
        let mut probes = 0;
        let reasons = conflict_reasons(&renames.iter().collect::<Vec<_>>(), |_| {
            probes += 1;
            Ok(true)
        });
        assert_eq!(probes, 50_000);
        assert_eq!(reasons.len(), 50_000);
        renames.last_mut().unwrap().target = PathBuf::from("/music/0.mp3");
        assert!(conflict_reasons(&renames.iter().collect::<Vec<_>>(), |_| Ok(true)).is_empty());
        assert_eq!(sanitize_generated_stem("a\u{7f}b\u{85}c"), "abc");
    }
    #[cfg(unix)]
    #[test]
    fn dangling_symlink_is_a_conflict_and_cannot_be_overwritten() {
        use std::os::unix::fs::symlink;
        let root = TempDir::new();
        let source = root.0.join("source.mp3");
        let bytes = tagged_mp3(&source, "Artist", "target", "Album");
        let target = root.0.join("target.mp3");
        let missing = root.0.join("missing.mp3");
        symlink(&missing, &target).unwrap();
        assert!(!target.exists());
        assert!(rename_without_replace(&source, &target).is_err());
        assert_eq!(fs::read_link(&target).unwrap(), missing);
        assert_eq!(fs::read(&source).unwrap(), bytes);
        let candidate = plan_one(source, &parse_scheme("{Title}").unwrap(), 0);
        let mut prepared = vec![PreparedRename {
            planned: candidate.planned.clone().unwrap(),
            temporary: root.0.join("temporary"),
        }];
        let mut candidates = vec![candidate];
        mark_conflicts(&mut candidates);
        assert_eq!(candidates[0].preview.status, "failed");
        let mut failures = Vec::new();
        mark_apply_conflicts(&mut prepared, &mut failures);
        assert!(prepared.is_empty());
        assert_eq!(failures.len(), 1);
        assert_eq!(fs::read_link(&target).unwrap(), missing);
        let (_, issues, _) = collect_audio_paths(vec![root.0.to_str().unwrap().to_owned()]);
        assert!(issues.iter().any(|issue| issue
            .reason
            .as_deref()
            .is_some_and(|reason| reason.contains("Symbolic link skipped"))));
    }
}
