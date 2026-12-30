//! The parts of the Windows clipboard that the clipboard plugin does not cover.

use std::path::PathBuf;
use windows_sys::Win32::System::DataExchange::GetClipboardSequenceNumber;

/// Windows raises this number whenever the clipboard's contents change. It is 0
/// without access to the clipboard, which gives no way to compare two copies.
pub(crate) fn change_count() -> Option<i64> {
    match unsafe { GetClipboardSequenceNumber() } {
        0 => None,
        count => Some(count.into()),
    }
}

/// The files that Explorer put on the clipboard.
pub(crate) fn copied_files() -> Result<Vec<PathBuf>, String> {
    let mut clipboard = arboard::Clipboard::new().map_err(|error| error.to_string())?;
    match clipboard.get().file_list() {
        Ok(files) => Ok(files),
        Err(arboard::Error::ContentNotAvailable) => Ok(Vec::new()),
        Err(error) => Err(error.to_string()),
    }
}

#[cfg(feature = "e2e")]
pub(crate) fn set_copied_files(paths: &[String]) -> Result<(), String> {
    arboard::Clipboard::new()
        .and_then(|mut clipboard| clipboard.set().file_list(paths))
        .map_err(|error| error.to_string())
}
