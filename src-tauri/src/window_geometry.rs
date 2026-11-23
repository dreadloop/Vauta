//! Remembers the editor window's frame across launches: its normal (windowed,
//! unmaximized) size and position, and whether it was maximized. Fullscreen,
//! visibility, and the formatter window are deliberately not remembered.
//!
//! Positions use desktop coordinates: points on macOS, where every display
//! shares one point space even with mixed scale factors, and physical pixels
//! elsewhere. Sizes are logical, like the sizes in `tauri.conf.json`.
//!
//! A saved frame is restored while the window is still hidden. It is pulled
//! fully onto the work area it overlaps most, and the window is centered on its
//! current display when no connected display overlaps it. A missing or invalid
//! file keeps the platform's default placement and never blocks startup.
use crate::fs_durable::{read_small_file, replace_small_file};
use serde::{Deserialize, Serialize};
use std::{
    path::{Path, PathBuf},
    sync::{mpsc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};
use tauri::Manager;

const FILE_NAME: &str = "window-geometry.json";
const MAX_FILE_BYTES: u64 = 1024;
// Keep in sync with the main window's minimum size in tauri.conf.json.
const MIN_WIDTH: f64 = 960.0;
const MIN_HEIGHT: f64 = 480.0;
const MAX_EXTENT: f64 = 100_000.0;
const MAX_COORDINATE: f64 = 1_000_000.0;
// A drag or live resize emits many events; write once after they pause.
const WRITE_DELAY: Duration = Duration::from_millis(500);

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct Geometry {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    maximized: bool,
}

impl Geometry {
    fn is_valid(&self) -> bool {
        [self.x, self.y]
            .iter()
            .all(|value| value.is_finite() && value.abs() <= MAX_COORDINATE)
            && [self.width, self.height]
                .iter()
                .all(|value| value.is_finite() && *value > 0.0 && *value <= MAX_EXTENT)
    }
}

/// A monitor's work area in desktop coordinates.
#[derive(Clone, Copy, Debug, PartialEq)]
struct WorkArea {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    /// Desktop units per logical unit on this monitor.
    units_per_logical: f64,
}

#[derive(Debug, PartialEq)]
struct Placement {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

fn overlap(start: f64, length: f64, area_start: f64, area_length: f64) -> f64 {
    ((start + length).min(area_start + area_length) - start.max(area_start)).max(0.0)
}

/// Chooses where a saved frame goes on the connected monitors. The frame stays
/// on the work area it overlaps most, moved and shrunk just enough to fit. With
/// no overlap, it keeps its size within `fallback` (the window's current
/// monitor) and is centered there.
fn placement(
    saved: &Geometry,
    areas: &[WorkArea],
    fallback: Option<WorkArea>,
) -> Option<Placement> {
    let best = areas
        .iter()
        .map(|area| {
            let width = saved.width * area.units_per_logical;
            let height = saved.height * area.units_per_logical;
            let shared = overlap(saved.x, width, area.x, area.width)
                * overlap(saved.y, height, area.y, area.height);
            (*area, shared)
        })
        .filter(|(_, shared)| *shared > 0.0)
        .max_by(|left, right| left.1.total_cmp(&right.1))
        .map(|(area, _)| area);
    let (area, keep_position) = match best {
        Some(area) => (area, true),
        None => (fallback.or_else(|| areas.first().copied())?, false),
    };
    let scale = area.units_per_logical;
    let width = saved
        .width
        .clamp(MIN_WIDTH, (area.width / scale).floor().max(MIN_WIDTH))
        .round();
    let height = saved
        .height
        .clamp(MIN_HEIGHT, (area.height / scale).floor().max(MIN_HEIGHT))
        .round();
    let (span_x, span_y) = (width * scale, height * scale);
    let (x, y) = if keep_position {
        (
            saved
                .x
                .clamp(area.x, (area.x + area.width - span_x).max(area.x)),
            saved
                .y
                .clamp(area.y, (area.y + area.height - span_y).max(area.y)),
        )
    } else {
        (
            area.x + ((area.width - span_x) / 2.0).max(0.0),
            area.y + ((area.height - span_y) / 2.0).max(0.0),
        )
    };
    Some(Placement {
        x: x.round(),
        y: y.round(),
        width,
        height,
    })
}

fn work_area(monitor: &tauri::Monitor) -> WorkArea {
    let scale = monitor.scale_factor();
    let (to_desktop, units_per_logical) = if cfg!(target_os = "macos") {
        (1.0 / scale, 1.0)
    } else {
        (1.0, scale)
    };
    let area = monitor.work_area();
    WorkArea {
        x: f64::from(area.position.x) * to_desktop,
        y: f64::from(area.position.y) * to_desktop,
        width: f64::from(area.size.width) * to_desktop,
        height: f64::from(area.size.height) * to_desktop,
        units_per_logical,
    }
}

fn desktop_position(x: f64, y: f64) -> tauri::Position {
    if cfg!(target_os = "macos") {
        tauri::LogicalPosition::new(x, y).into()
    } else {
        tauri::PhysicalPosition::new(x.round() as i32, y.round() as i32).into()
    }
}

#[derive(Default)]
struct Persisted {
    path: Option<PathBuf>,
    written: Option<Geometry>,
}

/// `current` is the frame to remember; event handlers update it on the main
/// thread. `persisted` serializes disk writes, so the main thread never waits
/// on file I/O. Lock order is `persisted`, then `current`.
#[derive(Default)]
pub(crate) struct WindowGeometryState {
    current: Mutex<Option<Geometry>>,
    persisted: Mutex<Persisted>,
    signal: Mutex<Option<mpsc::SyncSender<()>>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn read_geometry(path: &Path) -> Option<Geometry> {
    read_small_file(path, MAX_FILE_BYTES)
        .and_then(|bytes| serde_json::from_slice::<Geometry>(&bytes).ok())
        .filter(Geometry::is_valid)
}

fn write_geometry(path: &Path, geometry: &Geometry) -> Result<(), String> {
    let bytes = serde_json::to_vec(geometry).map_err(|error| error.to_string())?;
    replace_small_file(path, &bytes)
}

fn persist(state: &WindowGeometryState) -> Result<(), String> {
    let mut persisted = lock(&state.persisted);
    let Some(current) = *lock(&state.current) else {
        return Ok(());
    };
    if persisted.written == Some(current) {
        return Ok(());
    }
    let Some(path) = persisted.path.clone() else {
        return Ok(());
    };
    write_geometry(&path, &current)?;
    persisted.written = Some(current);
    Ok(())
}

/// Applies the saved frame to the hidden main window, then remembers later
/// moves and resizes. Failures fall back to the default placement.
pub(crate) fn initialize(app: &tauri::AppHandle, directory: &Path) {
    let path = directory.join(FILE_NAME);
    let saved = read_geometry(&path);
    let state = app.state::<WindowGeometryState>();
    {
        let mut persisted = lock(&state.persisted);
        persisted.path = Some(path);
        persisted.written = saved;
    }
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    if let Some(saved) = saved {
        match restore(&window, &saved) {
            Ok(restored) => *lock(&state.current) = restored,
            Err(error) => eprintln!("Could not restore the window size and position: {error}"),
        }
    }
    start_writer(app);
    let tracked = window.clone();
    window.on_window_event(move |event| {
        if matches!(
            event,
            tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_)
        ) {
            observe(&tracked);
        }
    });
}

fn restore(window: &tauri::WebviewWindow, saved: &Geometry) -> tauri::Result<Option<Geometry>> {
    let areas = window
        .available_monitors()?
        .iter()
        .map(work_area)
        .collect::<Vec<_>>();
    let fallback = window.current_monitor()?.as_ref().map(work_area);
    let Some(place) = placement(saved, &areas, fallback) else {
        return Ok(None);
    };
    window.set_size(tauri::LogicalSize::new(place.width, place.height))?;
    window.set_position(desktop_position(place.x, place.y))?;
    if saved.maximized {
        window.maximize()?;
    }
    Ok(Some(Geometry {
        x: place.x,
        y: place.y,
        width: place.width,
        height: place.height,
        maximized: saved.maximized,
    }))
}

fn start_writer(app: &tauri::AppHandle) {
    let (sender, receiver) = mpsc::sync_channel::<()>(1);
    let handle = app.clone();
    let started = std::thread::Builder::new()
        .name("window-geometry".into())
        .spawn(move || {
            while receiver.recv().is_ok() {
                // A timeout or a closed channel both mean the changes paused.
                while receiver.recv_timeout(WRITE_DELAY).is_ok() {}
                if let Err(error) = persist(&handle.state::<WindowGeometryState>()) {
                    eprintln!("Could not save the window size and position: {error}");
                }
            }
        });
    match started {
        Ok(_) => *lock(&app.state::<WindowGeometryState>().signal) = Some(sender),
        Err(error) => eprintln!("Could not start saving the window size and position: {error}"),
    }
}

/// Reads the window's frame in the units the file stores. While maximized it
/// returns `None` for the frame, because that frame is the screen, not the
/// size the user chose.
fn read_frame(window: &tauri::WebviewWindow) -> tauri::Result<Option<(Option<Placement>, bool)>> {
    if window.is_fullscreen()? || window.is_minimized()? {
        return Ok(None);
    }
    let maximized = window.is_maximized()?;
    if maximized {
        return Ok(Some((None, true)));
    }
    let scale = window.scale_factor()?;
    let position = window.outer_position()?;
    let size = window.inner_size()?.to_logical::<f64>(scale);
    let to_desktop = if cfg!(target_os = "macos") {
        1.0 / scale
    } else {
        1.0
    };
    Ok(Some((
        Some(Placement {
            x: (f64::from(position.x) * to_desktop).round(),
            y: (f64::from(position.y) * to_desktop).round(),
            width: size.width.round(),
            height: size.height.round(),
        }),
        false,
    )))
}

fn next_geometry(
    previous: Option<Geometry>,
    frame: Option<Placement>,
    maximized: bool,
) -> Option<Geometry> {
    match frame {
        Some(frame) => Some(Geometry {
            x: frame.x,
            y: frame.y,
            width: frame.width,
            height: frame.height,
            maximized,
        }),
        // Maximized: keep the last normal frame so unmaximizing after the next
        // launch returns to it.
        None => previous.map(|previous| Geometry {
            maximized,
            ..previous
        }),
    }
}

fn observe(window: &tauri::WebviewWindow) {
    let Ok(Some((frame, maximized))) = read_frame(window) else {
        return;
    };
    let state = window.state::<WindowGeometryState>();
    {
        let mut current = lock(&state.current);
        let next = next_geometry(*current, frame, maximized);
        if next == *current {
            return;
        }
        *current = next;
    }
    if let Some(signal) = lock(&state.signal).as_ref() {
        // A full channel already has a write pending.
        let _ = signal.try_send(());
    };
}

/// Writes any change still waiting for the delayed write.
pub(crate) fn flush(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<WindowGeometryState>() {
        if let Err(error) = persist(&state) {
            eprintln!("Could not save the window size and position: {error}");
        }
    }
}

#[cfg(feature = "e2e")]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct E2eWindowGeometry {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    maximized: bool,
    work_areas: Vec<[f64; 4]>,
}

#[cfg(feature = "e2e")]
#[tauri::command]
pub(crate) fn get_e2e_window_geometry(
    window: tauri::WebviewWindow,
) -> Result<E2eWindowGeometry, String> {
    if window.label() != "main" {
        return Err("Only the editor window remembers its size and position.".into());
    }
    let error = |error: tauri::Error| error.to_string();
    let scale = window.scale_factor().map_err(error)?;
    let position = window.outer_position().map_err(error)?;
    let size = window.inner_size().map_err(error)?.to_logical::<f64>(scale);
    let to_desktop = if cfg!(target_os = "macos") {
        1.0 / scale
    } else {
        1.0
    };
    Ok(E2eWindowGeometry {
        x: (f64::from(position.x) * to_desktop).round(),
        y: (f64::from(position.y) * to_desktop).round(),
        width: size.width.round(),
        height: size.height.round(),
        maximized: window.is_maximized().map_err(error)?,
        work_areas: window
            .available_monitors()
            .map_err(error)?
            .iter()
            .map(|monitor| {
                let area = work_area(monitor);
                [area.x, area.y, area.width, area.height]
            })
            .collect(),
    })
}

/// Sets the main window's frame, or only maximizes or unmaximizes it when
/// `frame` is absent. Window-manager actions are not reachable from WebDriver.
#[cfg(feature = "e2e")]
#[tauri::command]
pub(crate) fn set_e2e_window_geometry(
    window: tauri::WebviewWindow,
    frame: Option<[f64; 4]>,
    maximized: bool,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Only the editor window remembers its size and position.".into());
    }
    let error = |error: tauri::Error| error.to_string();
    if maximized {
        return window.maximize().map_err(error);
    }
    window.unmaximize().map_err(error)?;
    if let Some([x, y, width, height]) = frame {
        window
            .set_size(tauri::LogicalSize::new(width, height))
            .map_err(error)?;
        window.set_position(desktop_position(x, y)).map_err(error)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TestDirectory;
    use std::fs;

    const PRIMARY: WorkArea = WorkArea {
        x: 0.0,
        y: 25.0,
        width: 1728.0,
        height: 1092.0,
        units_per_logical: 1.0,
    };
    const RIGHT: WorkArea = WorkArea {
        x: 1728.0,
        y: 0.0,
        width: 2560.0,
        height: 1415.0,
        units_per_logical: 1.0,
    };

    fn saved(x: f64, y: f64, width: f64, height: f64) -> Geometry {
        Geometry {
            x,
            y,
            width,
            height,
            maximized: false,
        }
    }

    fn place(x: f64, y: f64, width: f64, height: f64) -> Placement {
        Placement {
            x,
            y,
            width,
            height,
        }
    }

    #[test]
    fn a_frame_on_a_connected_monitor_is_kept() {
        let areas = [PRIMARY, RIGHT];
        assert_eq!(
            placement(&saved(2000.0, 200.0, 1300.0, 800.0), &areas, Some(PRIMARY)),
            Some(place(2000.0, 200.0, 1300.0, 800.0))
        );
    }

    #[test]
    fn a_partly_offscreen_frame_moves_onto_the_monitor_it_overlaps_most() {
        let areas = [PRIMARY, RIGHT];
        // Mostly on the right monitor, hanging past its bottom-right corner.
        assert_eq!(
            placement(&saved(3500.0, 1000.0, 1200.0, 700.0), &areas, Some(PRIMARY)),
            Some(place(3088.0, 715.0, 1200.0, 700.0))
        );
        // Above the menu bar of the primary monitor.
        assert_eq!(
            placement(&saved(100.0, -200.0, 1000.0, 600.0), &areas, Some(PRIMARY)),
            Some(place(100.0, 25.0, 1000.0, 600.0))
        );
    }

    #[test]
    fn a_frame_on_a_disconnected_monitor_is_centered_on_the_current_one() {
        assert_eq!(
            placement(
                &saved(2000.0, 200.0, 1300.0, 800.0),
                &[PRIMARY],
                Some(PRIMARY)
            ),
            Some(place(214.0, 171.0, 1300.0, 800.0))
        );
        assert_eq!(
            placement(&saved(-5000.0, 0.0, 1300.0, 800.0), &[PRIMARY], None),
            Some(place(214.0, 171.0, 1300.0, 800.0))
        );
    }

    #[test]
    fn sizes_fit_the_work_area_without_going_below_the_minimum() {
        let small = WorkArea {
            x: 0.0,
            y: 0.0,
            width: 800.0,
            height: 400.0,
            units_per_logical: 1.0,
        };
        assert_eq!(
            placement(&saved(0.0, 0.0, 5000.0, 5000.0), &[PRIMARY], None),
            Some(place(0.0, 25.0, 1728.0, 1092.0))
        );
        assert_eq!(
            placement(&saved(10.0, 10.0, 200.0, 100.0), &[small], None),
            Some(place(0.0, 0.0, MIN_WIDTH, MIN_HEIGHT))
        );
    }

    #[test]
    fn physical_desktops_scale_logical_sizes_per_monitor() {
        let scaled = WorkArea {
            x: 0.0,
            y: 0.0,
            width: 3840.0,
            height: 2100.0,
            units_per_logical: 2.0,
        };
        // 1600 logical units wide is 3200 pixels, so x = 3000 must move left.
        assert_eq!(
            placement(&saved(3000.0, 100.0, 1600.0, 900.0), &[scaled], None),
            Some(place(640.0, 100.0, 1600.0, 900.0))
        );
    }

    #[test]
    fn no_monitor_information_keeps_the_default_placement() {
        assert_eq!(placement(&saved(0.0, 0.0, 1200.0, 700.0), &[], None), None);
    }

    #[test]
    fn maximizing_keeps_the_last_normal_frame() {
        let normal = saved(40.0, 60.0, 1100.0, 700.0);
        let maximized = next_geometry(Some(normal), None, true).unwrap();
        assert_eq!(
            maximized,
            Geometry {
                maximized: true,
                ..normal
            }
        );
        assert_eq!(next_geometry(None, None, true), None);
        assert_eq!(
            next_geometry(Some(maximized), Some(place(1.0, 2.0, 1000.0, 600.0)), false),
            Some(saved(1.0, 2.0, 1000.0, 600.0))
        );
    }

    #[test]
    fn geometry_file_roundtrip_and_fallbacks() {
        let directory = TestDirectory::new();
        let path = directory.0.join(FILE_NAME);
        assert_eq!(read_geometry(&path), None);
        let geometry = Geometry {
            x: -1440.0,
            y: 30.0,
            width: 1300.0,
            height: 820.0,
            maximized: true,
        };
        write_geometry(&path, &geometry).unwrap();
        assert_eq!(read_geometry(&path), Some(geometry));
        for bytes in [
            b"{".as_slice(),
            b"null",
            br#"{"x":0,"y":0,"width":1000}"#,
            br#"{"x":0,"y":0,"width":-1,"height":600,"maximized":false}"#,
            br#"{"x":1e300,"y":0,"width":1000,"height":600,"maximized":false}"#,
            br#"{"x":0,"y":0,"width":1000,"height":1e9,"maximized":false}"#,
            &vec![b' '; 1025],
        ] {
            fs::write(&path, bytes).unwrap();
            assert_eq!(read_geometry(&path), None);
        }
        assert!(write_geometry(&path.join("not-a-directory"), &geometry).is_err());
    }

    #[test]
    fn persist_writes_only_changed_geometry() {
        let directory = TestDirectory::new();
        let path = directory.0.join(FILE_NAME);
        let state = WindowGeometryState::default();
        lock(&state.persisted).path = Some(path.clone());
        persist(&state).unwrap();
        assert!(
            !path.exists(),
            "Nothing to remember until the window changes"
        );
        let geometry = saved(10.0, 20.0, 1000.0, 600.0);
        *lock(&state.current) = Some(geometry);
        persist(&state).unwrap();
        assert_eq!(read_geometry(&path), Some(geometry));
        fs::remove_file(&path).unwrap();
        persist(&state).unwrap();
        assert!(!path.exists(), "An unchanged frame must not be rewritten");
    }
}
