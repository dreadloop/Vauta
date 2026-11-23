//! Durable filesystem primitives shared by the save transaction (`save_transaction.rs`), the
//! filename rename transaction (`filename_formatter.rs`), and the audio writers
//! (`audio_metadata.rs`). They know nothing about journals or tags.
//!
//! - `transaction_path` names staged, backup, and preparation files
//!   `.vauta-<pid>-<process start stamp>-<counter><suffix>`. The process-scoped
//!   name means callers never probe whether a candidate is occupied.
//! - `sync_directory` flushes a directory so a create, rename, or delete inside
//!   it survives a crash. Windows has no directory fsync, so it flushes a handle
//!   opened with `FILE_FLAG_BACKUP_SEMANTICS`.
//! - `rename_without_replace` installs a file only if the target does not
//!   exist, using `renamex_np`, `renameat2`, or `MoveFileW`. Other platforms
//!   fall back to a hard link followed by removing the source.
//! - `read_small_file` and `replace_small_file` read and atomically replace
//!   the small preference files (`zoom.rs`, `window_geometry.rs`). Replacing
//!   syncs the parent folder like the transactions do.

use super::TEMP_FILE_COUNTER;
use std::{
    fs::{self, OpenOptions},
    io::{ErrorKind, Read, Write},
    path::{Path, PathBuf},
    sync::{atomic::Ordering, OnceLock},
    time::{SystemTime, UNIX_EPOCH},
};

static PROCESS_START_STAMP: OnceLock<u128> = OnceLock::new();

pub(crate) fn transaction_path(parent: &Path, suffix: &str) -> Result<PathBuf, String> {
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

pub(crate) fn sync_directory(path: &Path) -> Result<(), String> {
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

/// Reads a regular file of at most `max_bytes`. Returns `None` when the file
/// is missing, unreadable, not a regular file, or too large. On Unix the open
/// does not block, so a FIFO planted at the path cannot stall startup.
pub(crate) fn read_small_file(path: &Path, max_bytes: u64) -> Option<Vec<u8>> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let file = options.open(path).ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(max_bytes + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() as u64 <= max_bytes).then_some(bytes)
}

/// Replaces `path` with `bytes` through a synced temporary file and a rename,
/// so a reader sees either the old or the new contents, never a partial write.
/// A failed write or rename removes the temporary file. The rename is flushed
/// with the parent folder, and a failure to flush is reported like any other
/// failure, as the transactions do, even though the new contents are installed.
pub(crate) fn replace_small_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let directory = path
        .parent()
        .ok_or("The settings file has no parent folder.")?;
    fs::create_dir_all(directory).map_err(|error| error.to_string())?;
    let temporary = transaction_path(directory, ".preference.tmp")?;
    // Create exclusively so a stale file or symlink can never be truncated.
    let mut file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&temporary)
        .map_err(|error| error.to_string())?;
    let write = || -> std::io::Result<()> {
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temporary, path)
    };
    if let Err(error) = write() {
        let _ = fs::remove_file(&temporary);
        return Err(error.to_string());
    }
    sync_directory(directory)
}

pub(crate) fn remove_file_if_exists(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("Could not remove '{}': {error}", path.display())),
    }
}

#[cfg(target_vendor = "apple")]
pub(crate) fn rename_without_replace(source: &Path, target: &Path) -> std::io::Result<()> {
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
pub(crate) fn rename_without_replace(source: &Path, target: &Path) -> std::io::Result<()> {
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
pub(crate) fn rename_without_replace(source: &Path, target: &Path) -> std::io::Result<()> {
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
pub(crate) fn rename_without_replace(source: &Path, target: &Path) -> std::io::Result<()> {
    fs::hard_link(source, target)?;
    if let Err(error) = fs::remove_file(source) {
        let _ = fs::remove_file(target);
        return Err(error);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TestDirectory;

    #[test]
    fn no_replace_rename_preserves_an_existing_destination() {
        let root = TestDirectory::new();
        let staged = root.0.join(".track.staged");
        let target = root.0.join("Track.mp3");
        fs::write(&staged, "replacement").unwrap();
        fs::write(&target, "existing").unwrap();

        let error = rename_without_replace(&staged, &target).unwrap_err();

        assert_eq!(error.kind(), std::io::ErrorKind::AlreadyExists);
        assert_eq!(fs::read_to_string(&staged).unwrap(), "replacement");
        assert_eq!(fs::read_to_string(&target).unwrap(), "existing");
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

    fn directory_entries(directory: &Path) -> Vec<String> {
        let mut names = fs::read_dir(directory)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        names.sort();
        names
    }

    #[test]
    fn small_files_are_read_only_when_regular_and_within_the_limit() {
        let root = TestDirectory::new();
        let path = root.0.join("preference.json");
        assert_eq!(read_small_file(&path, 8), None, "A missing file");
        fs::write(&path, b"12345678").unwrap();
        assert_eq!(read_small_file(&path, 8), Some(b"12345678".to_vec()));
        fs::write(&path, b"123456789").unwrap();
        assert_eq!(read_small_file(&path, 8), None, "One byte over the limit");
        let directory = root.0.join("folder");
        fs::create_dir(&directory).unwrap();
        assert_eq!(read_small_file(&directory, 8), None, "A folder");
    }

    #[cfg(unix)]
    #[test]
    fn a_fifo_at_the_path_is_rejected_without_blocking() {
        use std::os::unix::ffi::OsStrExt;

        let root = TestDirectory::new();
        let path = root.0.join("preference.json");
        let c_path = std::ffi::CString::new(path.as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(c_path.as_ptr(), 0o600) }, 0);
        assert_eq!(read_small_file(&path, 8), None);
    }

    #[test]
    fn replacing_a_small_file_installs_the_new_contents_and_leaves_no_temporary_file() {
        let root = TestDirectory::new();
        let path = root.0.join("nested").join("preference.json");
        replace_small_file(&path, b"first").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"first");
        replace_small_file(&path, b"second").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"second");
        assert_eq!(
            directory_entries(path.parent().unwrap()),
            ["preference.json"]
        );
    }

    #[test]
    fn a_failed_replacement_removes_its_temporary_file() {
        let root = TestDirectory::new();
        let path = root.0.join("preference.json");
        // A non-empty folder at the path makes the final rename fail.
        fs::create_dir(&path).unwrap();
        fs::write(path.join("kept"), b"kept").unwrap();

        assert!(replace_small_file(&path, b"contents").is_err());

        assert_eq!(directory_entries(&root.0), ["preference.json"]);
        assert_eq!(fs::read(path.join("kept")).unwrap(), b"kept");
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
}
