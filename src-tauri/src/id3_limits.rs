//! Bound decoded ID3 data before passing an immutable tag snapshot to the parser.
use flate2::read::ZlibDecoder;
use id3::{no_tag_ok, Tag, TagLike};
use std::{
    borrow::Cow,
    fs::File,
    io::{self, Cursor, Read},
    path::Path,
};

const MAX_DEPTH: usize = 16;
const MAX_FRAMES: usize = 65_536;
const FRAME_OVERHEAD: usize = 256;

fn invalid() -> String {
    "Could not read ID3 tags: malformed frame or extended header".to_string()
}

fn exceeded() -> String {
    "Decoded ID3 metadata exceeds the 128 MiB limit.".to_string()
}

fn synchsafe(bytes: &[u8]) -> Result<usize, String> {
    if bytes.iter().any(|byte| byte & 0x80 != 0) {
        return Err(invalid());
    }
    Ok(bytes
        .iter()
        .fold(0, |size, byte| (size << 7) | usize::from(*byte)))
}

fn deunsynchronise(bytes: &[u8]) -> Vec<u8> {
    let mut result = Vec::with_capacity(bytes.len());
    let mut previous_ff = false;
    for &byte in bytes {
        if previous_ff && byte == 0 {
            previous_ff = false;
            continue;
        }
        result.push(byte);
        previous_ff = byte == 0xff;
    }
    result
}

struct Budget {
    remaining: usize,
    frames: usize,
}

impl Budget {
    fn charge(&mut self, bytes: usize) -> Result<(), String> {
        self.remaining = self.remaining.checked_sub(bytes).ok_or_else(exceeded)?;
        Ok(())
    }
}

fn after_string(bytes: &[u8]) -> Result<&[u8], String> {
    let end = bytes
        .iter()
        .position(|byte| *byte == 0)
        .ok_or_else(invalid)?;
    Ok(&bytes[end + 1..])
}

/// Splits the first frame, with its header, from the frames that follow it.
fn split_frame(bytes: &[u8], version: u8) -> Result<(&[u8], &[u8]), String> {
    let header_length = frame_header_length(version);
    let header = bytes.get(..header_length).ok_or_else(invalid)?;
    let size = match version {
        2 => header[3..6]
            .iter()
            .fold(0, |size, byte| (size << 8) | usize::from(*byte)),
        3 => u32::from_be_bytes(header[4..8].try_into().unwrap()) as usize,
        4 => synchsafe(&header[4..8])?,
        _ => return Err(invalid()),
    };
    let end = header_length.checked_add(size).ok_or_else(invalid)?;
    bytes.split_at_checked(end).ok_or_else(invalid)
}

fn frame_header_length(version: u8) -> usize {
    if version == 2 {
        6
    } else {
        10
    }
}

fn validate_frames(
    mut bytes: &[u8],
    version: u8,
    depth: usize,
    budget: &mut Budget,
) -> Result<(), String> {
    if depth > MAX_DEPTH {
        return Err("ID3 chapter nesting exceeds the 16-level limit.".to_string());
    }
    while !bytes.is_empty() && bytes[0] != 0 {
        let (frame, rest) = split_frame(bytes, version)?;
        let (header, mut content) = frame.split_at(frame_header_length(version));
        bytes = rest;
        budget.frames += 1;
        if budget.frames > MAX_FRAMES {
            return Err("ID3 metadata contains more than 65,536 frames.".to_string());
        }
        budget.charge(FRAME_OVERHEAD)?;
        let flags = if version == 2 { 0 } else { header[9] };
        if (version == 3 && flags & 0x60 != 0) || (version == 4 && flags & 0x44 != 0) {
            return Err(
                "Could not read ID3 tags: encryption and grouping are unsupported".to_string(),
            );
        }
        let compressed = (version == 3 && flags & 0x80 != 0) || (version == 4 && flags & 0x08 != 0);
        if (version == 3 && compressed) || (version == 4 && flags & 1 != 0) {
            // Declared decoded lengths are untrusted. Count actual zlib output.
            content = content.get(4..).ok_or_else(invalid)?;
        }
        let mut decoded = if version == 4 && flags & 2 != 0 {
            Cow::Owned(deunsynchronise(content))
        } else {
            Cow::Borrowed(content)
        };
        let nested = version != 2 && matches!(&header[..4], b"CHAP" | b"CTOC");
        if compressed {
            // One extra byte distinguishes exact-budget output from overflow.
            let mut reader = ZlibDecoder::new(decoded.as_ref()).take(budget.remaining as u64 + 1);
            if nested {
                let mut expanded = Vec::new();
                reader
                    .read_to_end(&mut expanded)
                    .map_err(|error| format!("Could not decompress ID3 frame: {error}"))?;
                budget.charge(expanded.len())?;
                decoded = Cow::Owned(expanded);
            } else {
                let length = io::copy(&mut reader, &mut io::sink())
                    .map_err(|error| format!("Could not decompress ID3 frame: {error}"))?;
                budget.charge(length as usize)?;
            }
        } else {
            budget.charge(decoded.len())?;
        }
        if nested {
            let mut children = after_string(decoded.as_ref())?;
            if &header[..4] == b"CHAP" {
                children = children.get(16..).ok_or_else(invalid)?;
            } else {
                let count = *children.get(1).ok_or_else(invalid)?;
                children = children.get(2..).ok_or_else(invalid)?;
                for _ in 0..count {
                    children = after_string(children)?;
                }
            }
            validate_frames(children, version, depth + 1, budget)?;
        }
    }
    Ok(())
}

const UNSUPPORTED_V23_EXTENDED_HEADER: &str = "Could not read ID3 tags: Vauta cannot read ID3v2.3 tags with an extended header without losing existing tags. Re-save the tags in another tag editor, then open the file again.";

/// Checks the tag and returns its frames with any whole-tag unsynchronisation undone.
fn validate_snapshot(bytes: &[u8], limit: usize) -> Result<Cow<'_, [u8]>, String> {
    let header = bytes.get(..10).ok_or_else(invalid)?;
    let version = header[3];
    if !(2..=4).contains(&version) || (version == 2 && header[5] & 0x40 != 0) {
        return Err(
            "Could not read ID3 tags: unsupported tag version or whole-tag compression".to_string(),
        );
    }
    if version == 3 && header[5] & 0x40 != 0 {
        // ID3v2.3 sizes its extended header without the 4-byte size field, but
        // the locked parser reads it the ID3v2.4 way. It would skip too few
        // bytes, stop at what looks like padding, and return an empty tag that
        // a later save would write over the user's existing frames.
        return Err(UNSUPPORTED_V23_EXTENDED_HEADER.to_string());
    }
    let mut body = bytes.get(10..).ok_or_else(invalid)?;
    if version == 4 && header[5] & 0x40 != 0 {
        // Match the locked parser's extended-header framing before frame scanning.
        let size = synchsafe(body.get(..4).ok_or_else(invalid)?)?;
        if size < 6 {
            return Err(invalid());
        }
        body = body.get(size..).ok_or_else(invalid)?;
    }
    let body = if version != 4 && header[5] & 0x80 != 0 {
        Cow::Owned(deunsynchronise(body))
    } else {
        Cow::Borrowed(body)
    };
    validate_frames(
        &body,
        version,
        0,
        &mut Budget {
            remaining: limit,
            frames: 0,
        },
    )?;
    Ok(body)
}

/// Frames of which a tag may hold several that the parser treats as duplicates,
/// as (ID3v2.2 ID, later ID). It keeps only the last picture of each type, but a
/// tag may hold several, such as booklet pages. It keeps only the last timed
/// lyrics of each language and content type, ignoring their descriptions.
const REPEATABLE_FRAMES: [(&str, &str); 2] = [("PIC", "APIC"), ("SLT", "SYLT")];

/// Puts back frames the parser dropped, which a save would otherwise erase.
/// `frames` must have passed `validate_frames`.
fn restore_dropped_frames(tag: &mut Tag, frames: &[u8], version: u8) -> Result<(), String> {
    for (short_id, id) in REPEATABLE_FRAMES {
        let stored_id = if version == 2 { short_id } else { id };
        let mut stored = Vec::new();
        let mut remaining = frames;
        while !remaining.is_empty() && remaining[0] != 0 {
            let (frame, rest) = split_frame(remaining, version)?;
            if frame.starts_with(stored_id.as_bytes()) {
                stored.push(frame);
            }
            remaining = rest;
        }
        if tag.frames().filter(|frame| frame.id() == id).count() == stored.len() {
            continue;
        }
        tag.remove(id);
        for frame in stored {
            // Parsed as the only frame of its own tag, a frame has nothing to replace.
            let mut single = vec![b'I', b'D', b'3', version, 0, 0];
            single.extend((0..4).rev().map(|i| (frame.len() >> (i * 7)) as u8 & 0x7f));
            single.extend(frame);
            let mut parsed = Tag::read_from2(Cursor::new(single))
                .map_err(|error| format!("Could not read ID3 tags: {error}"))?;
            tag.extend(parsed.remove(id));
        }
    }
    Ok(())
}

pub(crate) fn read(path: &Path) -> Result<Option<Tag>, String> {
    let mut file = File::open(path).map_err(|error| format!("Could not read ID3 tags: {error}"))?;
    let mut header = [0; 10];
    if file.read_exact(&mut header).is_err() || &header[..3] != b"ID3" {
        // The legacy reader seeks only to its fixed-size trailer. Do not let a
        // second path read admit a different, unchecked ID3v2 header.
        return no_tag_ok(id3::v1::Tag::read_from(file).map(Into::into))
            .map_err(|error| format!("Could not read ID3 tags: {error}"));
    }
    let size = synchsafe(&header[6..])?;
    if size > crate::retained_bytes::MAX_PARSED_TAG_CACHE_BYTES {
        return Err("Stored ID3 metadata exceeds the 128 MiB limit.".to_string());
    }
    let length = size + header.len();
    if file
        .metadata()
        .map_err(|error| format!("Could not read ID3 tags: {error}"))?
        .len()
        < length as u64
    {
        return Err(invalid());
    }
    let mut snapshot = vec![0; length];
    snapshot[..10].copy_from_slice(&header);
    file.read_exact(&mut snapshot[10..])
        .map_err(|_| invalid())?;
    let frames = validate_snapshot(&snapshot, crate::retained_bytes::MAX_PARSED_TAG_CACHE_BYTES)?;
    let mut tag = Tag::read_from2(Cursor::new(&snapshot))
        .map_err(|error| format!("Could not read ID3 tags: {error}"))?;
    restore_dropped_frames(&mut tag, &frames, header[3])?;
    Ok(Some(tag))
}

#[cfg(test)]
mod tests {
    use super::*;
    use id3::{Encoder, TagLike, Version};
    use std::io::Write;

    fn encoded(tag: &Tag, version: Version, compressed: bool, unsynchronised: bool) -> Vec<u8> {
        let mut plain = Vec::new();
        Encoder::new()
            .version(version)
            .encode(tag, &mut plain)
            .unwrap();
        if !compressed {
            let mut result = Vec::new();
            Encoder::new()
                .version(version)
                .unsynchronisation(unsynchronised)
                .encode(tag, &mut result)
                .unwrap();
            return result;
        }
        // Encoder::compression does not currently set v2.3/v2.4 frame flags.
        // Build actual compressed frames so these tests exercise zlib ingress.
        let mut frames = Vec::new();
        let mut remaining = &plain[10..];
        while !remaining.is_empty() {
            let header = &remaining[..10];
            let size = if version == Version::Id3v23 {
                u32::from_be_bytes(header[4..8].try_into().unwrap()) as usize
            } else {
                synchsafe(&header[4..8]).unwrap()
            };
            let content = &remaining[10..10 + size];
            let mut compressor =
                flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
            compressor.write_all(content).unwrap();
            let mut payload = compressor.finish().unwrap();
            if version == Version::Id3v24 && unsynchronised {
                payload = synchronise(&payload);
            }
            frames.extend(&header[..4]);
            let length = payload.len() + 4;
            frames.extend(if version == Version::Id3v23 {
                (length as u32).to_be_bytes()
            } else {
                safe_size(length)
            });
            frames.extend([
                0,
                if version == Version::Id3v23 {
                    0x80
                } else {
                    9 | if unsynchronised { 2 } else { 0 }
                },
            ]);
            frames.extend(if version == Version::Id3v23 {
                (size as u32).to_be_bytes()
            } else {
                safe_size(size)
            });
            frames.extend(payload);
            remaining = &remaining[10 + size..];
        }
        if version == Version::Id3v23 && unsynchronised {
            frames = synchronise(&frames);
        }
        plain.truncate(10);
        plain[5] = if unsynchronised { 0x80 } else { 0 };
        plain[6..10].copy_from_slice(&safe_size(frames.len()));
        plain.extend(frames);
        plain
    }

    fn safe_size(size: usize) -> [u8; 4] {
        std::array::from_fn(|i| ((size >> ((3 - i) * 7)) & 0x7f) as u8)
    }

    fn synchronise(bytes: &[u8]) -> Vec<u8> {
        let mut result = Vec::new();
        for (index, byte) in bytes.iter().enumerate() {
            result.push(*byte);
            if *byte == 0xff && bytes.get(index + 1) == Some(&0) {
                result.push(0);
            }
        }
        result
    }

    /// Reads `tag` back from a file in each version, compressed and unsynchronised
    /// or not. Returns each tag with a description of its encoding.
    fn read_in_every_encoding(tag: &Tag) -> Vec<(Tag, String)> {
        let root = crate::test_support::TestDirectory::new();
        let path = root.0.join("tag.mp3");
        let mut results = Vec::new();
        for version in [Version::Id3v22, Version::Id3v23, Version::Id3v24] {
            for compressed in [false, true] {
                for unsynchronised in [false, true] {
                    if version == Version::Id3v22 && compressed {
                        continue;
                    }
                    let mut bytes = encoded(tag, version, compressed, unsynchronised);
                    bytes.extend([0xff, 0xfb, 0, 0]);
                    std::fs::write(&path, bytes).unwrap();
                    results.push((
                        read(&path).unwrap().unwrap(),
                        format!(
                            "{version}, compressed: {compressed}, unsynchronised: {unsynchronised}"
                        ),
                    ));
                }
            }
        }
        results
    }

    #[test]
    fn id3_read_keeps_every_picture_of_the_same_type_in_order() {
        use id3::frame::{Picture, PictureType};
        let picture = |picture_type, data: &[u8]| {
            id3::Frame::from(Picture {
                mime_type: "image/jpeg".to_string(),
                picture_type,
                description: format!("Picture {}", data.len()),
                data: data.to_vec(),
            })
        };
        // The 0xff bytes change under unsynchronisation.
        let pictures = [
            picture(PictureType::Leaflet, &[0xff, 0xd8, 0xff, 0]),
            picture(PictureType::CoverFront, &[0xff, 0, 0xff, 0xe0, 1]),
            picture(PictureType::Leaflet, &[0xff; 6]),
            picture(PictureType::CoverFront, &[7; 7]),
            picture(PictureType::Leaflet, &[0xff, 0xd8, 0xff, 0]),
        ];
        let mut tag = Tag::new();
        tag.set_title("Title");
        tag.extend(pictures);
        tag.set_artist("Artist");
        let expected = tag.pictures().cloned().collect::<Vec<_>>();
        for (read, context) in read_in_every_encoding(&tag) {
            let actual = read.pictures().cloned().collect::<Vec<_>>();
            assert_eq!(actual.len(), expected.len(), "{context}");
            for (actual, expected) in actual.iter().zip(&expected) {
                assert_eq!(actual.picture_type, expected.picture_type, "{context}");
                assert_eq!(actual.description, expected.description, "{context}");
                assert_eq!(actual.data, expected.data, "{context}");
            }
            assert_eq!(read.title(), Some("Title"), "{context}");
            assert_eq!(read.artist(), Some("Artist"), "{context}");
        }
    }

    #[test]
    fn id3_read_keeps_timed_lyrics_of_the_same_language_and_type_in_order() {
        use id3::frame::{SynchronisedLyrics, SynchronisedLyricsType, TimestampFormat};
        let lyrics = |description: &str, line: &str| {
            id3::Frame::from(SynchronisedLyrics {
                lang: "eng".to_string(),
                timestamp_format: TimestampFormat::Ms,
                content_type: SynchronisedLyricsType::Lyrics,
                description: description.to_string(),
                content: vec![(255, line.to_string()), (65_280, "End".to_string())],
            })
        };
        let mut tag = Tag::new();
        tag.set_title("Title");
        tag.extend([lyrics("Album", "One"), lyrics("Live", "Two")]);
        tag.set_artist("Artist");
        let expected = tag.synchronised_lyrics().cloned().collect::<Vec<_>>();
        for (read, context) in read_in_every_encoding(&tag) {
            let actual = read.synchronised_lyrics().cloned().collect::<Vec<_>>();
            assert_eq!(actual, expected, "{context}");
            assert_eq!(read.title(), Some("Title"), "{context}");
            assert_eq!(read.artist(), Some("Artist"), "{context}");
        }
    }

    #[test]
    fn id3_compressed_frames_share_one_actual_decoded_budget() {
        let mut tag = Tag::new();
        tag.set_title("a".repeat(1024));
        tag.set_artist("b".repeat(1024));
        for version in [Version::Id3v23, Version::Id3v24] {
            for unsynchronised in [false, true] {
                let bytes = encoded(&tag, version, true, unsynchronised);
                assert!(bytes.len() < 200);
                assert!(validate_snapshot(&bytes, 1600)
                    .unwrap_err()
                    .contains("Decoded ID3"));
                validate_snapshot(&bytes, 8192).unwrap();
                let parsed = Tag::read_from2(Cursor::new(bytes)).unwrap();
                assert_eq!(parsed.title(), tag.title());
            }
        }
    }

    #[test]
    fn id3_nested_compressed_frames_cannot_bypass_the_budget() {
        let mut tag = Tag::new();
        tag.add_frame(id3::frame::Chapter {
            element_id: "chapter".into(),
            start_time: 0,
            end_time: 1,
            start_offset: 0,
            end_offset: 0,
            frames: vec![id3::Frame::text("TIT2", "x".repeat(4096))],
        });
        let bytes = encoded(&tag, Version::Id3v24, true, false);
        assert!(validate_snapshot(&bytes, 1024).is_err());
        validate_snapshot(&bytes, 16_384).unwrap();
        // A forged size never authorizes unchecked allocation.
        let mut malformed = bytes;
        malformed[14..18].copy_from_slice(&[0x7f; 4]);
        assert!(validate_snapshot(&malformed, 16_384).is_err());
    }

    fn container(id: &[u8; 4], content: Vec<u8>) -> Vec<u8> {
        let mut frame = id.to_vec();
        frame.extend(safe_size(content.len()));
        frame.extend([0, 0]);
        frame.extend(content);
        frame
    }

    fn snapshot(frames: Vec<u8>) -> Vec<u8> {
        let mut bytes = b"ID3\x04\0\0".to_vec();
        bytes.extend(safe_size(frames.len()));
        bytes.extend(frames);
        bytes
    }

    #[test]
    fn id3_compression_inside_chapters_and_contents_is_counted() {
        let mut child = Tag::new();
        child.set_title("x".repeat(4096));
        let compressed = encoded(&child, Version::Id3v24, true, false);
        for id in [b"CHAP", b"CTOC"] {
            let mut content = b"chapter\0".to_vec();
            if id == b"CHAP" {
                content.extend([0; 16]);
            } else {
                content.extend([0, 1]);
                content.extend(b"child\0");
            }
            content.extend(&compressed[10..]);
            let bytes = snapshot(container(id, content));
            assert!(bytes.len() < 200);
            assert!(validate_snapshot(&bytes, 1024)
                .unwrap_err()
                .contains("Decoded ID3"));
            validate_snapshot(&bytes, 16_384).unwrap();
            Tag::read_from2(Cursor::new(bytes)).unwrap();
        }
    }

    fn nested_chapters(depth: usize) -> Vec<u8> {
        let mut frames = Vec::new();
        for _ in 0..depth {
            let mut content = b"x\0".to_vec();
            content.extend([0; 16]);
            content.extend(frames);
            frames = container(b"CHAP", content);
        }
        snapshot(frames)
    }

    #[test]
    fn the_parser_reads_the_deepest_nesting_that_validation_allows() {
        let tag = nested_chapters(MAX_DEPTH);
        validate_snapshot(&tag, 1_048_576).unwrap();
        Tag::read_from2(Cursor::new(&tag)).unwrap();
    }

    #[test]
    fn id3_deep_nesting_and_forged_extended_headers_are_rejected() {
        assert!(
            validate_snapshot(&nested_chapters(MAX_DEPTH + 2), 1_048_576)
                .unwrap_err()
                .contains("nesting")
        );
        let mut extended = snapshot(vec![0, 0, 0, 6, 1, 0]);
        extended[5] = 0x40;
        validate_snapshot(&extended, 4096).unwrap();
        Tag::read_from2(Cursor::new(&extended)).unwrap();
        extended[10..14].copy_from_slice(&[0x7f; 4]);
        assert!(validate_snapshot(&extended, 4096).is_err());
    }

    fn with_extended_header(tag: &Tag, version: Version, extended: &[u8]) -> Vec<u8> {
        let plain = encoded(tag, version, false, false);
        let mut body = extended.to_vec();
        body.extend(&plain[10..]);
        let mut bytes = plain[..6].to_vec();
        bytes[5] |= 0x40;
        bytes.extend(safe_size(body.len()));
        bytes.extend(body);
        bytes
    }

    #[test]
    fn id3v24_extended_headers_match_the_pinned_parser() {
        let mut tag = Tag::new();
        tag.set_title("Extended title");
        let bytes = with_extended_header(&tag, Version::Id3v24, &[0, 0, 0, 6, 1, 0]);
        validate_snapshot(&bytes, 4096).unwrap();
        assert_eq!(
            Tag::read_from2(Cursor::new(bytes)).unwrap().title(),
            Some("Extended title")
        );
    }

    #[test]
    fn id3v23_extended_headers_are_refused_instead_of_read_as_empty() {
        let mut tag = Tag::new();
        tag.set_title("Keep this title");
        // A spec-form ID3v2.3 extended header: size 6 excludes the size field,
        // then flags and a padding size. The pinned parser loses every frame.
        let spec_form =
            with_extended_header(&tag, Version::Id3v23, &[0, 0, 0, 6, 0, 0, 0, 0, 0, 0]);
        let parsed = Tag::read_from2(Cursor::new(&spec_form)).unwrap();
        assert_eq!(parsed.title(), None, "the pinned parser misreads this form");
        assert_eq!(
            validate_snapshot(&spec_form, 4096).unwrap_err(),
            UNSUPPORTED_V23_EXTENDED_HEADER
        );
        // The ID3v2.4-style form is refused too, because ID3v2.3 never uses it.
        let v24_form = with_extended_header(&tag, Version::Id3v23, &[0, 0, 0, 6, 1, 0]);
        assert!(validate_snapshot(&v24_form, 4096).is_err());
    }

    #[test]
    fn id3_read_rejects_oversized_and_malformed_snapshots_without_writing() {
        let mut tag = Tag::new();
        tag.set_title("Keep this title");
        let plain = encoded(&tag, Version::Id3v24, false, false);
        let mut oversized = plain[..6].to_vec();
        oversized.extend(safe_size(
            crate::retained_bytes::MAX_PARSED_TAG_CACHE_BYTES + 1,
        ));
        let mut trailing = plain.clone();
        trailing.extend(b"TIT");
        let size = safe_size(trailing.len() - 10);
        trailing[6..10].copy_from_slice(&size);
        let mut invalid_size = plain.clone();
        invalid_size[14] |= 0x80;
        let mut overdeclared = plain.clone();
        overdeclared[14..18].copy_from_slice(&safe_size(4096));
        let cases = [
            oversized,
            plain[..plain.len() - 1].to_vec(),
            trailing,
            invalid_size,
            overdeclared,
        ];
        let path =
            std::env::temp_dir().join(format!("vauta-id3-malformed-{}.mp3", std::process::id()));
        for (index, bytes) in cases.iter().enumerate() {
            std::fs::write(&path, bytes).unwrap();
            let result = read(&path);
            let after = std::fs::read(&path).unwrap();
            std::fs::remove_file(&path).unwrap();
            assert!(result.is_err(), "Case {index} must fail closed");
            if index == 0 {
                assert!(result.unwrap_err().contains("Stored ID3"));
            }
            assert_eq!(&after, bytes);
        }
    }

    #[test]
    fn id3_snapshot_supports_legacy_and_unsynchronised_tags() {
        let mut tag = Tag::new();
        tag.set_title("Music ÿ\0 title");
        for version in [Version::Id3v22, Version::Id3v23, Version::Id3v24] {
            let bytes = encoded(&tag, version, false, true);
            validate_snapshot(&bytes, 4096).unwrap();
            assert!(Tag::read_from2(Cursor::new(bytes))
                .unwrap()
                .title()
                .is_some());
        }
    }

    #[test]
    fn id3_read_rejects_bombs_without_changing_the_source() {
        let mut tag = Tag::new();
        tag.set_title("x".repeat(8192));
        let mut bytes = encoded(&tag, Version::Id3v24, true, false);
        // Replace the compressed payload with output over the real production
        // budget, without ever constructing that expanded payload in the test.
        let mut compressor =
            flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
        io::copy(
            &mut io::repeat(b'x')
                .take(crate::retained_bytes::MAX_PARSED_TAG_CACHE_BYTES as u64 + 1),
            &mut compressor,
        )
        .unwrap();
        let payload = compressor.finish().unwrap();
        bytes.truncate(20);
        bytes[19] = 8;
        bytes.extend(payload);
        for (range, size) in [(6..10, bytes.len() - 10), (14..18, bytes.len() - 20)] {
            for (i, byte) in bytes[range].iter_mut().enumerate() {
                *byte = ((size >> ((3 - i) * 7)) & 0x7f) as u8;
            }
        }
        let path = std::env::temp_dir().join(format!("vauta-id3-limit-{}.mp3", std::process::id()));
        let mut file = File::create(&path).unwrap();
        file.write_all(&bytes).unwrap();
        let result = read(&path);
        let after = std::fs::read(&path).unwrap();
        std::fs::remove_file(path).unwrap();
        assert!(result.unwrap_err().contains("Decoded ID3"));
        assert_eq!(after, bytes);
    }
}
