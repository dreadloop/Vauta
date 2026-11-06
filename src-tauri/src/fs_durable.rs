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

use super::TEMP_FILE_COUNTER;
use std::{
    fs,
    io::ErrorKind,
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
