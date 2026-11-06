//! Durable journal mechanics shared by the save transaction (`save_transaction.rs`) and the
//! automatic filename rename transaction (`filename_formatter.rs`).
//!
//! A transaction is a JSON journal file plus empty phase marker files beside
//! it (`<journal>.installing`, `.commit`, `.restoring`, and for renames
//! `.rollback-v2`). The journal is the recovery authority and each marker is
//! one durable phase bit. The ordering rules below keep a crash at any point
//! recoverable, so they are part of the protocol and not an implementation
//! detail:
//!
//! - A journal or marker counts as created only after its contents are
//!   fsynced and its parent directory is synced (`create_durable_file`).
//! - `finish_journal` deletes the journal and syncs that deletion before it
//!   removes any marker, so a crash can only leave harmless orphan markers.
//! - `revoke_transaction_commit` makes the absence of a visible `commit`
//!   marker durable before rollback changes any installed file, because a
//!   failed directory flush can leave a marker that was never made durable.
//! - Recovery treats a journal with a `commit` marker as committed (cleanup)
//!   unless the live process still holds a rollback decision for it
//!   (`pending`), in which case it rolls back.
//!
//! What each protocol records, how it rolls back, and how it cleans up after a
//! commit stays in its own module, because those steps differ.

use super::{bounded_recovery_message, MAX_IMPORTED_TRACKS};
use crate::fs_durable::{remove_file_if_exists, sync_directory, transaction_path};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::{
    collections::HashSet,
    fs::{self, OpenOptions},
    io::{ErrorKind, Read, Write},
    path::{Path, PathBuf},
};

pub(crate) const MAX_RECOVERY_RECORD_BYTES: usize = 64 * 1024 * 1024;
pub(crate) const MAX_STARTUP_RECOVERY_ISSUES: usize = 8;

pub(crate) fn deserialize_recovery_entries<'de, D, T>(deserializer: D) -> Result<Vec<T>, D::Error>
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

pub(crate) fn push_recovery_record_path(
    paths: &mut Vec<PathBuf>,
    path: PathBuf,
) -> Result<(), String> {
    if paths.len() >= MAX_IMPORTED_TRACKS {
        return Err("More than 50,000 recovery records need to be checked.".to_string());
    }
    paths.push(path);
    Ok(())
}

pub(crate) fn read_recovery_record(path: &Path) -> std::io::Result<Vec<u8>> {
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

pub(crate) fn record_recovery_error(errors: &mut Vec<String>, error: String) {
    if errors.len() < MAX_STARTUP_RECOVERY_ISSUES {
        errors.push(bounded_recovery_message(error));
    }
}

pub(crate) fn serialize_recovery_record(value: &impl Serialize) -> Result<Vec<u8>, String> {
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

pub(crate) fn create_durable_file(path: &Path, contents: &[u8]) -> Result<(), String> {
    create_durable_file_with(
        path,
        contents,
        |file, bytes| file.write_all(bytes).and_then(|()| file.sync_all()),
        sync_directory,
    )
}

pub(crate) fn create_durable_file_with(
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

pub(crate) fn transaction_marker_path(journal_path: &Path, extension: &str) -> PathBuf {
    journal_path.with_extension(extension)
}

pub(crate) fn create_transaction_marker(
    journal_path: &Path,
    extension: &str,
) -> Result<(), String> {
    create_durable_file(&transaction_marker_path(journal_path, extension), b"")?;
    #[cfg(feature = "e2e")]
    if extension == "commit"
        && crate::E2E_COMMIT_FAILURE
            .compare_exchange(
                1,
                2,
                std::sync::atomic::Ordering::AcqRel,
                std::sync::atomic::Ordering::Acquire,
            )
            .is_ok()
    {
        return Err("Injected commit directory flush failure".to_string());
    }
    Ok(())
}

pub(crate) fn revoke_transaction_commit(journal_path: &Path) -> Result<(), String> {
    #[cfg(feature = "e2e")]
    if crate::E2E_COMMIT_FAILURE
        .compare_exchange(
            2,
            0,
            std::sync::atomic::Ordering::AcqRel,
            std::sync::atomic::Ordering::Acquire,
        )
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

/// Syncs every distinct folder that holds a journal entry's original file.
/// Each folder is attempted even after an earlier failure.
pub(crate) fn sync_original_directories<'a>(
    originals: impl Iterator<Item = &'a Path>,
) -> Result<(), String> {
    let mut directories = originals
        .filter_map(|original| original.parent().map(Path::to_path_buf))
        .collect::<Vec<_>>();
    directories.sort();
    directories.dedup();
    let mut errors = Vec::new();
    for directory in directories {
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

/// Writes a new durable journal under `<app_data_dir>/<directory_name>`.
/// `label` names the protocol in error text ("save" or "filename").
pub(crate) fn create_journal(
    app_data_dir: &Path,
    directory_name: &str,
    label: &str,
    journal: &impl Serialize,
) -> Result<PathBuf, String> {
    let directory = app_data_dir.join(directory_name);
    fs::create_dir_all(&directory)
        .map_err(|error| format!("Could not create the {label} recovery folder: {error}"))?;
    sync_directory(app_data_dir)?;
    let path = transaction_path(&directory, ".journal")?;
    let contents = serialize_recovery_record(journal)
        .map_err(|error| format!("Could not encode the {label} recovery record: {error}"))?;
    create_durable_file(&path, &contents)?;
    Ok(path)
}

/// Deletes the journal, syncs that deletion, then removes the listed phase
/// markers and syncs again. The journal goes first because it is the recovery
/// authority.
pub(crate) fn finish_journal(journal_path: &Path, markers: &[&str]) -> Result<(), String> {
    remove_file_if_exists(journal_path)?;
    if let Some(parent) = journal_path.parent() {
        sync_directory(parent)?;
    }
    for marker in markers {
        remove_file_if_exists(&transaction_marker_path(journal_path, marker))?;
    }
    if let Some(parent) = journal_path.parent() {
        sync_directory(parent)?;
    }
    Ok(())
}

/// Lists the `*.<extension>` records directly inside `directory`, sorted.
/// A missing directory yields no records. Per-entry read errors are returned
/// beside the paths so the caller reports them together with its own errors.
/// `label` names the record kind in error text, for example "save recovery".
pub(crate) fn list_record_paths(
    directory: &Path,
    extension: &str,
    label: &str,
) -> Result<(Vec<PathBuf>, Vec<String>), String> {
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok((Vec::new(), Vec::new())),
        Err(error) => return Err(format!("Could not inspect {label} records: {error}")),
    };
    let mut paths = Vec::new();
    let mut errors = Vec::new();
    for entry in entries {
        match entry {
            Ok(entry) => {
                let path = entry.path();
                if path
                    .extension()
                    .is_some_and(|candidate| candidate == extension)
                {
                    push_recovery_record_path(&mut paths, path)?;
                }
            }
            Err(error) => record_recovery_error(
                &mut errors,
                format!("Could not inspect a {label} record: {error}"),
            ),
        }
    }
    paths.sort();
    Ok((paths, errors))
}

/// Reads and parses one bounded JSON record. `label` names the record kind in
/// error text, for example "save recovery".
pub(crate) fn read_record<T: DeserializeOwned>(path: &Path, label: &str) -> Result<T, String> {
    let contents = read_recovery_record(path).map_err(|error| {
        format!(
            "Could not read {label} record '{}': {error}",
            path.display()
        )
    })?;
    serde_json::from_slice::<T>(&contents).map_err(|error| {
        format!(
            "Could not read the contents of {label} record '{}': {error}",
            path.display()
        )
    })
}

/// Recovers every journal under `<app_data_dir>/<directory_name>`. A journal
/// with a `commit` marker is cleaned up as committed, unless the live process
/// still holds a rollback decision for it (`pending`). Every other journal is
/// rolled back. A recovered journal leaves `pending`; failures are collected
/// and reported together.
pub(crate) fn recover_journals<J: DeserializeOwned>(
    app_data_dir: &Path,
    directory_name: &str,
    label: &str,
    pending: &mut HashSet<PathBuf>,
    entry_count: impl Fn(&J) -> usize,
    cleanup_committed: impl Fn(&Path, &J) -> Result<(), String>,
    rollback: impl Fn(&Path, &J) -> Result<(), String>,
) -> Result<(), String> {
    let (journal_paths, mut errors) = list_record_paths(
        &app_data_dir.join(directory_name),
        "journal",
        &format!("{label} recovery"),
    )?;
    for journal_path in journal_paths {
        let recovered =
            read_record::<J>(&journal_path, &format!("{label} recovery")).and_then(|journal| {
                if entry_count(&journal) > MAX_IMPORTED_TRACKS {
                    return Err("Too many transaction entries".to_string());
                }
                if !pending.contains(&journal_path)
                    && transaction_marker_path(&journal_path, "commit").exists()
                {
                    cleanup_committed(&journal_path, &journal)
                } else {
                    rollback(&journal_path, &journal)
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TestDirectory;

    #[test]
    fn recovery_reads_have_an_explicit_byte_limit() {
        let root = TestDirectory::new();
        let path = root.0.join("large.journal");
        fs::File::create(&path)
            .unwrap()
            .set_len(MAX_RECOVERY_RECORD_BYTES as u64 + 1)
            .unwrap();
        assert!(read_recovery_record(&path).is_err());
        assert!(path.exists());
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
        let text = "\u{1}".repeat(MAX_RECOVERY_RECORD_BYTES / 6 + 1);
        assert!(serialize_recovery_record(&text)
            .unwrap_err()
            .contains("64 MiB"));
        assert_eq!(
            serialize_recovery_record(&vec!["ordinary"]).unwrap(),
            br#"["ordinary"]"#
        );
    }
}
