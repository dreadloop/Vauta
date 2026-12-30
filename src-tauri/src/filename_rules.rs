//! Filename rules shared by the save transaction (`save_transaction.rs`) and the Automatic
//! Filename Formatter (`filename_formatter.rs`). Both paths must accept and
//! reject the same names and agree on when two paths are the same file, so the
//! rules live in one place.
//!
//! - `portable_path_key` is the identity key for paths: NFKC plus full Unicode
//!   case folding, so spellings that collide on a case-insensitive or
//!   normalizing filesystem compare equal.
//! - `describe_filename_problem` returns the user-facing reason a filename is
//!   not portable (length, control and forbidden characters, reserved Windows
//!   names, supported extension), or `None`.
//! - `preserves_original_extension` keeps a rename from changing the file type.
//! - `inspect_destination` and `filename_conflict_reasons` decide which planned
//!   renames collide with an existing file or with each other. Each destination
//!   is inspected once, and a swap or cycle of the batch's own files stays legal.

use super::bounded_recovery_message;
use std::{collections::HashMap, fs, io::ErrorKind, path::Path};
use unicode_casefold::UnicodeCaseFold;
use unicode_normalization::UnicodeNormalization;

fn portable_text_key(value: &str) -> String {
    // Compatibility normalization catches canonically equivalent spellings and
    // width variants. Full Unicode case folding then catches multi-character
    // mappings such as "ß" and "SS". Normalize once more because folding can
    // introduce a decomposed sequence.
    value.chars().nfkc().case_fold().nfkc().collect::<String>()
}

pub(crate) fn describe_filename_problem(filename: &str) -> Option<String> {
    let supported_extension = Path::new(filename)
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            extension.eq_ignore_ascii_case("mp3")
                || extension.eq_ignore_ascii_case("m4a")
                || extension.eq_ignore_ascii_case("flac")
        });
    let stem = Path::new(filename)
        .file_stem()
        .and_then(|stem| stem.to_str());
    let trimmed = filename.trim_end_matches([' ', '.']);
    let portable_stem = portable_text_key(filename)
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    let reserved = [
        "CON", "PRN", "AUX", "NUL", "CLOCK$", "CONIN$", "CONOUT$", "COM1", "COM2", "COM3", "COM4",
        "COM5", "COM6", "COM7", "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6",
        "LPT7", "LPT8", "LPT9",
    ];
    if filename.trim().is_empty() {
        return Some("The filename is empty.".to_string());
    }
    if filename != trimmed {
        return Some("The filename ends with a space or dot.".to_string());
    }
    if filename != filename.trim() {
        return Some("The filename starts or ends with whitespace.".to_string());
    }
    if filename.len() > 255 || filename.encode_utf16().count() > 255 {
        return Some(
            "The filename is too long. Use a shorter name.\nLimit: 255 bytes.".to_string(),
        );
    }
    if filename.chars().any(|character| character.is_control()) {
        return Some("The filename contains a control character.".to_string());
    }
    if let Some(invalid) = filename
        .chars()
        .find(|character| ['/', '\\', '<', '>', ':', '"', '|', '?', '*'].contains(character))
    {
        return Some(format!(
            "The filename contains a forbidden character: '{invalid}'."
        ));
    }
    if !supported_extension {
        return Some("The filename must end in .mp3, .m4a, or .flac.".to_string());
    }
    if !stem.is_some_and(|stem| !stem.is_empty() && stem == stem.trim_end_matches('.').trim()) {
        return Some(
            "The filename needs a name before the extension and cannot end that name with a dot."
                .to_string(),
        );
    }
    if reserved.contains(&portable_stem.as_str()) {
        return Some("The filename uses a reserved Windows name such as CON or COM1.".to_string());
    }
    None
}

pub(crate) fn preserves_original_extension(original: &Path, filename: &str) -> bool {
    original
        .extension()
        .and_then(|extension| extension.to_str())
        .zip(
            Path::new(filename)
                .extension()
                .and_then(|extension| extension.to_str()),
        )
        .is_some_and(|(original_extension, new_extension)| {
            original_extension.eq_ignore_ascii_case(new_extension)
        })
}

pub(crate) fn portable_path_key(path: &Path) -> String {
    portable_text_key(&path.to_string_lossy())
}

pub(crate) fn inspect_destination(path: &Path) -> Result<bool, String> {
    // Follow neither dangling links nor inaccessible entries to a false "free" result.
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.to_string()),
    }
}

// Each destination is inspected once. Removing a source propagates only to
// renames that depend on that source vacating its path; cycles remain legal.
pub(crate) fn filename_conflict_reasons(
    renames: &[(usize, &Path, &Path, &str)],
    mut inspect: impl FnMut(&Path) -> Result<bool, String>,
) -> HashMap<usize, String> {
    let keys: Vec<_> = renames
        .iter()
        .map(|r| (portable_path_key(r.1), portable_path_key(r.2)))
        .collect();
    let mut sources: HashMap<&str, usize> = HashMap::new();
    let mut dependents: HashMap<&str, Vec<usize>> = HashMap::new();
    for (index, (source, target)) in keys.iter().enumerate() {
        *sources.entry(source).or_default() += 1;
        dependents.entry(target).or_default().push(index);
    }
    let inspections: Vec<_> = renames
        .iter()
        .zip(&keys)
        .map(|(r, (source, target))| {
            if source == target {
                Ok(false)
            } else {
                inspect(r.2).map_err(bounded_recovery_message)
            }
        })
        .collect();
    let occupied = |index: usize| !matches!(inspections[index], Ok(false));
    let occupied_reason = |index: usize| {
        bounded_recovery_message(match &inspections[index] {
            Err(error) => format!(
                "Could not inspect the destination for '{}': {error}",
                renames[index].3
            ),
            Ok(_) => format!(
                "A file named '{}' already exists in this folder",
                renames[index].3
            ),
        })
    };
    let mut reasons = HashMap::new();
    let mut queue = std::collections::VecDeque::new();
    for (index, (_, target)) in keys.iter().enumerate() {
        let reason = if dependents[target.as_str()].len() > 1 {
            Some("Another selected file generates the same filename".to_string())
        } else if occupied(index) && !sources.contains_key(target.as_str()) {
            Some(occupied_reason(index))
        } else {
            None
        };
        if let Some(reason) = reason {
            reasons.insert(renames[index].0, reason);
            queue.push_back(index);
        }
    }
    while let Some(index) = queue.pop_front() {
        let source = keys[index].0.as_str();
        let remaining = sources.get_mut(source).expect("known source");
        *remaining -= 1;
        if *remaining != 0 {
            continue;
        }
        for &dependent in dependents.get(source).into_iter().flatten() {
            if occupied(dependent) && !reasons.contains_key(&renames[dependent].0) {
                reasons.insert(renames[dependent].0, occupied_reason(dependent));
                queue.push_back(dependent);
            }
        }
    }
    reasons
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TestDirectory;
    use crate::{MAX_IMPORTED_TRACKS, MAX_STARTUP_RECOVERY_MESSAGE_BYTES};

    #[test]
    fn accepts_supported_audio_extensions_without_regard_to_case() {
        assert!(describe_filename_problem("Track.MP3").is_none());
        assert!(describe_filename_problem("Track.mP3").is_none());
        assert!(describe_filename_problem("Singer's Song.mp3").is_none());
        assert!(describe_filename_problem("Track.M4A").is_none());
        assert!(describe_filename_problem("Track.m4a").is_none());
        assert!(describe_filename_problem("Track.FLAC").is_none());
        assert!(describe_filename_problem("Track.flac").is_none());
    }

    #[test]
    fn rejects_portably_unsafe_filenames() {
        for filename in [
            "",
            "song.wav",
            "CON.mp3",
            "CON.notes.mp3",
            "ＣＯＮ.mp3",
            "COM¹.mp3",
            "song?.mp3",
            "song .mp3",
            " song.mp3",
            "song.mp3 ",
            "song\u{a0}.mp3",
            "song\nname.mp3",
        ] {
            assert!(
                describe_filename_problem(filename).is_some(),
                "{filename} should be rejected"
            );
        }
    }

    #[test]
    fn describes_why_a_filename_is_rejected() {
        let reason =
            |filename: &str| describe_filename_problem(filename).expect("expected a reason");
        assert!(reason("").contains("empty"), "{}", reason(""));
        assert!(
            reason("song.wav").contains(".mp3, .m4a, or .flac"),
            "{}",
            reason("song.wav")
        );
        assert!(
            reason("CON.mp3").contains("reserved Windows name"),
            "{}",
            reason("CON.mp3")
        );
        assert!(
            reason("song?.mp3").contains("forbidden character: '?'"),
            "{}",
            reason("song?.mp3")
        );
        assert!(
            reason("song.mp3.").contains("ends with a space or dot"),
            "{}",
            reason("song.mp3.")
        );
        assert!(
            reason("song.mp3 ").contains("ends with a space or dot"),
            "{}",
            reason("song.mp3 ")
        );
        assert!(
            reason("a.mp3.mp3 ").contains("ends with a space or dot"),
            "{}",
            reason("a.mp3.mp3 ")
        );
        assert!(
            reason("..mp3").contains("needs a name before the extension"),
            "{}",
            reason("..mp3")
        );
        assert!(
            reason("song\nname.mp3").contains("control character"),
            "{}",
            reason("song\nname.mp3")
        );
        assert!(
            reason("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.mp3")
                .contains("too long"),
            "over-long filename should be rejected"
        );
        assert_eq!(
            describe_filename_problem("Track.mp3"),
            None,
            "a valid filename has no reason"
        );
    }

    #[test]
    fn destination_conflicts_distinguish_existing_files_from_inspection_failures() {
        let root = TestDirectory::new();
        let source = root.0.join("source.mp3");
        let target = root.0.join("target.mp3");
        fs::write(&source, b"source bytes").unwrap();
        let changes = [(0, source.as_path(), target.as_path(), "target.mp3")];
        assert!(super::filename_conflict_reasons(&changes, super::inspect_destination).is_empty());
        fs::write(&target, b"existing bytes").unwrap();
        let reasons = super::filename_conflict_reasons(&changes, super::inspect_destination);
        assert_eq!(
            reasons[&0],
            "A file named 'target.mp3' already exists in this folder"
        );
        for detail in ["permission denied", "inspection failed"] {
            let reasons = super::filename_conflict_reasons(&changes, |_| Err(detail.to_string()));
            assert_eq!(
                reasons[&0],
                format!("Could not inspect the destination for 'target.mp3': {detail}")
            );
        }
        assert_eq!(fs::read(&source).unwrap(), b"source bytes");
        assert_eq!(fs::read(&target).unwrap(), b"existing bytes");
        // Windows reports a file used as a folder as a missing path.
        let uninspectable = if cfg!(windows) {
            root.0.join("child?.mp3")
        } else {
            target.join("child.mp3")
        };
        assert!(super::inspect_destination(&uninspectable).is_err());
    }

    #[test]
    fn destination_inspection_failures_propagate_without_claiming_a_collision() {
        let first = Path::new("/isolated/first.mp3");
        let second = Path::new("/isolated/second.mp3");
        let third = Path::new("/isolated/third.mp3");
        let changes = [
            (0, first, second, "second.mp3"),
            (1, second, third, "third.mp3"),
        ];
        let mut probes = 0;
        let reasons = super::filename_conflict_reasons(&changes, |_| {
            probes += 1;
            Err("permission denied".to_string())
        });
        assert_eq!(probes, 2);
        assert_eq!(reasons.len(), 2);
        assert_eq!(
            reasons[&0],
            "Could not inspect the destination for 'second.mp3': permission denied"
        );
        assert_eq!(
            reasons[&1],
            "Could not inspect the destination for 'third.mp3': permission denied"
        );
    }

    #[test]
    fn destination_conflict_diagnostics_bound_the_complete_unicode_message() {
        let source = Path::new("/isolated/source.mp3");
        let target = Path::new("/isolated/target.mp3");
        let filename = format!("{}.mp3", "🎵".repeat(60));
        let changes = [(0, source, target, filename.as_str())];
        for detail in [
            "é".repeat(MAX_STARTUP_RECOVERY_MESSAGE_BYTES / 2),
            "🎵".repeat(MAX_STARTUP_RECOVERY_MESSAGE_BYTES),
        ] {
            let reasons = super::filename_conflict_reasons(&changes, |_| Err(detail.clone()));
            let reason = &reasons[&0];
            assert!(reason.starts_with(&format!(
                "Could not inspect the destination for '{filename}': "
            )));
            assert!(reason.len() <= MAX_STARTUP_RECOVERY_MESSAGE_BYTES);
            assert!(reason.ends_with('…'));
            assert!(std::str::from_utf8(reason.as_bytes()).is_ok());
        }

        let long_filename = "🎵".repeat(MAX_STARTUP_RECOVERY_MESSAGE_BYTES);
        let changes = [(0, source, target, long_filename.as_str())];
        let reasons = super::filename_conflict_reasons(&changes, |_| Ok(true));
        assert!(reasons[&0].starts_with("A file named '"));
        assert!(reasons[&0].len() <= MAX_STARTUP_RECOVERY_MESSAGE_BYTES);
        assert!(reasons[&0].ends_with('…'));
    }

    #[test]
    fn portable_path_keys_fold_case_and_unicode_equivalents() {
        let pairs = [
            ("Song.mp3", "song.MP3"),
            ("É.mp3", "e\u{301}.mp3"),
            ("Straße.mp3", "STRASSE.mp3"),
            ("Ｓｏｎｇ.mp3", "song.mp3"),
        ];

        for (left, right) in pairs {
            assert_eq!(
                portable_path_key(Path::new(left)),
                portable_path_key(Path::new(right)),
                "{left} and {right} should have the same portable identity"
            );
        }
    }

    #[test]
    fn requires_the_original_extension_to_be_preserved() {
        assert!(preserves_original_extension(
            Path::new("/music/Track.MP3"),
            "Renamed.mp3"
        ));
        assert!(!preserves_original_extension(
            Path::new("/music/Track.MP3"),
            "Renamed.flac"
        ));
    }

    #[test]
    fn save_conflicts_bound_probes_and_isolate_dangling_destinations() {
        let root = TestDirectory::new();
        let paths: Vec<_> = (0..=MAX_IMPORTED_TRACKS)
            .map(|index| root.0.join(format!("{index}.mp3")))
            .collect();
        let changes: Vec<_> = (0..MAX_IMPORTED_TRACKS)
            .map(|index| {
                (
                    index,
                    paths[index].as_path(),
                    paths[index + 1].as_path(),
                    "target.mp3",
                )
            })
            .collect();
        let mut probes = 0;
        let reasons = super::filename_conflict_reasons(&changes, |_| {
            probes += 1;
            Ok(true)
        });
        assert_eq!(probes, MAX_IMPORTED_TRACKS);
        assert_eq!(reasons.len(), MAX_IMPORTED_TRACKS);

        #[cfg(unix)]
        {
            let blocked = root.0.join("dangling.mp3");
            std::os::unix::fs::symlink(root.0.join("missing.mp3"), &blocked).unwrap();
            let changes = [
                (0, paths[0].as_path(), blocked.as_path(), "dangling.mp3"),
                (1, paths[1].as_path(), paths[2].as_path(), "2.mp3"),
            ];
            let reasons = super::filename_conflict_reasons(&changes, super::inspect_destination);
            assert_eq!(reasons.len(), 1);
            assert!(reasons[&0].contains("already exists"));
            assert!(fs::symlink_metadata(blocked)
                .unwrap()
                .file_type()
                .is_symlink());
        }
    }
}
