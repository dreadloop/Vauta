use objc2::rc::autoreleasepool;
use objc2::runtime::{AnyClass, AnyObject, Bool, Imp, ProtocolObject, Sel};
use objc2::sel;
#[cfg(feature = "e2e")]
use objc2_app_kit::NSPasteboardNameDrag;
use objc2_app_kit::{NSDragOperation, NSDraggingInfo, NSPasteboard, NSPasteboardTypeFileURL};
#[cfg(any(feature = "e2e", test))]
use objc2_foundation::NSArray;
use objc2_foundation::NSURL;
use std::collections::VecDeque;
use std::path::Path;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::Emitter;
use unicode_normalization::UnicodeNormalization;

// Visit one URL at a time so hover classification does not retain a path list.
fn visit_paths(board: &NSPasteboard, mut visit: impl FnMut(String)) -> Result<(), String> {
    let count = board.changeCount();
    let items = board
        .pasteboardItems()
        .ok_or("The dropped files are unavailable")?;
    if items.is_empty() || items.count() > crate::MAX_IMPORTED_TRACKS {
        return Err("Drop between 1 and 50,000 local files or folders".to_string());
    }
    let mut bytes = 0usize;
    for item in &items {
        let value = item
            .stringForType(unsafe { NSPasteboardTypeFileURL })
            .ok_or("Only local files and folders can be dropped")?;
        if value.length() > 32_768 {
            return Err("A dropped file reference is too long.".to_string());
        }
        let url = NSURL::URLWithString(&value).ok_or("A dropped file reference is invalid.")?;
        if !url.isFileURL()
            || url.host().is_some_and(|host| {
                let host = host.to_string();
                !host.is_empty() && host != "localhost"
            })
        {
            return Err("Drop local files or folders.".to_string());
        }
        let path = url
            .path()
            .ok_or("The dropped file reference has no path.")?
            .to_string();
        if !Path::new(&path).is_absolute() || path.contains('\0') {
            return Err("A dropped file path is invalid.".to_string());
        }
        bytes = bytes.saturating_add(path.len());
        if bytes > crate::MAX_NATIVE_REQUEST_BYTES {
            return Err("The dropped file paths exceed the 64 MiB text limit.".to_string());
        }
        visit(path);
    }
    if board.changeCount() != count {
        return Err("The dragged files changed while Vauta read them. Drop them again.".into());
    }
    Ok(())
}

fn captured_paths(board: &NSPasteboard) -> Result<Vec<String>, String> {
    let mut paths = Vec::new();
    visit_paths(board, |path| paths.push(path))?;
    Ok(paths)
}

fn has_image_file(board: &NSPasteboard) -> bool {
    let mut found = false;
    let valid = visit_paths(board, |path| {
        found |= Path::new(&path)
            .file_name()
            .and_then(|name| name.to_str())
            .and_then(|name| name.rsplit_once('.').map(|(_, ext)| ext))
            .is_some_and(|ext| {
                ["bmp", "png", "jpg", "jpeg", "webp"]
                    .iter()
                    .any(|supported| ext.eq_ignore_ascii_case(supported))
            });
    })
    .is_ok();
    valid && found
}

fn match_file_names(paths: &[String], file_names: &[String]) -> Result<(), String> {
    if file_names.is_empty() || file_names.len() > crate::MAX_IMPORTED_TRACKS {
        return Err("Drop between 1 and 50,000 local files or folders".into());
    }
    crate::validate_request_strings(file_names.iter().map(String::as_str))?;
    let actual = paths
        .iter()
        .map(|path| {
            Path::new(path)
                .file_name()
                .and_then(|name| name.to_str())
                .ok_or("A dropped filename is invalid.")
        })
        .collect::<Result<Vec<_>, _>>()?;
    // AppKit file URLs can expose decomposed filenames while WebKit reports
    // composed names. Compare canonical Unicode forms without changing paths.
    let mut actual = actual
        .into_iter()
        .map(|name| name.nfc().collect::<String>())
        .collect::<Vec<_>>();
    let mut expected = file_names
        .iter()
        .map(|name| name.nfc().collect::<String>())
        .collect::<Vec<_>>();
    actual.sort_unstable();
    expected.sort_unstable();
    if actual != expected {
        return Err(
            "The dragged files changed before the drop could be read. Drop them again.".to_string(),
        );
    }
    Ok(())
}

// A browser drop follows each accepted native file drop. Capture the actual
// NSDraggingInfo pasteboard before WebKit releases it; the named drag pasteboard
// is not necessarily that pasteboard. Consume snapshots in IPC/drop order.
struct Snapshot {
    id: u64,
    created: Instant,
    paths: Result<Vec<String>, String>,
}
#[derive(Default)]
struct DropInbox {
    next_id: u64,
    bytes: usize,
    discarded: usize,
    snapshots: VecDeque<Snapshot>,
}
impl DropInbox {
    fn push(&mut self, mut paths: Result<Vec<String>, String>) -> u64 {
        let mut bytes = paths
            .as_ref()
            .map_or(0, |paths| paths.iter().map(String::len).sum());
        if self.snapshots.len() >= 32
            || self.bytes.saturating_add(bytes) > crate::MAX_NATIVE_REQUEST_BYTES
        {
            // Keep one rejection per discarded browser drop, without retaining
            // its paths. Otherwise an older IPC can consume a later snapshot
            // whose filename happens to match but belongs to a different file.
            self.discarded = self.discarded.saturating_add(self.snapshots.len());
            self.snapshots.clear();
            self.bytes = 0;
            bytes = 0;
            paths = Err("Too many pending file drops. Drop the files again.".into());
        }
        self.next_id = self.next_id.wrapping_add(1);
        let id = self.next_id;
        self.bytes += bytes;
        self.snapshots.push_back(Snapshot {
            id,
            created: Instant::now(),
            paths,
        });
        id
    }
    fn remove(&mut self, id: u64) {
        if let Some(index) = self.snapshots.iter().position(|snapshot| snapshot.id == id) {
            let snapshot = self.snapshots.remove(index).unwrap();
            self.bytes -= snapshot
                .paths
                .as_ref()
                .map_or(0, |paths| paths.iter().map(String::len).sum());
        }
    }
    fn take(&mut self, file_names: &[String]) -> Result<Vec<String>, String> {
        if self.discarded > 0 {
            self.discarded -= 1;
            return Err("Too many pending file drops. Drop the files again.".into());
        }
        let snapshot = self
            .snapshots
            .pop_front()
            .ok_or("The dropped files are unavailable. Drop them again.")?;
        self.bytes -= snapshot
            .paths
            .as_ref()
            .map_or(0, |paths| paths.iter().map(String::len).sum());
        if snapshot.created.elapsed() > Duration::from_secs(30) {
            return Err("The file drop expired. Drop the files again.".into());
        }
        let paths = snapshot.paths?;
        match_file_names(&paths, file_names)?;
        Ok(paths)
    }
}
static DROP_INBOX: Mutex<DropInbox> = Mutex::new(DropInbox {
    next_id: 0,
    bytes: 0,
    discarded: 0,
    snapshots: VecDeque::new(),
});
type DropImplementation =
    unsafe extern "C-unwind" fn(&AnyObject, Sel, &ProtocolObject<dyn NSDraggingInfo>) -> Bool;
static ORIGINAL_DROP: OnceLock<DropImplementation> = OnceLock::new();
type EnterImplementation = unsafe extern "C-unwind" fn(
    &AnyObject,
    Sel,
    &ProtocolObject<dyn NSDraggingInfo>,
) -> NSDragOperation;
type ExitImplementation =
    unsafe extern "C-unwind" fn(&AnyObject, Sel, &ProtocolObject<dyn NSDraggingInfo>);
static ORIGINAL_ENTER: OnceLock<EnterImplementation> = OnceLock::new();
static ORIGINAL_EXIT: OnceLock<ExitImplementation> = OnceLock::new();
static MAIN_WEBVIEW: AtomicUsize = AtomicUsize::new(0);
static MAIN_WINDOW: OnceLock<tauri::WebviewWindow> = OnceLock::new();
static HINT_SESSION: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ArtworkDragHint {
    session_id: u64,
    phase: &'static str,
    has_image_file: bool,
}

fn emit_hint(phase: &'static str, has_image_file: bool) {
    let session_id = if phase == "enter" {
        HINT_SESSION.fetch_add(1, Ordering::Relaxed) + 1
    } else {
        HINT_SESSION.load(Ordering::Relaxed)
    };
    if let Some(window) = MAIN_WINDOW.get() {
        let _ = window.emit_to(
            "main",
            "artwork-drag-hint",
            ArtworkDragHint {
                session_id,
                phase,
                has_image_file,
            },
        );
    }
}

unsafe extern "C-unwind" fn enter_drag(
    this: &AnyObject,
    cmd: Sel,
    info: &ProtocolObject<dyn NSDraggingInfo>,
) -> NSDragOperation {
    if this as *const AnyObject as usize == MAIN_WEBVIEW.load(Ordering::Relaxed) {
        let image = autoreleasepool(|_| has_image_file(&info.draggingPasteboard()));
        emit_hint("enter", image);
    }
    // Installation validates and stores all original implementations first.
    unsafe { ORIGINAL_ENTER.get().unwrap()(this, cmd, info) }
}

unsafe extern "C-unwind" fn exit_drag(
    this: &AnyObject,
    cmd: Sel,
    info: &ProtocolObject<dyn NSDraggingInfo>,
) {
    if this as *const AnyObject as usize == MAIN_WEBVIEW.load(Ordering::Relaxed) {
        emit_hint("leave", false);
    }
    unsafe { ORIGINAL_EXIT.get().unwrap()(this, cmd, info) }
}

unsafe extern "C-unwind" fn perform_drop(
    this: &AnyObject,
    cmd: Sel,
    info: &ProtocolObject<dyn NSDraggingInfo>,
) -> Bool {
    // AppKit invokes NSDraggingDestination on the main thread. No native object
    // escapes this call, and no runtime lock is held while forwarding to WebKit.
    let Some(original) = ORIGINAL_DROP.get() else {
        return Bool::NO;
    };
    if this as *const AnyObject as usize != MAIN_WEBVIEW.load(Ordering::Relaxed) {
        return unsafe { original(this, cmd, info) };
    }
    emit_hint("drop", false);
    let board = info.draggingPasteboard();
    let id = autoreleasepool(|_| {
        // Text/link/image-data drags have no browser FileList to consume a
        // snapshot. They must not leave an entry ahead of the next Finder drop.
        let has_files = board.pasteboardItems().is_some_and(|items| {
            items
                .iter()
                .any(|item| item.stringForType(NSPasteboardTypeFileURL).is_some())
        });
        has_files
            .then(|| {
                DROP_INBOX
                    .lock()
                    .ok()
                    .map(|mut inbox| inbox.push(captured_paths(&board)))
            })
            .flatten()
    });
    let accepted = unsafe { original(this, cmd, info) };
    if !accepted.as_bool() {
        if let Some(id) = id {
            if let Ok(mut inbox) = DROP_INBOX.lock() {
                inbox.remove(id);
            }
        }
    }
    accepted
}

pub(crate) fn install(window: &tauri::WebviewWindow) -> Result<(), tauri::Error> {
    let main_window = window.clone();
    window.with_webview(move |webview| {
        // Tauri supplies the live main-thread WKWebView. KVO may wrap its class;
        // validate the actual selector ABI instead of assuming a class name.
        let object = unsafe { &*webview.inner().cast::<AnyObject>() };
        if let Err(error) = unsafe { install_reader(object, main_window) } {
            eprintln!("Could not install the native file-drop reader: {error}");
        }
    })
}

unsafe fn install_reader(object: &AnyObject, window: tauri::WebviewWindow) -> Result<(), String> {
    let class = object.class();
    unsafe { install_drop_reader(class, &ORIGINAL_DROP) }?;
    MAIN_WEBVIEW.store(object as *const AnyObject as usize, Ordering::Relaxed);
    MAIN_WINDOW
        .set(window)
        .map_err(|_| "Native drag window already installed")?;
    // Hover is optional. Missing or incompatible hover methods must not disable
    // the existing release-time snapshot reader.
    if let Err(error) = unsafe { install_hover_reader(class) } {
        eprintln!("Could not install the artwork drag preview: {error}");
    }
    Ok(())
}

unsafe fn install_drop_reader(
    class: &AnyClass,
    original_drop: &OnceLock<DropImplementation>,
) -> Result<(), String> {
    class
        .verify_sel::<(&ProtocolObject<dyn NSDraggingInfo>,), Bool>(sel!(performDragOperation:))
        .map_err(|error| error.to_string())?;
    let method = class
        .instance_method(sel!(performDragOperation:))
        .ok_or("Missing native file-drop method")?;
    // AppKit/KVO retain the original class and layout. Setup and destination
    // callbacks run on the main thread. Store the ABI-verified original first.
    original_drop
        .set(unsafe { std::mem::transmute::<Imp, DropImplementation>(method.implementation()) })
        .map_err(|_| "Native file-drop reader already installed")?;
    unsafe {
        method.set_implementation(std::mem::transmute::<DropImplementation, Imp>(perform_drop));
    }
    Ok(())
}

unsafe fn install_hover_reader(class: &AnyClass) -> Result<(), String> {
    class
        .verify_sel::<(&ProtocolObject<dyn NSDraggingInfo>,), NSDragOperation>(
            sel!(draggingEntered:),
        )
        .map_err(|error| error.to_string())?;
    class
        .verify_sel::<(&ProtocolObject<dyn NSDraggingInfo>,), ()>(sel!(draggingExited:))
        .map_err(|error| error.to_string())?;
    let enter = class
        .instance_method(sel!(draggingEntered:))
        .ok_or("Missing native drag-entry method")?;
    let exit = class
        .instance_method(sel!(draggingExited:))
        .ok_or("Missing native drag-exit method")?;
    ORIGINAL_ENTER
        .set(unsafe { std::mem::transmute::<Imp, EnterImplementation>(enter.implementation()) })
        .map_err(|_| "Native drag-entry reader already installed")?;
    ORIGINAL_EXIT
        .set(unsafe { std::mem::transmute::<Imp, ExitImplementation>(exit.implementation()) })
        .map_err(|_| "Native drag-exit reader already installed")?;
    unsafe {
        enter.set_implementation(std::mem::transmute::<EnterImplementation, Imp>(enter_drag));
        exit.set_implementation(std::mem::transmute::<ExitImplementation, Imp>(exit_drag));
    }
    Ok(())
}

#[cfg(feature = "e2e")]
#[tauri::command]
pub(crate) fn set_e2e_artwork_drag_hint(
    window: tauri::WebviewWindow,
    phase: String,
    paths: Vec<String>,
) -> Result<(), String> {
    if window.label() != "main" || paths.len() > crate::MAX_IMPORTED_TRACKS {
        return Err("Invalid artwork drag hint".into());
    }
    crate::validate_request_strings(paths.iter().map(String::as_str))?;
    match phase.as_str() {
        "enter" => autoreleasepool(|_| {
            let board = NSPasteboard::pasteboardWithUniqueName();
            let result = put_paths(&board, &paths);
            let image = result.as_ref().is_ok_and(|_| has_image_file(&board));
            board.clearContents();
            result?;
            emit_hint("enter", image);
            Ok(())
        }),
        "leave" => {
            emit_hint("leave", false);
            Ok(())
        }
        _ => Err("Invalid artwork drag phase".into()),
    }
}

#[tauri::command]
pub(crate) fn read_macos_drop_paths(
    window: tauri::WebviewWindow,
    recovery: tauri::State<'_, crate::recovery::StartupRecoveryState>,
    file_names: Vec<String>,
) -> Result<Vec<String>, String> {
    if window.label() != "main" {
        return Err("Files can only be dropped in the editor".to_string());
    }
    // Consume even when editing is blocked so a rejected drop cannot become a
    // stale path snapshot for the next browser drop.
    let paths = DROP_INBOX
        .lock()
        .map_err(|_| "Vauta cannot read the dropped files. Drop them again.")?
        .take(&file_names);
    recovery.ensure_ready()?;
    paths
}

#[cfg(feature = "e2e")]
#[tauri::command]
pub(crate) fn set_e2e_drop_paths(paths: Vec<String>) -> Result<(), String> {
    if paths.len() > crate::MAX_IMPORTED_TRACKS {
        return Err("Too many test drop paths".to_string());
    }
    crate::validate_request_strings(paths.iter().map(String::as_str))?;
    autoreleasepool(|_| {
        let board = NSPasteboard::pasteboardWithName(unsafe { NSPasteboardNameDrag });
        put_paths(&board, &paths)?;
        DROP_INBOX
            .lock()
            .map_err(|_| "Vauta cannot read the dropped files. Drop them again.")?
            .push(captured_paths(&board));
        Ok(())
    })
}

#[cfg(any(feature = "e2e", test))]
fn put_paths(board: &NSPasteboard, paths: &[String]) -> Result<(), String> {
    use objc2::runtime::ProtocolObject;
    use objc2_app_kit::NSPasteboardItem;
    use objc2_foundation::NSString;
    let items = paths
        .iter()
        .map(|path| {
            let item = NSPasteboardItem::new();
            let url = NSURL::fileURLWithPath(&NSString::from_str(path));
            let value = url.absoluteString().ok_or("Missing test file URL")?;
            if !item.setString_forType(&value, unsafe { NSPasteboardTypeFileURL }) {
                return Err("Could not set test drop URL");
            }
            Ok(ProtocolObject::from_retained(item))
        })
        .collect::<Result<Vec<_>, _>>()?;
    board.clearContents();
    if !board.writeObjects(&NSArray::from_retained_slice(&items)) {
        return Err("Could not prepare test drop files".to_string());
    }
    Ok(())
}

#[cfg(feature = "e2e")]
#[tauri::command]
pub(crate) fn set_e2e_artwork_zoom(window: tauri::WebviewWindow, zoom: f64) -> Result<(), String> {
    if window.label() != "main" || !zoom.is_finite() || !(0.5..=2.0).contains(&zoom) {
        return Err("Invalid artwork test zoom".to_string());
    }
    window.set_zoom(zoom).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn prepared(board: &NSPasteboard, paths: &[String]) {
        put_paths(board, paths).unwrap_or_else(|error| {
            panic!("{error}; {}", crate::pasteboard_test_lock::describe(board))
        });
    }
    fn checked_paths(board: &NSPasteboard, names: &[String]) -> Result<Vec<String>, String> {
        let paths = captured_paths(board)?;
        match_file_names(&paths, names)?;
        Ok(paths)
    }
    #[test]
    fn artwork_hover_classifies_bounded_local_file_urls_without_creating_drop_snapshots() {
        let _pasteboard = crate::pasteboard_test_lock::acquire();
        autoreleasepool(|_| {
            let board = NSPasteboard::pasteboardWithUniqueName();
            for extension in ["bmp", "PNG", "JpG", "jpeg", "WebP"] {
                prepared(&board, &[format!("/tmp/.{extension}")]);
                assert!(has_image_file(&board));
                prepared(
                    &board,
                    &["/tmp/audio.mp3".into(), format!("/tmp/Café #%.{extension}")],
                );
                assert!(has_image_file(&board));
            }
            for paths in [
                vec![],
                vec!["/tmp/audio.flac".into()],
                vec!["/tmp/art.gif".into()],
                vec!["/tmp/art.png.txt".into()],
            ] {
                prepared(&board, &paths);
                assert!(!has_image_file(&board));
            }
            board.clearContents();
            assert!(!has_image_file(&board));
        });
    }
    #[test]
    fn optional_hover_hook_failure_preserves_installed_drop_reader() {
        use objc2::runtime::{ClassBuilder, NSObject};
        use objc2::ClassType;
        unsafe extern "C-unwind" fn original(
            _this: &AnyObject,
            _cmd: Sel,
            _info: *const ProtocolObject<dyn NSDraggingInfo>,
        ) -> Bool {
            Bool::YES
        }
        for (name, incompatible_hover) in [
            (c"VautaDropWithoutHoverTests", false),
            (c"VautaDropWithIncompatibleHoverTests", true),
        ] {
            let mut builder = ClassBuilder::new(name, NSObject::class()).unwrap();
            unsafe {
                builder.add_method(
                    sel!(performDragOperation:),
                    original as unsafe extern "C-unwind" fn(_, _, _) -> _,
                );
                if incompatible_hover {
                    // BOOL is incompatible with NSDragOperation's NSUInteger ABI.
                    builder.add_method(
                        sel!(draggingEntered:),
                        original as unsafe extern "C-unwind" fn(_, _, _) -> _,
                    );
                }
            }
            let class = builder.register();
            let saved = OnceLock::new();
            unsafe { install_drop_reader(class, &saved) }.unwrap();
            assert!(unsafe { install_hover_reader(class) }.is_err());
            assert_eq!(
                *saved.get().unwrap() as usize,
                original as *const () as usize
            );
            assert_eq!(
                class
                    .instance_method(sel!(performDragOperation:))
                    .unwrap()
                    .implementation() as usize,
                perform_drop as *const () as usize,
                "Optional hook failure must leave the release reader installed"
            );
        }
    }
    #[test]
    fn drop_snapshots_are_consumed_once_in_order_and_bounded() {
        let mut inbox = DropInbox::default();
        let first = inbox.push(Ok(vec!["/tmp/a.png".into()]));
        inbox.push(Ok(vec!["/tmp/b.png".into()]));
        assert!(inbox.take(&["wrong.png".into()]).is_err());
        inbox.remove(first);
        assert_eq!(inbox.take(&["b.png".into()]).unwrap(), ["/tmp/b.png"]);
        assert!(inbox.take(&["b.png".into()]).is_err());
        assert_eq!(inbox.bytes, 0);
        for _ in 0..33 {
            inbox.push(Ok(vec!["/tmp/a.png".into()]));
        }
        assert_eq!(inbox.snapshots.len(), 1);
        for _ in 0..33 {
            assert!(inbox.take(&["a.png".into()]).is_err());
        }
        assert!(inbox.snapshots.is_empty());
        assert_eq!(inbox.discarded, 0);
        inbox.push(Ok(vec!["/tmp/a.png".into()]));
        inbox.snapshots.front_mut().unwrap().created = Instant::now() - Duration::from_secs(31);
        assert!(inbox.take(&["a.png".into()]).is_err());
        assert_eq!(inbox.bytes, 0);
    }
    #[test]
    fn overflow_rejects_each_discarded_drop_before_serving_a_later_same_named_file() {
        let mut inbox = DropInbox::default();
        for _ in 0..32 {
            inbox.push(Ok(vec!["/old/cover.png".into()]));
        }
        inbox.push(Ok(vec!["/overflow/cover.png".into()]));
        inbox.push(Ok(vec!["/later/cover.png".into()]));
        for _ in 0..33 {
            assert!(
                inbox.take(&["cover.png".into()]).is_err(),
                "A discarded browser drop must not consume a later same-named file"
            );
        }
        assert_eq!(
            inbox.take(&["cover.png".into()]).unwrap(),
            ["/later/cover.png"]
        );
        assert!(inbox.take(&["cover.png".into()]).is_err());
        assert_eq!(inbox.bytes, 0);
    }
    #[test]
    fn drop_paths_match_the_browser_file_list_and_preserve_unicode_and_folders() {
        let _pasteboard = crate::pasteboard_test_lock::acquire();
        autoreleasepool(|_| {
            let board = NSPasteboard::pasteboardWithUniqueName();
            let paths = vec![
                "/tmp/Cafe\u{301} #%.PNG".to_string(),
                "/tmp/Music folder".to_string(),
            ];
            prepared(&board, &paths);
            let checked = checked_paths(&board, &["Music folder".into(), "Café #%.PNG".into()])
                .unwrap_or_else(|error| {
                    panic!("{error}; {}", crate::pasteboard_test_lock::describe(&board))
                });
            assert_eq!(checked, paths);
            assert!(checked_paths(&board, &["Wrong.png".into(), "Music folder".into()]).is_err());
            assert!(checked_paths(&board, &["Café #%.PNG".into()]).is_err());
            assert!(checked_paths(&board, &[]).is_err());
            assert!(
                checked_paths(&board, &vec!["x".into(); crate::MAX_IMPORTED_TRACKS + 1]).is_err()
            );
            board.clearContents();
        });
    }
    #[test]
    fn drop_paths_reject_remote_urls_and_oversized_urls() {
        let _pasteboard = crate::pasteboard_test_lock::acquire();
        use objc2::runtime::ProtocolObject;
        use objc2_app_kit::NSPasteboardItem;
        use objc2_foundation::NSString;
        autoreleasepool(|_| {
            let board = NSPasteboard::pasteboardWithUniqueName();
            for url in [
                "https://example.com/a.png".to_string(),
                "file://example.com/a.png".to_string(),
                format!("file:///tmp/{}", "x".repeat(32_769)),
            ] {
                let item = NSPasteboardItem::new();
                assert!(item.setString_forType(&NSString::from_str(&url), unsafe {
                    NSPasteboardTypeFileURL
                }));
                board.clearContents();
                assert!(
                    board.writeObjects(&NSArray::arrayWithObject(ProtocolObject::from_ref(&*item))),
                    "{}",
                    crate::pasteboard_test_lock::describe(&board)
                );
                assert!(checked_paths(&board, &["a.png".into()]).is_err());
                assert!(!has_image_file(&board));
                // NSPasteboardItems cannot be written twice. Prepare fresh items
                // for the image-first validation case on this isolated board.
                let invalid = NSPasteboardItem::new();
                assert!(
                    invalid.setString_forType(&NSString::from_str(&url), unsafe {
                        NSPasteboardTypeFileURL
                    })
                );
                let image = NSPasteboardItem::new();
                assert!(image
                    .setString_forType(&NSString::from_str("file:///tmp/art.png"), unsafe {
                        NSPasteboardTypeFileURL
                    }));
                board.clearContents();
                assert!(
                    board.writeObjects(&NSArray::from_slice(&[
                        ProtocolObject::from_ref(&*image),
                        ProtocolObject::from_ref(&*invalid),
                    ])),
                    "{}",
                    crate::pasteboard_test_lock::describe(&board)
                );
                assert!(
                    !has_image_file(&board),
                    "An image cannot bypass validation of later items"
                );
            }
            board.clearContents();
        });
    }
}
