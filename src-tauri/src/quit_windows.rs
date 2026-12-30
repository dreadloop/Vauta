//! Keeps Windows from signing out, restarting, or shutting down while the editor
//! has unsaved changes.
//!
//! Windows asks every window with `WM_QUERYENDSESSION`, which tao leaves at the
//! default answer of yes. This module answers no while edits are unsaved or a
//! file operation runs, gives Windows the reason to show, and opens the usual
//! prompt for when the person returns to Vauta.

use crate::session::FileMutationCoordinator;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{Emitter, Manager};
use windows_sys::{
    w,
    Win32::{
        Foundation::{HWND, LPARAM, LRESULT, WPARAM},
        System::Shutdown::{ShutdownBlockReasonCreate, ShutdownBlockReasonDestroy},
        UI::{
            Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
            WindowsAndMessaging::{ENDSESSION_CRITICAL, WM_NCDESTROY, WM_QUERYENDSESSION},
        },
    },
};

const SUBCLASS_ID: usize = 1;

static EDITED: AtomicBool = AtomicBool::new(false);

fn editor_handle(window: &tauri::WebviewWindow) -> Result<HWND, String> {
    window
        .hwnd()
        .map(|handle| handle.0.cast())
        .map_err(|error| error.to_string())
}

/// Must run on the main thread, which owns the window.
pub(crate) fn install(window: &tauri::WebviewWindow) -> Result<(), String> {
    let handle = editor_handle(window)?;
    let app = Box::into_raw(Box::new(window.app_handle().clone()));
    // SAFETY: the window belongs to this thread. The callback frees the app
    // handle when Windows destroys the window.
    if unsafe { SetWindowSubclass(handle, Some(answer), SUBCLASS_ID, app as usize) } == 0 {
        // SAFETY: Windows did not take the pointer.
        drop(unsafe { Box::from_raw(app) });
        return Err("Could not watch for Windows signing out.".to_string());
    }
    Ok(())
}

pub(crate) fn set_edited(window: &tauri::WebviewWindow, edited: bool) -> Result<(), String> {
    EDITED.store(edited, Ordering::Release);
    if edited {
        return Ok(());
    }
    let editor = window.clone();
    window
        .run_on_main_thread(move || {
            if let Ok(handle) = editor_handle(&editor) {
                // SAFETY: a window without a reason makes this fail harmlessly.
                unsafe { ShutdownBlockReasonDestroy(handle) };
            }
        })
        .map_err(|error| error.to_string())
}

unsafe extern "system" fn answer(
    handle: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _: usize,
    app: usize,
) -> LRESULT {
    let app = app as *mut tauri::AppHandle;
    match message {
        // Windows ignores the answer when it must end the session.
        WM_QUERYENDSESSION if lparam as u32 & ENDSESSION_CRITICAL == 0 => {
            // SAFETY: install passed this pointer, and WM_NCDESTROY frees it last.
            let app = unsafe { &*app };
            let reason = if EDITED.load(Ordering::Acquire) {
                w!("You have unsaved changes.")
            } else if app.state::<FileMutationCoordinator>().is_busy() {
                w!("Vauta is still changing your files.")
            } else {
                // SAFETY: this only clears the reason of a finished file operation.
                unsafe { ShutdownBlockReasonDestroy(handle) };
                return 1;
            };
            // SAFETY: Windows calls this on the window's own thread.
            unsafe { ShutdownBlockReasonCreate(handle, reason) };
            let _ = app.emit("exit-requested", ());
            0
        }
        WM_NCDESTROY => {
            // SAFETY: this is the window's last message, so nothing uses the
            // subclass or its app handle afterward.
            unsafe {
                RemoveWindowSubclass(handle, Some(answer), SUBCLASS_ID);
                drop(Box::from_raw(app));
                DefSubclassProc(handle, message, wparam, lparam)
            }
        }
        // SAFETY: this forwards the message unchanged.
        _ => unsafe { DefSubclassProc(handle, message, wparam, lparam) },
    }
}
