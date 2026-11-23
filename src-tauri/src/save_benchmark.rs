//! Diagnostic benchmark for staging an MP3 save on a large file.
//!
//! Run with `npm run benchmark:save`. The test is ignored by default because
//! timings depend on the machine and file system, so correctness tests must not
//! assert them. It builds synthetic fixtures in a temporary directory, runs the
//! real `prepare_save` (read, copy, tag write, fsync, fingerprint), and deletes
//! the fixtures afterwards.

use super::save_transaction::{prepare_save, SaveSourceFingerprint, TrackSaveInfo};
use super::tag_fields::{TagField, TagValues};
use id3::{Encoder, Tag, TagLike, Version};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

const AUDIO_MIB: usize = 64;
const EXISTING_PADDING: usize = 4096;
const RUNS: usize = 7;
const LONGER_TITLE: &str = "A new title that is longer than the original";

struct Fixtures(PathBuf);

impl Fixtures {
    fn new() -> Self {
        let path =
            std::env::temp_dir().join(format!("vauta-save-benchmark-{}", std::process::id()));
        fs::create_dir_all(&path).expect("benchmark directory should be created");
        Self(path)
    }
}

impl Drop for Fixtures {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn original_tag() -> Tag {
    let mut tag = Tag::new();
    tag.set_title("Original title");
    tag.set_artist("Original artist");
    tag.set_album("Original album");
    tag
}

/// Writes a pseudo-random "audio" payload after an ID3v2.4 tag and returns the
/// payload hash.
fn write_fixture(path: &Path, padding: Option<usize>) -> String {
    let mut encoder = Encoder::new().version(Version::Id3v24);
    if let Some(padding) = padding {
        encoder = encoder.padding(padding);
    }
    let mut head = Vec::new();
    encoder
        .encode(&original_tag(), &mut head)
        .expect("fixture tag should encode");
    let mut file = File::create(path).expect("fixture should be created");
    file.write_all(&head).unwrap();
    let mut hasher = Sha256::new();
    let mut state: u64 = 0x9e37_79b9_7f4a_7c15;
    let mut chunk = vec![0u8; 1 << 20];
    for index in 0..AUDIO_MIB {
        for word in chunk.as_chunks_mut::<8>().0 {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            *word = state.to_le_bytes();
        }
        if index == 0 {
            chunk[..2].copy_from_slice(&[0xff, 0xfb]);
        }
        hasher.update(&chunk);
        file.write_all(&chunk).unwrap();
    }
    file.sync_all().unwrap();
    crate::artwork::lower_hex(&hasher.finalize())
}

fn audio_hash(path: &Path) -> String {
    let mut file = File::open(path).unwrap();
    let mut header = [0u8; 10];
    file.read_exact(&mut header).unwrap();
    assert_eq!(&header[..3], b"ID3");
    let tag_size = header[6..10]
        .iter()
        .fold(0u64, |size, byte| (size << 7) | u64::from(byte & 0x7f));
    file.seek(SeekFrom::Current(tag_size as i64)).unwrap();
    let mut hasher = Sha256::new();
    let mut chunk = vec![0u8; 1 << 20];
    loop {
        let count = file.read(&mut chunk).unwrap();
        if count == 0 {
            break;
        }
        hasher.update(&chunk[..count]);
    }
    crate::artwork::lower_hex(&hasher.finalize())
}

fn track_for(path: &Path, title: &str) -> TrackSaveInfo {
    let name = path.file_name().unwrap().to_string_lossy().to_string();
    TrackSaveInfo {
        overwrite_source_revision: None,
        source_revision: Some(SaveSourceFingerprint::read(path).unwrap().revision()),
        path: path.to_string_lossy().to_string(),
        filename: name,
        tags: {
            let mut tags = TagValues::default();
            tags[TagField::Title] = title.to_string();
            tags[TagField::Artist] = "Original artist".to_string();
            tags[TagField::Album] = "Original album".to_string();
            tags
        },
        cover_path: None,
        cover_changed: false,
    }
}

fn report(label: &str, mut samples: Vec<Duration>, source_len: u64, staged_len: u64) {
    samples.sort();
    let ms = |duration: &Duration| duration.as_secs_f64() * 1000.0;
    println!(
        "{label:<44} min {:7.1} ms  median {:7.1} ms  max {:7.1} ms  (file {} -> {} bytes)",
        ms(&samples[0]),
        ms(&samples[samples.len() / 2]),
        ms(&samples[samples.len() - 1]),
        source_len,
        staged_len,
    );
}

fn measure(label: &str, source: &Path, title: &str, expected_hash: &str) {
    let source_len = fs::metadata(source).unwrap().len();
    let mut staged_len = 0;
    let mut samples = Vec::new();
    // The first run warms the file cache and is not reported.
    for run in 0..=RUNS {
        let track = track_for(source, title);
        let started = Instant::now();
        let prepared = prepare_save(0, &track).expect("save should be staged");
        let elapsed = started.elapsed();
        if run == 0 {
            assert_eq!(
                audio_hash(&prepared.staged),
                expected_hash,
                "{label}: audio payload changed"
            );
        } else {
            samples.push(elapsed);
        }
        staged_len = fs::metadata(&prepared.staged).unwrap().len();
        fs::remove_file(&prepared.staged).unwrap();
    }
    report(label, samples, source_len, staged_len);
}

#[test]
#[ignore = "diagnostic benchmark; run with npm run benchmark:save"]
fn save_benchmark() {
    let fixtures = Fixtures::new();
    println!("\nMP3 save staging, {AUDIO_MIB} MiB audio, {RUNS} timed runs per case");

    let padded = fixtures.0.join("padded.mp3");
    let padded_hash = write_fixture(&padded, Some(EXISTING_PADDING));
    measure(
        "title edit, tag has 4 KiB padding",
        &padded,
        "New title",
        &padded_hash,
    );
    measure(
        "title edit, new tag outgrows the padding",
        &padded,
        &"x".repeat(EXISTING_PADDING * 4),
        &padded_hash,
    );
    fs::remove_file(&padded).unwrap();

    let unpadded = fixtures.0.join("unpadded.mp3");
    let unpadded_hash = write_fixture(&unpadded, None);
    measure(
        "title edit, tag has no padding (first save)",
        &unpadded,
        LONGER_TITLE,
        &unpadded_hash,
    );

    // Install one save's output as the new source to measure a repeat edit.
    let prepared = prepare_save(0, &track_for(&unpadded, LONGER_TITLE)).unwrap();
    fs::rename(&prepared.staged, &unpadded).unwrap();
    measure(
        "title edit, file saved by Vauta before",
        &unpadded,
        "A different title of another length",
        &unpadded_hash,
    );
}
