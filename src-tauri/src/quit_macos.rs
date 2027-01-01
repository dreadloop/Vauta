//! Routes quits that macOS delivers itself through the unsaved-change flow: the
//! Dock menu, a quit Apple Event, and logout, restart, or shutdown.
//!
//! AppKit asks the app delegate before those quits, but tao's delegate does not
//! implement `applicationShouldTerminate:`, so AppKit would end the process
//! without raising `RunEvent::ExitRequested`. This module adds the method.
//!
//! AppKit drops every quit that arrives while it waits for an answer, without
//! asking the delegate. A quit that will need the prompt is therefore refused at
//! once, and AppKit waits only when the editor may be able to close right away.
use crate::session::FileMutationCoordinator;
use objc2::ffi;
use objc2::runtime::{AnyObject, Imp, Sel};
use objc2::{sel, Encode, MainThreadMarker};
use objc2_app_kit::{NSApplication, NSApplicationTerminateReply};
use std::ffi::CString;
use std::sync::{Mutex, OnceLock, PoisonError};
use std::time::Duration;
use tauri::{Emitter, Manager};

/// How long macOS waits for the editor to say whether it can quit. An editor
/// that is still loading or has stopped responding may hold unsaved edits, so
/// the quit is refused when the time runs out.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(5);

type ShouldTerminate =
    extern "C-unwind" fn(&AnyObject, Sel, *mut AnyObject) -> NSApplicationTerminateReply;

static APP: OnceLock<tauri::AppHandle> = OnceLock::new();
static PENDING: Mutex<PendingQuit> = Mutex::new(PendingQuit {
    generation: 0,
    waiting: false,
});

/// Whether AppKit is waiting for a reply. Each wait accepts exactly one, and the
/// generation stops an old timeout from answering a newer quit.
struct PendingQuit {
    generation: u64,
    waiting: bool,
}

impl PendingQuit {
    fn begin(&mut self) -> Option<u64> {
        if self.waiting {
            return None;
        }
        self.waiting = true;
        self.generation += 1;
        Some(self.generation)
    }

    fn settle(&mut self) -> bool {
        std::mem::take(&mut self.waiting)
    }

    fn expire(&mut self, generation: u64) -> bool {
        self.generation == generation && self.settle()
    }
}

fn pending() -> std::sync::MutexGuard<'static, PendingQuit> {
    PENDING.lock().unwrap_or_else(PoisonError::into_inner)
}

pub(crate) fn install(app: &tauri::AppHandle) -> Result<(), String> {
    let main_thread =
        MainThreadMarker::new().ok_or("The quit handler needs the main thread.".to_string())?;
    let application = NSApplication::sharedApplication(main_thread);
    let delegate = application
        .delegate()
        .ok_or("The application delegate is unavailable.")?;
    APP.set(app.clone())
        .map_err(|_| "The quit handler is already installed.")?;
    let object: &AnyObject = delegate.as_ref();
    let types = CString::new(format!(
        "{}@:@",
        <NSApplicationTerminateReply as Encode>::ENCODING
    ))
    .map_err(|error| error.to_string())?;
    // SAFETY: the implementation matches the selector's AppKit signature and the
    // encoding above. class_addMethod only adds; it never replaces a method.
    let added = unsafe {
        ffi::class_addMethod(
            std::ptr::from_ref(object.class()).cast_mut(),
            sel!(applicationShouldTerminate:),
            std::mem::transmute::<ShouldTerminate, Imp>(should_terminate),
            types.as_ptr(),
        )
    };
    if !added.as_bool() {
        return Err("The application delegate already handles quit requests.".to_string());
    }
    // AppKit may record which methods a delegate has when the delegate is set.
    application.setDelegate(Some(&delegate));
    Ok(())
}

extern "C-unwind" fn should_terminate(
    _: &AnyObject,
    _: Sel,
    _: *mut AnyObject,
) -> NSApplicationTerminateReply {
    let Some(app) = APP.get() else {
        return NSApplicationTerminateReply::TerminateNow;
    };
    if must_stay_open(app) {
        if let Err(error) = app.emit("exit-requested", ()) {
            eprintln!("Could not ask the editor to quit: {error}");
        }
        let app = app.clone();
        // Let AppKit finish refusing this quit before changing its windows.
        dispatch2::DispatchQueue::main().exec_async(move || bring_forward(&app));
        return NSApplicationTerminateReply::TerminateCancel;
    }
    let Some(generation) = pending().begin() else {
        // AppKit gets one reply, for the earlier request.
        return NSApplicationTerminateReply::TerminateCancel;
    };
    if let Err(error) = app.emit("exit-requested", ()) {
        eprintln!("Could not ask the editor to quit: {error}");
        pending().settle();
        return NSApplicationTerminateReply::TerminateCancel;
    }
    std::thread::spawn(move || {
        std::thread::sleep(ANSWER_TIMEOUT);
        if pending().expire(generation) {
            reply(false);
        }
    });
    NSApplicationTerminateReply::TerminateLater
}

/// Whether the editor is already known to need the prompt or more time. Input
/// that is still being typed is not counted, so the editor must be asked too.
fn must_stay_open(app: &tauri::AppHandle) -> bool {
    app.state::<FileMutationCoordinator>().is_busy()
        || app
            .get_webview_window("main")
            .is_some_and(|window| crate::native_document_edited(&window, None).unwrap_or(false))
}

/// A quit from outside the app can arrive while it is hidden, so show why it is
/// staying open.
fn bring_forward(app: &tauri::AppHandle) {
    let _ = app.show();
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn reply(quit: bool) {
    dispatch2::DispatchQueue::main().exec_async(move || {
        if let Some(main_thread) = MainThreadMarker::new() {
            NSApplication::sharedApplication(main_thread).replyToApplicationShouldTerminate(quit);
        }
    });
}

/// The editor approved an exit. AppKit may be waiting for that decision.
pub(crate) fn approve() {
    if pending().settle() {
        reply(true);
    }
}

/// The editor has something to finish or ask first.
pub(crate) fn decline(app: &tauri::AppHandle) {
    if !pending().settle() {
        return;
    }
    reply(false);
    bring_forward(app);
}

#[cfg(test)]
mod tests {
    use super::PendingQuit;

    #[test]
    fn each_quit_is_answered_once_and_old_timeouts_are_ignored() {
        let mut quit = PendingQuit {
            generation: 0,
            waiting: false,
        };
        assert!(!quit.settle(), "nothing is waiting yet");

        let first = quit.begin().unwrap();
        assert_eq!(quit.begin(), None, "a repeated request joins the first");
        assert!(quit.settle());
        assert!(!quit.settle());

        let second = quit.begin().unwrap();
        assert!(!quit.expire(first), "the first timeout is stale");
        assert!(quit.expire(second));
        assert!(!quit.settle(), "a late answer has nothing to settle");
    }
}
