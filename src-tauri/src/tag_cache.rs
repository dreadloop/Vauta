//! Parsed-tag cache for artwork preview and full-quality extraction reads.
//!
//! Entries are keyed by path and valid only while the file's `SaveSourceFingerprint`
//! (length, modification time, and on Unix device and inode) still matches. The
//! cache is bounded in entry count and retained bytes, never stores errors or
//! unfingerprintable paths, and a save invalidates every path it can rewrite
//! through `ParsedTagCacheInvalidator`. An in-flight read that missed before an
//! invalidation must not insert its older parse afterward, which the cache
//! generation enforces. `MAX_PARSED_TAG_CACHE_BYTES` and the retained-byte
//! accounting are in `retained_bytes.rs`, because `audio_metadata.rs` and
//! `id3_limits.rs` also use them as the metadata size limit.

use super::{
    artwork::artwork_cache_key,
    audio_metadata::AudioMetadata,
    retained_bytes::{
        add_retained_bytes, retained_audio_metadata_bytes, MAX_PARSED_TAG_CACHE_BYTES,
    },
    save_transaction::SaveSourceFingerprint,
};
use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
};

static PARSED_TAG_CACHE: OnceLock<Mutex<ParsedTagCache>> = OnceLock::new();
const MAX_PARSED_TAG_CACHE_ENTRIES: usize = 512;
const PARSED_TAG_CACHE_ENTRY_OVERHEAD: usize = 512;

struct ParsedTagCacheEntry {
    fingerprint: SaveSourceFingerprint,
    tag: Arc<AudioMetadata>,
    artwork_key: Option<String>,
    retained_bytes: usize,
    last_used: u64,
}

#[derive(Default)]
struct ParsedTagCache {
    entries: HashMap<String, ParsedTagCacheEntry>,
    lru: BTreeMap<u64, String>,
    clock: u64,
    retained_bytes: usize,
    generation: u64,
}

impl ParsedTagCache {
    fn lookup(
        &mut self,
        path: &str,
        fingerprint: &SaveSourceFingerprint,
    ) -> Option<(Arc<AudioMetadata>, Option<String>)> {
        let stale = self
            .entries
            .get(path)
            .is_some_and(|entry| entry.fingerprint != *fingerprint);
        if stale {
            let old = self
                .entries
                .remove(path)
                .expect("a stale parsed-tag entry must exist");
            self.lru.remove(&old.last_used);
            self.retained_bytes = self.retained_bytes.saturating_sub(old.retained_bytes);
        }

        let entry = self.entries.get_mut(path)?;
        self.clock = self.clock.wrapping_add(1);
        let last_used = self.clock;
        let old_last_used = entry.last_used;
        entry.last_used = last_used;
        if old_last_used != last_used {
            self.lru.remove(&old_last_used);
            self.lru.insert(last_used, path.to_owned());
        }
        Some((entry.tag.clone(), entry.artwork_key.clone()))
    }

    fn insert(
        &mut self,
        path: String,
        fingerprint: SaveSourceFingerprint,
        tag: Arc<AudioMetadata>,
        artwork_key: Option<String>,
        retained_bytes: usize,
    ) {
        if let Some(previous) = self.entries.remove(&path) {
            self.lru.remove(&previous.last_used);
            self.retained_bytes = self.retained_bytes.saturating_sub(previous.retained_bytes);
        }
        if retained_bytes > MAX_PARSED_TAG_CACHE_BYTES {
            return;
        }
        self.clock = self.clock.wrapping_add(1);
        let last_used = self.clock;
        self.entries.insert(
            path.clone(),
            ParsedTagCacheEntry {
                fingerprint,
                tag,
                artwork_key,
                retained_bytes,
                last_used,
            },
        );
        self.lru.insert(last_used, path.clone());
        self.retained_bytes = self.retained_bytes.saturating_add(retained_bytes);
        self.evict();
    }

    fn invalidate(&mut self, path: &str) {
        // Increment even when the path has no entry. A read that missed before
        // this invalidation must not insert its older parse afterward.
        self.generation = self.generation.wrapping_add(1);
        if let Some(entry) = self.entries.remove(path) {
            self.lru.remove(&entry.last_used);
            self.retained_bytes = self.retained_bytes.saturating_sub(entry.retained_bytes);
        }
    }

    fn evict(&mut self) {
        while self.entries.len() > MAX_PARSED_TAG_CACHE_ENTRIES
            || self.retained_bytes > MAX_PARSED_TAG_CACHE_BYTES
        {
            let Some((last_used, key)) = self
                .lru
                .iter()
                .next()
                .map(|(last_used, key)| (*last_used, key.clone()))
            else {
                break;
            };
            self.lru.remove(&last_used);
            if let Some(entry) = self.entries.remove(&key) {
                self.retained_bytes = self.retained_bytes.saturating_sub(entry.retained_bytes);
            }
        }
    }
}

fn read_parsed_tag(path: &str) -> Result<AudioMetadata, String> {
    AudioMetadata::read_from_path(Path::new(path))
}

fn cached_tag_artwork_key(metadata: &AudioMetadata) -> Option<String> {
    metadata.artwork().map(artwork_cache_key)
}

fn parsed_tag_cache_entry_bytes(
    path: &str,
    metadata: &AudioMetadata,
    artwork_key: Option<&str>,
) -> Option<usize> {
    let mut bytes = retained_audio_metadata_bytes(metadata)?;
    add_retained_bytes(&mut bytes, PARSED_TAG_CACHE_ENTRY_OVERHEAD)?;
    add_retained_bytes(&mut bytes, path.len().checked_mul(2)?)?;
    add_retained_bytes(&mut bytes, artwork_key.map_or(0, str::len))?;
    Some(bytes)
}

fn file_fingerprint(path: &str) -> Option<SaveSourceFingerprint> {
    SaveSourceFingerprint::read(Path::new(path)).ok()
}

fn parsed_tag_from_cache_with<F>(
    path: &str,
    cache: &Mutex<ParsedTagCache>,
    read_tag: F,
) -> Result<(Arc<AudioMetadata>, Option<String>), String>
where
    F: FnOnce(&str) -> Result<AudioMetadata, String>,
{
    // A path can disappear or change between requests, for example during a
    // save's rename phase. Only a matching length, modification-time, and (on
    // Unix) device and inode fingerprint may reuse a parsed tag, and an
    // unfingerprintable path is read through instead of cached so a transient
    // state can never poison later reads. The identity matters because a
    // rename keeps the modification time while swapping which file a path names.
    let Some(fingerprint) = file_fingerprint(path) else {
        return Ok((Arc::new(read_tag(path)?), None));
    };
    let (cached, generation) = {
        let mut cache = cache
            .lock()
            .map_err(|_| "Parsed tag cache is unavailable".to_string())?;
        let generation = cache.generation;
        (cache.lookup(path, &fingerprint), generation)
    };
    if let Some(cached) = cached {
        return Ok(cached);
    }

    let tag = Arc::new(read_tag(path)?);
    let artwork_key = cached_tag_artwork_key(&tag);
    let retained_bytes = parsed_tag_cache_entry_bytes(path, &tag, artwork_key.as_deref());
    if let Some(retained_bytes) = retained_bytes {
        if file_fingerprint(path).as_ref() == Some(&fingerprint) {
            let mut cache = cache
                .lock()
                .map_err(|_| "Parsed tag cache is unavailable".to_string())?;
            if cache.generation == generation {
                cache.insert(
                    path.to_owned(),
                    fingerprint,
                    tag.clone(),
                    artwork_key.clone(),
                    retained_bytes,
                );
            }
        }
    }
    Ok((tag, artwork_key))
}

pub(crate) fn parsed_tag_from_cache(
    path: &str,
) -> Result<(Arc<AudioMetadata>, Option<String>), String> {
    let cache = PARSED_TAG_CACHE.get_or_init(|| Mutex::new(ParsedTagCache::default()));
    parsed_tag_from_cache_with(path, cache, read_parsed_tag)
}

fn invalidate_parsed_tag_cache(paths: &[PathBuf]) {
    if let Some(cache) = PARSED_TAG_CACHE.get() {
        let mut cache = cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for path in paths {
            cache.invalidate(&path.to_string_lossy());
        }
    }
}

/// Armed before the transaction phase begins. On whichever exit path the save
/// takes, the cache is invalidated for every original and target path it can
/// rewrite, so a later preview or extraction never reads data older than the
/// save.
pub(crate) struct ParsedTagCacheInvalidator(pub(crate) Vec<PathBuf>);

impl Drop for ParsedTagCacheInvalidator {
    fn drop(&mut self) {
        invalidate_parsed_tag_cache(&self.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tag_fields::TagField;
    use crate::test_support::{
        audio_payload, front_cover, jpeg_bytes, write_tagged_mp3, TestDirectory,
    };
    use id3::{Tag, TagLike, Version};
    use std::{
        fs::{self, OpenOptions},
        io::Write,
        sync::Barrier,
        time::{Duration, UNIX_EPOCH},
    };

    fn test_fingerprint(length: u64, modified: std::time::SystemTime) -> SaveSourceFingerprint {
        SaveSourceFingerprint {
            length,
            modified,
            identity: (0, 0),
        }
    }

    fn empty_cached_metadata() -> Arc<AudioMetadata> {
        Arc::new(AudioMetadata::Mp3(Some(Tag::new())))
    }

    #[test]
    fn parsed_tag_cache_entry_limit_matches_the_documented_runtime_limit() {
        // docs/ARCHITECTURE.md lists this value under "Runtime limits".
        assert_eq!(MAX_PARSED_TAG_CACHE_ENTRIES, 512);
    }

    #[test]
    fn parsed_tag_cache_serves_repeated_lookups_from_memory() {
        let mut cache = ParsedTagCache::default();
        let tag = empty_cached_metadata();
        cache.insert(
            "/music/track.mp3".to_string(),
            test_fingerprint(1234, UNIX_EPOCH),
            tag.clone(),
            None,
            512,
        );

        let (first, _) = cache
            .lookup("/music/track.mp3", &test_fingerprint(1234, UNIX_EPOCH))
            .expect("first lookup should hit");
        let (second, _) = cache
            .lookup("/music/track.mp3", &test_fingerprint(1234, UNIX_EPOCH))
            .expect("second lookup should hit");

        assert!(Arc::ptr_eq(&first, &second));
    }

    #[test]
    fn parsed_tag_cache_misses_and_removes_entries_on_a_fingerprint_change() {
        let mut cache = ParsedTagCache::default();
        cache.insert(
            "/music/track.mp3".to_string(),
            test_fingerprint(1234, UNIX_EPOCH),
            empty_cached_metadata(),
            None,
            512,
        );

        assert!(cache
            .lookup("/music/track.mp3", &test_fingerprint(1234, UNIX_EPOCH))
            .is_some());
        assert!(cache
            .lookup("/music/track.mp3", &test_fingerprint(1235, UNIX_EPOCH))
            .is_none());
        assert!(
            cache
                .lookup(
                    "/music/track.mp3",
                    &test_fingerprint(1234, UNIX_EPOCH + Duration::from_secs(1))
                )
                .is_none(),
            "the stale entry must be removed after a fingerprint mismatch"
        );
        assert!(cache
            .lookup("/music/track.mp3", &test_fingerprint(1234, UNIX_EPOCH))
            .is_none());
    }

    #[test]
    fn parsed_tag_cache_evicts_the_least_recently_used_entry() {
        let mut cache = ParsedTagCache::default();
        for index in 0..MAX_PARSED_TAG_CACHE_ENTRIES {
            cache.insert(
                format!("/music/track-{index}.mp3"),
                test_fingerprint(1, UNIX_EPOCH),
                empty_cached_metadata(),
                None,
                512,
            );
        }
        assert_eq!(cache.entries.len(), MAX_PARSED_TAG_CACHE_ENTRIES);

        cache.insert(
            "/music/one-too-many.mp3".to_string(),
            test_fingerprint(1, UNIX_EPOCH),
            empty_cached_metadata(),
            None,
            512,
        );

        assert_eq!(cache.entries.len(), MAX_PARSED_TAG_CACHE_ENTRIES);
        assert!(!cache.entries.contains_key("/music/track-0.mp3"));
    }

    #[test]
    fn parsed_tag_cache_bounds_retained_bytes() {
        let mut cache = ParsedTagCache::default();
        let entry_bytes = MAX_PARSED_TAG_CACHE_BYTES / 2 + 1;

        cache.insert(
            "/music/first.mp3".to_string(),
            test_fingerprint(1, UNIX_EPOCH),
            empty_cached_metadata(),
            None,
            entry_bytes,
        );
        cache.insert(
            "/music/second.mp3".to_string(),
            test_fingerprint(2, UNIX_EPOCH),
            empty_cached_metadata(),
            None,
            entry_bytes,
        );

        assert_eq!(cache.entries.len(), 1);
        assert!(cache.retained_bytes <= MAX_PARSED_TAG_CACHE_BYTES);
    }

    #[test]
    fn parsed_tag_cache_rejects_an_individually_oversized_entry() {
        let mut cache = ParsedTagCache::default();

        cache.insert(
            "/music/oversized.mp3".to_string(),
            test_fingerprint(1, UNIX_EPOCH),
            empty_cached_metadata(),
            None,
            MAX_PARSED_TAG_CACHE_BYTES + 1,
        );

        assert!(cache.entries.is_empty());
        assert_eq!(cache.retained_bytes, 0);
    }

    #[test]
    fn parsed_tag_cache_invalidate_forces_a_miss() {
        let mut cache = ParsedTagCache::default();
        cache.insert(
            "/music/track.mp3".to_string(),
            test_fingerprint(1, UNIX_EPOCH),
            empty_cached_metadata(),
            None,
            512,
        );
        assert!(cache
            .lookup("/music/track.mp3", &test_fingerprint(1, UNIX_EPOCH))
            .is_some());

        cache.invalidate("/music/track.mp3");

        assert!(cache
            .lookup("/music/track.mp3", &test_fingerprint(1, UNIX_EPOCH))
            .is_none());
    }

    #[test]
    fn parsed_tag_cache_does_not_reinsert_an_inflight_read_after_invalidation() {
        let root = TestDirectory::new();
        let path = root.0.join("track.mp3");
        let replacement_path = root.0.join("replacement.mp3");
        let original_cover = jpeg_bytes(24, 24);
        let mut replacement_cover = original_cover.clone();
        let changed_byte = replacement_cover.len() / 2;
        replacement_cover[changed_byte] ^= 1;
        write_tagged_mp3(&path, vec![front_cover(original_cover.clone())]);
        write_tagged_mp3(
            &replacement_path,
            vec![front_cover(replacement_cover.clone())],
        );
        let replacement_bytes = fs::read(&replacement_path).unwrap();
        let original_metadata = fs::metadata(&path).unwrap();
        let original_modified = original_metadata.modified().unwrap();
        assert_eq!(replacement_bytes.len() as u64, original_metadata.len());

        let cache = Mutex::new(ParsedTagCache::default());
        let parsed = Barrier::new(2);
        let resume = Barrier::new(2);
        let path_string = path.to_string_lossy().to_string();
        let stale_result = std::thread::scope(|scope| {
            let worker = scope.spawn(|| {
                parsed_tag_from_cache_with(&path_string, &cache, |path| {
                    let tag = read_parsed_tag(path)?;
                    parsed.wait();
                    resume.wait();
                    Ok(tag)
                })
            });

            parsed.wait();
            let mut file = OpenOptions::new()
                .write(true)
                .truncate(true)
                .open(&path)
                .unwrap();
            file.write_all(&replacement_bytes).unwrap();
            file.sync_all().unwrap();
            file.set_modified(original_modified).unwrap();
            assert_eq!(fs::metadata(&path).unwrap().len(), original_metadata.len());
            assert_eq!(
                fs::metadata(&path).unwrap().modified().unwrap(),
                original_modified
            );
            cache.lock().unwrap().invalidate(&path_string);
            resume.wait();

            worker.join().unwrap().unwrap()
        });

        assert_eq!(stale_result.1, Some(artwork_cache_key(&original_cover)));
        assert!(!cache.lock().unwrap().entries.contains_key(&path_string));

        let (replacement, replacement_key) =
            parsed_tag_from_cache_with(&path_string, &cache, read_parsed_tag).unwrap();
        let (cached, cached_key) =
            parsed_tag_from_cache_with(&path_string, &cache, read_parsed_tag).unwrap();
        assert_eq!(replacement_key, Some(artwork_cache_key(&replacement_cover)));
        assert_eq!(cached_key, replacement_key);
        assert!(Arc::ptr_eq(&replacement, &cached));
    }

    #[test]
    fn parsed_tag_cache_reuses_a_parsed_tag_for_the_same_file() {
        let root = TestDirectory::new();
        let path = root.0.join("track.mp3");
        let cover = jpeg_bytes(24, 24);
        write_tagged_mp3(&path, vec![front_cover(cover.clone())]);
        let path_string = path.to_string_lossy().to_string();

        let (first, first_key) = parsed_tag_from_cache(&path_string).unwrap();
        let (second, second_key) = parsed_tag_from_cache(&path_string).unwrap();

        assert_eq!(first.field(TagField::Title), second.field(TagField::Title));
        assert_eq!(first.artwork().unwrap(), cover);
        assert_eq!(first_key, Some(artwork_cache_key(&cover)));
        assert_eq!(first_key, second_key);
    }

    #[test]
    fn parsed_tag_cache_never_serves_stale_artwork_after_a_rewrite() {
        let root = TestDirectory::new();
        let path = root.0.join("track.mp3");
        let original_cover = jpeg_bytes(24, 24);
        let audio = write_tagged_mp3(&path, vec![front_cover(original_cover.clone())]);
        let original_modified = fs::metadata(&path).unwrap().modified().unwrap();
        let path_string = path.to_string_lossy().to_string();

        let (first, first_key) = parsed_tag_from_cache(&path_string).unwrap();
        assert_eq!(first.artwork().unwrap(), original_cover);
        assert_eq!(first_key, Some(artwork_cache_key(&original_cover)));

        // Simulate a committed save: the file at the same path now holds a
        // different tag and a different fingerprint.
        let replacement_cover = jpeg_bytes(32, 32);
        let mut tag = Tag::read_from_path(&path).unwrap();
        tag.remove_all_pictures();
        tag.add_frame(front_cover(replacement_cover.clone()));
        tag.write_to_path(&path, Version::Id3v24).unwrap();
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(original_modified + Duration::from_secs(1))
            .unwrap();

        let (second, second_key) = parsed_tag_from_cache(&path_string).unwrap();
        assert_eq!(second.artwork().unwrap(), replacement_cover);
        assert_eq!(second_key, Some(artwork_cache_key(&replacement_cover)));
        assert_eq!(audio_payload(&path), audio);
    }

    #[test]
    fn parsed_tag_cache_misses_when_a_rename_swaps_same_size_files_with_equal_mtimes() {
        let root = TestDirectory::new();
        let first = root.0.join("first.mp3");
        let second = root.0.join("second.mp3");
        let first_cover = jpeg_bytes(24, 24);
        let mut second_cover = first_cover.clone();
        let last = second_cover.len() - 1;
        second_cover[last] ^= 0xff;
        write_tagged_mp3(&first, vec![front_cover(first_cover.clone())]);
        write_tagged_mp3(&second, vec![front_cover(second_cover.clone())]);
        let modified = fs::metadata(&first).unwrap().modified().unwrap();
        fs::File::options()
            .write(true)
            .open(&second)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        assert_eq!(
            fs::metadata(&first).unwrap().len(),
            fs::metadata(&second).unwrap().len()
        );
        let cache = Mutex::new(ParsedTagCache::default());
        let first_string = first.to_string_lossy().to_string();

        let (before, _) =
            parsed_tag_from_cache_with(&first_string, &cache, read_parsed_tag).unwrap();
        assert_eq!(before.artwork().unwrap(), first_cover);

        // A rename keeps each file's length and mtime, so only the
        // identity distinguishes what the path names afterward.
        let parked = root.0.join("parked.mp3");
        fs::rename(&first, &parked).unwrap();
        fs::rename(&second, &first).unwrap();

        let (after, _) =
            parsed_tag_from_cache_with(&first_string, &cache, read_parsed_tag).unwrap();
        assert_eq!(after.artwork().unwrap(), second_cover);
    }

    #[test]
    fn parsed_tag_cache_does_not_cache_a_missing_path() {
        let root = TestDirectory::new();
        let path = root.0.join("missing.mp3");

        let error = parsed_tag_from_cache(&path.to_string_lossy()).unwrap_err();

        assert!(error.contains("Could not read ID3 tags"), "{error}");
    }
}
