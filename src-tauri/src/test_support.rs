//! Fixture builders that more than one module's tests share: a disposable
//! directory, a small MP3 payload with and without tags, and a JPEG encoder.

use crate::TEMP_FILE_COUNTER;
use id3::{
    frame::{Picture, PictureType},
    Tag, TagLike, Version,
};
use image::{codecs::jpeg::JpegEncoder, DynamicImage};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::atomic::Ordering,
};

pub(crate) struct TestDirectory(pub(crate) PathBuf);

impl TestDirectory {
    pub(crate) fn new() -> Self {
        let count = TEMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "vauta-save-transaction-test-{}-{count}",
            std::process::id()
        ));
        fs::create_dir_all(&path).expect("test directory should be created");
        Self(path)
    }
}

impl Drop for TestDirectory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub(crate) fn write(path: &Path, contents: &str) {
    fs::write(path, contents).expect("test file should be written");
}

pub(crate) fn test_audio_payload() -> Vec<u8> {
    (0u8..16)
        .flat_map(|index| {
            [
                0xff,
                0xfb,
                0x90,
                0x64,
                index,
                index.wrapping_add(1),
                index.wrapping_add(2),
                index.wrapping_add(3),
            ]
        })
        .collect()
}

pub(crate) fn audio_payload(path: &Path) -> Vec<u8> {
    let contents = fs::read(path).expect("test MP3 should be readable");
    let without_v2 = if contents.len() >= 10 && &contents[..3] == b"ID3" {
        let tag_size = contents[6..10]
            .iter()
            .fold(0usize, |size, byte| (size << 7) | usize::from(byte & 0x7f));
        let footer_size = if contents[5] & 0x10 == 0x10 { 10 } else { 0 };
        &contents[10 + tag_size + footer_size..]
    } else {
        &contents[..]
    };
    if without_v2.len() >= 128
        && &without_v2[without_v2.len() - 128..without_v2.len() - 125] == b"TAG"
    {
        without_v2[..without_v2.len() - 128].to_vec()
    } else {
        without_v2.to_vec()
    }
}

pub(crate) fn id3v1_tag_bytes(
    title: &str,
    artist: &str,
    album: &str,
    year: &str,
    comment: &str,
    track: Option<u8>,
    genre_id: u8,
) -> [u8; 128] {
    let mut bytes = [0u8; 128];
    bytes[0..3].copy_from_slice(b"TAG");
    let write_str = |dest: &mut [u8], src: &str| {
        let len = src.len().min(dest.len());
        dest[..len].copy_from_slice(&src.as_bytes()[..len]);
    };
    write_str(&mut bytes[3..33], title);
    write_str(&mut bytes[33..63], artist);
    write_str(&mut bytes[63..93], album);
    write_str(&mut bytes[93..97], year);
    if let Some(track) = track {
        write_str(&mut bytes[97..125], comment);
        bytes[125] = 0;
        bytes[126] = track;
    } else {
        write_str(&mut bytes[97..127], comment);
    }
    bytes[127] = genre_id;
    bytes
}

pub(crate) fn write_tagged_mp3(path: &Path, pictures: Vec<Picture>) -> Vec<u8> {
    let audio = test_audio_payload();
    fs::write(path, &audio).expect("test audio should be written");
    let mut tag = Tag::new();
    tag.set_title("Original title");
    tag.set_artist("Original artist");
    tag.set_album("Original album");
    for picture in pictures {
        tag.add_frame(picture);
    }
    tag.write_to_path(path, Version::Id3v24)
        .expect("test ID3 tag should be written");
    assert_eq!(audio_payload(path), audio);
    audio
}

pub(crate) fn front_cover(data: Vec<u8>) -> Picture {
    Picture {
        mime_type: "image/jpeg".to_string(),
        picture_type: PictureType::CoverFront,
        description: "Front".to_string(),
        data,
    }
}

pub(crate) fn jpeg_bytes(width: u32, height: u32) -> Vec<u8> {
    let image = DynamicImage::new_rgb8(width, height);
    let mut bytes = Vec::new();
    JpegEncoder::new_with_quality(&mut bytes, 90)
        .encode_image(&image)
        .expect("test JPEG should encode");
    bytes
}
