//! Keeps a Linux desktop from ending the session while the editor has unsaved
//! changes.
//!
//! A desktop that logs out, restarts, or shuts down ends its apps without
//! asking their windows to close, so the unsaved-changes prompt never appears.
//! The session manager of GNOME, Cinnamon, and MATE lists Vauta as busy instead.
//! GTK passes the request to Xfce's session manager, or to the portal in a sandbox.

use gtk::{gio, glib, prelude::*};
use std::cell::Cell;
use tauri::Manager;

const SESSION_MANAGER: &str = "org.gnome.SessionManager";
const SESSION_MANAGER_PATH: &str = "/org/gnome/SessionManager";
/// GNOME lists only apps that it can match to an installed `.desktop` file, and
/// GTK would send no name, because Tauri starts it without an application ID.
const DESKTOP_FILE: &str = "Vauta";
const REASON: &str = "Vauta has unsaved changes.";
const ANSWER_TIMEOUT_MS: i32 = 2_000;

#[derive(Clone, Copy)]
enum Request {
    SessionManager(u32),
    Gtk(u32),
}

thread_local! {
    /// The request in effect. GTK, and so this module, stays on the main thread.
    static REQUEST: Cell<Option<Request>> = const { Cell::new(None) };
}

fn call_session_manager(method: &str, arguments: &glib::Variant) -> Option<glib::Variant> {
    gio::bus_get_sync(gio::BusType::Session, gio::Cancellable::NONE)
        .and_then(|bus| {
            bus.call_sync(
                Some(SESSION_MANAGER),
                SESSION_MANAGER_PATH,
                SESSION_MANAGER,
                method,
                Some(arguments),
                None,
                gio::DBusCallFlags::NO_AUTO_START,
                ANSWER_TIMEOUT_MS,
                gio::Cancellable::NONE,
            )
        })
        .ok()
}

fn application() -> Option<gtk::Application> {
    gio::Application::default().and_downcast::<gtk::Application>()
}

fn request() -> Option<Request> {
    let logout = gtk::ApplicationInhibitFlags::LOGOUT;
    let arguments = (DESKTOP_FILE, 0_u32, REASON, logout.bits()).to_variant();
    if let Some((request,)) =
        call_session_manager("Inhibit", &arguments).and_then(|answer| answer.get::<(u32,)>())
    {
        return Some(Request::SessionManager(request));
    }
    // 0 means that the desktop does not support the request.
    let request = application()?.inhibit(None::<&gtk::Window>, logout, Some(REASON));
    (request != 0).then_some(Request::Gtk(request))
}

fn withdraw(request: Request) {
    match request {
        Request::SessionManager(request) => {
            call_session_manager("Uninhibit", &(request,).to_variant());
        }
        Request::Gtk(request) => {
            if let Some(application) = application() {
                application.uninhibit(request);
            }
        }
    }
}

pub(crate) fn set_edited(window: &tauri::WebviewWindow, edited: bool) -> Result<(), String> {
    window
        .app_handle()
        .run_on_main_thread(move || {
            let current = REQUEST.get();
            if edited && current.is_none() {
                REQUEST.set(request());
            } else if !edited {
                if let Some(request) = REQUEST.take() {
                    withdraw(request);
                }
            }
        })
        .map_err(|error| error.to_string())
}
