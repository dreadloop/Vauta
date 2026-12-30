//! Turns off the web browser's own keys in Vauta's windows.
//!
//! WebView2 keeps Edge's shortcuts, so F5 would reload the page and discard
//! unsaved edits, F3 would open a second Find bar, and Ctrl+P would print. Keys
//! still reach the page, and copying, pasting, and moving in text are unaffected.

use tauri::webview::PlatformWebview;
use webview2_com::{
    AcceleratorKeyPressedEventHandler,
    Microsoft::Web::WebView2::Win32::ICoreWebView2AcceleratorKeyPressedEventArgs2,
};
use windows::core::Interface;

pub(crate) fn disable(window: &tauri::WebviewWindow) -> Result<(), String> {
    window
        .with_webview(|webview| {
            if let Err(error) = watch(&webview) {
                eprintln!("Could not turn off the browser's keys: {error}");
            }
        })
        .map_err(|error| error.to_string())
}

// The matching WebView2 setting waits for the next page load, and the page has
// already started loading here, so this decides each key as it is pressed.
fn watch(webview: &PlatformWebview) -> windows::core::Result<()> {
    let handler = AcceleratorKeyPressedEventHandler::create(Box::new(|_, args| {
        if let Some(args) = args {
            // SAFETY: WebView2 calls this on the window's thread with live arguments.
            unsafe {
                args.cast::<ICoreWebView2AcceleratorKeyPressedEventArgs2>()?
                    .SetIsBrowserAcceleratorKeyEnabled(false)?;
            }
        }
        Ok(())
    }));
    let mut token = 0;
    // SAFETY: with_webview runs this on the thread that owns the controller.
    unsafe {
        webview
            .controller()
            .add_AcceleratorKeyPressed(&handler, &mut token)
    }
}
