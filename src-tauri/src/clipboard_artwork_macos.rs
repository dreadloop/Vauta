use objc2::rc::autoreleasepool;
use objc2_app_kit::{NSPasteboard, NSPasteboardTypeFileURL};
use objc2_foundation::{NSArray, NSURL};
use std::path::PathBuf;

// Finder offers both a file URL and a TIFF representation of the file's icon.
// A file reference is authoritative: invalid/multiple references must not fall
// back to pasting the icon. Ordinary copied bitmap images have no file URL.
fn file_source(pasteboard: &NSPasteboard) -> Result<Option<PathBuf>, String> {
    let file_type = unsafe { NSPasteboardTypeFileURL };
    if pasteboard
        .availableTypeFromArray(&NSArray::arrayWithObject(file_type))
        .is_none()
    {
        return Ok(None);
    }
    let count = pasteboard.changeCount();
    let items = pasteboard
        .pasteboardItems()
        .ok_or("Could not read the copied cover-art file.")?;
    if items.count() != 1 {
        return Err("Copy exactly one artwork file before pasting".to_string());
    }
    let value = items
        .objectAtIndex(0)
        .stringForType(file_type)
        .ok_or("Could not read the copied cover-art file reference.")?;
    // Bound URL parsing and owned path text independently of encoded image limits.
    if value.length() > 32_768 {
        return Err("The copied cover-art file reference is too long.".to_string());
    }
    let url =
        NSURL::URLWithString(&value).ok_or("The copied cover-art file reference is invalid.")?;
    if !url.isFileURL()
        || url.host().is_some_and(|host| {
            let host = host.to_string();
            !host.is_empty() && host != "localhost"
        })
    {
        return Err("Copy a local cover-art file before pasting.".to_string());
    }
    let path = url
        .path()
        .ok_or("The copied cover-art reference has no file path.")?;
    if pasteboard.changeCount() != count {
        return Err(
            "The clipboard changed while Vauta read the copied cover-art file. Copy it again."
                .to_string(),
        );
    }
    Ok(Some(PathBuf::from(path.to_string())))
}

fn change_count_of(pasteboard: &NSPasteboard) -> i64 {
    pasteboard.changeCount() as i64
}

pub(crate) fn change_count() -> i64 {
    autoreleasepool(|_| change_count_of(&NSPasteboard::generalPasteboard()))
}

pub(crate) fn paste_file_artwork() -> Result<Option<String>, String> {
    autoreleasepool(|_| {
        let Some(path) = file_source(&NSPasteboard::generalPasteboard())? else {
            return Ok(None);
        };
        let path =
            crate::artwork::validated_dropped_image_path(path.to_string_lossy().into_owned())?;
        crate::artwork::convert_to_jpeg(&crate::artwork::read_artwork_file(path)?).map(Some)
    })
}

#[cfg(feature = "e2e")]
pub(crate) fn set_file_clipboard(paths: &[String]) -> Result<(), String> {
    use objc2::runtime::ProtocolObject;
    use objc2_app_kit::{NSPasteboardItem, NSPasteboardTypeTIFF};
    use objc2_foundation::NSString;
    autoreleasepool(|_| {
        let board = NSPasteboard::generalPasteboard();
        let icon = board
            .dataForType(unsafe { NSPasteboardTypeTIFF })
            .ok_or("The test clipboard icon is unavailable")?;
        let mut objects = Vec::new();
        for path in paths {
            let item = NSPasteboardItem::new();
            let url = NSURL::fileURLWithPath(&NSString::from_str(path));
            let value = url.absoluteString().ok_or("Missing file URL")?;
            if !item.setString_forType(&value, unsafe { NSPasteboardTypeFileURL })
                || !item.setData_forType(&icon, unsafe { NSPasteboardTypeTIFF })
            {
                return Err("Could not prepare the test clipboard file".to_string());
            }
            objects.push(ProtocolObject::from_retained(item));
        }
        board.clearContents();
        if !board.writeObjects(&NSArray::from_retained_slice(&objects)) {
            return Err("Could not install the test clipboard files".to_string());
        }
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use objc2::{rc::Retained, runtime::ProtocolObject};
    use objc2_app_kit::NSPasteboardItem;
    use objc2_foundation::NSString;

    fn item(value: &str) -> Retained<NSPasteboardItem> {
        let item = NSPasteboardItem::new();
        assert!(item.setString_forType(&NSString::from_str(value), unsafe {
            NSPasteboardTypeFileURL
        }));
        item
    }

    fn put(board: &NSPasteboard, urls: &[&str]) {
        board.clearContents();
        let objects = urls
            .iter()
            .map(|url| ProtocolObject::from_retained(item(url)))
            .collect::<Vec<_>>();
        assert!(
            board.writeObjects(&NSArray::from_retained_slice(&objects)),
            "{}",
            crate::pasteboard_test_lock::describe(board)
        );
    }

    #[test]
    fn clipboard_file_urls_decode_paths_and_reject_ambiguous_or_remote_sources() {
        let _pasteboard = crate::pasteboard_test_lock::acquire();
        autoreleasepool(|_| {
            let board = NSPasteboard::pasteboardWithUniqueName();
            board.clearContents();
            assert!(file_source(&board).unwrap().is_none());
            put(&board, &["file:///tmp/Caf%C3%A9%20%23%25.png"]);
            assert_eq!(
                file_source(&board).unwrap(),
                Some(PathBuf::from("/tmp/Café #%.png"))
            );
            for url in [
                "https://example.com/cover.png",
                "file://example.com/cover.png",
            ] {
                put(&board, &[url]);
                assert!(file_source(&board).is_err());
            }
            put(&board, &["file:///tmp/a.png", "file:///tmp/b.png"]);
            assert!(file_source(&board).unwrap_err().contains("exactly one"));
            put(&board, &[&format!("file:///tmp/{}", "x".repeat(32_769))]);
            assert!(file_source(&board).unwrap_err().contains("too long"));
            board.clearContents();
        });
    }

    #[test]
    fn change_count_advances_with_every_clipboard_write() {
        let _pasteboard = crate::pasteboard_test_lock::acquire();
        autoreleasepool(|_| {
            let board = NSPasteboard::pasteboardWithUniqueName();
            let before = change_count_of(&board);
            put(&board, &["file:///tmp/a.png"]);
            let after_first = change_count_of(&board);
            assert!(after_first > before);
            assert_eq!(change_count_of(&board), after_first);
            put(&board, &["file:///tmp/a.png"]);
            assert!(change_count_of(&board) > after_first);
            board.clearContents();
        });
    }
}
