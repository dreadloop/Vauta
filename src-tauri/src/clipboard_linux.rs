//! Text and copied files on the Linux clipboard.
//!
//! The clipboard plugin always uses X11, so on Wayland it would read and write
//! through a copy that the desktop keeps in step for older apps. GTK uses the
//! same clipboard as the window. The plugin still handles images.
//!
//! GTK runs on the main thread and answers clipboard reads later, so the
//! functions here block a worker thread until that answer arrives.
//!
//! X11 and Wayland have no clipboard change count. Every text Vauta writes
//! therefore carries a second format that names the write, and `change_count`
//! reads it back. Another app's copy replaces both formats, so it reads as 0.

use gtk::glib::translate::ToGlibPtr;
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicI64, Ordering},
        mpsc,
    },
    time::Duration,
};

const COPY_ID_FORMAT: &str = "application/x-vauta-copy";
const TEXT_FORMATS: [&str; 5] = [
    "UTF8_STRING",
    "text/plain;charset=utf-8",
    "text/plain",
    "STRING",
    "TEXT",
];
const COPY_ID_INFO: u32 = 1;
// GTK gives up on an app that does not hand over its clipboard after 30 seconds.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(35);

static COPY_COUNT: AtomicI64 = AtomicI64::new(0);

fn clipboard() -> gtk::Clipboard {
    gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD)
}

fn on_main_thread<T: Send + 'static>(
    app: &tauri::AppHandle,
    ask: impl FnOnce(mpsc::Sender<T>) + Send + 'static,
) -> Result<T, String> {
    let (sender, receiver) = mpsc::channel();
    app.run_on_main_thread(move || ask(sender))
        .map_err(|error| error.to_string())?;
    receiver
        .recv_timeout(ANSWER_TIMEOUT)
        .map_err(|_| "The clipboard did not answer.".to_string())
}

fn copy_id(count: i64) -> String {
    // The process ID keeps two Vauta windows from recognizing each other's copies.
    format!("{}:{count}", std::process::id())
}

fn count_from_copy_id(id: &[u8]) -> i64 {
    std::str::from_utf8(id)
        .ok()
        .and_then(|id| id.split_once(':'))
        .filter(|(process, _)| *process == std::process::id().to_string())
        .and_then(|(_, count)| count.parse().ok())
        .unwrap_or(0)
}

pub(crate) fn write_text(app: &tauri::AppHandle, text: String) -> Result<(), String> {
    let count = COPY_COUNT.fetch_add(1, Ordering::Relaxed) + 1;
    let written = on_main_thread(app, move |sender| {
        let targets: Vec<_> = TEXT_FORMATS
            .iter()
            .map(|format| gtk::TargetEntry::new(format, gtk::TargetFlags::empty(), 0))
            .chain([gtk::TargetEntry::new(
                COPY_ID_FORMAT,
                gtk::TargetFlags::empty(),
                COPY_ID_INFO,
            )])
            .collect();
        let clipboard = clipboard();
        let written = clipboard.set_with_data(&targets, move |_, selection, info| {
            if info == COPY_ID_INFO {
                selection.set(&selection.target(), 8, copy_id(count).as_bytes());
            } else {
                selection.set_text(&text);
            }
        });
        // Lets a clipboard manager keep the text after Vauta quits; see `store`.
        // SAFETY: GTK is initialized on this thread, and no list means every format.
        unsafe {
            gtk::ffi::gtk_clipboard_set_can_store(clipboard.to_glib_none().0, std::ptr::null(), 0);
        }
        let _ = sender.send(written);
    })?;
    if written {
        Ok(())
    } else {
        Err("The desktop refused the copied text.".to_string())
    }
}

pub(crate) fn read_text(app: &tauri::AppHandle) -> Result<String, String> {
    on_main_thread(app, |sender| {
        clipboard().request_text(move |_, text| {
            let _ = sender.send(text.map(String::from));
        });
    })?
    .ok_or("The clipboard has no text.".to_string())
}

/// Hands the copied text to a clipboard manager before Vauta exits.
pub(crate) fn store() {
    clipboard().store();
}

pub(crate) fn change_count(app: &tauri::AppHandle) -> Option<i64> {
    on_main_thread(app, |sender| {
        clipboard().request_contents(&gtk::gdk::Atom::intern(COPY_ID_FORMAT), move |_, id| {
            let _ = sender.send(count_from_copy_id(&id.data()));
        });
    })
    .ok()
}

/// The files that a file manager put on the clipboard.
pub(crate) fn copied_files(app: &tauri::AppHandle) -> Result<Vec<PathBuf>, String> {
    on_main_thread(app, |sender| {
        clipboard().request_uris(move |_, uris| {
            let _ = sender.send(uris.iter().map(|uri| local_file(uri)).collect());
        });
    })?
}

fn local_file(uri: &str) -> Result<PathBuf, String> {
    match gtk::glib::filename_from_uri(uri) {
        Ok((path, host)) if host.as_deref().is_none_or(|host| host == "localhost") => Ok(path),
        _ => Err("Copy a local image file before pasting.".to_string()),
    }
}

/// Offers the files together with an icon, as file managers do.
#[cfg(feature = "e2e")]
pub(crate) fn set_copied_files(app: &tauri::AppHandle, paths: &[String]) -> Result<(), String> {
    use gtk::gdk_pixbuf::{Colorspace, Pixbuf};
    const ICON_INFO: u32 = 1;
    let uris = paths
        .iter()
        .map(|path| gtk::glib::filename_to_uri(path, None).map(String::from))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())?;
    on_main_thread(app, move |sender| {
        let targets = [("text/uri-list", 0), ("image/png", ICON_INFO)]
            .map(|(format, info)| gtk::TargetEntry::new(format, gtk::TargetFlags::empty(), info));
        let icon = Pixbuf::new(Colorspace::Rgb, true, 8, 1, 1);
        let give = move |_: &gtk::Clipboard, selection: &gtk::SelectionData, info: u32| {
            if info == ICON_INFO {
                icon.iter().for_each(|icon| {
                    selection.set_pixbuf(icon);
                });
            } else {
                let uris: Vec<_> = uris.iter().map(String::as_str).collect();
                selection.set_uris(&uris);
            }
        };
        let _ = sender.send(clipboard().set_with_data(&targets, give));
    })?
    .then_some(())
    .ok_or("Could not install the test clipboard files".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_this_process_and_a_whole_copy_id_give_a_count() {
        assert_eq!(count_from_copy_id(copy_id(7).as_bytes()), 7);
        for other in [
            String::new(),
            "7".to_string(),
            format!("{}:7", std::process::id() + 1),
            format!("{}:seven", std::process::id()),
        ] {
            assert_eq!(count_from_copy_id(other.as_bytes()), 0, "{other}");
        }
    }

    #[test]
    fn copied_file_links_decode_paths_and_reject_other_computers() {
        for uri in [
            "file:///tmp/Caf%C3%A9%20%23%25.png",
            "file://localhost/tmp/Caf%C3%A9%20%23%25.png",
        ] {
            assert_eq!(local_file(uri), Ok(PathBuf::from("/tmp/Café #%.png")));
        }
        for uri in [
            "https://example.com/cover.png",
            "file://example.com/cover.png",
            "smb://server/cover.png",
        ] {
            assert!(local_file(uri).is_err(), "{uri}");
        }
    }
}
