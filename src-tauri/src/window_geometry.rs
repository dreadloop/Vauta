//! Remembers the editor window's frame across launches: its normal (windowed,
//! unmaximized) size and position, and whether it was maximized. Fullscreen,
//! visibility, and the formatter window are deliberately not remembered.
//!
//! Positions use desktop coordinates: points on macOS, where every display
//! shares one point space even with mixed scale factors, and physical pixels
//! elsewhere. Sizes are logical, like the sizes in `tauri.conf.json`, and are
//! the content (inner) size. A position is the window's outer top-left corner,
//! so the title bar and any invisible resize borders count as part of the frame
//! when it is fitted to a display.
//!
//! A saved frame is restored while the window is still hidden. Its outer frame
//! is pulled fully onto the work area it overlaps most, and the window is
//! centered on its current display when no connected display overlaps it. A
//! missing or invalid file keeps the size from `tauri.conf.json` at the
//! platform's default position and never blocks startup.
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
// Keep in sync with the main window's minimum (inner) size in tauri.conf.json.
pub(crate) const MIN_WIDTH: f64 = 960.0;
pub(crate) const MIN_HEIGHT: f64 = 480.0;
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

/// The logical size the window frame adds around its inner size: the title bar
/// and, on Windows, the invisible resize borders.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct Chrome {
    width: f64,
    height: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Placement {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

fn overlap(start: f64, length: f64, area_start: f64, area_length: f64) -> f64 {
    ((start + length).min(area_start + area_length) - start.max(area_start)).max(0.0)
}

/// Chooses where a saved frame goes on the connected monitors. The outer frame
/// stays on the work area it overlaps most, moved and shrunk just enough to fit.
/// With no overlap, it keeps its size within `fallback` (the window's current
/// monitor) and is centered there. The returned size is the inner size.
fn placement(
    saved: &Geometry,
    chrome: Chrome,
    areas: &[WorkArea],
    fallback: Option<WorkArea>,
) -> Option<Placement> {
    let best = areas
        .iter()
        .map(|area| {
            let width = (saved.width + chrome.width) * area.units_per_logical;
            let height = (saved.height + chrome.height) * area.units_per_logical;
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
        .clamp(
            MIN_WIDTH,
            (area.width / scale - chrome.width).floor().max(MIN_WIDTH),
        )
        .round();
    let height = saved
        .height
        .clamp(
            MIN_HEIGHT,
            (area.height / scale - chrome.height)
                .floor()
                .max(MIN_HEIGHT),
        )
        .round();
    let (span_x, span_y) = (
        (width + chrome.width) * scale,
        (height + chrome.height) * scale,
    );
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

/// Desktop units per physical pixel and per logical unit. `points` is true where
/// the desktop is measured in points (macOS) rather than physical pixels.
fn desktop_units(scale: f64, points: bool) -> (f64, f64) {
    if points {
        (1.0 / scale, 1.0)
    } else {
        (1.0, scale)
    }
}

fn work_area_from_pixels(
    position: (i32, i32),
    size: (u32, u32),
    scale: f64,
    points: bool,
) -> WorkArea {
    let (to_desktop, units_per_logical) = desktop_units(scale, points);
    WorkArea {
        x: f64::from(position.0) * to_desktop,
        y: f64::from(position.1) * to_desktop,
        width: f64::from(size.0) * to_desktop,
        height: f64::from(size.1) * to_desktop,
        units_per_logical,
    }
}

fn work_area(monitor: &tauri::Monitor) -> WorkArea {
    let area = monitor.work_area();
    work_area_from_pixels(
        (area.position.x, area.position.y),
        (area.size.width, area.size.height),
        monitor.scale_factor(),
        cfg!(target_os = "macos"),
    )
}

fn chrome_from_pixels(outer: (u32, u32), inner: (u32, u32), scale: f64) -> Chrome {
    Chrome {
        width: f64::from(outer.0.saturating_sub(inner.0)) / scale,
        height: f64::from(outer.1.saturating_sub(inner.1)) / scale,
    }
}

/// The window's inner size in physical pixels.
fn inner_size(window: &tauri::WebviewWindow) -> tauri::Result<tauri::PhysicalSize<u32>> {
    // On Wayland, tao counts the title bar and shadow that GTK draws as part of
    // the inner size, so a restored window would grow on every launch.
    #[cfg(target_os = "linux")]
    {
        use gtk::prelude::GtkWindowExt;
        let size = window.gtk_window()?.size();
        Ok(tauri::LogicalSize::<i32>::from(size).to_physical(window.scale_factor()?))
    }
    #[cfg(not(target_os = "linux"))]
    window.inner_size()
}

fn window_chrome(window: &tauri::WebviewWindow) -> tauri::Result<Chrome> {
    let (outer, inner) = (window.outer_size()?, inner_size(window)?);
    Ok(chrome_from_pixels(
        (outer.width, outer.height),
        (inner.width, inner.height),
        window.scale_factor()?,
    ))
}

/// Converts the window's outer position and inner size to the units the file
/// stores.
fn frame_from_pixels(
    position: (i32, i32),
    inner: (u32, u32),
    scale: f64,
    points: bool,
) -> Placement {
    let (to_desktop, _) = desktop_units(scale, points);
    Placement {
        x: (f64::from(position.0) * to_desktop).round(),
        y: (f64::from(position.1) * to_desktop).round(),
        width: (f64::from(inner.0) / scale).round(),
        height: (f64::from(inner.1) / scale).round(),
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
    /// The frame a restart would restore: the file's contents, or the window's
    /// opening frame when there is no valid file. Only a different frame is
    /// written, so a session without changes leaves the file as it was.
    baseline: Option<Geometry>,
}

/// The frame startup put the window in. The window events this causes arrive
/// after setup and must not count as changes by the user.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Startup {
    geometry: Geometry,
    /// macOS reports a window that fills its work area as maximized, even
    /// though it was only fitted there.
    may_report_maximized: bool,
    /// The window manager may shrink a frame fitted to fill its work area.
    /// See `restore`.
    may_shrink_to_fit: bool,
    /// On X11 a hidden window has no position until the window manager shows
    /// it, so without a saved frame the first frame observed is the opening
    /// frame.
    placed_when_shown: bool,
}

/// The most an X11 window manager's frame is expected to take from a fitted
/// window's width or height, in logical pixels: a title bar and borders.
const MAX_WINDOW_MANAGER_FRAME: f64 = 64.0;

/// `current` is the frame to remember; event handlers update it on the main
/// thread. `persisted` serializes disk writes, so event handlers never wait on
/// file I/O; only the flush on exit runs on the main thread and may wait for a
/// write in progress. `restored` is how startup placed the window, until the
/// first real change. Lock order is `persisted`, then `current`;
/// `restored` is never held together with them.
#[derive(Default)]
pub(crate) struct WindowGeometryState {
    current: Mutex<Option<Geometry>>,
    persisted: Mutex<Persisted>,
    restored: Mutex<Option<Startup>>,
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
    if persisted.baseline == Some(current) {
        return Ok(());
    }
    let Some(path) = persisted.path.clone() else {
        return Ok(());
    };
    write_geometry(&path, &current)?;
    persisted.baseline = Some(current);
    Ok(())
}

/// Applies the saved frame to the hidden main window, then remembers later
/// moves and resizes. Failures fall back to the default placement.
///
/// The remembered frame starts as the saved one, not the fitted one, so a
/// session without changes keeps the file as it was (for example a frame on a
/// display that is currently unplugged). With no saved frame it starts as the
/// window's opening frame, so maximizing right away still has a normal frame to
/// keep. The window events that the restore itself causes arrive after setup;
/// `restored` lets `observe` skip them.
pub(crate) fn initialize(app: &tauri::AppHandle, directory: &Path) {
    let path = directory.join(FILE_NAME);
    let saved = read_geometry(&path);
    let state = app.state::<WindowGeometryState>();
    lock(&state.persisted).path = Some(path);
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let mut opening = saved;
    let mut applied = None;
    match saved {
        Some(saved) => match restore(&window, &saved) {
            Ok(startup) => applied = startup,
            Err(error) => eprintln!("Could not restore the window size and position: {error}"),
        },
        None => {
            if let Ok(Some((Some(frame), false))) = read_frame(&window) {
                opening = next_geometry(None, Some(frame), false);
                applied = opening.map(|geometry| Startup {
                    geometry,
                    may_report_maximized: false,
                    may_shrink_to_fit: false,
                    placed_when_shown: cfg!(target_os = "linux"),
                });
            }
        }
    }
    lock(&state.persisted).baseline = opening;
    *lock(&state.current) = opening;
    *lock(&state.restored) = applied;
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

fn restore(window: &tauri::WebviewWindow, saved: &Geometry) -> tauri::Result<Option<Startup>> {
    let areas = window
        .available_monitors()?
        .iter()
        .map(work_area)
        .collect::<Vec<_>>();
    let fallback = window.current_monitor()?.as_ref().map(work_area);
    let chrome = window_chrome(window)?;
    let Some(place) = placement(saved, chrome, &areas, fallback) else {
        return Ok(None);
    };
    // Move before resizing: a logical size uses the scale of the monitor the
    // window is on, which must be the target monitor.
    window.set_position(desktop_position(place.x, place.y))?;
    window.set_size(tauri::LogicalSize::new(place.width, place.height))?;
    if saved.maximized {
        window.maximize()?;
    }
    let fills = fills_work_area(&place, chrome, &areas);
    let may_report_maximized = cfg!(target_os = "macos") && fills;
    // An X11 window manager adds its frame only when the hidden window is first
    // shown, so the chrome reads as zero here and a fitted frame is too large
    // by the frame's size. The window manager then shrinks the window to fit.
    let may_shrink_to_fit =
        !cfg!(target_os = "macos") && chrome.width == 0.0 && chrome.height == 0.0 && fills;
    Ok(
        next_geometry(None, Some(place), saved.maximized).map(|geometry| Startup {
            geometry,
            may_report_maximized,
            may_shrink_to_fit,
            placed_when_shown: false,
        }),
    )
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
    let position = window.outer_position()?;
    let inner = inner_size(window)?;
    Ok(Some((
        Some(frame_from_pixels(
            (position.x, position.y),
            (inner.width, inner.height),
            window.scale_factor()?,
            cfg!(target_os = "macos"),
        )),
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

/// Whether the outer frame covers a whole work area.
fn fills_work_area(place: &Placement, chrome: Chrome, areas: &[WorkArea]) -> bool {
    areas.iter().any(|area| {
        let scale = area.units_per_logical;
        place.x <= area.x + 1.0
            && place.y <= area.y + 1.0
            && place.x + (place.width + chrome.width) * scale >= area.x + area.width - 1.0
            && place.y + (place.height + chrome.height) * scale >= area.y + area.height - 1.0
    })
}

/// Whether an observed window state is just what startup applied, within the
/// rounding a unit conversion can add.
fn echoes_restore(startup: &Startup, frame: Option<&Placement>, maximized: bool) -> bool {
    let applied = &startup.geometry;
    let size_echoes = |observed: f64, applied: f64| {
        let shrink = applied - observed;
        if startup.may_shrink_to_fit {
            (-1.0..=MAX_WINDOW_MANAGER_FRAME).contains(&shrink)
        } else {
            shrink.abs() <= 1.0
        }
    };
    match frame {
        None => maximized && (applied.maximized || startup.may_report_maximized),
        Some(frame) => {
            !maximized
                && !applied.maximized
                && (frame.x - applied.x).abs() <= 1.0
                && (frame.y - applied.y).abs() <= 1.0
                && size_echoes(frame.width, applied.width)
                && size_echoes(frame.height, applied.height)
        }
    }
}

fn observe(window: &tauri::WebviewWindow) {
    let Ok(Some((frame, maximized))) = read_frame(window) else {
        return;
    };
    record(&window.state::<WindowGeometryState>(), frame, maximized);
}

/// Remembers an observed window state unless startup caused it, and starts the
/// delayed write when it changed.
fn record(state: &WindowGeometryState, frame: Option<Placement>, maximized: bool) {
    let opening = {
        let mut restored = lock(&state.restored);
        match *restored {
            Some(applied) if applied.placed_when_shown && !maximized && frame.is_some() => {
                let opening = next_geometry(None, frame, false);
                *restored = opening.map(|geometry| Startup {
                    geometry,
                    placed_when_shown: false,
                    ..applied
                });
                Some(opening)
            }
            Some(applied) if echoes_restore(&applied, frame.as_ref(), maximized) => return,
            Some(_) => {
                *restored = None;
                None
            }
            None => None,
        }
    };
    if let Some(opening) = opening {
        lock(&state.persisted).baseline = opening;
        *lock(&state.current) = opening;
        return;
    }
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
    /// The outer frame's size in desktop units, to compare with `work_areas`.
    outer_width: f64,
    outer_height: f64,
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
    let inner = inner_size(&window).map_err(error)?;
    let outer = window.outer_size().map_err(error)?;
    let points = cfg!(target_os = "macos");
    let frame = frame_from_pixels(
        (position.x, position.y),
        (inner.width, inner.height),
        scale,
        points,
    );
    let (to_desktop, _) = desktop_units(scale, points);
    Ok(E2eWindowGeometry {
        x: frame.x,
        y: frame.y,
        width: frame.width,
        height: frame.height,
        outer_width: (f64::from(outer.width) * to_desktop).round(),
        outer_height: (f64::from(outer.height) * to_desktop).round(),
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
    const LEFT_ABOVE: WorkArea = WorkArea {
        x: -1440.0,
        y: -900.0,
        width: 1440.0,
        height: 875.0,
        units_per_logical: 1.0,
    };
    const NO_CHROME: Chrome = Chrome {
        width: 0.0,
        height: 0.0,
    };
    const TITLE_BAR: Chrome = Chrome {
        width: 0.0,
        height: 28.0,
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
            placement(
                &saved(2000.0, 200.0, 1300.0, 800.0),
                NO_CHROME,
                &areas,
                Some(PRIMARY)
            ),
            Some(place(2000.0, 200.0, 1300.0, 800.0))
        );
    }

    #[test]
    fn a_partly_offscreen_frame_moves_onto_the_monitor_it_overlaps_most() {
        let areas = [PRIMARY, RIGHT];
        // Mostly on the right monitor, hanging past its bottom-right corner.
        assert_eq!(
            placement(
                &saved(3500.0, 1000.0, 1200.0, 700.0),
                NO_CHROME,
                &areas,
                Some(PRIMARY)
            ),
            Some(place(3088.0, 715.0, 1200.0, 700.0))
        );
        // Above the menu bar of the primary monitor.
        assert_eq!(
            placement(
                &saved(100.0, -200.0, 1000.0, 600.0),
                NO_CHROME,
                &areas,
                Some(PRIMARY)
            ),
            Some(place(100.0, 25.0, 1000.0, 600.0))
        );
    }

    #[test]
    fn monitors_left_of_and_above_the_primary_use_negative_coordinates() {
        let areas = [PRIMARY, LEFT_ABOVE];
        // Entirely on the monitor left of and above the primary.
        assert_eq!(
            placement(
                &saved(-1300.0, -800.0, 1000.0, 600.0),
                NO_CHROME,
                &areas,
                Some(PRIMARY)
            ),
            Some(place(-1300.0, -800.0, 1000.0, 600.0))
        );
        // Hanging past its bottom-right corner, mostly on that monitor.
        assert_eq!(
            placement(
                &saved(-1000.0, -500.0, 1100.0, 600.0),
                NO_CHROME,
                &areas,
                Some(PRIMARY)
            ),
            Some(place(-1100.0, -625.0, 1100.0, 600.0))
        );
        // Wider than the monitor: shrunk to fit and pinned to its left edge.
        assert_eq!(
            placement(
                &saved(-1500.0, -700.0, 2000.0, 400.0),
                NO_CHROME,
                &[LEFT_ABOVE],
                None
            ),
            Some(place(-1440.0, -700.0, 1440.0, 480.0))
        );
        // With that monitor gone, the frame centers on the current one.
        assert_eq!(
            placement(
                &saved(-1300.0, -800.0, 1000.0, 600.0),
                NO_CHROME,
                &[PRIMARY],
                Some(PRIMARY)
            ),
            Some(place(364.0, 271.0, 1000.0, 600.0))
        );
    }

    #[test]
    fn the_whole_outer_frame_fits_the_work_area() {
        // A saved frame near the bottom would put the title bar's height below the work area.
        assert_eq!(
            placement(
                &saved(100.0, 600.0, 1000.0, 600.0),
                TITLE_BAR,
                &[PRIMARY],
                None
            ),
            Some(place(100.0, 489.0, 1000.0, 600.0))
        );
        // Taller than the work area: the inner height leaves room for the title bar.
        assert_eq!(
            placement(
                &saved(0.0, 25.0, 1000.0, 5000.0),
                TITLE_BAR,
                &[PRIMARY],
                None
            ),
            Some(place(0.0, 25.0, 1000.0, 1064.0))
        );
        // Centering uses the outer height too.
        assert_eq!(
            placement(
                &saved(-9000.0, 0.0, 1000.0, 600.0),
                TITLE_BAR,
                &[PRIMARY],
                None
            ),
            Some(place(364.0, 257.0, 1000.0, 600.0))
        );
        // The minimum applies to the inner size, so a tiny work area still gets it.
        let small = WorkArea {
            height: 400.0,
            ..PRIMARY
        };
        assert_eq!(
            placement(&saved(0.0, 25.0, 1000.0, 600.0), TITLE_BAR, &[small], None),
            Some(place(0.0, 25.0, 1000.0, MIN_HEIGHT))
        );
    }

    #[test]
    fn a_frame_on_a_disconnected_monitor_is_centered_on_the_current_one() {
        assert_eq!(
            placement(
                &saved(2000.0, 200.0, 1300.0, 800.0),
                NO_CHROME,
                &[PRIMARY],
                Some(PRIMARY)
            ),
            Some(place(214.0, 171.0, 1300.0, 800.0))
        );
        assert_eq!(
            placement(
                &saved(-5000.0, 0.0, 1300.0, 800.0),
                NO_CHROME,
                &[PRIMARY],
                None
            ),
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
            placement(
                &saved(0.0, 0.0, 5000.0, 5000.0),
                NO_CHROME,
                &[PRIMARY],
                None
            ),
            Some(place(0.0, 25.0, 1728.0, 1092.0))
        );
        assert_eq!(
            placement(&saved(10.0, 10.0, 200.0, 100.0), NO_CHROME, &[small], None),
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
            placement(
                &saved(3000.0, 100.0, 1600.0, 900.0),
                NO_CHROME,
                &[scaled],
                None
            ),
            Some(place(640.0, 100.0, 1600.0, 900.0))
        );
        // A 56 pixel title bar is 28 logical units at 2x.
        let chrome = chrome_from_pixels((1600, 956), (1600, 900), 2.0);
        assert_eq!(chrome, TITLE_BAR);
        assert_eq!(
            placement(
                &saved(100.0, 1500.0, 1600.0, 900.0),
                chrome,
                &[scaled],
                None
            ),
            Some(place(100.0, 244.0, 1600.0, 900.0))
        );
    }

    #[test]
    fn no_monitor_information_keeps_the_default_placement() {
        assert_eq!(
            placement(&saved(0.0, 0.0, 1200.0, 700.0), NO_CHROME, &[], None),
            None
        );
    }

    #[test]
    fn point_desktops_convert_pixels_to_points_and_pixel_desktops_keep_them() {
        // A Retina display left of and above the primary, in pixels.
        let pixels = ((-2880, -1800), (2880, 1750));
        assert_eq!(
            work_area_from_pixels(pixels.0, pixels.1, 2.0, true),
            WorkArea {
                x: -1440.0,
                y: -900.0,
                width: 1440.0,
                height: 875.0,
                units_per_logical: 1.0,
            }
        );
        assert_eq!(
            work_area_from_pixels(pixels.0, pixels.1, 2.0, false),
            WorkArea {
                x: -2880.0,
                y: -1800.0,
                width: 2880.0,
                height: 1750.0,
                units_per_logical: 2.0,
            }
        );
        // Positions are outer pixels; sizes are inner pixels divided by the scale.
        assert_eq!(
            frame_from_pixels((-2001, 60), (2481, 1200), 2.0, true),
            place(-1001.0, 30.0, 1241.0, 600.0)
        );
        assert_eq!(
            frame_from_pixels((-2001, 60), (2481, 1200), 2.0, false),
            place(-2001.0, 60.0, 1241.0, 600.0)
        );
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
        // `initialize` seeds the previous frame from the window's opening frame,
        // so a first maximize persists; without any frame there is nothing to keep.
        assert_eq!(next_geometry(None, None, true), None);
        let opening = next_geometry(None, Some(place(40.0, 60.0, 1240.0, 720.0)), false);
        assert_eq!(opening, Some(saved(40.0, 60.0, 1240.0, 720.0)));
        assert_eq!(
            next_geometry(opening, None, true),
            Some(Geometry {
                maximized: true,
                ..saved(40.0, 60.0, 1240.0, 720.0)
            })
        );
        assert_eq!(
            next_geometry(Some(maximized), Some(place(1.0, 2.0, 1000.0, 600.0)), false),
            Some(saved(1.0, 2.0, 1000.0, 600.0))
        );
    }

    #[test]
    fn only_the_startup_frame_is_ignored_as_a_restore_echo() {
        let startup = |geometry, may_report_maximized| Startup {
            geometry,
            may_report_maximized,
            may_shrink_to_fit: false,
            placed_when_shown: false,
        };
        let normal = startup(saved(100.0, 80.0, 1000.0, 600.0), false);
        let frame = |x, y, width, height| Some(place(x, y, width, height));
        assert!(echoes_restore(
            &normal,
            frame(100.0, 80.0, 1000.0, 600.0).as_ref(),
            false
        ));
        assert!(echoes_restore(
            &normal,
            frame(101.0, 79.0, 999.0, 601.0).as_ref(),
            false
        ));
        assert!(!echoes_restore(
            &normal,
            frame(103.0, 80.0, 1000.0, 600.0).as_ref(),
            false
        ));
        assert!(!echoes_restore(&normal, None, true));
        let maximized = startup(
            Geometry {
                maximized: true,
                ..normal.geometry
            },
            false,
        );
        assert!(echoes_restore(&maximized, None, true));
        assert!(!echoes_restore(
            &maximized,
            frame(100.0, 80.0, 1000.0, 600.0).as_ref(),
            false
        ));
        // A frame fitted to fill the work area can read as maximized.
        let filled = startup(normal.geometry, true);
        assert!(echoes_restore(&filled, None, true));
        assert!(echoes_restore(
            &filled,
            frame(100.0, 80.0, 1000.0, 600.0).as_ref(),
            false
        ));
        // Only a frame fitted without known chrome may come back smaller, by
        // at most a window manager's frame and never moved.
        assert!(!echoes_restore(
            &normal,
            frame(100.0, 80.0, 998.0, 575.0).as_ref(),
            false
        ));
        let shrinkable = Startup {
            may_shrink_to_fit: true,
            ..normal
        };
        for (width, height) in [(1000.0, 600.0), (998.0, 575.0), (936.0, 536.0)] {
            assert!(echoes_restore(
                &shrinkable,
                frame(100.0, 80.0, width, height).as_ref(),
                false
            ));
        }
        for (x, y, width, height) in [
            (100.0, 80.0, 935.0, 600.0),
            (100.0, 80.0, 1000.0, 602.0),
            (103.0, 80.0, 998.0, 575.0),
        ] {
            assert!(!echoes_restore(
                &shrinkable,
                frame(x, y, width, height).as_ref(),
                false
            ));
        }
        assert!(!echoes_restore(&shrinkable, None, true));
    }

    #[test]
    fn a_frame_fills_a_work_area_only_when_its_outer_frame_covers_it() {
        let areas = [PRIMARY, RIGHT];
        assert!(fills_work_area(
            &place(0.0, 25.0, 1728.0, 1064.0),
            TITLE_BAR,
            &areas
        ));
        assert!(!fills_work_area(
            &place(0.0, 25.0, 1728.0, 1000.0),
            TITLE_BAR,
            &areas
        ));
        assert!(!fills_work_area(
            &place(100.0, 25.0, 1628.0, 1064.0),
            TITLE_BAR,
            &areas
        ));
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

    #[test]
    fn a_frame_placed_when_shown_becomes_the_opening_frame() {
        let directory = TestDirectory::new();
        let path = directory.0.join(FILE_NAME);
        let state = WindowGeometryState::default();
        // Read before the window was shown, so not where it will appear.
        let unplaced = saved(0.0, 0.0, 1240.0, 720.0);
        lock(&state.persisted).path = Some(path.clone());
        lock(&state.persisted).baseline = Some(unplaced);
        *lock(&state.current) = Some(unplaced);
        *lock(&state.restored) = Some(Startup {
            geometry: unplaced,
            may_report_maximized: false,
            may_shrink_to_fit: false,
            placed_when_shown: true,
        });
        let shown = saved(179.0, 127.0, 1240.0, 720.0);
        for _ in 0..3 {
            record(&state, Some(place(179.0, 127.0, 1240.0, 720.0)), false);
        }
        assert_eq!(*lock(&state.current), Some(shown));
        persist(&state).unwrap();
        assert!(
            !path.exists(),
            "The window manager's placement is not a change"
        );

        // A maximize right away keeps that frame to return to.
        record(&state, None, true);
        persist(&state).unwrap();
        assert_eq!(
            read_geometry(&path),
            Some(Geometry {
                maximized: true,
                ..shown
            })
        );
    }

    #[test]
    fn an_untouched_startup_frame_is_not_written() {
        let directory = TestDirectory::new();
        let path = directory.0.join(FILE_NAME);
        let state = WindowGeometryState::default();
        let opening = saved(10.0, 20.0, 1240.0, 720.0);
        lock(&state.persisted).path = Some(path.clone());
        lock(&state.persisted).baseline = Some(opening);
        *lock(&state.current) = Some(opening);
        persist(&state).unwrap();
        assert!(!path.exists(), "A session without changes must not write");
        *lock(&state.current) = Some(Geometry {
            maximized: true,
            ..opening
        });
        persist(&state).unwrap();
        assert_eq!(
            read_geometry(&path),
            Some(Geometry {
                maximized: true,
                ..opening
            })
        );
    }
}
