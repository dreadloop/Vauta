use id3::{
    frame::{Content, Frame},
    Tag, TagLike,
};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::Duration,
};
use tauri::{Emitter, Manager};
use tauri_plugin_clipboard_manager::ClipboardExt;

mod artwork;
mod audio_metadata;
#[cfg(target_os = "macos")]
mod clipboard_artwork_macos;
#[cfg(target_os = "macos")]
mod file_drop_macos;
mod filename_formatter;
mod filename_rules;
mod fs_durable;
mod id3_limits;
mod import;
mod journal;
mod recovery;
#[cfg(test)]
mod save_benchmark;
mod save_transaction;
mod session;
mod tag_cache;
mod tag_fields;
#[cfg(test)]
mod test_support;
#[cfg(target_os = "macos")]
mod window_chrome_macos;
mod window_geometry;
mod zoom;

/// AppKit pasteboard tests create boards from parallel test threads, and
/// concurrent use inside one process makes `writeObjects` and reads fail
/// intermittently. Every test that touches a pasteboard holds this lock, in
/// every module.
#[cfg(all(test, target_os = "macos"))]
mod pasteboard_test_lock {
    use std::sync::{Mutex, MutexGuard, PoisonError};

    static PASTEBOARD_TEST_LOCK: Mutex<()> = Mutex::new(());

    pub(crate) fn acquire() -> MutexGuard<'static, ()> {
        // A failed test must not fail every later one through poisoning.
        PASTEBOARD_TEST_LOCK
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn describe(board: &objc2_app_kit::NSPasteboard) -> String {
        format!("pasteboard types: {:?}", board.types())
    }
}

use artwork::{cleanup_stale_cover_dirs, COVER_RUN_DIR};
use audio_metadata::AudioMetadata;

use import::ImportCoordinator;

use session::{
    forward_open_paths, launch_open_paths, ExitApproval, FileMutationCoordinator, FileMutationKind,
    OpenPathState, SessionFileRegistry,
};

use recovery::{recover_startup_transactions, StartupRecoveryState};

use filename_formatter::{
    apply_filename_rename_plan, collect_filename_sources, plan_filename_renames,
    provide_editor_paths, request_editor_paths, FilenameRenamePlanStore,
};

fn is_ignored_discovered_entry(path: &Path, is_directory: bool) -> bool {
    let Some(name) = path.file_name() else {
        return false;
    };
    if name.as_encoded_bytes().first() == Some(&b'.') {
        return true;
    }
    let Some(name) = name.to_str() else {
        return false;
    };
    if is_directory {
        ["__MACOSX", "@eaDir"]
            .iter()
            .any(|ignored| name.eq_ignore_ascii_case(ignored))
    } else {
        ["Thumbs.db", "ehthumbs.db", "desktop.ini"]
            .iter()
            .any(|ignored| name.eq_ignore_ascii_case(ignored))
    }
}

#[cfg(target_os = "macos")]
fn replace_quit_menu(app: &tauri::AppHandle) -> tauri::Result<()> {
    use tauri::menu::MenuItem;

    let Some(menu) = app.menu() else {
        return Ok(());
    };
    let menu_items = menu.items()?;
    let Some(app_menu) = menu_items.first().and_then(|item| item.as_submenu()) else {
        return Ok(());
    };
    let item_count = app_menu.items()?.len();
    if item_count == 0 {
        return Ok(());
    }

    // Tauri's standard macOS Quit item bypasses ExitRequested for Cmd+Q.
    // Replace it with a normal menu item so the frontend can show its save prompt.
    app_menu.remove_at(item_count - 1)?;
    let quit = MenuItem::with_id(app, "request-quit", "Quit Vauta", true, Some("Command+Q"))?;
    app_menu.append(&quit)
}

// Adds the standard macOS "Settings…" item (Cmd+,) after About and its separator.
#[cfg(target_os = "macos")]
fn install_settings_menu(app: &tauri::AppHandle) -> tauri::Result<()> {
    use tauri::menu::{MenuItem, PredefinedMenuItem};

    let Some(menu) = app.menu() else {
        return Ok(());
    };
    let menu_items = menu.items()?;
    let Some(app_menu) = menu_items.first().and_then(|item| item.as_submenu()) else {
        return Ok(());
    };
    let position = app_menu.items()?.len().min(2);
    let settings = MenuItem::with_id(
        app,
        "open-settings",
        "Settings\u{2026}",
        true,
        Some("Command+,"),
    )?;
    app_menu.insert(&settings, position)?;
    app_menu.insert(&PredefinedMenuItem::separator(app)?, position + 1)
}

// The main window owns the Settings panel, so a request from the formatter
// window brings the editor forward first.
#[cfg(target_os = "macos")]
fn request_settings(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    if let Err(error) = app.emit_to("main", "settings-requested", ()) {
        eprintln!("Could not open Settings: {error}");
    }
}

static TEMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);
#[cfg(feature = "e2e")]
static E2E_COMMIT_FAILURE: AtomicU64 = AtomicU64::new(0);

const MAX_IMPORTED_TRACKS: usize = 50_000;
const MAX_STARTUP_RECOVERY_MESSAGE_BYTES: usize = 16 * 1024;

const MAX_CLIPBOARD_TEXT_BYTES: usize = 4 * 1024 * 1024;
pub(crate) const MAX_PARSED_TAG_CACHE_BYTES: usize = 128 * 1024 * 1024;

fn validate_clipboard_text(text: &str) -> Result<(), String> {
    if text.len() > MAX_CLIPBOARD_TEXT_BYTES {
        Err("Clipboard text is larger than 4 MiB.".to_string())
    } else {
        Ok(())
    }
}

fn add_retained_bytes(total: &mut usize, bytes: usize) -> Option<()> {
    *total = total.checked_add(bytes)?;
    Some(())
}

fn vector_allocation_bytes<T>(values: &Vec<T>) -> Option<usize> {
    values.capacity().checked_mul(std::mem::size_of::<T>())
}

fn frame_vector_retained_bytes(frames: &Vec<Frame>) -> Option<usize> {
    let mut bytes = vector_allocation_bytes(frames)?;
    for frame in frames {
        add_retained_bytes(&mut bytes, frame.id().len())?;
        add_retained_bytes(&mut bytes, content_retained_bytes(frame.content())?)?;
    }
    Some(bytes)
}

fn content_retained_bytes(content: &Content) -> Option<usize> {
    let mut bytes = 0;
    match content {
        Content::Text(value) | Content::Link(value) => {
            add_retained_bytes(&mut bytes, value.capacity())?;
        }
        Content::ExtendedText(value) => {
            add_retained_bytes(&mut bytes, value.description.capacity())?;
            add_retained_bytes(&mut bytes, value.value.capacity())?;
        }
        Content::ExtendedLink(value) => {
            add_retained_bytes(&mut bytes, value.description.capacity())?;
            add_retained_bytes(&mut bytes, value.link.capacity())?;
        }
        Content::Comment(value) => {
            add_retained_bytes(&mut bytes, value.lang.capacity())?;
            add_retained_bytes(&mut bytes, value.description.capacity())?;
            add_retained_bytes(&mut bytes, value.text.capacity())?;
        }
        Content::Popularimeter(value) => {
            add_retained_bytes(&mut bytes, value.user.capacity())?;
        }
        Content::Lyrics(value) => {
            add_retained_bytes(&mut bytes, value.lang.capacity())?;
            add_retained_bytes(&mut bytes, value.description.capacity())?;
            add_retained_bytes(&mut bytes, value.text.capacity())?;
        }
        Content::SynchronisedLyrics(value) => {
            add_retained_bytes(&mut bytes, value.lang.capacity())?;
            add_retained_bytes(&mut bytes, value.description.capacity())?;
            add_retained_bytes(&mut bytes, vector_allocation_bytes(&value.content)?)?;
            for (_, text) in &value.content {
                add_retained_bytes(&mut bytes, text.capacity())?;
            }
        }
        Content::Picture(value) => {
            add_retained_bytes(&mut bytes, value.mime_type.capacity())?;
            add_retained_bytes(&mut bytes, value.description.capacity())?;
            add_retained_bytes(&mut bytes, value.data.capacity())?;
        }
        Content::EncapsulatedObject(value) => {
            add_retained_bytes(&mut bytes, value.mime_type.capacity())?;
            add_retained_bytes(&mut bytes, value.filename.capacity())?;
            add_retained_bytes(&mut bytes, value.description.capacity())?;
            add_retained_bytes(&mut bytes, value.data.capacity())?;
        }
        Content::Chapter(value) => {
            add_retained_bytes(&mut bytes, value.element_id.capacity())?;
            add_retained_bytes(&mut bytes, frame_vector_retained_bytes(&value.frames)?)?;
        }
        Content::MpegLocationLookupTable(value) => {
            add_retained_bytes(&mut bytes, vector_allocation_bytes(&value.references)?)?;
        }
        Content::Private(value) => {
            add_retained_bytes(&mut bytes, value.owner_identifier.capacity())?;
            add_retained_bytes(&mut bytes, value.private_data.capacity())?;
        }
        Content::TableOfContents(value) => {
            add_retained_bytes(&mut bytes, value.element_id.capacity())?;
            add_retained_bytes(&mut bytes, vector_allocation_bytes(&value.elements)?)?;
            for element in &value.elements {
                add_retained_bytes(&mut bytes, element.capacity())?;
            }
            add_retained_bytes(&mut bytes, frame_vector_retained_bytes(&value.frames)?)?;
        }
        Content::UniqueFileIdentifier(value) => {
            add_retained_bytes(&mut bytes, value.owner_identifier.capacity())?;
            add_retained_bytes(&mut bytes, value.identifier.capacity())?;
        }
        Content::InvolvedPeopleList(value) => {
            add_retained_bytes(&mut bytes, vector_allocation_bytes(&value.items)?)?;
            for item in &value.items {
                add_retained_bytes(&mut bytes, item.involvement.capacity())?;
                add_retained_bytes(&mut bytes, item.involvee.capacity())?;
            }
        }
        Content::Unknown(value) => {
            add_retained_bytes(&mut bytes, value.data.capacity())?;
        }
        _ => return None,
    }
    Some(bytes)
}

fn retained_tag_bytes(tag: &Tag) -> Option<usize> {
    let mut bytes = std::mem::size_of::<Tag>();
    add_retained_bytes(&mut bytes, frame_vector_retained_bytes(tag.frames_vec())?)?;
    Some(bytes)
}

fn retained_audio_metadata_bytes(metadata: &AudioMetadata) -> Option<usize> {
    match metadata {
        AudioMetadata::Mp3(Some(tag)) => retained_tag_bytes(tag),
        AudioMetadata::Mp3(None) => Some(std::mem::size_of::<AudioMetadata>()),
        AudioMetadata::M4a(_) | AudioMetadata::Flac(_) => metadata.retained_payload_bytes(),
    }
}

#[tauri::command]
async fn write_text_to_clipboard(text: String, app: tauri::AppHandle) -> Result<(), String> {
    validate_clipboard_text(&text)?;
    tauri::async_runtime::spawn_blocking(move || {
        app.clipboard()
            .write_text(text)
            .map_err(|error| format!("Could not write text to the clipboard: {error}"))
    })
    .await
    .map_err(|error| format!("The text clipboard operation failed: {error}"))?
}

/// The system clipboard's change count, or `None` where Vauta cannot read one.
/// The frontend uses it to tell whether the clipboard still holds what Vauta
/// last wrote.
#[tauri::command]
async fn clipboard_change_count() -> Result<Option<i64>, String> {
    tauri::async_runtime::spawn_blocking(current_clipboard_change_count)
        .await
        .map_err(|error| format!("The clipboard operation failed: {error}"))
}

#[cfg(target_os = "macos")]
fn current_clipboard_change_count() -> Option<i64> {
    Some(clipboard_artwork_macos::change_count())
}

#[cfg(not(target_os = "macos"))]
fn current_clipboard_change_count() -> Option<i64> {
    None
}

#[tauri::command]
async fn read_text_from_clipboard(app: tauri::AppHandle) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let text = app
            .clipboard()
            .read_text()
            .map_err(|error| format!("Could not read text from the clipboard: {error}"))?;
        validate_clipboard_text(&text)?;
        Ok(text)
    })
    .await
    .map_err(|error| format!("The text clipboard operation failed: {error}"))?
}

fn is_revealable_window_label(label: &str) -> bool {
    matches!(label, "main" | "filename-formatter")
}

#[tauri::command]
fn reveal_window(window: tauri::WebviewWindow) -> Result<(), String> {
    if !is_revealable_window_label(window.label()) {
        return Err("This window cannot be revealed by the frontend.".to_string());
    }
    window
        .show()
        .map_err(|error| format!("Could not show the window: {error}"))?;
    // Tao's macOS show path already uses makeKeyAndOrderFront. Calling
    // set_focus immediately afterward repeats that native transition and can
    // visibly adjust the window after it appears.
    #[cfg(not(target_os = "macos"))]
    window
        .set_focus()
        .map_err(|error| format!("Could not focus the window: {error}"))?;
    Ok(())
}

#[cfg(target_os = "macos")]
fn native_document_edited(
    window: &tauri::WebviewWindow,
    edited: Option<bool>,
) -> Result<bool, String> {
    dispatch2::run_on_main(|_| {
        let pointer = window.ns_window().map_err(|error| error.to_string())?;
        // SAFETY: Tauri supplies this window's NSWindow. The WebviewWindow
        // remains alive throughout this call, and AppKit runs on the main thread.
        let native = unsafe { pointer.cast::<objc2_app_kit::NSWindow>().as_ref() }
            .ok_or("The native editor window is unavailable")?;
        if let Some(edited) = edited {
            native.setDocumentEdited(edited);
        }
        Ok(native.isDocumentEdited())
    })
}

#[tauri::command]
fn set_document_edited(window: tauri::WebviewWindow, edited: bool) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Only the editor window can show unsaved changes.".to_string());
    }
    #[cfg(target_os = "macos")]
    {
        native_document_edited(&window, Some(edited))?;
        // Changing the edited marker makes AppKit reset the traffic lights. The
        // marker itself was applied, so an alignment failure is only logged.
        let aligned = zoom::current_percent(window.app_handle())
            .and_then(|percent| window_chrome_macos::update(&window, percent));
        if let Err(error) = aligned {
            eprintln!("Could not align native window controls: {error}");
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = edited;
    Ok(())
}

#[cfg(all(feature = "e2e", target_os = "macos"))]
#[tauri::command]
fn get_e2e_document_edited(window: tauri::WebviewWindow) -> Result<bool, String> {
    if window.label() != "main" {
        return Err("Only the editor window can show unsaved changes.".to_string());
    }
    native_document_edited(&window, None)
}

fn schedule_window_reveal_watchdog(window: tauri::WebviewWindow) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(2));
        if window.is_visible().is_ok_and(|visible| !visible) {
            let _ = window.show();
        }
    });
}

#[cfg(feature = "e2e")]
#[tauri::command]
fn force_activate_window(window: tauri::WebviewWindow) -> Result<(), String> {
    window
        .show()
        .map_err(|error| format!("Could not show the window: {error}"))?;
    window
        .unminimize()
        .map_err(|error| format!("Could not restore the window: {error}"))?;
    // macOS may deny the launch-time activation of a programmatically spawned
    // binary, which leaves :focus-within styling dormant in the test suite.
    // set_focus performs makeKeyAndOrderFront plus activateIgnoringOtherApps,
    // the same activation path tao uses at launch.
    window
        .set_focus()
        .map_err(|error| format!("Could not focus the window: {error}"))?;
    // Synthetic WebDriver clicks do not make WKWebView the native keyboard
    // responder. Window activation alone cannot establish text-input focus.
    window
        .as_ref()
        .set_focus()
        .map_err(|error| error.to_string())?;
    Ok(())
}

/// The toolbar journey measures viewport widths below the window's minimum.
/// GTK applies the minimum to WebDriver resizes too, so the journey lifts it
/// on Linux and restores it afterward.
#[cfg(feature = "e2e")]
#[tauri::command]
fn set_e2e_minimum_size(window: tauri::WebviewWindow, enforced: bool) -> Result<(), String> {
    let size = enforced.then(|| {
        tauri::Size::Logical(tauri::LogicalSize::new(
            window_geometry::MIN_WIDTH,
            window_geometry::MIN_HEIGHT,
        ))
    });
    window
        .set_min_size(size)
        .map_err(|error| format!("Could not change the minimum window size: {error}"))
}

#[cfg(feature = "e2e")]
#[tauri::command]
fn set_e2e_commit_failure() {
    E2E_COMMIT_FAILURE.store(1, Ordering::Release);
}

#[cfg(all(feature = "e2e", target_os = "macos"))]
#[tauri::command]
async fn set_e2e_file_clipboard(paths: Vec<String>, app: tauri::AppHandle) -> Result<(), String> {
    if paths.is_empty() || paths.len() > 2 {
        return Err("The clipboard fixture needs one or two files".to_string());
    }
    validate_request_strings(paths.iter().map(String::as_str))?;
    tauri::async_runtime::spawn_blocking(move || {
        // A competing TIFF icon must never win over Finder's actual file URL.
        app.clipboard()
            .write_image(&tauri::image::Image::new_owned(vec![0, 255, 0, 255], 1, 1))
            .map_err(|error| error.to_string())?;
        clipboard_artwork_macos::set_file_clipboard(&paths)
    })
    .await
    .map_err(|error| error.to_string())?
}

const MAX_NATIVE_REQUEST_BYTES: usize = 64 * 1024 * 1024;
const MAX_TRACK_FIELD_CODE_UNITS: usize = 65_536;
// Comment and Lyrics often hold a whole lyric sheet, cue sheet, or rip log.
const MAX_MULTILINE_FIELD_CODE_UNITS: usize = 262_144;

fn grouped_thousands(number: usize) -> String {
    let digits = number.to_string();
    let mut grouped = String::with_capacity(digits.len() + digits.len() / 3);
    for (index, digit) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index).is_multiple_of(3) {
            grouped.push(',');
        }
        grouped.push(digit);
    }
    grouped
}

/// Checks each field against its limit and names the first field that exceeds
/// it, so the user can tell which of a file's fields to shorten.
fn validate_track_text<'a>(
    values: impl IntoIterator<Item = (tag_fields::TagField, &'a str)>,
) -> Result<(), String> {
    for (field, value) in values {
        let limit = field.max_code_units();
        if value.encode_utf16().take(limit + 1).count() > limit {
            return Err(format!(
                "{} is too long.\nLimit: {} UTF-16 code units.",
                field.label(),
                grouped_thousands(limit)
            ));
        }
    }
    Ok(())
}

fn validate_request_strings<'a>(values: impl IntoIterator<Item = &'a str>) -> Result<(), String> {
    let mut bytes = 0usize;
    for value in values {
        bytes = bytes.saturating_add(value.len());
        if bytes > MAX_NATIVE_REQUEST_BYTES {
            return Err(
                "The selected paths and text exceed the 64 MiB limit for one operation."
                    .to_string(),
            );
        }
    }
    Ok(())
}

// Keep unwinding inside the serialization lock so cleanup/recovery runs before
// another mutation can be admitted, and the unit mutex is never poisoned.
fn contain_mutation_panic<T>(operation: impl FnOnce() -> T) -> Result<T, String> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(operation)).map_err(|_| {
        "A file operation stopped unexpectedly. Vauta checked whether recovery is needed."
            .to_string()
    })
}

fn bounded_recovery_message(message: String) -> String {
    if message.len() <= MAX_STARTUP_RECOVERY_MESSAGE_BYTES {
        return message;
    }
    let mut end = MAX_STARTUP_RECOVERY_MESSAGE_BYTES.saturating_sub("…".len());
    while !message.is_char_boundary(end) {
        end = end.saturating_sub(1);
    }
    format!("{}…", &message[..end])
}

fn transaction_data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    #[cfg(feature = "e2e")]
    if let Some(path) = std::env::var_os("VAUTA_E2E_APP_DATA_DIR") {
        return Ok(PathBuf::from(path));
    }
    app.path()
        .app_data_dir()
        .map_err(|error| format!("Could not locate Vauta's data folder: {error}"))
}

/// Starts a native file dialog for `window`.
///
/// Commands that show a dialog are async so the picker never holds the main
/// thread. On Linux, rfd waits for the desktop portal, and a dialog opened from
/// a synchronous command, which Tauri runs on the main thread, froze the window
/// until the picker closed. Linux also attaches the dialog to its window, so the
/// portal centers it over Vauta and keeps it above. On macOS no parent is set,
/// and rfd opens the dialog as a sheet on the main window.
pub(crate) fn file_dialog(window: &tauri::WebviewWindow) -> rfd::AsyncFileDialog {
    let dialog = rfd::AsyncFileDialog::new();
    #[cfg(target_os = "linux")]
    let dialog = dialog.set_parent(window);
    #[cfg(not(target_os = "linux"))]
    let _ = window;
    dialog
}

/// Disposable webview storage for the formatter window in Linux end-to-end
/// builds.
///
/// Tauri registers the app's custom protocol once per web context key, but Wry
/// gives every incognito WebKitGTK webview a fresh ephemeral context. Once the
/// incognito main window has used the default key, an incognito formatter would
/// open without the protocol and show "The URL can't be shown". Its own data
/// directory gives it a separate key. The process ID keeps that directory
/// unique per launch, so a relaunch starts with empty storage. Other platforms
/// keep an incognito formatter.
#[cfg(feature = "e2e")]
fn e2e_formatter_data_directory() -> Option<PathBuf> {
    if !cfg!(target_os = "linux") {
        return None;
    }
    std::env::var_os("VAUTA_E2E_APP_DATA_DIR")
        .map(|path| PathBuf::from(path).join(format!("formatter-webview-{}", std::process::id())))
}

#[tauri::command]
async fn open_filename_formatter(
    app: tauri::AppHandle,
    recovery: tauri::State<'_, StartupRecoveryState>,
) -> Result<(), String> {
    recovery.ensure_ready()?;
    if let Some(window) = app.get_webview_window("filename-formatter") {
        window
            .show()
            .map_err(|error| format!("Could not show the window: {error}"))?;
        window
            .unminimize()
            .map_err(|error| format!("Could not restore the window: {error}"))?;
        window
            .set_focus()
            .map_err(|error| format!("Could not focus the window: {error}"))?;
        return Ok(());
    }

    let window = tauri::WebviewWindowBuilder::new(
        &app,
        "filename-formatter",
        tauri::WebviewUrl::App("formatter.html".into()),
    )
    .title("Automatic Filename Formatter")
    .inner_size(940.0, 680.0)
    .min_inner_size(800.0, 600.0)
    .center()
    .zoom_hotkeys_enabled(false)
    .visible(false);
    #[cfg(feature = "e2e")]
    let window = match e2e_formatter_data_directory() {
        Some(directory) => window.data_directory(directory),
        None => window.incognito(true),
    };
    let window = window
        .build()
        .map_err(|error| format!("Could not open Automatic Filename Formatter: {error}"))?;
    if let Err(error) = zoom::apply_to_window(&window).await {
        let _ = window.destroy();
        return Err(error);
    }
    schedule_window_reveal_watchdog(window);
    Ok(())
}

#[tauri::command]
fn close_filename_formatter(
    app: tauri::AppHandle,
    mutations: tauri::State<'_, FileMutationCoordinator>,
    store: tauri::State<'_, FilenameRenamePlanStore>,
) -> Result<(), String> {
    if mutations.is_active(FileMutationKind::FilenameRename)? {
        return Err("Wait for renaming to finish before closing this window.".to_string());
    }
    if let Some(window) = app.get_webview_window("filename-formatter") {
        window
            .destroy()
            .map_err(|error| format!("Could not close Automatic Filename Formatter: {error}"))?;
    }
    store.invalidate()?;
    Ok(())
}

pub fn run() {
    let context = tauri::generate_context!();
    #[cfg(feature = "e2e")]
    let context = {
        let mut context = context;
        // Recovery-directory isolation does not isolate WebKit localStorage.
        // Test windows use disposable browser storage, leaving real preferences
        // untouched and giving every journey a fresh preference state.
        for window in &mut context.config_mut().app.windows {
            window.incognito = true;
        }
        context
    };
    #[cfg(target_os = "macos")]
    let context = {
        let mut context = context;
        // Let WebKit deliver DOM drops with its own client coordinates and target.
        // Wry's native handler otherwise suppresses those browser events.
        if let Some(window) = context
            .config_mut()
            .app
            .windows
            .iter_mut()
            .find(|window| window.label == "main")
        {
            window.drag_drop_enabled = false;
            window.title_bar_style = tauri::TitleBarStyle::Overlay;
            window.hidden_title = true;
        }
        context
    };
    let builder = tauri::Builder::default();
    #[cfg(not(feature = "e2e"))]
    let builder = builder
        // This must be the first plugin. A rejected launch exits during plugin
        // setup, before normal app setup is allowed to clean temporary covers.
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            let launch = launch_open_paths(&args, Path::new(&cwd));
            forward_open_paths(app, launch.paths, launch.rejected);
            #[cfg(target_os = "macos")]
            let _ = app.show();
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }));
    #[cfg(feature = "e2e")]
    let builder = builder.plugin(tauri_plugin_wdio_webdriver::init());
    let result = builder
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(zoom::ZoomState::default())
        .manage(window_geometry::WindowGeometryState::default())
        .manage(OpenPathState::default())
        .manage(ImportCoordinator::default())
        .manage(SessionFileRegistry::default())
        .manage(ExitApproval::default())
        .manage(FileMutationCoordinator::default())
        .manage(StartupRecoveryState::default())
        .manage(FilenameRenamePlanStore::default())
        .on_menu_event(|app, event| {
            zoom::handle_menu(app, event.id().as_ref());
            #[cfg(target_os = "macos")]
            match event.id().as_ref() {
                "request-quit" => {
                    let _ = app.emit("exit-requested", ());
                }
                "open-settings" => request_settings(app),
                _ => {}
            }
        })
        .setup(|app| {
            cleanup_stale_cover_dirs();
            let app_data_dir = transaction_data_dir(app.handle()).map_err(std::io::Error::other)?;
            // Recovery comes first so no cosmetic setup failure can hide it.
            let recovery_status = recover_startup_transactions(&app_data_dir);
            app.state::<StartupRecoveryState>()
                .initialize(app_data_dir.clone(), recovery_status)
                .map_err(std::io::Error::other)?;
            if let Err(error) = zoom::initialize(app.handle(), &app_data_dir) {
                eprintln!("Could not restore saved zoom: {error}");
            }
            // Before the frontend reveals the window, so it appears in place.
            window_geometry::initialize(app.handle(), &app_data_dir);
            if let Err(error) = zoom::install_menu(app.handle()) {
                // Zoom menu failures must not withhold file opening or recovery.
                // get_zoom reports nativeShortcuts=false so macOS can use DOM keys.
                eprintln!("Could not install zoom menu: {error}");
            }
            let args = std::env::args_os().collect::<Vec<_>>();
            let cwd = std::env::current_dir().unwrap_or_default();
            let launch = launch_open_paths(&args, &cwd);
            forward_open_paths(app.handle(), launch.paths, launch.rejected);
            if let Some(window) = app.get_webview_window("main") {
                #[cfg(target_os = "macos")]
                {
                    // Without the native reader, drops onto the window fail;
                    // everything else keeps working.
                    if let Err(error) = file_drop_macos::install(&window) {
                        eprintln!("Could not install native file-drop support: {error}");
                    }
                    let aligned = zoom::current_percent(app.handle())
                        .and_then(|percent| window_chrome_macos::update(&window, percent));
                    if let Err(error) = aligned {
                        eprintln!("Could not align native window controls: {error}");
                    }
                    let editor = window.clone();
                    window.on_window_event(move |event| {
                        if matches!(
                            event,
                            tauri::WindowEvent::Resized(_)
                                | tauri::WindowEvent::ScaleFactorChanged { .. }
                        ) {
                            let result = zoom::current_percent(editor.app_handle())
                                .and_then(|percent| window_chrome_macos::update(&editor, percent));
                            if let Err(error) = result {
                                eprintln!("Could not align native window controls: {error}");
                            }
                        }
                    });
                }
                schedule_window_reveal_watchdog(window);
            }
            #[cfg(target_os = "macos")]
            {
                // Unlike the cosmetic steps above, this stays fatal. Without the
                // replacement, Cmd+Q would skip the unsaved-changes prompt.
                replace_quit_menu(app.handle())?;
                // The toolbar button still opens Settings without the menu item.
                if let Err(error) = install_settings_menu(app.handle()) {
                    eprintln!("Could not install Settings menu: {error}");
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            import::load_tracks_incrementally,
            artwork::load_track_cover,
            artwork::load_track_cover_preview,
            import::select_directories,
            import::select_audio_files,
            import::select_music_paths,
            artwork::select_cover_art,
            artwork::extract_cover_art,
            artwork::copy_cover_art_to_clipboard,
            write_text_to_clipboard,
            read_text_from_clipboard,
            clipboard_change_count,
            artwork::paste_cover_art_from_clipboard,
            session::take_pending_open_paths,
            recovery::startup_recovery_status,
            recovery::retry_startup_recovery,
            recovery::show_startup_recovery_files,
            reveal_window,
            zoom::get_zoom,
            zoom::set_zoom,
            zoom::step_zoom,
            #[cfg(feature = "e2e")]
            zoom::set_e2e_zoom_window_size,
            #[cfg(all(feature = "e2e", target_os = "macos"))]
            zoom::dispatch_e2e_menu_key,
            #[cfg(all(feature = "e2e", target_os = "macos"))]
            zoom::get_e2e_zoom_menu,
            #[cfg(feature = "e2e")]
            window_geometry::get_e2e_window_geometry,
            #[cfg(feature = "e2e")]
            window_geometry::set_e2e_window_geometry,
            set_document_edited,
            artwork::save_temp_image_from_path,
            #[cfg(target_os = "macos")]
            file_drop_macos::read_macos_drop_paths,
            artwork::remove_temp_cover_images,
            save_transaction::save_tracks,
            open_filename_formatter,
            close_filename_formatter,
            collect_filename_sources,
            plan_filename_renames,
            apply_filename_rename_plan,
            request_editor_paths,
            provide_editor_paths,
            session::quit_application,
            #[cfg(feature = "e2e")]
            force_activate_window,
            #[cfg(all(feature = "e2e", target_os = "macos"))]
            get_e2e_document_edited,
            #[cfg(all(feature = "e2e", target_os = "macos"))]
            window_chrome_macos::get_e2e_window_controls,
            #[cfg(all(feature = "e2e", target_os = "macos"))]
            window_chrome_macos::set_e2e_fullscreen,
            #[cfg(feature = "e2e")]
            save_transaction::set_e2e_save_delay,
            #[cfg(feature = "e2e")]
            set_e2e_commit_failure,
            #[cfg(feature = "e2e")]
            set_e2e_minimum_size,
            #[cfg(feature = "e2e")]
            artwork::set_e2e_cover_export_path,
            #[cfg(all(feature = "e2e", target_os = "macos"))]
            set_e2e_file_clipboard,
            #[cfg(all(feature = "e2e", target_os = "macos"))]
            file_drop_macos::set_e2e_artwork_zoom,
            #[cfg(all(feature = "e2e", target_os = "macos"))]
            file_drop_macos::set_e2e_artwork_drag_hint,
            #[cfg(all(feature = "e2e", target_os = "macos"))]
            file_drop_macos::set_e2e_drop_paths
        ])
        .build(context)
        .map(|app| {
            app.run(|app, event| match event {
                tauri::RunEvent::ExitRequested { api, .. } => {
                    let exit_approval = app.state::<ExitApproval>();
                    if exit_approval.approved.swap(false, Ordering::AcqRel) {
                        return;
                    }
                    // Cmd+Q can bypass the webview's close-request event. Intercept all
                    // unapproved exits and let the frontend show its normal save prompt.
                    api.prevent_exit();
                    let _ = app.emit("exit-requested", ());
                }
                tauri::RunEvent::Exit => window_geometry::flush(app),
                #[cfg(target_os = "macos")]
                tauri::RunEvent::Opened { urls } => {
                    let paths: Vec<String> = urls
                        .into_iter()
                        .filter_map(|url| url.to_file_path().ok())
                        .filter_map(|path| path.to_str().map(str::to_owned))
                        .collect();
                    forward_open_paths(app, paths, 0);
                }
                _ => {}
            })
        });
    if let Some(path) = COVER_RUN_DIR.get() {
        let _ = fs::remove_dir_all(path);
    }
    result.expect("error while running Vauta");
}

#[cfg(test)]
mod tests {
    use super::import::reserve_import_candidate;
    use super::{
        bounded_recovery_message, is_ignored_discovered_entry, retained_tag_bytes,
        validate_clipboard_text, ImportCoordinator, SessionFileRegistry, MAX_CLIPBOARD_TEXT_BYTES,
        MAX_IMPORTED_TRACKS, MAX_STARTUP_RECOVERY_MESSAGE_BYTES,
    };
    use crate::test_support::TestDirectory;
    use id3::{
        frame::{Chapter, Content, ExtendedText, Lyrics, Picture, PictureType, Private, Unknown},
        Frame, Tag, TagLike, Version,
    };
    use std::{fs, path::Path};

    #[test]
    fn only_the_editor_and_formatter_windows_can_be_revealed() {
        assert!(super::is_revealable_window_label("main"));
        assert!(super::is_revealable_window_label("filename-formatter"));
        assert!(!super::is_revealable_window_label("other"));
        assert!(!super::is_revealable_window_label("Main"));
        assert!(!super::is_revealable_window_label(""));
    }

    #[test]
    fn parsed_tag_cache_byte_limit_matches_the_documented_runtime_limit() {
        // docs/ARCHITECTURE.md lists this value under "Runtime limits".
        assert_eq!(crate::MAX_PARSED_TAG_CACHE_BYTES, 128 * 1024 * 1024);
    }

    /// `setup` needs a running Tauri app, which unit tests cannot create, so
    /// this pins the startup ordering and fatality choices in the source.
    #[test]
    fn startup_runs_recovery_before_cosmetic_setup_and_keeps_only_the_quit_menu_fatal() {
        let source = include_str!("lib.rs");
        let setup = &source[source.find(".setup(|app| {").unwrap()..];
        let setup = &setup[..setup.find(".invoke_handler(").unwrap()];
        let position = |needle: &str| {
            setup
                .find(needle)
                .unwrap_or_else(|| panic!("setup is missing {needle}"))
        };

        let recovery = position("recover_startup_transactions(");
        assert!(recovery < position("zoom::initialize("));
        assert!(recovery < position("zoom::install_menu("));
        assert!(recovery < position("window_chrome_macos::update("));
        assert!(recovery < position("file_drop_macos::install("));
        assert!(setup.contains("if let Err(error) = zoom::initialize("));
        assert!(setup.contains("if let Err(error) = file_drop_macos::install("));
        assert!(!setup.contains("file_drop_macos::install(&window)?;"));
        assert!(!setup.contains("zoom::current_percent(app.handle())?"));
        assert!(setup.contains("let aligned = zoom::current_percent("));
        assert!(setup.contains("replace_quit_menu(app.handle())?;"));
        assert!(setup.contains("if let Err(error) = install_settings_menu("));
    }

    #[test]
    fn import_reservations_share_canonical_identity_across_path_aliases() {
        let root = TestDirectory::new();
        let music = root.0.join("music");
        fs::create_dir_all(&music).unwrap();
        let track = music.join("track.mp3");
        fs::write(&track, b"audio").unwrap();
        let alias = music.join("..").join("music").join("track.mp3");
        let coordinator = ImportCoordinator::default();
        let registry = SessionFileRegistry::default();

        // Import workers report the returned path as the track's canonical path
        // instead of resolving it again.
        let canonical = track.canonicalize().unwrap();
        assert_eq!(
            reserve_import_candidate(&registry, &coordinator, &track).unwrap(),
            Some(canonical.clone())
        );
        assert_eq!(
            reserve_import_candidate(&registry, &coordinator, &alias).unwrap(),
            Some(canonical)
        );

        assert_eq!(coordinator.inner.lock().unwrap().counted_paths.len(), 1);
        assert_eq!(registry.paths.lock().unwrap().len(), 1);
        assert!(registry.authorize(&alias).is_ok());
    }

    #[test]
    fn discovered_entry_filter_is_typed_exact_and_case_insensitive() {
        for path in [".DS_Store", "._Track.mp3", ".metadata"] {
            assert!(is_ignored_discovered_entry(Path::new(path), false));
            assert!(is_ignored_discovered_entry(Path::new(path), true));
        }
        for path in ["Thumbs.db", "THUMBS.DB", "ehthumbs.db", "Desktop.INI"] {
            assert!(is_ignored_discovered_entry(Path::new(path), false));
            assert!(!is_ignored_discovered_entry(Path::new(path), true));
        }
        for path in ["__MACOSX", "__macosx", "@eaDir", "@EADIR"] {
            assert!(is_ignored_discovered_entry(Path::new(path), true));
            assert!(!is_ignored_discovered_entry(Path::new(path), false));
        }
        for path in [
            "Track.mp3",
            "Thumbs.db.bak",
            "desktop.ini.txt",
            "__MACOSX backup",
            "Folder.jpg",
        ] {
            assert!(!is_ignored_discovered_entry(Path::new(path), false));
            assert!(!is_ignored_discovered_entry(Path::new(path), true));
        }
    }

    #[test]
    fn parsed_tag_weight_counts_every_owned_frame_payload() {
        const PAYLOAD_SIZE: usize = 1_048_576;
        let mut tag = Tag::new();
        tag.add_frame(ExtendedText {
            description: "description".to_string(),
            value: "x".repeat(PAYLOAD_SIZE),
        });
        tag.add_frame(Lyrics {
            lang: "eng".to_string(),
            description: "lyrics".to_string(),
            text: "y".repeat(PAYLOAD_SIZE),
        });
        tag.add_frame(Private {
            owner_identifier: "vauta.test".to_string(),
            private_data: vec![1; PAYLOAD_SIZE],
        });
        tag.add_frame(Picture {
            mime_type: "image/jpeg".to_string(),
            picture_type: PictureType::CoverFront,
            description: String::new(),
            data: vec![2; PAYLOAD_SIZE],
        });
        tag.add_frame(Frame::with_content(
            "XVAU",
            Content::Unknown(Unknown {
                data: vec![3; PAYLOAD_SIZE],
                version: Version::Id3v24,
            }),
        ));
        tag.add_frame(Chapter {
            element_id: "chapter".to_string(),
            start_time: 0,
            end_time: 1,
            start_offset: u32::MAX,
            end_offset: u32::MAX,
            frames: vec![Frame::with_content(
                "TIT2",
                Content::Text("z".repeat(PAYLOAD_SIZE)),
            )],
        });

        let retained = retained_tag_bytes(&tag).expect("known frame types should be measurable");

        assert!(
            retained >= PAYLOAD_SIZE * 6,
            "retained byte weight was {retained}"
        );
    }

    #[test]
    fn clipboard_text_is_explicitly_bounded() {
        assert!(validate_clipboard_text("Title\tArtist").is_ok());
        assert_eq!(
            validate_clipboard_text(&"x".repeat(MAX_CLIPBOARD_TEXT_BYTES + 1)).unwrap_err(),
            "Clipboard text is larger than 4 MiB."
        );
    }

    #[test]
    fn startup_recovery_messages_are_utf8_safe_and_bounded() {
        let message = "é".repeat(MAX_STARTUP_RECOVERY_MESSAGE_BYTES);

        let bounded = bounded_recovery_message(message);

        assert!(bounded.len() <= MAX_STARTUP_RECOVERY_MESSAGE_BYTES);
        assert!(bounded.ends_with('…'));
        assert!(std::str::from_utf8(bounded.as_bytes()).is_ok());
    }

    #[test]
    fn import_reservation_failure_revokes_session_authority() {
        let root = TestDirectory::new();
        let path = root.0.join("track.mp3");
        fs::write(&path, b"audio").unwrap();
        let registry = SessionFileRegistry::default();
        let coordinator = ImportCoordinator::default();
        let poisoned = coordinator.inner.clone();

        let _ = std::panic::catch_unwind(move || {
            let _guard = poisoned.lock().unwrap();
            panic!("poison import coordinator");
        });

        assert!(reserve_import_candidate(&registry, &coordinator, &path).is_err());
        assert!(registry.authorize(&path).is_err());
    }

    #[test]
    fn rejected_import_keeps_authority_for_an_already_open_track() {
        let root = TestDirectory::new();
        let open = root.0.join("open.mp3");
        let fresh = root.0.join("fresh.mp3");
        fs::write(&open, b"audio").unwrap();
        fs::write(&fresh, b"audio").unwrap();
        let registry = SessionFileRegistry::default();
        registry.register(&open).unwrap();
        let coordinator = ImportCoordinator::default();
        // A full queue rejects every path it has not already counted.
        coordinator.inner.lock().unwrap().counted_paths = (0..MAX_IMPORTED_TRACKS)
            .map(|i| format!("other-{i}"))
            .collect();

        assert_eq!(
            reserve_import_candidate(&registry, &coordinator, &open).unwrap(),
            None
        );
        assert_eq!(
            reserve_import_candidate(&registry, &coordinator, &fresh).unwrap(),
            None
        );

        assert!(
            registry.authorize(&open).is_ok(),
            "existing authority is kept"
        );
        assert!(
            registry.authorize(&fresh).is_err(),
            "new authority is revoked"
        );
    }

    #[test]
    fn native_text_has_an_explicit_byte_limit() {
        let value = "x".repeat(super::MAX_NATIVE_REQUEST_BYTES);
        assert!(super::validate_request_strings([value.as_str()]).is_ok());
        assert!(super::validate_request_strings([value.as_str(), "x"]).is_err());
    }
}
