//! Application-wide, bounded page zoom. Native menu and IPC changes run on the
//! main thread so WebView dispatch and preference ordering cannot deadlock.
use serde::Serialize;
use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
};
use tauri::{Emitter, Manager};

const MIN: u16 = 80;
const MAX: u16 = 150;
const DEFAULT: u16 = 100;
const FILE_NAME: &str = "zoom-preference.json";
const MAX_PREFERENCE_BYTES: u64 = 1024;
static NEXT_TEMPORARY: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ZoomSnapshot {
    pub percent: u16,
    pub revision: u64,
    pub warning: Option<String>,
    pub native_shortcuts: bool,
}

struct ZoomInner {
    snapshot: ZoomSnapshot,
    path: Option<PathBuf>,
}

pub(crate) struct ZoomState(Mutex<ZoomInner>);
impl Default for ZoomState {
    fn default() -> Self {
        Self(Mutex::new(ZoomInner {
            snapshot: ZoomSnapshot {
                percent: DEFAULT,
                revision: 0,
                warning: None,
                native_shortcuts: false,
            },
            path: None,
        }))
    }
}

fn validate(percent: u16) -> Result<u16, String> {
    if (MIN..=MAX).contains(&percent) && percent.is_multiple_of(10) {
        Ok(percent)
    } else {
        Err("Choose a zoom level from 80% to 150% in steps of 10%.".into())
    }
}

fn read_preference(path: &Path) -> u16 {
    let read = || -> Result<u16, Box<dyn std::error::Error>> {
        let mut bytes = Vec::new();
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NONBLOCK);
        }
        let file = options.open(path)?;
        if !file.metadata()?.is_file() {
            return Ok(DEFAULT);
        }
        file.take(MAX_PREFERENCE_BYTES + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() as u64 > MAX_PREFERENCE_BYTES {
            return Ok(DEFAULT);
        }
        Ok(validate(serde_json::from_slice(&bytes)?).unwrap_or(DEFAULT))
    };
    read().unwrap_or(DEFAULT)
}

fn write_preference(path: &Path, percent: u16) -> Result<(), String> {
    let directory = path
        .parent()
        .ok_or("The zoom settings file has no parent folder.")?;
    let temporary = directory.join(format!(
        ".zoom-preference-{}-{}.tmp",
        std::process::id(),
        NEXT_TEMPORARY.fetch_add(1, Ordering::Relaxed)
    ));
    fs::create_dir_all(directory).map_err(|error| error.to_string())?;
    // Create exclusively so a stale file or symlink can never be truncated.
    let mut file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&temporary)
        .map_err(|error| error.to_string())?;
    let write = || -> std::io::Result<()> {
        file.write_all(percent.to_string().as_bytes())?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temporary, path)
    };
    let result = write().map_err(|error| error.to_string());
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

pub(crate) fn initialize(app: &tauri::AppHandle, directory: &Path) -> Result<(), String> {
    let path = directory.join(FILE_NAME);
    let percent = read_preference(&path);
    {
        let zoom = app.state::<ZoomState>();
        let mut state = zoom.0.lock().map_err(|error| error.to_string())?;
        state.snapshot.percent = percent;
        state.path = Some(path);
    }
    if let Some(window) = app.get_webview_window("main") {
        window
            .set_zoom(f64::from(percent) / 100.0)
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn validate_window(label: &str) -> Result<(), String> {
    if matches!(label, "main" | "filename-formatter") {
        Ok(())
    } else {
        Err("This window cannot change Vauta's zoom.".into())
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn current_percent(app: &tauri::AppHandle) -> Result<u16, String> {
    Ok(app
        .state::<ZoomState>()
        .0
        .lock()
        .map_err(|error| error.to_string())?
        .snapshot
        .percent)
}

fn apply_zoom(window: &tauri::WebviewWindow, percent: u16) -> Result<(), String> {
    window
        .set_zoom(f64::from(percent) / 100.0)
        .map_err(|error| error.to_string())?;
    #[cfg(target_os = "macos")]
    crate::window_chrome_macos::update(window, percent)?;
    Ok(())
}

#[tauri::command]
pub(crate) fn get_zoom(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, ZoomState>,
) -> Result<ZoomSnapshot, String> {
    validate_window(window.label())?;
    Ok(state
        .0
        .lock()
        .map_err(|error| error.to_string())?
        .snapshot
        .clone())
}

pub(crate) async fn apply_to_window(window: &tauri::WebviewWindow) -> Result<(), String> {
    let window = window.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        let app = window.app_handle().clone();
        app.run_on_main_thread(move || {
            let result = (|| {
                let state = window.state::<ZoomState>();
                let percent = state
                    .0
                    .lock()
                    .map_err(|error| error.to_string())?
                    .snapshot
                    .percent;
                window
                    .set_zoom(f64::from(percent) / 100.0)
                    .map_err(|error| error.to_string())
            })();
            let _ = sender.send(result);
        })
        .map_err(|error| error.to_string())?;
        receiver.recv().map_err(|error| error.to_string())?
    })
    .await
    .map_err(|error| error.to_string())?
}

#[derive(Clone, Copy)]
enum Change {
    Select(u16),
    Step(i8),
}
fn validate_direction(direction: i8) -> Result<(), String> {
    if matches!(direction, -1 | 1) {
        Ok(())
    } else {
        Err("The zoom-change request is invalid.".into())
    }
}

fn next_percent(current: u16, change: Change) -> Result<u16, String> {
    match change {
        Change::Select(percent) => validate(percent),
        Change::Step(direction) => {
            validate_direction(direction)?;
            Ok((i32::from(current) + i32::from(direction) * 10)
                .clamp(i32::from(MIN), i32::from(MAX)) as u16)
        }
    }
}

// Writers run only on the native main thread. The mutex protects short snapshot
// reads/publication, never native calls or disk I/O. Readers see the previous
// complete revision until both application and persistence have finished.
fn change_state(
    zoom: &ZoomState,
    change: Change,
    apply: impl FnOnce(u16, u16) -> Result<(), String>,
    persist: impl FnOnce(Option<&Path>, u16) -> Result<(), String>,
) -> Result<ZoomSnapshot, String> {
    let (mut snapshot, path) = {
        let state = zoom.0.lock().map_err(|error| error.to_string())?;
        (state.snapshot.clone(), state.path.clone())
    };
    let previous = snapshot.percent;
    let next = next_percent(previous, change)?;
    if previous == next && snapshot.warning.is_none() {
        return Ok(snapshot);
    }
    apply(previous, next)?;
    snapshot.percent = next;
    snapshot.revision += 1;
    snapshot.warning = persist(path.as_deref(), next)
        .err()
        .map(|error| format!("Zoom changed, but Vauta could not save the setting: {error}"));
    zoom.0.lock().map_err(|error| error.to_string())?.snapshot = snapshot.clone();
    Ok(snapshot)
}

fn change_on_main(app: &tauri::AppHandle, change: Change) -> Result<ZoomSnapshot, String> {
    let snapshot = change_state(
        &app.state::<ZoomState>(),
        change,
        |previous, next| {
            let mut applied = Vec::new();
            for label in ["main", "filename-formatter"] {
                if let Some(window) = app.get_webview_window(label) {
                    if let Err(error) = apply_zoom(&window, next) {
                        let _ = apply_zoom(&window, previous);
                        for prior in applied {
                            let prior: tauri::WebviewWindow = prior;
                            let _ = apply_zoom(&prior, previous);
                        }
                        return Err(format!("Could not change zoom: {error}"));
                    }
                    applied.push(window);
                }
            }
            Ok(())
        },
        |path, next| write_preference(path.ok_or("Vauta's data folder is unavailable.")?, next),
    )?;
    if snapshot.native_shortcuts {
        if let Err(error) = update_menu(app, snapshot.percent) {
            eprintln!("Could not update zoom menu: {error}");
        }
    }
    if let Err(error) = app.emit("zoom-changed", &snapshot) {
        eprintln!("Could not publish zoom: {error}");
    }
    Ok(snapshot)
}

async fn dispatch_change(app: tauri::AppHandle, change: Change) -> Result<ZoomSnapshot, String> {
    // Never hold ZoomState on a worker while waiting for native main-thread work.
    tauri::async_runtime::spawn_blocking(move || {
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        let handle = app.clone();
        app.run_on_main_thread(move || {
            let _ = sender.send(change_on_main(&handle, change));
        })
        .map_err(|error| error.to_string())?;
        receiver.recv().map_err(|error| error.to_string())?
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn set_zoom(
    window: tauri::WebviewWindow,
    percent: u16,
) -> Result<ZoomSnapshot, String> {
    validate_window(window.label())?;
    validate(percent)?;
    dispatch_change(window.app_handle().clone(), Change::Select(percent)).await
}
#[tauri::command]
pub(crate) async fn step_zoom(
    window: tauri::WebviewWindow,
    direction: i8,
) -> Result<ZoomSnapshot, String> {
    validate_window(window.label())?;
    validate_direction(direction)?;
    dispatch_change(window.app_handle().clone(), Change::Step(direction)).await
}

#[cfg(target_os = "macos")]
struct ZoomMenu(tauri::menu::Submenu<tauri::Wry>);

#[cfg(target_os = "macos")]
fn discover_view_menu(
    app: &tauri::AppHandle,
) -> Result<Option<tauri::menu::Submenu<tauri::Wry>>, String> {
    use objc2::{sel, MainThreadMarker};
    use objc2_app_kit::NSApplication;
    let marker = MainThreadMarker::new().ok_or("Zoom menu setup requires the main thread")?;
    let native = NSApplication::sharedApplication(marker)
        .mainMenu()
        .ok_or("Missing native application menu")?;
    let submenus = app
        .menu()
        .ok_or("Missing application menu")?
        .items()
        .map_err(|error| error.to_string())?
        .into_iter()
        .filter_map(|item| item.as_submenu().cloned())
        .collect::<Vec<_>>();
    for item in &native.itemArray() {
        if let Some(submenu) = item.submenu() {
            if submenu
                .itemArray()
                .iter()
                .any(|child| child.action() == Some(sel!(toggleFullScreen:)))
            {
                let title = item.title().to_string();
                // Tauri has no public native submenu handle. Link through the
                // current title; native-only localization can make it diverge.
                // An unmatched candidate is ignored so setup can create View.
                if let Some(menu) = submenus
                    .iter()
                    .find(|menu| menu.text().ok().as_deref() == Some(title.as_str()))
                {
                    return Ok(Some(menu.clone()));
                }
            }
        }
    }
    Ok(None)
}

#[cfg(target_os = "macos")]
fn view_menu(app: &tauri::AppHandle) -> Result<tauri::menu::Submenu<tauri::Wry>, String> {
    app.try_state::<ZoomMenu>()
        .map(|menu| menu.0.clone())
        .ok_or_else(|| "Zoom menu has not been installed".into())
}

pub(crate) fn install_menu(app: &tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use tauri::menu::{MenuItem, PredefinedMenuItem, Submenu};
        // Exercise localization and a future default menu without View in E2E
        // builds. These test faults cannot affect a production application.
        #[cfg(feature = "e2e")]
        if std::env::var("VAUTA_E2E_ZOOM_MENU_CASE").as_deref() == Ok("unavailable") {
            return Err("Simulated zoom menu installation failure".into());
        }
        #[cfg(feature = "e2e")]
        if let Some(view) = discover_view_menu(app)? {
            match std::env::var("VAUTA_E2E_ZOOM_MENU_CASE").as_deref() {
                Ok("localized") => view
                    .set_text("Affichage")
                    .map_err(|error| error.to_string())?,
                Ok("divergent") => {
                    use objc2::{sel, MainThreadMarker};
                    use objc2_app_kit::NSApplication;
                    use objc2_foundation::NSString;
                    let marker =
                        MainThreadMarker::new().ok_or("Test menu setup requires main thread")?;
                    let native = NSApplication::sharedApplication(marker)
                        .mainMenu()
                        .ok_or("Missing native application menu")?;
                    for item in &native.itemArray() {
                        if item.submenu().is_some_and(|submenu| {
                            submenu
                                .itemArray()
                                .iter()
                                .any(|child| child.action() == Some(sel!(toggleFullScreen:)))
                        }) {
                            item.setTitle(&NSString::from_str("Affichage natif"));
                            break;
                        }
                    }
                }
                Ok("missing") => app
                    .menu()
                    .ok_or("Missing application menu")?
                    .remove(&view)
                    .map_err(|error| error.to_string())?,
                _ => {}
            }
        }
        let view = match discover_view_menu(app)? {
            Some(view) => view,
            None => {
                let view = Submenu::with_id_and_items(
                    app,
                    "vauta-view",
                    "View",
                    true,
                    &[&PredefinedMenuItem::fullscreen(app, None)
                        .map_err(|error| error.to_string())?],
                )
                .map_err(|error| error.to_string())?;
                let menu = app.menu().ok_or("Missing application menu")?;
                let items = menu.items().map_err(|error| error.to_string())?;
                let index = items
                    .iter()
                    .position(|item| {
                        matches!(
                            item.id().as_ref(),
                            tauri::menu::WINDOW_SUBMENU_ID | tauri::menu::HELP_SUBMENU_ID
                        )
                    })
                    .unwrap_or(items.len());
                menu.insert(&view, index)
                    .map_err(|error| error.to_string())?;
                view
            }
        };
        view.prepend_items(&[
            &MenuItem::with_id(app, "zoom-in", "Zoom In", true, Some("Command+="))
                .map_err(|error| error.to_string())?,
            &MenuItem::with_id(app, "zoom-out", "Zoom Out", true, Some("Command+-"))
                .map_err(|error| error.to_string())?,
            &MenuItem::with_id(app, "zoom-reset", "Actual Size", true, Some("Command+0"))
                .map_err(|error| error.to_string())?,
            &PredefinedMenuItem::separator(app).map_err(|error| error.to_string())?,
        ])
        .map_err(|error| error.to_string())?;
        app.manage(ZoomMenu(view));
    }
    let percent = app
        .state::<ZoomState>()
        .0
        .lock()
        .map_err(|error| error.to_string())?
        .snapshot
        .percent;
    update_menu(app, percent)?;
    #[cfg(target_os = "macos")]
    {
        app.state::<ZoomState>()
            .0
            .lock()
            .map_err(|error| error.to_string())?
            .snapshot
            .native_shortcuts = true;
    }
    Ok(())
}

fn update_menu(app: &tauri::AppHandle, percent: u16) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let view = view_menu(app)?;
        for (id, enabled) in [("zoom-in", percent < MAX), ("zoom-out", percent > MIN)] {
            let item = view
                .get(id)
                .and_then(|item| item.as_menuitem().cloned())
                .ok_or_else(|| format!("Missing zoom menu action: {id}"))?;
            item.set_enabled(enabled)
                .map_err(|error| error.to_string())?;
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, percent);
    Ok(())
}

pub(crate) fn handle_menu(app: &tauri::AppHandle, id: &str) {
    let change = match id {
        "zoom-in" => Change::Step(1),
        "zoom-out" => Change::Step(-1),
        "zoom-reset" => Change::Select(DEFAULT),
        _ => return,
    };
    if let Err(error) = change_on_main(app, change) {
        eprintln!("{error}");
        let _ = app.emit("zoom-error", error);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn zoom_values_steps_and_reset_are_bounded() {
        for percent in [80, 90, 100, 110, 120, 130, 140, 150] {
            assert_eq!(validate(percent), Ok(percent));
        }
        for percent in [0, 79, 81, 115, 151, u16::MAX] {
            assert!(validate(percent).is_err());
        }
        assert_eq!(next_percent(80, Change::Step(-1)), Ok(80));
        assert_eq!(next_percent(150, Change::Step(1)), Ok(150));
        assert_eq!(next_percent(110, Change::Step(-1)), Ok(100));
        assert_eq!(next_percent(80, Change::Select(DEFAULT)), Ok(100));
        for direction in [i8::MIN, -2, 0, 2, i8::MAX] {
            assert!(validate_direction(direction).is_err());
            assert!(next_percent(100, Change::Step(direction)).is_err());
        }
        assert!(validate_window("unknown").is_err());
    }
    #[test]
    fn zoom_changes_release_the_snapshot_lock_during_apply_and_persistence() {
        let zoom = ZoomState::default();
        for expected in [110, 120, 130, 140, 150, 150] {
            let snapshot = change_state(
                &zoom,
                Change::Step(1),
                |previous, next| {
                    assert_eq!(zoom.0.try_lock().unwrap().snapshot.percent, previous);
                    assert_eq!(next, expected);
                    Ok(())
                },
                |_, next| {
                    assert_eq!(zoom.0.try_lock().unwrap().snapshot.percent, next - 10);
                    Ok(())
                },
            )
            .unwrap();
            assert_eq!(snapshot.percent, expected);
        }
        assert_eq!(zoom.0.lock().unwrap().snapshot.revision, 5);
        let reset = change_state(
            &zoom,
            Change::Select(DEFAULT),
            |_, _| Ok(()),
            |_, _| Err("test write failure".into()),
        )
        .unwrap();
        assert_eq!(reset.percent, DEFAULT);
        assert_eq!(reset.revision, 6);
        assert!(reset.warning.unwrap().contains("test write failure"));
        let retry =
            change_state(&zoom, Change::Select(DEFAULT), |_, _| Ok(()), |_, _| Ok(())).unwrap();
        assert_eq!(retry.revision, 7);
        assert!(retry.warning.is_none());
    }

    #[test]
    fn failed_zoom_application_keeps_the_complete_previous_snapshot() {
        let zoom = ZoomState::default();
        let result = change_state(
            &zoom,
            Change::Step(1),
            |_, _| Err("test native failure".into()),
            |_, _| panic!("Failed application must not write preferences"),
        );
        assert_eq!(result.unwrap_err(), "test native failure");
        let state = zoom.0.lock().unwrap();
        assert_eq!(state.snapshot.percent, DEFAULT);
        assert_eq!(state.snapshot.revision, 0);
        assert!(state.snapshot.warning.is_none());
    }

    #[test]
    fn zoom_preference_roundtrip_fallbacks_and_failed_writes() {
        let directory = std::env::temp_dir().join(format!(
            "vauta-zoom-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join(FILE_NAME);
        assert_eq!(read_preference(&path), DEFAULT);
        for bytes in [b"115".as_slice(), b"null", b"{", &vec![b'0'; 1025]] {
            fs::write(&path, bytes).unwrap();
            assert_eq!(read_preference(&path), DEFAULT);
        }
        for percent in [80, 130, 150] {
            write_preference(&path, percent).unwrap();
            assert_eq!(read_preference(&path), percent);
        }
        assert!(write_preference(&path.join("not-a-directory"), 120).is_err());
        assert_eq!(read_preference(&path), 150);
        fs::remove_dir_all(directory).unwrap();
    }
}

// DOM-only WebDriver key events do not exercise AppKit menu accelerators.
#[cfg(all(feature = "e2e", target_os = "macos"))]
#[tauri::command]
pub(crate) fn dispatch_e2e_menu_key(
    window: tauri::WebviewWindow,
    key: String,
) -> Result<bool, String> {
    validate_window(window.label())?;
    if !matches!(key.as_str(), "=" | "-" | "0" | "+" | ",") {
        return Err("Invalid test menu key".into());
    }
    dispatch2::run_on_main(|marker| {
        use objc2_app_kit::{NSApplication, NSEvent, NSEventModifierFlags, NSEventType};
        use objc2_foundation::{NSPoint, NSString};
        let menu = NSApplication::sharedApplication(marker)
            .mainMenu()
            .ok_or("Missing native menu")?;
        let flags = NSEventModifierFlags::Command
            | if key == "+" {
                NSEventModifierFlags::Shift
            } else {
                NSEventModifierFlags::empty()
            };
        let characters = NSString::from_str(&key);
        let ignoring = NSString::from_str(if key == "+" { "=" } else { &key });
        let event = NSEvent::keyEventWithType_location_modifierFlags_timestamp_windowNumber_context_characters_charactersIgnoringModifiers_isARepeat_keyCode(
            NSEventType::KeyDown, NSPoint::new(0.0, 0.0), flags, 0.0, 0, None, &characters, &ignoring, false, 0,
        ).ok_or("Could not create test key event")?;
        Ok(menu.performKeyEquivalent(&event))
    })
}

#[cfg(all(feature = "e2e", target_os = "macos"))]
#[tauri::command]
pub(crate) fn get_e2e_zoom_menu(
    window: tauri::WebviewWindow,
) -> Result<Vec<(String, bool)>, String> {
    validate_window(window.label())?;
    let view = dispatch2::run_on_main(|marker| {
        use objc2::sel;
        use objc2_app_kit::NSApplication;
        let view = view_menu(window.app_handle())?;
        let native = NSApplication::sharedApplication(marker)
            .mainMenu()
            .ok_or("Missing native menu")?;
        let combined = native.itemArray().iter().any(|item| {
            item.submenu().is_some_and(|submenu| {
                let children = submenu.itemArray();
                children
                    .iter()
                    .any(|child| child.action() == Some(sel!(toggleFullScreen:)))
                    && ["=", "-", "0"].iter().all(|key| {
                        children
                            .iter()
                            .any(|child| child.keyEquivalent().to_string() == *key)
                    })
            })
        });
        if !combined {
            return Err("Zoom shortcuts must preserve Full Screen in their native submenu".into());
        }
        Ok::<_, String>(view)
    })?;
    view.items()
        .map_err(|error| error.to_string())?
        .into_iter()
        .filter_map(|item| item.as_menuitem().cloned())
        .map(|item| {
            Ok((
                item.text().map_err(|error| error.to_string())?,
                item.is_enabled().map_err(|error| error.to_string())?,
            ))
        })
        .collect()
}

#[cfg(all(test, unix))]
#[test]
fn zoom_preference_rejects_a_fifo_without_waiting_for_a_writer() {
    use std::os::unix::ffi::OsStrExt;
    let path = std::env::temp_dir().join(format!("vauta-zoom-fifo-{}", std::process::id()));
    let c_path = std::ffi::CString::new(path.as_os_str().as_bytes()).unwrap();
    // SAFETY: valid, terminated pathname; this isolated test owns the FIFO.
    assert_eq!(unsafe { libc::mkfifo(c_path.as_ptr(), 0o600) }, 0);
    assert_eq!(read_preference(&path), DEFAULT);
    fs::remove_file(path).unwrap();
}

#[cfg(feature = "e2e")]
#[tauri::command]
pub(crate) fn set_e2e_zoom_window_size(
    window: tauri::WebviewWindow,
    width: u32,
    height: u32,
) -> Result<(), String> {
    validate_window(window.label())?;
    let (min_width, min_height) = if window.label() == "main" {
        (960, 480)
    } else {
        (800, 600)
    };
    if !(min_width..=1600).contains(&width) || !(min_height..=1000).contains(&height) {
        return Err("Invalid zoom test window size".into());
    }
    window
        .set_size(tauri::LogicalSize::new(width, height))
        .map_err(|error| error.to_string())
}
