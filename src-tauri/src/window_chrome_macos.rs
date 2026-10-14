//! Keep AppKit's standard controls aligned with the zoomed editor toolbar.
use objc2_app_kit::{NSView, NSWindow, NSWindowButton, NSWindowStyleMask};
use objc2_foundation::NSPoint;

pub(crate) fn update(window: &tauri::WebviewWindow, percent: u16) -> Result<(), String> {
    if window.label() != "main" {
        return Ok(());
    }
    let pointer = window.ns_window().map_err(|error| error.to_string())? as usize;
    dispatch2::run_on_main(|_| {
        // SAFETY: Tauri owns this NSWindow and keeps it alive for the call. AppKit
        // geometry is read and changed only on the main thread.
        let window = unsafe { &*(pointer as *const NSWindow) };
        if window.styleMask().contains(NSWindowStyleMask::FullScreen) {
            return Ok(());
        }
        let close = window
            .standardWindowButton(NSWindowButton::CloseButton)
            .ok_or("The window close button is unavailable.")?;
        let minimize = window
            .standardWindowButton(NSWindowButton::MiniaturizeButton)
            .ok_or("The window minimize button is unavailable.")?;
        let zoom = window
            .standardWindowButton(NSWindowButton::ZoomButton)
            .ok_or("The window zoom button is unavailable.")?;
        // SAFETY: the live native button and its ancestors are retained for this
        // main-thread operation; no hierarchy mutation removes these views.
        let parent = unsafe { close.superview() }.ok_or("The window title bar is unavailable.")?;
        let container = unsafe { parent.superview() }
            .ok_or("The window title-bar container is unavailable.")?;
        // AppKit may have a title bar layout pending, for example after the
        // document-edited state changes. Run it now so it cannot undo this
        // alignment on the next pass.
        if let Some(frame_view) = unsafe { container.superview() } {
            frame_view.layoutSubtreeIfNeeded();
        }
        let spacing = NSView::frame(&minimize).origin.x - NSView::frame(&close).origin.x;
        let height = 48.0 * f64::from(percent) / 100.0;
        let mut frame = container.frame();
        frame.size.height = height;
        frame.origin.y = window.frame().size.height - height;
        container.setFrame(frame);
        for (index, button) in [close, minimize, zoom].iter().enumerate() {
            // Convert window coordinates through the native hierarchy instead of
            // assuming the button's immediate parent fills the container.
            let origin = NSPoint::new(
                12.0 + index as f64 * spacing,
                window.frame().size.height - height / 2.0 - NSView::frame(button).size.height / 2.0,
            );
            button.setFrameOrigin(parent.convertPoint_fromView(origin, None));
        }
        Ok(())
    })
}

#[cfg(feature = "e2e")]
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WindowControlsSnapshot {
    buttons: Vec<[f64; 4]>,
    visible: bool,
    window_number: isize,
}

#[cfg(feature = "e2e")]
#[tauri::command]
pub(crate) fn get_e2e_window_controls(
    window: tauri::WebviewWindow,
) -> Result<WindowControlsSnapshot, String> {
    if window.label() != "main" {
        return Err("Only the editor has inline window controls".into());
    }
    let pointer = window.ns_window().map_err(|error| error.to_string())? as usize;
    dispatch2::run_on_main(|_| {
        // SAFETY: borrowed live Tauri window, accessed on the main thread.
        let window = unsafe { &*(pointer as *const NSWindow) };
        let buttons = [
            NSWindowButton::CloseButton,
            NSWindowButton::MiniaturizeButton,
            NSWindowButton::ZoomButton,
        ]
        .into_iter()
        .map(|kind| {
            window
                .standardWindowButton(kind)
                .ok_or("Missing native window button")
        })
        .collect::<Result<Vec<_>, _>>()?;
        let visible = buttons
            .iter()
            .all(|button| !button.isHiddenOrHasHiddenAncestor());
        let buttons = buttons
            .iter()
            .map(|button| {
                let rect = button.convertRect_toView(button.bounds(), None);
                [
                    rect.origin.x,
                    window.frame().size.height - rect.origin.y - rect.size.height,
                    rect.size.width,
                    rect.size.height,
                ]
            })
            .collect();
        Ok(WindowControlsSnapshot {
            buttons,
            visible,
            window_number: window.windowNumber(),
        })
    })
}

#[cfg(feature = "e2e")]
#[tauri::command]
pub(crate) fn set_e2e_fullscreen(
    window: tauri::WebviewWindow,
    fullscreen: bool,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Only the editor can test inline window controls".into());
    }
    window
        .set_fullscreen(fullscreen)
        .map_err(|error| error.to_string())
}
