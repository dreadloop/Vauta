//! The tag fields Vauta edits. `AudioMetadata::field` and `set_field` map each
//! one to ID3v2.4 frames, M4A items, and FLAC Vorbis Comments; this module owns
//! the field list, the IPC keys, and the value rules every format shares.
//!
//! `track-state.js` mirrors the keys, labels, and kinds. A Rust test reads that
//! file and fails when the two lists drift apart.

use serde::{
    de::{IgnoredAny, MapAccess, Visitor},
    ser::SerializeMap,
    Deserialize, Deserializer, Serialize, Serializer,
};
use std::{
    fmt,
    ops::{Index, IndexMut},
};

/// Joins the values of a field that stores several, such as two artists.
pub(crate) const VALUE_SEPARATOR: &str = "; ";

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub(crate) enum TagField {
    Title,
    Artist,
    AlbumArtist,
    Album,
    Genre,
    Year,
    TrackNumber,
    TrackTotal,
    DiscNumber,
    DiscTotal,
    Composer,
    Conductor,
    Lyricist,
    Grouping,
    Comment,
    Lyrics,
    Compilation,
    Bpm,
    OriginalYear,
    Label,
    Copyright,
    Isrc,
    TitleSort,
    ArtistSort,
    AlbumSort,
    AlbumArtistSort,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum FieldKind {
    /// Free text, saved exactly as typed as one value. A file's several stored
    /// values display joined, so none is hidden; editing saves one value,
    /// because Spotify and Apple Music show only the first of several.
    Text,
    /// A positive whole number. Blank or 0 clears it.
    Number,
    /// `YYYY`, `YYYY-MM`, or `YYYY-MM-DD`.
    Date,
    /// `Yes` or blank.
    Flag,
}

impl TagField {
    pub(crate) const COUNT: usize = 26;

    /// Save order matters: a number is set before its total, because a total
    /// needs a number.
    pub(crate) const ALL: [Self; Self::COUNT] = [
        Self::Title,
        Self::Artist,
        Self::AlbumArtist,
        Self::Album,
        Self::Genre,
        Self::Year,
        Self::TrackNumber,
        Self::TrackTotal,
        Self::DiscNumber,
        Self::DiscTotal,
        Self::Composer,
        Self::Conductor,
        Self::Lyricist,
        Self::Grouping,
        Self::Comment,
        Self::Lyrics,
        Self::Compilation,
        Self::Bpm,
        Self::OriginalYear,
        Self::Label,
        Self::Copyright,
        Self::Isrc,
        Self::TitleSort,
        Self::ArtistSort,
        Self::AlbumSort,
        Self::AlbumArtistSort,
    ];

    /// The IPC and frontend key.
    pub(crate) fn key(self) -> &'static str {
        match self {
            Self::Title => "title",
            Self::Artist => "artist",
            Self::AlbumArtist => "albumArtist",
            Self::Album => "album",
            Self::Genre => "genre",
            Self::Year => "year",
            Self::TrackNumber => "trackNumber",
            Self::TrackTotal => "trackTotal",
            Self::DiscNumber => "discNumber",
            Self::DiscTotal => "discTotal",
            Self::Composer => "composer",
            Self::Conductor => "conductor",
            Self::Lyricist => "lyricist",
            Self::Grouping => "grouping",
            Self::Comment => "comment",
            Self::Lyrics => "lyrics",
            Self::Compilation => "compilation",
            Self::Bpm => "bpm",
            Self::OriginalYear => "originalYear",
            Self::Label => "label",
            Self::Copyright => "copyright",
            Self::Isrc => "isrc",
            Self::TitleSort => "titleSort",
            Self::ArtistSort => "artistSort",
            Self::AlbumSort => "albumSort",
            Self::AlbumArtistSort => "albumArtistSort",
        }
    }

    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Title => "Title",
            Self::Artist => "Artist",
            Self::AlbumArtist => "Album Artist",
            Self::Album => "Album",
            Self::Genre => "Genre",
            Self::Year => "Year",
            Self::TrackNumber => "Track #",
            Self::TrackTotal => "Track Total",
            Self::DiscNumber => "Disc #",
            Self::DiscTotal => "Disc Total",
            Self::Composer => "Composer",
            Self::Conductor => "Conductor",
            Self::Lyricist => "Lyricist",
            Self::Grouping => "Grouping",
            Self::Comment => "Comment",
            Self::Lyrics => "Lyrics",
            Self::Compilation => "Compilation",
            Self::Bpm => "BPM",
            Self::OriginalYear => "Original Year",
            Self::Label => "Label",
            Self::Copyright => "Copyright",
            Self::Isrc => "ISRC",
            Self::TitleSort => "Title Sort",
            Self::ArtistSort => "Artist Sort",
            Self::AlbumSort => "Album Sort",
            Self::AlbumArtistSort => "Album Artist Sort",
        }
    }

    pub(crate) fn kind(self) -> FieldKind {
        match self {
            Self::TrackNumber
            | Self::TrackTotal
            | Self::DiscNumber
            | Self::DiscTotal
            | Self::Bpm => FieldKind::Number,
            Self::Year | Self::OriginalYear => FieldKind::Date,
            Self::Compilation => FieldKind::Flag,
            _ => FieldKind::Text,
        }
    }

    /// Comment and Lyrics edit in a multi-line editor and allow longer text.
    pub(crate) fn multiline(self) -> bool {
        matches!(self, Self::Comment | Self::Lyrics)
    }

    pub(crate) fn max_code_units(self) -> usize {
        if self.multiline() {
            crate::MAX_MULTILINE_FIELD_CODE_UNITS
        } else {
            crate::MAX_TRACK_FIELD_CODE_UNITS
        }
    }

    pub(crate) fn from_key(key: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|field| field.key() == key)
    }

    fn index(self) -> usize {
        self as usize
    }
}

/// One value per tag field, in `TagField::ALL` order. It serializes as a flat
/// map so `TrackInfo` and `TrackSaveInfo` keep one key per field.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct TagValues([String; TagField::COUNT]);

impl TagValues {
    pub(crate) fn iter(&self) -> impl Iterator<Item = (TagField, &str)> {
        TagField::ALL
            .into_iter()
            .map(|field| (field, self[field].as_str()))
    }

    pub(crate) fn strs(&self) -> impl Iterator<Item = &str> {
        self.0.iter().map(String::as_str)
    }
}

impl Index<TagField> for TagValues {
    type Output = String;

    fn index(&self, field: TagField) -> &String {
        &self.0[field.index()]
    }
}

impl IndexMut<TagField> for TagValues {
    fn index_mut(&mut self, field: TagField) -> &mut String {
        &mut self.0[field.index()]
    }
}

impl Serialize for TagValues {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(TagField::COUNT))?;
        for (field, value) in self.iter() {
            map.serialize_entry(field.key(), value)?;
        }
        map.end()
    }
}

/// Reads every field key and ignores other keys. Under `#[serde(flatten)]` the
/// other keys are the containing struct's unknown fields, which serde already
/// ignores. A missing field is an error, so a request can never clear a tag
/// only because the frontend left its key out.
impl<'de> Deserialize<'de> for TagValues {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct TagValuesVisitor;

        impl<'de> Visitor<'de> for TagValuesVisitor {
            type Value = TagValues;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a map of tag field values")
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<TagValues, A::Error> {
                let mut values = TagValues::default();
                let mut seen = [false; TagField::COUNT];
                while let Some(key) = map.next_key::<String>()? {
                    match TagField::from_key(&key) {
                        Some(field) if seen[field.index()] => {
                            return Err(serde::de::Error::duplicate_field(field.key()));
                        }
                        Some(field) => {
                            values[field] = map.next_value()?;
                            seen[field.index()] = true;
                        }
                        None => {
                            map.next_value::<IgnoredAny>()?;
                        }
                    }
                }
                if let Some(field) = TagField::ALL.into_iter().find(|field| !seen[field.index()]) {
                    return Err(serde::de::Error::missing_field(field.key()));
                }
                Ok(values)
            }
        }

        deserializer.deserialize_map(TagValuesVisitor)
    }
}

/// Trims the characters JavaScript's `String.prototype.trim` removes, so the
/// frontend and a save agree on every normalized value. Rust's `str::trim`
/// differs: it also removes U+0085 and keeps U+FEFF.
pub(crate) fn trim_like_js(value: &str) -> &str {
    value.trim_matches(|character: char| {
        (character.is_whitespace() && character != '\u{85}') || character == '\u{feff}'
    })
}

/// A requested whole number: `None` for blank or 0.
pub(crate) fn requested_number(field: TagField, value: &str) -> Result<Option<u32>, String> {
    let value = trim_like_js(value);
    if value.is_empty() {
        return Ok(None);
    }
    if !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(format!(
            "{} must be blank or a positive whole number. Entering 0 clears it.",
            field.label()
        ));
    }
    let number = value
        .parse::<u32>()
        .map_err(|_| format!("{} must be 4,294,967,295 or less.", field.label()))?;
    Ok((number != 0).then_some(number))
}

/// Whether `value` is `YYYY`, `YYYY-MM`, or `YYYY-MM-DD` with a real month and
/// day. Years run from 0001 to 9999.
pub(crate) fn is_valid_date(value: &str) -> bool {
    let parts: Vec<&str> = value.split('-').collect();
    let number = |part: &str, digits: usize| {
        (part.len() == digits && part.bytes().all(|byte| byte.is_ascii_digit()))
            .then(|| part.parse::<u32>().ok())
            .flatten()
    };
    let Some(year) = parts.first().and_then(|part| number(part, 4)) else {
        return false;
    };
    if year == 0 || parts.len() > 3 {
        return false;
    }
    let Some(month) = parts.get(1).map(|part| number(part, 2)) else {
        return true;
    };
    let Some(month @ 1..=12) = month else {
        return false;
    };
    let Some(day) = parts.get(2).map(|part| number(part, 2)) else {
        return true;
    };
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = match month {
        2 if leap => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    };
    matches!(day, Some(day) if (1..=days).contains(&day))
}

/// The form a requested value takes once saved and read back, or the reason
/// the value cannot be saved.
pub(crate) fn canonical_value(field: TagField, value: &str) -> Result<String, String> {
    match field.kind() {
        FieldKind::Text => Ok(value.to_string()),
        FieldKind::Number => {
            Ok(requested_number(field, value)?
                .map_or_else(String::new, |number| number.to_string()))
        }
        FieldKind::Date => {
            let value = trim_like_js(value);
            if value.is_empty() || is_valid_date(value) {
                Ok(value.to_string())
            } else {
                Err(format!(
                    "{} must be blank, a year such as 1997, or a date such as 1997-05-12.",
                    field.label()
                ))
            }
        }
        FieldKind::Flag => match trim_like_js(value) {
            "" => Ok(String::new()),
            "Yes" => Ok("Yes".to_string()),
            _ => Err(format!("{} must be Yes or blank.", field.label())),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_are_unique_and_round_trip() {
        for field in TagField::ALL {
            assert_eq!(TagField::from_key(field.key()), Some(field));
            assert_eq!(TagField::ALL[field.index()], field);
        }
        assert_eq!(TagField::from_key("coverPath"), None);
    }

    #[test]
    fn frontend_field_definitions_match_the_native_registry() {
        let source = include_str!("../../track-state.js");
        let start = source
            .find("export const tagFieldDefinitions")
            .expect("track-state.js defines tagFieldDefinitions");
        let end = start + source[start..].find("});").unwrap();
        let definitions = &source[start..end];
        let mut frontend = Vec::new();
        for line in definitions.lines() {
            let line = line.trim();
            let Some((key, rest)) = line.split_once(": Object.freeze({") else {
                continue;
            };
            let quoted = |name: &str| {
                let marker = format!("{name}: \"");
                let start = rest.find(&marker)? + marker.len();
                Some(rest[start..start + rest[start..].find('"')?].to_string())
            };
            frontend.push((
                key.to_string(),
                quoted("label"),
                quoted("kind"),
                rest.contains("multiline:"),
            ));
        }
        let native: Vec<_> = TagField::ALL
            .into_iter()
            .map(|field| {
                let kind = match field.kind() {
                    FieldKind::Text => "text",
                    FieldKind::Number => "number",
                    FieldKind::Date => "date",
                    FieldKind::Flag => "flag",
                };
                (
                    field.key().to_string(),
                    Some(field.label().to_string()),
                    Some(kind.to_string()),
                    field.multiline(),
                )
            })
            .collect();
        let frontend_tags: Vec<_> = frontend
            .into_iter()
            .filter(|(key, ..)| key != "coverPath" && key != "filename")
            .collect();
        assert_eq!(frontend_tags, native);
    }

    #[test]
    fn tag_values_require_every_field_and_ignore_other_keys() {
        let mut object = serde_json::Map::new();
        for field in TagField::ALL {
            object.insert(field.key().to_string(), field.label().into());
        }
        object.insert("dirty".to_string(), true.into());
        object.insert("savedValues".to_string(), serde_json::json!({ "title": 1 }));
        let values: TagValues = serde_json::from_value(object.clone().into()).unwrap();
        assert_eq!(values[TagField::AlbumArtist], "Album Artist");
        assert_eq!(
            serde_json::to_value(&values).unwrap()["isrc"],
            serde_json::json!("ISRC")
        );

        object.remove("comment");
        let error = serde_json::from_value::<TagValues>(object.into())
            .unwrap_err()
            .to_string();
        assert!(error.contains("missing field `comment`"), "{error}");
    }

    #[test]
    fn text_is_saved_exactly_as_typed_and_other_kinds_trim_like_javascript() {
        assert_eq!(
            canonical_value(TagField::Artist, " A; B, C ").unwrap(),
            " A; B, C "
        );
        // JavaScript's trim keeps U+0085 and removes U+FEFF.
        assert_eq!(trim_like_js("\u{feff} 1997 \u{85}"), "1997 \u{85}");
        assert!(canonical_value(TagField::Year, "\u{85}1997").is_err());
        assert_eq!(
            canonical_value(TagField::Year, "\u{feff}1997").unwrap(),
            "1997"
        );
    }

    #[test]
    fn dates_accept_a_year_month_or_day() {
        for valid in ["1997", "1997-05", "1997-05-12", "2000-02-29", "0001"] {
            assert!(is_valid_date(valid), "{valid}");
        }
        for invalid in [
            "97",
            "1997-5",
            "1997-13",
            "1997-02-29",
            "1900-02-29",
            "1997-04-31",
            "0000",
            "1997-05-12T10:00",
            "1997/05",
            "late 90s",
            "1997-05-12-01",
        ] {
            assert!(!is_valid_date(invalid), "{invalid}");
        }
        assert_eq!(canonical_value(TagField::Year, " 1997 ").unwrap(), "1997");
        assert!(canonical_value(TagField::OriginalYear, "May 1997")
            .unwrap_err()
            .contains("Original Year"));
    }

    #[test]
    fn numbers_and_flags_have_one_canonical_form() {
        assert_eq!(canonical_value(TagField::DiscNumber, "002").unwrap(), "2");
        assert_eq!(canonical_value(TagField::Bpm, "0").unwrap(), "");
        assert!(canonical_value(TagField::Bpm, "120.5")
            .unwrap_err()
            .starts_with("BPM must be blank"));
        assert_eq!(
            canonical_value(TagField::Compilation, "Yes").unwrap(),
            "Yes"
        );
        assert!(canonical_value(TagField::Compilation, "yes").is_err());
    }
}
