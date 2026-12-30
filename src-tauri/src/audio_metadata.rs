#[cfg(not(target_os = "windows"))]
use crate::fs_durable::{copy_extended_attributes, sync_directory};
use crate::tag_fields::{
    canonical_value, is_valid_date, requested_number, TagField, VALUE_SEPARATOR,
};
use crate::{artwork::MAX_ARTWORK_BYTES, retained_bytes::MAX_PARSED_TAG_CACHE_BYTES};
use id3::{
    frame::{Picture, PictureType},
    v1, Encoder as Id3Encoder, Tag as Id3Tag, TagLike, Version,
};
use metaflac::{
    block::{PictureType as FlacPictureType, SeekPoint},
    Block as FlacBlock, BlockType as FlacBlockType, Tag as FlacTag,
};
use mp4ameta::{Data, Fourcc, FreeformIdent, Img, ReadConfig, Tag as Mp4Tag, WriteConfig};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom, Write},
    mem::size_of,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

static FLAC_WRITE_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Zero padding added to a tag that does not fit the existing tag region, so
/// later small edits fit without moving the audio.
const MP3_TAG_HEADROOM_BYTES: u64 = 2048;
/// Largest padding kept after a tag. A larger existing region shrinks to this
/// size, which also bounds the zero bytes scanned and buffered during a save.
const MAX_MP3_TAG_PADDING_BYTES: u64 = 1 << 20;

const M4A_ARTWORK: Fourcc = Fourcc(*b"covr");

struct ByteCounter(u64);

impl Write for ByteCounter {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        self.0 += buffer.len() as u64;
        Ok(buffer.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

const ID3V2_HEADER_BYTES: u64 = 10;
const ID3V2_EXTENDED_HEADER_FLAG: u8 = 0x40;
const ID3V2_FOOTER_FLAG: u8 = 0x10;
/// Largest value a 4-byte synchsafe tag size can hold.
const MAX_SYNCHSAFE_SIZE: u64 = (1 << 28) - 1;

/// How the leading ID3v2 tag frames its body, as declared by its header.
struct Id3v2Framing {
    version: u8,
    declared: u64,
    extended_header: bool,
    footer: bool,
}

impl Id3v2Framing {
    /// Offset just past the tag: header, declared body, and the 10-byte footer.
    fn end(&self) -> u64 {
        ID3V2_HEADER_BYTES + self.declared + if self.footer { 10 } else { 0 }
    }
}

/// Reads the leading ID3v2 header. Returns `None` for no tag or an
/// unsupported version. A footer counts only when its flag is set on a
/// v2.4 tag and the `3DI` marker follows the declared body.
fn read_id3v2_framing(file: &mut File, length: u64) -> io::Result<Option<Id3v2Framing>> {
    let mut header = [0u8; 10];
    file.seek(SeekFrom::Start(0))?;
    if length < 12 || file.read_exact(&mut header).is_err() || &header[..3] != b"ID3" {
        return Ok(None);
    }
    let version = header[3];
    if !(2..=4).contains(&version) {
        return Ok(None);
    }
    let declared = header[6..10]
        .iter()
        .fold(0u64, |size, byte| (size << 7) | u64::from(byte & 0x7f));
    let mut footer = false;
    if version == 4 && header[5] & ID3V2_FOOTER_FLAG != 0 {
        let mut marker = [0u8; 3];
        file.seek(SeekFrom::Start(ID3V2_HEADER_BYTES + declared))?;
        footer = file.read_exact(&mut marker).is_ok() && &marker == b"3DI";
    }
    Ok(Some(Id3v2Framing {
        version,
        declared,
        extended_header: version >= 3 && header[5] & ID3V2_EXTENDED_HEADER_FLAG != 0,
        footer,
    }))
}

/// Returns the size of the leading ID3v2 region that a write replaces: the
/// 10-byte header, the declared tag body (which includes any extended header
/// and padding), the footer if present, and any zero bytes after it.
/// Returns `None` when the file has no leading tag this code can size exactly
/// (no tag, or a tag declared past the end of the file).
fn existing_id3v2_region(file: &mut File) -> io::Result<Option<u64>> {
    let region = scan_id3v2_region(file);
    // `id3` probes the file format from the current position, so the cursor
    // must be back at the start before it writes.
    file.seek(SeekFrom::Start(0))?;
    region
}

fn scan_id3v2_region(file: &mut File) -> io::Result<Option<u64>> {
    let length = file.metadata()?.len();
    let Some(framing) = read_id3v2_framing(file, length)? else {
        return Ok(None);
    };
    let tag_end = framing.end();
    if tag_end >= length {
        return Ok(None);
    }
    file.seek(SeekFrom::Start(tag_end))?;
    let mut zeros = 0u64;
    let mut buffer = [0u8; 8192];
    'scan: while zeros < MAX_MP3_TAG_PADDING_BYTES {
        let count = file.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        for byte in &buffer[..count] {
            if *byte != 0 {
                break 'scan;
            }
            zeros += 1;
        }
    }
    Ok(Some(tag_end + zeros))
}

/// Rewrites the header of the staged copy so the `id3` crate replaces the whole
/// old tag. The crate sizes the region it replaces as the declared body minus
/// the extended header, and it ignores the footer, so it would leave the last
/// bytes of the old tag, or the footer, in front of the audio. Clearing the
/// extended header and footer flags and declaring the footer as part of the body
/// makes the crate's region equal `existing_id3v2_region`. The new tag
/// replaces the header anyway, and the old extended header is never parsed.
/// Call this only on a staged copy, never on the user's original file.
fn declare_whole_id3v2_region(file: &mut File) -> io::Result<()> {
    let result = rewrite_id3v2_framing(file);
    // `id3` probes the file format from the current position.
    file.seek(SeekFrom::Start(0))?;
    result
}

fn rewrite_id3v2_framing(file: &mut File) -> io::Result<()> {
    let length = file.metadata()?.len();
    let Some(framing) = read_id3v2_framing(file, length)? else {
        return Ok(());
    };
    if !framing.extended_header && !framing.footer {
        return Ok(());
    }
    let declared = framing.end() - ID3V2_HEADER_BYTES;
    if declared > MAX_SYNCHSAFE_SIZE {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "ID3v2 tag is too large to rewrite",
        ));
    }
    let mut header = [0u8; 10];
    file.seek(SeekFrom::Start(0))?;
    file.read_exact(&mut header)?;
    if framing.extended_header {
        header[5] &= !ID3V2_EXTENDED_HEADER_FLAG;
    }
    if framing.version == 4 {
        header[5] &= !ID3V2_FOOTER_FLAG;
    }
    for (index, byte) in header[6..10].iter_mut().enumerate() {
        *byte = ((declared >> (7 * (3 - index))) & 0x7f) as u8;
    }
    file.seek(SeekFrom::Start(0))?;
    file.write_all(&header)
}

/// Chooses the padding that keeps the audio payload in place. A new tag that
/// fits the existing region fills it exactly, so the file length and every
/// audio byte offset stay the same. Any other tag gets fixed headroom.
fn mp3_tag_padding(region: Option<u64>, encoded: u64) -> u64 {
    match region {
        Some(region) if region >= encoded => (region - encoded).min(MAX_MP3_TAG_PADDING_BYTES),
        _ => MP3_TAG_HEADROOM_BYTES,
    }
}

/// Writes `tag` as ID3v2.4 and removes any ID3v1 tag, like `v1v2::write_to_path`,
/// but pads the tag so an unchanged region size avoids shifting the audio.
/// The `id3` crate otherwise writes no padding, so every tag size change
/// rewrites the whole file after the tag and drops the padding for good.
fn write_mp3_tag(path: &Path, tag: &Id3Tag) -> Result<(), String> {
    let error = |error: &dyn std::fmt::Display| format!("Could not write ID3 tags: {error}");
    let mut file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)
        .map_err(|e| error(&e))?;
    let region = existing_id3v2_region(&mut file).map_err(|e| error(&e))?;
    declare_whole_id3v2_region(&mut file).map_err(|e| error(&e))?;
    let mut encoded = ByteCounter(0);
    Id3Encoder::new()
        .version(Version::Id3v24)
        .encode(tag, &mut encoded)
        .map_err(|e| error(&e))?;
    let padding = mp3_tag_padding(region, encoded.0);
    Id3Encoder::new()
        .version(Version::Id3v24)
        .padding(padding as usize)
        .write_to_file(tag, &mut file)
        .map_err(|e| error(&e))?;
    v1::Tag::remove_from_file(&mut file).map_err(|e| error(&e))?;
    Ok(())
}

#[derive(Clone, Debug)]
struct RawVorbisComment {
    vendor_string: String,
    entries: Vec<(String, String)>,
}

#[derive(Clone, Debug)]
pub(crate) struct FlacMetadata {
    tag: FlacTag,
    comments: Option<RawVorbisComment>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum AudioFormat {
    Mp3,
    M4a,
    Flac,
}

impl AudioFormat {
    pub(crate) fn from_path(path: &Path) -> Option<Self> {
        match path.extension().and_then(|extension| extension.to_str()) {
            Some(extension) if extension.eq_ignore_ascii_case("mp3") => Some(Self::Mp3),
            Some(extension) if extension.eq_ignore_ascii_case("m4a") => Some(Self::M4a),
            Some(extension) if extension.eq_ignore_ascii_case("flac") => Some(Self::Flac),
            _ => None,
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) enum AudioMetadata {
    Mp3(Option<Id3Tag>),
    M4a(Mp4Tag),
    Flac(FlacMetadata),
}

impl AudioMetadata {
    pub(crate) fn read_from_path(path: &Path) -> Result<Self, String> {
        let metadata = match AudioFormat::from_path(path) {
            Some(AudioFormat::Mp3) => crate::id3_limits::read(path).map(Self::Mp3),
            Some(AudioFormat::M4a) => {
                validate_m4a_metadata_allocations(path)?;
                let config = ReadConfig {
                    read_meta_items: true,
                    read_image_data: true,
                    ..ReadConfig::NONE
                };
                Mp4Tag::read_with_path(path, &config)
                    .map(Self::M4a)
                    .map_err(|error| format!("Could not read M4A metadata: {error}"))
            }
            Some(AudioFormat::Flac) => File::open(path)
                .map_err(|error| format!("Could not read FLAC metadata: {error}"))
                .and_then(|mut file| read_flac_metadata(&mut file))
                .map(Self::Flac),
            None => Err("Unsupported audio file type".to_string()),
        }?;
        let retained = crate::retained_bytes::retained_audio_metadata_bytes(&metadata)
            .ok_or_else(|| "Could not measure decoded metadata safely".to_string())?;
        if retained > MAX_PARSED_TAG_CACHE_BYTES {
            return Err("Decoded metadata exceeds the 128 MiB limit.".to_string());
        }
        let values = TagField::ALL.map(|field| metadata.field(field));
        crate::validate_track_text(
            TagField::ALL
                .into_iter()
                .zip(values.iter().map(String::as_str)),
        )?;
        Ok(metadata)
    }

    /// The value the grid shows for `field`. Several stored values are joined
    /// with `VALUE_SEPARATOR`; numbers are parsed, and 0 reads as blank.
    pub(crate) fn field(&self, field: TagField) -> String {
        match self {
            Self::Mp3(tag) => tag
                .as_ref()
                .map(|tag| mp3_field(tag, field))
                .unwrap_or_default(),
            Self::M4a(tag) => m4a_field(tag, field),
            Self::Flac(metadata) => metadata.field(field),
        }
    }

    /// Writes `value` to `field`, or explains why the value cannot be saved.
    /// A blank value removes the field. A total needs its number, so a save
    /// sets numbers before totals, and clearing a number also clears its total.
    pub(crate) fn set_field(&mut self, field: TagField, value: &str) -> Result<(), String> {
        let value = canonical_value(field, value)?;
        if value.contains('\0') {
            return Err(format!(
                "{} cannot contain a null character.",
                field.label()
            ));
        }
        match self {
            Self::Mp3(tag) => set_mp3_field(tag, field, &value),
            Self::M4a(tag) => set_m4a_field(tag, field, &value),
            Self::Flac(metadata) => metadata.set_field(field, &value),
        }
    }

    /// The picture shown as this file's cover. `replace_artwork` replaces the
    /// same one, so both choose it with `shown_picture`.
    pub(crate) fn artwork(&self) -> Option<&[u8]> {
        match self {
            Self::Mp3(Some(tag)) => {
                shown_picture(tag.pictures().map(mp3_picture)).map(|(_, data)| data)
            }
            Self::Mp3(None) => None,
            Self::M4a(tag) => {
                shown_picture(tag.data_of(&M4A_ARTWORK).map(m4a_picture)).map(|(_, data)| data)
            }
            Self::Flac(metadata) => {
                shown_picture(metadata.tag.pictures().map(flac_picture)).map(|(_, data)| data)
            }
        }
    }

    /// Replaces the shown cover and every other front cover with `artwork`, and
    /// keeps the remaining pictures. `None` removes every picture, because any
    /// picture left behind would be shown as the cover.
    pub(crate) fn replace_artwork(
        &mut self,
        artwork: Option<(&str, Vec<u8>)>,
    ) -> Result<(), String> {
        match self {
            Self::Mp3(tag) => {
                let tag = Self::mp3_tag(tag);
                let mut kept = tag.remove("APIC");
                if let Some((mime_type, data)) = artwork {
                    remove_replaced(&mut kept, |frame| {
                        frame.content().picture().map_or((false, &[]), mp3_picture)
                    });
                    tag.add_frame(Picture {
                        mime_type: mime_type.to_string(),
                        picture_type: PictureType::CoverFront,
                        description: String::new(),
                        data,
                    });
                    // `add_frame` would drop kept pictures that share a type.
                    tag.extend(kept);
                }
            }
            Self::M4a(tag) => {
                let Some((_, data)) = artwork else {
                    tag.remove_artworks();
                    return Ok(());
                };
                let image = if data.starts_with(&[0xff, 0xd8, 0xff]) {
                    Img::jpeg(data)
                } else if data.starts_with(b"\x89PNG\r\n\x1a\n") {
                    Img::png(data)
                } else if data.starts_with(b"BM") {
                    Img::bmp(data)
                } else {
                    return Err("M4A cover art must be JPEG, PNG, or BMP".to_string());
                };
                // `covr` images have no type. The first one is the cover by
                // convention, so the new cover goes ahead of the kept images.
                let mut kept = tag.take_data_of(&M4A_ARTWORK).collect::<Vec<_>>();
                remove_replaced(&mut kept, m4a_picture);
                tag.set_artwork(image);
                tag.add_all_data(M4A_ARTWORK, kept);
            }
            Self::Flac(metadata) => {
                let mut kept = match artwork {
                    Some(_) => metadata.tag.pictures().cloned().collect::<Vec<_>>(),
                    None => Vec::new(),
                };
                metadata.tag.remove_blocks(FlacBlockType::Picture);
                if let Some((mime_type, data)) = artwork {
                    remove_replaced(&mut kept, flac_picture);
                    metadata
                        .tag
                        .add_picture(mime_type, FlacPictureType::CoverFront, data);
                    for picture in kept {
                        metadata.tag.push_block(FlacBlock::Picture(picture));
                    }
                }
            }
        }
        Ok(())
    }

    pub(crate) fn write_to_staged(&self, source: &Path, staged: &Path) -> Result<(), String> {
        self.validate_write_size()?;
        if let Self::Flac(metadata) = self {
            validate_flac_output(&metadata.tag)?;
            write_flac_staged(&metadata.tag, source, staged)
        } else {
            fs::copy(source, staged).map_err(|error| {
                format!("Could not prepare a temporary copy of the file: {error}")
            })?;
            self.write_to_path(staged)?;
            // fs::copy already keeps them on macOS and Windows.
            #[cfg(target_os = "linux")]
            if let (Ok(source), Ok(staged)) = (File::open(source), File::open(staged)) {
                copy_extended_attributes(&source, &staged);
            }
            Ok(())
        }
    }

    fn validate_write_size(&self) -> Result<(), String> {
        if crate::retained_bytes::retained_audio_metadata_bytes(self)
            .is_none_or(|bytes| bytes > MAX_PARSED_TAG_CACHE_BYTES)
        {
            return Err("Metadata exceeds the 128 MiB limit for saving.".to_string());
        }
        Ok(())
    }

    pub(crate) fn write_to_path(&self, path: &Path) -> Result<(), String> {
        self.validate_write_size()?;
        match self {
            Self::Mp3(Some(tag)) => write_mp3_tag(path, tag),
            Self::Mp3(None) => Ok(()),
            Self::M4a(tag) => {
                let config = WriteConfig {
                    write_meta_items: true,
                    ..WriteConfig::NONE
                };
                tag.write_with_path(path, &config)
                    .map_err(|error| format!("Could not write M4A metadata: {error}"))
            }
            Self::Flac(metadata) => write_flac_to_path(&metadata.tag, path),
        }
    }

    pub(crate) fn retained_payload_bytes(&self) -> Option<usize> {
        match self {
            Self::Mp3(_) => None,
            Self::M4a(tag) => {
                let mut bytes = std::mem::size_of::<Mp4Tag>();
                for (identifier, data) in tag.data() {
                    // MetaItem and Vec capacities are private to mp4ameta. Charge
                    // a deliberately generous fixed overhead per value in addition
                    // to every visible owned payload and identifier.
                    bytes = bytes.checked_add(std::mem::size_of::<Data>() + 256)?;
                    bytes = bytes.checked_add(identifier.to_string().len().checked_mul(2)?)?;
                    let data_bytes = match data {
                        Data::Utf8(value) | Data::Utf16(value) => value.capacity(),
                        Data::Reserved(value)
                        | Data::Jpeg(value)
                        | Data::Png(value)
                        | Data::Bmp(value)
                        | Data::BeSigned(value) => value.capacity(),
                        Data::Unknown { data, .. } => data.capacity(),
                    };
                    bytes = bytes.checked_add(data_bytes)?;
                }
                Some(bytes)
            }
            Self::Flac(metadata) => {
                let mut bytes = flac_retained_payload_bytes(&metadata.tag)?;
                if let Some(comments) = &metadata.comments {
                    checked_add(&mut bytes, comments.vendor_string.capacity())?;
                    checked_add(
                        &mut bytes,
                        comments
                            .entries
                            .capacity()
                            .checked_mul(size_of::<(String, String)>())?,
                    )?;
                    for (key, value) in &comments.entries {
                        checked_add(&mut bytes, key.capacity())?;
                        checked_add(&mut bytes, value.capacity())?;
                    }
                }
                Some(bytes)
            }
        }
    }

    /// Prepares an MP3 tag that is about to be written as ID3v2.4.
    pub(crate) fn move_legacy_dates(&mut self) {
        if let Self::Mp3(Some(tag)) = self {
            move_legacy_mp3_dates(tag);
        }
    }

    fn mp3_tag(tag: &mut Option<Id3Tag>) -> &mut Id3Tag {
        tag.get_or_insert_with(Id3Tag::new)
    }
}

impl FlacMetadata {
    fn new(tag: FlacTag, comments: Option<RawVorbisComment>) -> Self {
        let mut metadata = Self { tag, comments };
        metadata.sync_comment_block();
        metadata
    }

    /// The values under the first of `keys` that holds a nonempty value. Taggers
    /// often write a value under both spellings, such as `DATE` and `YEAR`, so
    /// reading every spelling would show it twice and save it doubled.
    fn values(&self, keys: &'static [&'static str]) -> impl Iterator<Item = &str> {
        let entries = self
            .comments
            .as_ref()
            .map_or(&[][..], |comments| comments.entries.as_slice());
        let chosen = keys.iter().find(|candidate| {
            entries
                .iter()
                .any(|(key, value)| key.eq_ignore_ascii_case(candidate) && !value.is_empty())
        });
        entries
            .iter()
            .filter(move |(key, _)| chosen.is_some_and(|chosen| key.eq_ignore_ascii_case(chosen)))
            .map(|(_, value)| value.as_str())
    }

    fn first_value(&self, keys: &'static [&'static str]) -> &str {
        self.values(keys).next().unwrap_or_default()
    }

    /// A number field and the total stored after its slash or under its own key.
    /// A total is shown even without a number, so a save that adds the number
    /// and keeps the total reads back the value the grid showed.
    fn number_pair(&self, number: TagField, total: TagField) -> (Option<u32>, Option<u32>) {
        let stored = self.first_value(flac_keys(number).1);
        let parsed = parse_flac_number(stored);
        let total = flac_slash_total(stored)
            .and_then(|total| total.parse::<u32>().ok())
            .or_else(|| {
                self.values(flac_keys(total).1)
                    .find_map(|value| value.trim().parse::<u32>().ok())
            })
            .filter(|total| *total > 0);
        (parsed, total)
    }

    fn field(&self, field: TagField) -> String {
        match field {
            TagField::TrackNumber => number_text(self.number_pair(field, TagField::TrackTotal).0),
            TagField::TrackTotal => number_text(self.number_pair(TagField::TrackNumber, field).1),
            TagField::DiscNumber => number_text(self.number_pair(field, TagField::DiscTotal).0),
            TagField::DiscTotal => number_text(self.number_pair(TagField::DiscNumber, field).1),
            TagField::Bpm => bpm_text(joined(self.values(flac_keys(field).1))),
            TagField::Compilation if self.first_value(flac_keys(field).1).trim() == "1" => {
                "Yes".to_string()
            }
            TagField::Compilation => String::new(),
            _ => joined(self.values(flac_keys(field).1)),
        }
    }

    fn set_field(&mut self, field: TagField, value: &str) -> Result<(), String> {
        let (key, aliases) = flac_keys(field);
        match field {
            TagField::TrackNumber | TagField::DiscNumber => {
                let total_keys = flac_keys(if field == TagField::TrackNumber {
                    TagField::TrackTotal
                } else {
                    TagField::DiscTotal
                })
                .1;
                match requested_number(field, value)? {
                    Some(number) => {
                        // Keep a total written as number/total in the same comment.
                        let formatted = flac_slash_total(self.first_value(aliases))
                            .map(|total| format!("{number}/{total}"))
                            .unwrap_or_else(|| number.to_string());
                        self.set_values(key, aliases, &[&formatted]);
                    }
                    None => {
                        self.set_values(key, aliases, &[]);
                        self.set_values(key, total_keys, &[]);
                    }
                }
            }
            TagField::TrackTotal | TagField::DiscTotal => {
                let number_field = if field == TagField::TrackTotal {
                    TagField::TrackNumber
                } else {
                    TagField::DiscNumber
                };
                let (number_key, number_aliases) = flac_keys(number_field);
                let total = requested_number(field, value)?;
                let Some(number) = parse_flac_number(self.first_value(number_aliases)) else {
                    if total.is_some() {
                        return Err(needs_number(field, number_field));
                    }
                    self.set_values(key, aliases, &[]);
                    return Ok(());
                };
                let slash = flac_slash_total(self.first_value(number_aliases)).is_some();
                match total {
                    // Keep the form the file already uses.
                    Some(total) if slash => {
                        self.set_values(
                            number_key,
                            number_aliases,
                            &[&format!("{number}/{total}")],
                        );
                        self.set_values(key, aliases, &[]);
                    }
                    Some(total) => self.set_values(key, aliases, &[&total.to_string()]),
                    None => {
                        if slash {
                            self.set_values(number_key, number_aliases, &[&number.to_string()]);
                        }
                        self.set_values(key, aliases, &[]);
                    }
                }
            }
            TagField::Bpm => {
                let number = requested_number(field, value)?.map(|number| number.to_string());
                let values: Vec<&str> = number.as_deref().into_iter().collect();
                self.set_values(key, aliases, &values);
            }
            TagField::Compilation => {
                self.set_values(key, aliases, if value.is_empty() { &[] } else { &["1"] });
            }
            _ => self.set_values(key, aliases, &written_values(value)),
        }
        Ok(())
    }

    /// Replaces every comment under `aliases` with `values` under `canonical`,
    /// at the position of the first replaced comment.
    fn set_values(&mut self, canonical: &str, aliases: &[&str], values: &[&str]) {
        if values.is_empty() && self.comments.is_none() {
            return;
        }
        let comments = self.comments.get_or_insert_with(|| RawVorbisComment {
            vendor_string: "Vauta".to_string(),
            entries: Vec::new(),
        });
        let matches = |key: &str| {
            aliases
                .iter()
                .any(|candidate| key.eq_ignore_ascii_case(candidate))
        };
        let insertion = comments
            .entries
            .iter()
            .position(|(key, _)| matches(key))
            .unwrap_or(comments.entries.len());
        comments.entries.retain(|(key, _)| !matches(key));
        let insertion = insertion.min(comments.entries.len());
        comments.entries.splice(
            insertion..insertion,
            values
                .iter()
                .map(|value| (canonical.to_string(), (*value).to_string())),
        );
        self.sync_comment_block();
    }

    fn sync_comment_block(&mut self) {
        let encoded = self.comments.as_ref().map(encode_raw_vorbis_comment);
        let mut rebuilt = FlacTag::new();
        let mut replaced = false;
        for block in self.tag.blocks() {
            match block {
                FlacBlock::VorbisComment(_) | FlacBlock::Unknown((4, _)) if !replaced => {
                    if let Some(data) = encoded.clone() {
                        rebuilt.push_block(FlacBlock::Unknown((4, data)));
                    } else {
                        rebuilt.push_block(block.clone());
                    }
                    replaced = true;
                }
                _ => rebuilt.push_block(block.clone()),
            }
        }
        if !replaced {
            if let Some(data) = encoded {
                rebuilt.push_block(FlacBlock::Unknown((4, data)));
            }
        }
        self.tag = rebuilt;
    }
}

fn joined<'a>(values: impl IntoIterator<Item = &'a str>) -> String {
    values
        .into_iter()
        .filter(|value| !value.is_empty())
        .collect::<Vec<_>>()
        .join(VALUE_SEPARATOR)
}

/// A text BPM read like M4A's numeric `tmpo`: a whole number loses its leading
/// zeros and `0` reads as blank. Anything else, such as `120.5`, is shown as
/// stored rather than hidden, and stays until the field is edited.
fn bpm_text(stored: String) -> String {
    match stored.trim().parse::<u32>() {
        Ok(number) => number_text(Some(number)),
        Err(_) => stored,
    }
}

fn number_text(number: Option<u32>) -> String {
    number
        .filter(|number| *number > 0)
        .map_or_else(String::new, |number| number.to_string())
}

fn needs_number(total: TagField, number: TagField) -> String {
    format!("Enter a {} before a {}.", number.label(), total.label())
}

/// The values a save writes: the value as one entry, or none when it is blank.
fn written_values(value: &str) -> Vec<&str> {
    if value.is_empty() {
        Vec::new()
    } else {
        vec![value]
    }
}

fn m4a_number(field: TagField, value: &str) -> Result<Option<u16>, String> {
    requested_number(field, value)?
        .map(|number| {
            u16::try_from(number).map_err(|_| {
                format!(
                    "For M4A files, {} must be blank or between 1 and 65,535.",
                    field.label()
                )
            })
        })
        .transpose()
}

// ID3v2.4 text frames. Year and Original Year are handled separately: they
// also read the ID3v2.3 TYER and TORY frames, which the pinned crate keeps
// unchanged in an ID3v2.4 rewrite, and a save removes those so a stale year
// cannot reappear.
const MP3_TEXT_FRAMES: [(TagField, &str); 15] = [
    (TagField::Title, "TIT2"),
    (TagField::Artist, "TPE1"),
    (TagField::AlbumArtist, "TPE2"),
    (TagField::Album, "TALB"),
    (TagField::Genre, "TCON"),
    (TagField::Composer, "TCOM"),
    (TagField::Conductor, "TPE3"),
    (TagField::Lyricist, "TEXT"),
    (TagField::Label, "TPUB"),
    (TagField::Copyright, "TCOP"),
    (TagField::Isrc, "TSRC"),
    (TagField::TitleSort, "TSOT"),
    (TagField::ArtistSort, "TSOP"),
    (TagField::AlbumSort, "TSOA"),
    (TagField::AlbumArtistSort, "TSO2"),
];

fn mp3_frame(field: TagField) -> Option<&'static str> {
    MP3_TEXT_FRAMES
        .iter()
        .find(|(candidate, _)| *candidate == field)
        .map(|(_, frame)| *frame)
}

fn mp3_text(tag: &Id3Tag, frame: &str) -> String {
    tag.get(frame)
        .and_then(|frame| frame.content().text_values())
        .map(joined)
        .unwrap_or_default()
}

/// The user's comments: COMM frames without a description, in any language.
/// Described comments, such as iTunes normalization data, are not shown.
fn mp3_comments(tag: &Id3Tag) -> impl Iterator<Item = &id3::frame::Comment> {
    tag.comments()
        .filter(|comment| comment.description.is_empty())
}

fn mp3_field(tag: &Id3Tag, field: TagField) -> String {
    if let Some(frame) = mp3_frame(field) {
        return mp3_text(tag, frame);
    }
    match field {
        TagField::Year => match mp3_text(tag, "TDRC") {
            year if year.is_empty() => legacy_mp3_year(tag).0,
            year => year,
        },
        TagField::OriginalYear => [mp3_text(tag, "TDOR"), mp3_text(tag, "TORY")]
            .into_iter()
            .find(|value| !value.is_empty())
            .unwrap_or_default(),
        TagField::TrackNumber => number_text(mp3_number_pair(tag, "TRCK").0),
        // A total is shown even when the number is blank or 0, like every format.
        TagField::TrackTotal => number_text(mp3_number_pair(tag, "TRCK").1),
        TagField::DiscNumber => number_text(mp3_number_pair(tag, "TPOS").0),
        TagField::DiscTotal => number_text(mp3_number_pair(tag, "TPOS").1),
        // Taggers disagree: iTunes, Apple Music, and Mp3tag use GRP1 and treat
        // TIT1 as Work, while the ID3 standard, MusicBrainz Picard, and
        // foobar2000 use TIT1. A file keeps the frame it already uses; a file
        // with neither gets GRP1 on save.
        TagField::Grouping => match tag.get("GRP1") {
            Some(frame) => frame
                .content()
                .text_values()
                .map(joined)
                .unwrap_or_default(),
            None => mp3_text(tag, "TIT1"),
        },
        TagField::Bpm => bpm_text(mp3_text(tag, "TBPM")),
        TagField::Compilation => {
            if mp3_text(tag, "TCMP").trim() == "1" {
                "Yes".to_string()
            } else {
                String::new()
            }
        }
        // Every language's comment is shown, because a save replaces them all.
        TagField::Comment => joined(mp3_comments(tag).map(|comment| comment.text.as_str())),
        // Unsynchronized lyrics in every language. Timed SYLT lyrics are left
        // alone: they are not shown, and editing by hand would break the timing.
        TagField::Lyrics => joined(tag.lyrics().map(|lyrics| lyrics.text.as_str())),
        _ => unreachable!("every ID3 text field has a frame"),
    }
}

/// The ID3v2.3 recording date: `TYER`, then the day and month from `TDAT`
/// (`DDMM`) and the time from `TIME` (`HHMM`) when they are valid, as one
/// ID3v2.4 timestamp. Also returns the frames the value came from.
fn legacy_mp3_year(tag: &Id3Tag) -> (String, Vec<&'static str>) {
    let year = mp3_text(tag, "TYER");
    if year.is_empty() {
        return (year, Vec::new());
    }
    let four_digits =
        |value: &str| value.len() == 4 && value.bytes().all(|byte| byte.is_ascii_digit());
    let mut used = vec!["TYER"];
    let mut value = year.clone();
    if !four_digits(&year) {
        return (value, used);
    }
    let date = mp3_text(tag, "TDAT");
    let candidate = four_digits(&date).then(|| format!("{year}-{}-{}", &date[2..], &date[..2]));
    if let Some(candidate) = candidate.filter(|candidate| is_valid_date(candidate)) {
        value = candidate;
        used.push("TDAT");
        let time = mp3_text(tag, "TIME");
        let valid_time = four_digits(&time)
            && time[..2].parse::<u8>().is_ok_and(|hour| hour < 24)
            && time[2..].parse::<u8>().is_ok_and(|minute| minute < 60);
        if valid_time {
            value = format!("{value}T{}:{}", &time[..2], &time[2..]);
            used.push("TIME");
        }
    }
    (value, used)
}

/// An ID3v2.3 tag is saved as ID3v2.4, which has no `TYER` or `TORY`. Their
/// values move to `TDRC` and `TDOR`, so players that read only ID3v2.4 frames
/// still find the year. The grid's value is unchanged. A file that already has
/// the ID3v2.4 frame keeps its older frames as they are.
fn move_legacy_mp3_dates(tag: &mut Id3Tag) {
    if mp3_text(tag, "TDRC").is_empty() {
        let (year, used) = legacy_mp3_year(tag);
        if !year.is_empty() {
            for frame in used {
                tag.remove(frame);
            }
            tag.set_text("TDRC", year);
        }
    }
    if mp3_text(tag, "TDOR").is_empty() {
        let original = mp3_text(tag, "TORY");
        if !original.is_empty() {
            tag.remove("TORY");
            tag.set_text("TDOR", original);
        }
    }
}

/// `TRCK` or `TPOS` as a number and a total. The id3 crate's helpers read
/// nothing when the number part does not parse, so a total stored without its
/// number (`/12`) would show blank and be dropped when a number is added. Like
/// the crate, a NUL separates the two as well as a slash.
fn mp3_number_pair(tag: &Id3Tag, frame: &str) -> (Option<u32>, Option<u32>) {
    let text = tag
        .get(frame)
        .and_then(|frame| frame.content().text())
        .unwrap_or_default();
    let (number, total) = text
        .split_once(['/', '\0'])
        .map_or((text, None), |(number, total)| (number, Some(total)));
    let parse = |value: &str| value.trim().parse::<u32>().ok().filter(|value| *value > 0);
    (parse(number), total.and_then(parse))
}

fn set_mp3_number_pair(
    tag: &mut Option<Id3Tag>,
    frame: &str,
    number: Option<u32>,
    total: Option<u32>,
) {
    let text = match (number, total) {
        (Some(number), Some(total)) => format!("{number}/{total}"),
        (Some(number), None) => number.to_string(),
        (None, _) => String::new(),
    };
    set_mp3_text(tag, frame, written_values(&text));
}

fn set_mp3_text(tag: &mut Option<Id3Tag>, frame: &str, values: Vec<&str>) {
    if values.is_empty() {
        if let Some(tag) = tag.as_mut() {
            tag.remove(frame);
        }
    } else {
        AudioMetadata::mp3_tag(tag).set_text_values(frame, values);
    }
}

fn set_mp3_field(tag: &mut Option<Id3Tag>, field: TagField, value: &str) -> Result<(), String> {
    if let Some(frame) = mp3_frame(field) {
        set_mp3_text(tag, frame, written_values(value));
        return Ok(());
    }
    match field {
        TagField::Year | TagField::OriginalYear => {
            let (frame, legacy): (&str, &[&str]) = if field == TagField::Year {
                ("TDRC", &["TYER", "TDAT", "TIME", "TRDA"])
            } else {
                ("TDOR", &["TORY"])
            };
            if let Some(tag) = tag.as_mut() {
                for legacy in legacy {
                    tag.remove(legacy);
                }
            }
            set_mp3_text(tag, frame, written_values(value));
        }
        // Clearing a number clears its total too, as in every format.
        TagField::TrackNumber | TagField::DiscNumber => {
            let number = requested_number(field, value)?;
            let frame = if field == TagField::TrackNumber {
                "TRCK"
            } else {
                "TPOS"
            };
            let total = tag.as_ref().and_then(|tag| mp3_number_pair(tag, frame).1);
            set_mp3_number_pair(tag, frame, number, total);
        }
        TagField::TrackTotal | TagField::DiscTotal => {
            let total = requested_number(field, value)?;
            let (frame, number_field) = if field == TagField::TrackTotal {
                ("TRCK", TagField::TrackNumber)
            } else {
                ("TPOS", TagField::DiscNumber)
            };
            let (number, stored_total) = tag
                .as_ref()
                .map_or((None, None), |tag| mp3_number_pair(tag, frame));
            match (number, total) {
                (None, Some(_)) => return Err(needs_number(field, number_field)),
                // A total stored without its number stays until the number is set.
                (None, None) if stored_total.is_none() => {}
                _ => set_mp3_number_pair(tag, frame, number, total),
            }
        }
        TagField::Grouping => {
            let has = |frame| tag.as_ref().is_some_and(|tag| tag.get(frame).is_some());
            if !has("GRP1") && has("TIT1") {
                set_mp3_text(tag, "TIT1", written_values(value));
            } else if value.is_empty() && has("TIT1") {
                // TIT1 is this file's Work. An empty GRP1 keeps it from reading
                // as Grouping once Grouping is cleared.
                AudioMetadata::mp3_tag(tag).set_text("GRP1", "");
            } else {
                set_mp3_text(tag, "GRP1", written_values(value));
            }
        }
        TagField::Bpm => {
            let number = requested_number(field, value)?.map(|number| number.to_string());
            set_mp3_text(tag, "TBPM", number.as_deref().into_iter().collect());
        }
        TagField::Compilation => {
            set_mp3_text(
                tag,
                "TCMP",
                if value.is_empty() { vec![] } else { vec!["1"] },
            );
        }
        TagField::Comment => {
            let language = tag
                .as_ref()
                .and_then(|tag| mp3_comments(tag).next())
                .map(|comment| comment.lang.clone())
                .unwrap_or_else(|| "eng".to_string());
            if let Some(tag) = tag.as_mut() {
                // Keep comments with a description, such as iTunes normalization
                // data. They are not the user's comment.
                tag.frames_vec_mut().retain(|frame| {
                    frame
                        .content()
                        .comment()
                        .is_none_or(|comment| !comment.description.is_empty())
                });
            }
            if !value.is_empty() {
                AudioMetadata::mp3_tag(tag).add_frame(id3::frame::Comment {
                    lang: language,
                    description: String::new(),
                    text: value.to_string(),
                });
            }
        }
        TagField::Lyrics => {
            let language = tag
                .as_ref()
                .and_then(|tag| tag.lyrics().next())
                .map(|lyrics| lyrics.lang.clone())
                .unwrap_or_else(|| "eng".to_string());
            if let Some(tag) = tag.as_mut() {
                tag.remove_all_lyrics();
            }
            if !value.is_empty() {
                AudioMetadata::mp3_tag(tag).add_frame(id3::frame::Lyrics {
                    lang: language,
                    description: String::new(),
                    text: value.to_string(),
                });
            }
        }
        _ => unreachable!("every ID3 text field has a frame"),
    }
    Ok(())
}

const ITUNES_MEAN: &str = "com.apple.iTunes";

/// M4A items: an iTunes atom, or a freeform `----:com.apple.iTunes:` item
/// where iTunes has no atom of its own.
enum M4aItem {
    Atom(Fourcc),
    Freeform(&'static str),
}

fn m4a_item(field: TagField) -> Option<M4aItem> {
    use mp4ameta::ident;
    let atom = |fourcc| Some(M4aItem::Atom(fourcc));
    match field {
        TagField::Title => atom(ident::TITLE),
        TagField::Artist => atom(ident::ARTIST),
        TagField::AlbumArtist => atom(ident::ALBUM_ARTIST),
        TagField::Album => atom(ident::ALBUM),
        TagField::Year => atom(ident::YEAR),
        TagField::Composer => atom(ident::COMPOSER),
        TagField::Grouping => atom(ident::GROUPING),
        TagField::Comment => atom(ident::COMMENT),
        TagField::Lyrics => atom(ident::LYRICS),
        TagField::Copyright => atom(ident::COPYRIGHT),
        TagField::TitleSort => atom(ident::TITLE_SORT_ORDER),
        TagField::ArtistSort => atom(ident::ARTIST_SORT_ORDER),
        TagField::AlbumSort => atom(ident::ALBUM_SORT_ORDER),
        TagField::AlbumArtistSort => atom(ident::ALBUM_ARTIST_SORT_ORDER),
        TagField::Conductor => Some(M4aItem::Freeform("CONDUCTOR")),
        TagField::Lyricist => Some(M4aItem::Freeform("LYRICIST")),
        TagField::OriginalYear => Some(M4aItem::Freeform("ORIGINALDATE")),
        TagField::Label => Some(M4aItem::Freeform("LABEL")),
        TagField::Isrc => Some(M4aItem::Freeform("ISRC")),
        _ => None,
    }
}

fn m4a_field(tag: &Mp4Tag, field: TagField) -> String {
    if let Some(item) = m4a_item(field) {
        return match item {
            M4aItem::Atom(fourcc) => joined(tag.strings_of(&fourcc)),
            M4aItem::Freeform(name) => {
                joined(tag.strings_of(&FreeformIdent::new_static(ITUNES_MEAN, name)))
            }
        };
    }
    let number = |value: Option<u16>| number_text(value.map(u32::from));
    match field {
        // The crate maps a standard `gnre` code to its name.
        TagField::Genre => joined(tag.genres()),
        TagField::TrackNumber => number(tag.track_number()),
        TagField::TrackTotal => number(tag.total_tracks()),
        TagField::DiscNumber => number(tag.disc_number()),
        TagField::DiscTotal => number(tag.total_discs()),
        TagField::Bpm => number(tag.bpm()),
        TagField::Compilation if tag.compilation() => "Yes".to_string(),
        TagField::Compilation => String::new(),
        _ => unreachable!("every M4A text field has an item"),
    }
}

fn set_m4a_field(tag: &mut Mp4Tag, field: TagField, value: &str) -> Result<(), String> {
    if let Some(item) = m4a_item(field) {
        let values: Vec<Data> = written_values(value)
            .into_iter()
            .map(|value| Data::Utf8(value.to_string()))
            .collect();
        match item {
            M4aItem::Atom(fourcc) if values.is_empty() => tag.remove_data_of(&fourcc),
            M4aItem::Atom(fourcc) => tag.set_all_data(fourcc, values),
            M4aItem::Freeform(name) => {
                let ident = FreeformIdent::new_static(ITUNES_MEAN, name);
                if values.is_empty() {
                    tag.remove_data_of(&ident);
                } else {
                    tag.set_all_data(ident, values);
                }
            }
        }
        return Ok(());
    }
    match field {
        TagField::Genre if value.is_empty() => tag.remove_genres(),
        // Replaces every custom genre and any standard `gnre` code.
        TagField::Genre => tag.set_genre(value),
        TagField::TrackNumber => match m4a_number(field, value)? {
            Some(number) => tag.set_track_number(number),
            None => tag.remove_track(),
        },
        TagField::DiscNumber => match m4a_number(field, value)? {
            Some(number) => tag.set_disc_number(number),
            None => tag.remove_disc(),
        },
        TagField::TrackTotal | TagField::DiscTotal => {
            let total = m4a_number(field, value)?;
            let track = field == TagField::TrackTotal;
            let number = if track {
                tag.track_number()
            } else {
                tag.disc_number()
            };
            let number_field = if track {
                TagField::TrackNumber
            } else {
                TagField::DiscNumber
            };
            match total {
                Some(_) if number.is_none_or(|number| number == 0) => {
                    return Err(needs_number(field, number_field))
                }
                Some(total) if track => tag.set_total_tracks(total),
                Some(total) => tag.set_total_discs(total),
                None if track => tag.remove_total_tracks(),
                None => tag.remove_total_discs(),
            }
        }
        TagField::Bpm => match m4a_number(field, value)? {
            Some(bpm) => tag.set_bpm(bpm),
            None => tag.remove_bpm(),
        },
        TagField::Compilation if value.is_empty() => tag.remove_compilation(),
        TagField::Compilation => tag.set_compilation(),
        _ => unreachable!("every M4A text field has an item"),
    }
    Ok(())
}

/// Vorbis Comment keys: the key a save writes, then every key read as the same
/// field. Keys compare without regard to case.
fn flac_keys(field: TagField) -> (&'static str, &'static [&'static str]) {
    match field {
        TagField::Title => ("TITLE", &["TITLE"]),
        TagField::Artist => ("ARTIST", &["ARTIST"]),
        TagField::AlbumArtist => ("ALBUMARTIST", &["ALBUMARTIST", "ALBUM ARTIST"]),
        TagField::Album => ("ALBUM", &["ALBUM"]),
        TagField::Genre => ("GENRE", &["GENRE"]),
        TagField::Year => ("DATE", &["DATE", "YEAR"]),
        TagField::TrackNumber => ("TRACKNUMBER", &["TRACKNUMBER"]),
        TagField::TrackTotal => ("TRACKTOTAL", &["TRACKTOTAL", "TOTALTRACKS"]),
        TagField::DiscNumber => ("DISCNUMBER", &["DISCNUMBER"]),
        TagField::DiscTotal => ("DISCTOTAL", &["DISCTOTAL", "TOTALDISCS"]),
        TagField::Composer => ("COMPOSER", &["COMPOSER"]),
        TagField::Conductor => ("CONDUCTOR", &["CONDUCTOR"]),
        TagField::Lyricist => ("LYRICIST", &["LYRICIST"]),
        TagField::Grouping => ("GROUPING", &["GROUPING"]),
        TagField::Comment => ("COMMENT", &["COMMENT"]),
        TagField::Lyrics => ("LYRICS", &["LYRICS", "UNSYNCEDLYRICS"]),
        TagField::Compilation => ("COMPILATION", &["COMPILATION"]),
        TagField::Bpm => ("BPM", &["BPM"]),
        TagField::OriginalYear => ("ORIGINALDATE", &["ORIGINALDATE", "ORIGINALYEAR"]),
        TagField::Label => ("LABEL", &["LABEL", "ORGANIZATION"]),
        TagField::Copyright => ("COPYRIGHT", &["COPYRIGHT"]),
        TagField::Isrc => ("ISRC", &["ISRC"]),
        TagField::TitleSort => ("TITLESORT", &["TITLESORT"]),
        TagField::ArtistSort => ("ARTISTSORT", &["ARTISTSORT"]),
        TagField::AlbumSort => ("ALBUMSORT", &["ALBUMSORT"]),
        TagField::AlbumArtistSort => ("ALBUMARTISTSORT", &["ALBUMARTISTSORT"]),
    }
}

fn parse_flac_number(value: &str) -> Option<u32> {
    value
        .split_once('/')
        .map_or(value, |(number, _)| number)
        .trim()
        .parse::<u32>()
        .ok()
        .filter(|number| *number > 0)
}

/// The total written after a slash in `TRACKNUMBER` or `DISCNUMBER`.
fn flac_slash_total(value: &str) -> Option<&str> {
    value
        .split_once('/')
        .map(|(_, total)| total.trim())
        .filter(|total| !total.is_empty())
}

fn take_flac_bytes<'a>(
    data: &'a [u8],
    offset: &mut usize,
    length: usize,
) -> Result<&'a [u8], String> {
    let end = offset
        .checked_add(length)
        .filter(|end| *end <= data.len())
        .ok_or_else(|| {
            "Could not read FLAC metadata: a metadata block is incomplete.".to_string()
        })?;
    let bytes = &data[*offset..end];
    *offset = end;
    Ok(bytes)
}

fn flac_u32_le(data: &[u8], offset: &mut usize) -> Result<usize, String> {
    Ok(u32::from_le_bytes(take_flac_bytes(data, offset, 4)?.try_into().unwrap()) as usize)
}

fn flac_u32_be(data: &[u8], offset: &mut usize) -> Result<usize, String> {
    Ok(u32::from_be_bytes(take_flac_bytes(data, offset, 4)?.try_into().unwrap()) as usize)
}

#[derive(Clone, Copy)]
struct M4aAtom {
    kind: [u8; 4],
    content_start: u64,
    end: u64,
}

fn read_m4a_atom(file: &mut File, start: u64, parent_end: u64) -> Result<M4aAtom, String> {
    let invalid =
        || "Could not read M4A metadata: a container block has invalid bounds.".to_string();
    if parent_end.saturating_sub(start) < 8 {
        return Err(invalid());
    }
    file.seek(SeekFrom::Start(start)).map_err(|_| invalid())?;
    let mut header = [0_u8; 8];
    file.read_exact(&mut header).map_err(|_| invalid())?;
    let short_size = u32::from_be_bytes(header[..4].try_into().unwrap());
    let kind = header[4..].try_into().unwrap();
    let (size, header_size) = match short_size {
        0 => (parent_end.checked_sub(start).ok_or_else(invalid)?, 8_u64),
        1 => {
            if parent_end.saturating_sub(start) < 16 {
                return Err(invalid());
            }
            let mut extended = [0_u8; 8];
            file.read_exact(&mut extended).map_err(|_| invalid())?;
            (u64::from_be_bytes(extended), 16_u64)
        }
        size => (u64::from(size), 8_u64),
    };
    if size < header_size {
        return Err(invalid());
    }
    let end = start
        .checked_add(size)
        .filter(|end| *end <= parent_end)
        .ok_or_else(invalid)?;
    Ok(M4aAtom {
        kind,
        content_start: start + header_size,
        end,
    })
}

fn scan_m4a_item(file: &mut File, item: M4aAtom) -> Result<(), String> {
    let mut position = item.content_start;
    while position < item.end {
        let child = read_m4a_atom(file, position, item.end)?;
        if item.kind == *b"covr" && child.kind == *b"data" {
            let content_length = child.end - child.content_start;
            if content_length < 8 {
                return Err(
                    "Could not read M4A metadata: a cover art block is invalid.".to_string()
                );
            }
            let image_length = content_length - 8;
            if image_length > MAX_ARTWORK_BYTES as u64 {
                return Err(format!(
                    "Could not read M4A metadata: embedded cover art exceeds the {} MiB limit.",
                    MAX_ARTWORK_BYTES / (1024 * 1024)
                ));
            }
        }
        position = child.end;
    }
    Ok(())
}

fn scan_m4a_ilst(
    file: &mut File,
    ilst: M4aAtom,
    retained_metadata_bytes: &mut u64,
) -> Result<(), String> {
    let content_length = ilst.end - ilst.content_start;
    *retained_metadata_bytes = retained_metadata_bytes
        .checked_add(content_length)
        .ok_or_else(|| {
            "Could not read M4A metadata: its declared size is too large.".to_string()
        })?;
    if *retained_metadata_bytes > MAX_PARSED_TAG_CACHE_BYTES as u64 {
        return Err(format!(
            "Could not read M4A metadata: its stored metadata exceeds the {} MiB limit.",
            MAX_PARSED_TAG_CACHE_BYTES / (1024 * 1024)
        ));
    }
    let mut position = ilst.content_start;
    while position < ilst.end {
        let item = read_m4a_atom(file, position, ilst.end)?;
        scan_m4a_item(file, item)?;
        position = item.end;
    }
    Ok(())
}

fn scan_m4a_meta(
    file: &mut File,
    meta: M4aAtom,
    retained_metadata_bytes: &mut u64,
) -> Result<(), String> {
    let mut position = meta
        .content_start
        .checked_add(4)
        .filter(|position| *position <= meta.end)
        .ok_or_else(|| {
            "Could not read M4A metadata: a metadata container is invalid.".to_string()
        })?;
    while position < meta.end {
        let child = read_m4a_atom(file, position, meta.end)?;
        if child.kind == *b"ilst" {
            scan_m4a_ilst(file, child, retained_metadata_bytes)?;
        }
        position = child.end;
    }
    Ok(())
}

fn scan_m4a_container(
    file: &mut File,
    container: M4aAtom,
    retained_metadata_bytes: &mut u64,
    depth: usize,
) -> Result<(), String> {
    if depth > 64 {
        return Err(
            "Could not read M4A metadata: container nesting exceeds the 64-level safety limit"
                .to_string(),
        );
    }
    let mut position = container.content_start;
    while position < container.end {
        let child = read_m4a_atom(file, position, container.end)?;
        match child.kind {
            kind if kind == *b"udta" => {
                scan_m4a_container(file, child, retained_metadata_bytes, depth + 1)?
            }
            kind if kind == *b"meta" => scan_m4a_meta(file, child, retained_metadata_bytes)?,
            _ => {}
        }
        position = child.end;
    }
    Ok(())
}

fn validate_m4a_metadata_allocations(path: &Path) -> Result<(), String> {
    let mut file =
        File::open(path).map_err(|error| format!("Could not read M4A metadata: {error}"))?;
    let file_length = file
        .metadata()
        .map_err(|error| format!("Could not read M4A metadata: {error}"))?
        .len();
    let mut retained_metadata_bytes = 0_u64;
    let mut position = 0_u64;
    while position < file_length {
        let atom = read_m4a_atom(&mut file, position, file_length)?;
        if atom.kind == *b"moov" {
            scan_m4a_container(&mut file, atom, &mut retained_metadata_bytes, 1)?;
        }
        position = atom.end;
    }
    Ok(())
}

fn parse_raw_vorbis_comment(data: &[u8]) -> Result<RawVorbisComment, String> {
    let invalid = || "Could not read FLAC metadata: its text-tag block is invalid.".to_string();
    let mut offset = 0;
    let vendor_length = flac_u32_le(data, &mut offset)?;
    let vendor_string = std::str::from_utf8(take_flac_bytes(data, &mut offset, vendor_length)?)
        .map_err(|_| invalid())?
        .to_string();
    let count = flac_u32_le(data, &mut offset)?;
    // Every encoded comment needs at least a four-byte length and one byte for
    // the required '=' separator. Validate that lower bound before reserving.
    if count > data.len().saturating_sub(offset) / 5 {
        return Err(invalid());
    }
    if count
        .saturating_mul(size_of::<(String, String)>())
        .saturating_add(data.len())
        > MAX_PARSED_TAG_CACHE_BYTES
    {
        return Err("FLAC text tags exceed the 128 MiB limit.".to_string());
    }
    let mut entries = Vec::with_capacity(count);
    for _ in 0..count {
        let length = flac_u32_le(data, &mut offset)?;
        let comment = std::str::from_utf8(take_flac_bytes(data, &mut offset, length)?)
            .map_err(|_| invalid())?;
        let (key, value) = comment.split_once('=').ok_or_else(invalid)?;
        entries.push((key.to_string(), value.to_string()));
    }
    if offset != data.len() {
        return Err(invalid());
    }
    Ok(RawVorbisComment {
        vendor_string,
        entries,
    })
}

fn encode_raw_vorbis_comment(comments: &RawVorbisComment) -> Vec<u8> {
    let mut bytes = Vec::new();
    bytes.extend((comments.vendor_string.len() as u32).to_le_bytes());
    bytes.extend(comments.vendor_string.as_bytes());
    bytes.extend((comments.entries.len() as u32).to_le_bytes());
    for (key, value) in &comments.entries {
        let length = key.len().saturating_add(1).saturating_add(value.len());
        bytes.extend((length as u32).to_le_bytes());
        bytes.extend(key.as_bytes());
        bytes.push(b'=');
        bytes.extend(value.as_bytes());
    }
    bytes
}

fn validate_flac_block(block_type: u8, data: &[u8]) -> Result<(), String> {
    let invalid = || "Could not read FLAC metadata: malformed metadata block".to_string();
    match block_type {
        0 if data.len() != 34 => Err(invalid()),
        2 if data.len() < 4 => Err(invalid()),
        3 if !data.len().is_multiple_of(18) => Err(invalid()),
        4 => parse_raw_vorbis_comment(data).map(|_| ()),
        5 => {
            let mut offset = 0;
            take_flac_bytes(data, &mut offset, 128 + 8 + 1 + 258)?;
            let track_count = usize::from(take_flac_bytes(data, &mut offset, 1)?[0]);
            for _ in 0..track_count {
                take_flac_bytes(data, &mut offset, 8 + 1 + 12 + 1 + 13)?;
                let index_count = usize::from(take_flac_bytes(data, &mut offset, 1)?[0]);
                take_flac_bytes(
                    data,
                    &mut offset,
                    index_count.checked_mul(12).ok_or_else(invalid)?,
                )?;
            }
            (offset == data.len()).then_some(()).ok_or_else(invalid)
        }
        6 => {
            let mut offset = 0;
            let picture_type = flac_u32_be(data, &mut offset)?;
            if picture_type > 20 {
                return Err(invalid());
            }
            let mime_length = flac_u32_be(data, &mut offset)?;
            std::str::from_utf8(take_flac_bytes(data, &mut offset, mime_length)?)
                .map_err(|_| invalid())?;
            let description_length = flac_u32_be(data, &mut offset)?;
            std::str::from_utf8(take_flac_bytes(data, &mut offset, description_length)?)
                .map_err(|_| invalid())?;
            take_flac_bytes(data, &mut offset, 16)?;
            let image_length = flac_u32_be(data, &mut offset)?;
            take_flac_bytes(data, &mut offset, image_length)?;
            (offset == data.len()).then_some(()).ok_or_else(invalid)
        }
        _ => Ok(()),
    }
}

/// Reads the metadata blocks in one pass and builds the tag from the exact bytes
/// that passed validation. The reader is never rewound or reopened, so the
/// dependency cannot see bytes that skipped validation.
fn read_flac_metadata(reader: &mut dyn Read) -> Result<FlacMetadata, String> {
    let mut marker = [0_u8; 4];
    reader
        .read_exact(&mut marker)
        .map_err(|error| format!("Could not read FLAC metadata: {error}"))?;
    if &marker != b"fLaC" {
        return Err("Could not read FLAC metadata: the file header is invalid.".to_string());
    }
    let mut first = true;
    let mut comments = None;
    let mut tag = FlacTag::new();
    let mut retained_bytes = 0usize;
    loop {
        let mut header = [0_u8; 4];
        reader
            .read_exact(&mut header)
            .map_err(|error| format!("Could not read FLAC metadata: {error}"))?;
        let block_type = header[0] & 0x7f;
        if first && block_type != 0 {
            return Err(
                "Could not read FLAC metadata: the stream information block is not first."
                    .to_string(),
            );
        }
        first = false;
        let length = u32::from_be_bytes([0, header[1], header[2], header[3]]) as usize;
        // Charge each parsed block too, so a file of many empty blocks cannot
        // build an unbounded number of them.
        retained_bytes = retained_bytes
            .saturating_add(length)
            .saturating_add(4)
            .saturating_add(std::mem::size_of::<FlacBlock>());
        if retained_bytes > MAX_PARSED_TAG_CACHE_BYTES {
            return Err("FLAC metadata exceeds the 128 MiB limit.".to_string());
        }
        let mut data = vec![0_u8; length];
        reader
            .read_exact(&mut data)
            .map_err(|error| format!("Could not read FLAC metadata: {error}"))?;
        validate_flac_block(block_type, &data)?;
        if block_type == 4 {
            if comments.is_some() {
                return Err(
                    "Could not read FLAC metadata: the file has multiple text-tag blocks."
                        .to_string(),
                );
            }
            comments = Some(parse_raw_vorbis_comment(&data)?);
        }
        let (_, _, block) =
            std::panic::catch_unwind(|| FlacBlock::read_from(&mut header.chain(&data[..])))
                .map_err(|_| "Could not read FLAC metadata: malformed metadata block".to_string())?
                .map_err(|error| format!("Could not read FLAC metadata: {error}"))?;
        tag.push_block(block);
        if header[0] & 0x80 != 0 {
            return Ok(FlacMetadata::new(tag, comments));
        }
    }
}

fn flac_audio_offset(file: &mut File) -> Result<u64, String> {
    let mut marker = [0_u8; 4];
    file.read_exact(&mut marker)
        .map_err(|error| format!("Could not read the FLAC file header: {error}"))?;
    if &marker != b"fLaC" {
        return Err("Could not read FLAC metadata: the file header is invalid.".to_string());
    }
    let mut offset = 4_u64;
    loop {
        let mut header = [0_u8; 4];
        file.read_exact(&mut header)
            .map_err(|error| format!("Could not read FLAC metadata block: {error}"))?;
        let is_last = header[0] & 0x80 != 0;
        let length = u32::from_be_bytes([0, header[1], header[2], header[3]]) as u64;
        file.seek(SeekFrom::Current(length as i64))
            .map_err(|error| format!("Could not scan FLAC metadata: {error}"))?;
        offset = offset.checked_add(4 + length).ok_or_else(|| {
            "Could not read FLAC metadata: a declared block size is too large.".to_string()
        })?;
        if is_last {
            return Ok(offset);
        }
    }
}

fn flac_rewrite_path(path: &Path) -> PathBuf {
    let sequence = FLAC_WRITE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let filename = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("audio.flac");
    path.with_file_name(format!(
        ".vauta-flac-write-{}-{sequence}-{filename}",
        std::process::id()
    ))
}

#[cfg(not(target_os = "windows"))]
fn replace_flac_rewrite_with(
    temporary: &Path,
    path: &Path,
    persist_parent: impl FnOnce(&Path) -> Result<(), String>,
) -> Result<(), String> {
    fs::rename(temporary, path)
        .map_err(|error| format!("Could not install the prepared FLAC metadata: {error}"))?;
    let parent = path
        .parent()
        .ok_or("Could not save the prepared FLAC metadata because the temporary file has no parent folder.")?;
    persist_parent(parent)
}

#[cfg(not(target_os = "windows"))]
fn replace_flac_rewrite(temporary: &Path, path: &Path) -> Result<(), String> {
    replace_flac_rewrite_with(temporary, path, |parent| {
        sync_directory(parent).map_err(|error| {
            format!("Could not confirm the prepared FLAC metadata on disk: {error}")
        })
    })
}

#[cfg(target_os = "windows")]
fn replace_flac_rewrite(temporary: &Path, path: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };

    let temporary = temporary
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    let path = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    if unsafe {
        MoveFileExW(
            temporary.as_ptr(),
            path.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    } != 0
    {
        Ok(())
    } else {
        Err(format!(
            "Could not install the prepared FLAC metadata: {}",
            std::io::Error::last_os_error()
        ))
    }
}

const MAX_FLAC_BLOCK_BYTES: usize = 0x00ff_ffff;

fn validate_flac_output(tag: &FlacTag) -> Result<(), String> {
    let mut total = 0usize;
    for block in tag.blocks() {
        // Original blocks were validated on read. Comments and pictures can grow
        // during editing; count their exact serialized bodies before writing.
        let length = match block {
            FlacBlock::Unknown((_, bytes)) => bytes.len(),
            FlacBlock::Picture(picture) => 32usize
                .saturating_add(picture.mime_type.len())
                .saturating_add(picture.description.len())
                .saturating_add(picture.data.len()),
            FlacBlock::VorbisComment(comment) => comment.to_bytes().len(),
            FlacBlock::Padding(length) => *length as usize,
            FlacBlock::StreamInfo(_) => 34,
            FlacBlock::Application(value) => value.id.len().saturating_add(value.data.len()),
            FlacBlock::CueSheet(value) => value.to_bytes().len(),
            FlacBlock::SeekTable(value) => value.seekpoints.len().saturating_mul(18),
        };
        if length > MAX_FLAC_BLOCK_BYTES {
            return Err("A FLAC metadata block is larger than 16,777,215 bytes.".to_string());
        }
        total = total.saturating_add(length).saturating_add(4);
        if total > MAX_PARSED_TAG_CACHE_BYTES {
            return Err("FLAC metadata exceeds the 128 MiB limit.".to_string());
        }
    }
    Ok(())
}

fn write_flac_staged(tag: &FlacTag, path: &Path, staged: &Path) -> Result<(), String> {
    let mut source =
        File::open(path).map_err(|error| format!("Could not open FLAC audio: {error}"))?;
    let audio_offset = flac_audio_offset(&mut source)?;
    source
        .seek(SeekFrom::Start(audio_offset))
        .map_err(|error| format!("Could not locate FLAC audio frames: {error}"))?;
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // Keep private source bytes private throughout staging, before final permissions.
        options.mode(0o600);
    }
    let mut output = options
        .open(staged)
        .map_err(|error| format!("Could not create the temporary FLAC file: {error}"))?;
    let mut rewritten = tag.clone();
    rewritten
        .write_to(&mut output)
        .map_err(|error| format!("Could not write FLAC metadata: {error}"))?;
    std::io::copy(&mut source, &mut output)
        .map_err(|error| format!("Could not preserve FLAC audio frames: {error}"))?;
    // Before the permissions, because a read-only file takes no attributes.
    #[cfg(unix)]
    copy_extended_attributes(&source, &output);
    let permissions = source
        .metadata()
        .map_err(|error| format!("Could not read FLAC file permissions: {error}"))?
        .permissions();
    output
        .set_permissions(permissions)
        .map_err(|error| format!("Could not preserve FLAC file permissions: {error}"))?;
    output
        .sync_all()
        .map_err(|error| format!("Could not write the temporary FLAC file to disk: {error}"))
}

fn write_flac_to_path(tag: &FlacTag, path: &Path) -> Result<(), String> {
    validate_flac_output(tag)?;
    let temporary = flac_rewrite_path(path);
    let result = write_flac_staged(tag, path, &temporary)
        .and_then(|()| replace_flac_rewrite(&temporary, path));
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

fn checked_add(total: &mut usize, value: usize) -> Option<()> {
    *total = total.checked_add(value)?;
    Some(())
}

fn flac_retained_payload_bytes(tag: &FlacTag) -> Option<usize> {
    let mut bytes = size_of::<FlacTag>();
    for block in tag.blocks() {
        checked_add(&mut bytes, size_of::<FlacBlock>())?;
        match block {
            FlacBlock::StreamInfo(info) => checked_add(&mut bytes, info.md5.capacity())?,
            FlacBlock::Application(application) => {
                checked_add(&mut bytes, application.id.capacity())?;
                checked_add(&mut bytes, application.data.capacity())?;
            }
            FlacBlock::CueSheet(cue) => {
                checked_add(&mut bytes, cue.catalog_num.capacity())?;
                checked_add(
                    &mut bytes,
                    cue.tracks
                        .capacity()
                        .checked_mul(size_of::<metaflac::block::CueSheetTrack>())?,
                )?;
                for track in &cue.tracks {
                    checked_add(&mut bytes, track.isrc.capacity())?;
                    checked_add(
                        &mut bytes,
                        track
                            .indices
                            .capacity()
                            .checked_mul(size_of::<metaflac::block::CueSheetTrackIndex>())?,
                    )?;
                }
            }
            FlacBlock::Padding(_) => {}
            FlacBlock::Picture(picture) => {
                checked_add(&mut bytes, picture.mime_type.capacity())?;
                checked_add(&mut bytes, picture.description.capacity())?;
                checked_add(&mut bytes, picture.data.capacity())?;
            }
            FlacBlock::SeekTable(table) => checked_add(
                &mut bytes,
                table
                    .seekpoints
                    .capacity()
                    .checked_mul(size_of::<SeekPoint>())?,
            )?,
            FlacBlock::VorbisComment(comments) => {
                checked_add(&mut bytes, comments.vendor_string.capacity())?;
                checked_add(
                    &mut bytes,
                    comments
                        .comments
                        .capacity()
                        .checked_mul(size_of::<(String, Vec<String>)>() + 32)?,
                )?;
                for (key, values) in &comments.comments {
                    checked_add(&mut bytes, key.capacity())?;
                    checked_add(
                        &mut bytes,
                        values.capacity().checked_mul(size_of::<String>())?,
                    )?;
                    for value in values {
                        checked_add(&mut bytes, value.capacity())?;
                    }
                }
            }
            FlacBlock::Unknown((_, data)) => checked_add(&mut bytes, data.capacity())?,
        }
    }
    Some(bytes)
}

pub(crate) fn is_supported_audio(path: &Path) -> bool {
    AudioFormat::from_path(path).is_some()
}

/// Finds the picture to show as the cover, given each picture's front-cover flag
/// and data: the first supported front cover, or else the first supported picture.
fn shown_picture<'a>(
    pictures: impl Iterator<Item = (bool, &'a [u8])>,
) -> Option<(usize, &'a [u8])> {
    let mut fallback = None;
    for (index, (front, data)) in pictures.enumerate() {
        if supported_image_data(data) {
            if front {
                return Some((index, data));
            }
            fallback = fallback.or(Some((index, data)));
        }
    }
    fallback
}

/// Drops the pictures a new cover replaces: the shown one and all front covers.
fn remove_replaced<T>(pictures: &mut Vec<T>, describe: impl Fn(&T) -> (bool, &[u8])) {
    let shown = shown_picture(pictures.iter().map(&describe)).map(|(index, _)| index);
    let mut index = 0;
    pictures.retain(|picture| {
        let replaced = Some(index) == shown || describe(picture).0;
        index += 1;
        !replaced
    });
}

fn mp3_picture(picture: &Picture) -> (bool, &[u8]) {
    (
        picture.picture_type == PictureType::CoverFront,
        &picture.data,
    )
}

/// `covr` images have no picture type. Some files give no image format either, or
/// one `mp4ameta` does not know, so the bytes alone decide whether to show one.
fn m4a_picture(data: &Data) -> (bool, &[u8]) {
    let bytes: &[u8] = match data {
        Data::Reserved(bytes)
        | Data::Jpeg(bytes)
        | Data::Png(bytes)
        | Data::Bmp(bytes)
        | Data::Unknown { data: bytes, .. } => bytes,
        _ => &[],
    };
    (false, bytes)
}

fn flac_picture(picture: &metaflac::block::Picture) -> (bool, &[u8]) {
    (
        picture.picture_type == FlacPictureType::CoverFront,
        &picture.data,
    )
}

fn supported_image_data(data: &[u8]) -> bool {
    data.starts_with(&[0xff, 0xd8, 0xff])
        || data.starts_with(b"\x89PNG\r\n\x1a\n")
        || (data.len() >= 12 && &data[0..4] == b"RIFF" && &data[8..12] == b"WEBP")
        || data.starts_with(b"GIF87a")
        || data.starts_with(b"GIF89a")
        || data.starts_with(b"BM")
}

#[cfg(test)]
mod tests {
    #[cfg(not(target_os = "windows"))]
    use super::replace_flac_rewrite_with;
    use super::{
        declare_whole_id3v2_region, existing_id3v2_region, mp3_tag_padding,
        parse_raw_vorbis_comment, replace_flac_rewrite, validate_m4a_metadata_allocations,
    };
    use crate::{artwork::MAX_ARTWORK_BYTES, retained_bytes::MAX_PARSED_TAG_CACHE_BYTES};
    use std::{
        fs::{self, File, OpenOptions},
        io::{Seek, SeekFrom, Write},
        path::PathBuf,
        sync::atomic::{AtomicU64, Ordering},
    };

    static TEST_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);

    fn id3v2_file(flags: u8, declared: u8, after_tag: &[u8]) -> TestFile {
        let file = TestFile::new("mp3");
        let mut bytes = vec![b'I', b'D', b'3', 4, 0, flags, 0, 0, 0, declared];
        bytes.extend(std::iter::repeat_n(b'x', usize::from(declared)));
        bytes.extend_from_slice(after_tag);
        fs::write(&file.0, bytes).unwrap();
        file
    }

    fn region_of(file: &TestFile) -> Option<u64> {
        let mut handle = File::open(&file.0).unwrap();
        let region = existing_id3v2_region(&mut handle).unwrap();
        assert_eq!(handle.stream_position().unwrap(), 0, "cursor must reset");
        region
    }

    #[test]
    fn mp3_tag_region_includes_declared_body_and_trailing_zeros() {
        let file = id3v2_file(0, 20, &[0, 0, 0, 0xff, 0xfb, 1, 2, 3]);
        assert_eq!(region_of(&file), Some(10 + 20 + 3));
    }

    #[test]
    fn mp3_tag_region_includes_extended_header_and_footer() {
        let audio = [0xff, 0xfb, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
        // The declared size already covers an extended header.
        assert_eq!(region_of(&id3v2_file(0x40, 20, &audio)), Some(10 + 20));
        let mut with_footer = b"3DI\x04\0\x10\0\0\0\x14".to_vec();
        with_footer.extend_from_slice(&audio);
        assert_eq!(
            region_of(&id3v2_file(0x50, 20, &with_footer)),
            Some(10 + 20 + 10)
        );
        // A footer flag without the footer marker is not trusted.
        assert_eq!(region_of(&id3v2_file(0x10, 20, &audio)), Some(10 + 20));
    }

    #[test]
    fn mp3_tag_region_is_unknown_when_there_is_no_sizeable_tag() {
        let audio = [0xff, 0xfb, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
        let untagged = TestFile::new("mp3");
        fs::write(&untagged.0, audio).unwrap();
        assert_eq!(region_of(&untagged), None);
        let truncated = TestFile::new("mp3");
        let mut bytes = vec![b'I', b'D', b'3', 4, 0, 0, 0, 0, 0, 120];
        bytes.extend_from_slice(&[b'x'; 40]);
        fs::write(&truncated.0, bytes).unwrap();
        assert_eq!(region_of(&truncated), None);
    }

    #[test]
    fn declaring_the_whole_region_clears_extended_header_and_footer_flags() {
        let audio = [0xff, 0xfb, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
        let mut with_footer = b"3DI\x04\0\x10\0\0\0\x14".to_vec();
        with_footer.extend_from_slice(&audio);
        let file = id3v2_file(0x50, 20, &with_footer);
        let before = fs::read(&file.0).unwrap();
        let mut handle = OpenOptions::new()
            .read(true)
            .write(true)
            .open(&file.0)
            .unwrap();
        declare_whole_id3v2_region(&mut handle).unwrap();
        assert_eq!(handle.stream_position().unwrap(), 0, "cursor must reset");
        let after = fs::read(&file.0).unwrap();
        assert_eq!(&after[..5], &before[..5]);
        assert_eq!(after[5], 0, "flags cleared");
        assert_eq!(&after[6..10], &[0, 0, 0, 30], "footer joins the body");
        assert_eq!(&after[10..], &before[10..], "body and audio untouched");
        assert_eq!(region_of(&file), Some(10 + 30));

        let plain = id3v2_file(0, 20, &audio);
        let before = fs::read(&plain.0).unwrap();
        let mut handle = OpenOptions::new()
            .read(true)
            .write(true)
            .open(&plain.0)
            .unwrap();
        declare_whole_id3v2_region(&mut handle).unwrap();
        assert_eq!(fs::read(&plain.0).unwrap(), before, "plain tag unchanged");
    }

    #[test]
    fn mp3_tag_padding_fills_the_region_or_adds_headroom() {
        assert_eq!(mp3_tag_padding(Some(110), 100), 10);
        assert_eq!(mp3_tag_padding(Some(100), 100), 0);
        assert_eq!(mp3_tag_padding(Some(99), 100), 2048);
        assert_eq!(mp3_tag_padding(None, 100), 2048);
        assert_eq!(mp3_tag_padding(Some(100 + (5 << 20)), 100), 1 << 20);
    }

    struct TestFile(PathBuf);

    impl TestFile {
        fn new(extension: &str) -> Self {
            let sequence = TEST_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
            Self(std::env::temp_dir().join(format!(
                "vauta-audio-metadata-{}-{sequence}.{extension}",
                std::process::id()
            )))
        }
    }

    impl Drop for TestFile {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.0);
        }
    }

    fn write_atom_header(file: &mut File, size: u64, kind: &[u8; 4]) {
        assert!(u32::try_from(size).is_ok());
        file.write_all(&(size as u32).to_be_bytes()).unwrap();
        file.write_all(kind).unwrap();
    }

    fn sparse_m4a_with_artwork(image_length: usize) -> TestFile {
        let data_size = 16_u64 + image_length as u64;
        let covr_size = 8 + data_size;
        let ilst_size = 8 + covr_size;
        let meta_size = 12 + ilst_size;
        let udta_size = 8 + meta_size;
        let moov_size = 8 + udta_size;
        let test_file = TestFile::new("m4a");
        let mut file = File::create(&test_file.0).unwrap();
        write_atom_header(&mut file, moov_size, b"moov");
        write_atom_header(&mut file, udta_size, b"udta");
        write_atom_header(&mut file, meta_size, b"meta");
        file.write_all(&[0; 4]).unwrap();
        write_atom_header(&mut file, ilst_size, b"ilst");
        write_atom_header(&mut file, covr_size, b"covr");
        write_atom_header(&mut file, data_size, b"data");
        file.write_all(&[0; 8]).unwrap();
        file.set_len(moov_size).unwrap();
        test_file
    }

    #[test]
    fn flac_rewrite_replaces_only_the_expected_staging_file() {
        let staged = TestFile::new("staged.flac");
        let rewritten = TestFile::new("rewrite.flac");
        fs::write(&staged.0, b"old staged bytes").unwrap();
        fs::write(&rewritten.0, b"rewritten bytes").unwrap();

        replace_flac_rewrite(&rewritten.0, &staged.0).unwrap();

        assert_eq!(fs::read(&staged.0).unwrap(), b"rewritten bytes");
        assert!(!rewritten.0.exists());
    }

    #[test]
    fn flac_rewrite_reports_install_failure_without_changing_staging() {
        let staged = TestFile::new("staged.flac");
        let missing_rewrite = TestFile::new("missing.flac");
        fs::write(&staged.0, b"old staged bytes").unwrap();

        let error = replace_flac_rewrite(&missing_rewrite.0, &staged.0).unwrap_err();

        assert!(error.contains("Could not install the prepared FLAC metadata"));
        assert_eq!(fs::read(&staged.0).unwrap(), b"old staged bytes");
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn flac_rewrite_reports_parent_persistence_failure() {
        let staged = TestFile::new("staged.flac");
        let rewritten = TestFile::new("rewrite.flac");
        fs::write(&staged.0, b"old staged bytes").unwrap();
        fs::write(&rewritten.0, b"rewritten bytes").unwrap();

        let error = replace_flac_rewrite_with(&rewritten.0, &staged.0, |_| {
            Err("injected directory sync failure".to_string())
        })
        .unwrap_err();

        assert_eq!(error, "injected directory sync failure");
        assert_eq!(fs::read(&staged.0).unwrap(), b"rewritten bytes");
        assert!(!rewritten.0.exists());
    }

    #[test]
    fn m4a_preflight_accepts_artwork_at_the_byte_limit_without_reading_it() {
        let file = sparse_m4a_with_artwork(MAX_ARTWORK_BYTES);
        validate_m4a_metadata_allocations(&file.0).unwrap();
    }

    #[test]
    fn m4a_preflight_rejects_oversized_artwork_before_reading_it() {
        let file = sparse_m4a_with_artwork(MAX_ARTWORK_BYTES + 1);
        let error = validate_m4a_metadata_allocations(&file.0).unwrap_err();
        assert!(error.contains("embedded cover art exceeds"));
    }

    #[test]
    fn m4a_preflight_rejects_excessive_retained_metadata() {
        let ilst_size = 8_u64 + MAX_PARSED_TAG_CACHE_BYTES as u64 + 1;
        let meta_size = 12 + ilst_size;
        let moov_size = 8 + meta_size;
        let test_file = TestFile::new("m4a");
        let mut file = File::create(&test_file.0).unwrap();
        write_atom_header(&mut file, moov_size, b"moov");
        write_atom_header(&mut file, meta_size, b"meta");
        file.write_all(&[0; 4]).unwrap();
        write_atom_header(&mut file, ilst_size, b"ilst");
        file.set_len(moov_size).unwrap();
        let error = validate_m4a_metadata_allocations(&test_file.0).unwrap_err();
        assert!(error.contains("stored metadata exceeds"));
    }

    #[test]
    fn m4a_preflight_rejects_atom_bounds_past_end_of_file() {
        let test_file = TestFile::new("m4a");
        let mut file = File::create(&test_file.0).unwrap();
        write_atom_header(&mut file, 64, b"moov");
        file.seek(SeekFrom::Start(8)).unwrap();
        file.set_len(8).unwrap();
        let error = validate_m4a_metadata_allocations(&test_file.0).unwrap_err();
        assert!(error.contains("container block has invalid bounds"));
    }

    #[test]
    fn vorbis_comment_count_is_bounded_by_the_encoded_block() {
        let mut malformed = Vec::new();
        malformed.extend(0_u32.to_le_bytes());
        malformed.extend(u32::MAX.to_le_bytes());
        assert!(parse_raw_vorbis_comment(&malformed).is_err());

        let mut valid = Vec::new();
        valid.extend(0_u32.to_le_bytes());
        valid.extend(1_u32.to_le_bytes());
        valid.extend(3_u32.to_le_bytes());
        valid.extend(b"A=x");
        let parsed = parse_raw_vorbis_comment(&valid).unwrap();
        assert_eq!(parsed.entries, vec![("A".to_string(), "x".to_string())]);
    }
    #[test]
    fn flac_output_rejects_oversized_comments_and_pictures_before_opening_files() {
        let mut tag = super::FlacTag::new();
        tag.push_block(super::FlacBlock::Unknown((
            4,
            vec![0; super::MAX_FLAC_BLOCK_BYTES],
        )));
        assert!(super::validate_flac_output(&tag).is_ok());
        tag.push_block(super::FlacBlock::Unknown((
            4,
            vec![0; super::MAX_FLAC_BLOCK_BYTES + 1],
        )));
        let error =
            super::write_flac_to_path(&tag, std::path::Path::new("/nonexistent/isolated.flac"))
                .unwrap_err();
        assert!(error.contains("16,777,215 bytes"));
        let mut tag = super::FlacTag::new();
        let mut picture = metaflac::block::Picture::new();
        picture.data = vec![0; super::MAX_FLAC_BLOCK_BYTES - 31];
        tag.push_block(super::FlacBlock::Picture(picture));
        assert!(super::validate_flac_output(&tag)
            .unwrap_err()
            .contains("16,777,215 bytes"));
    }
    #[test]
    fn vorbis_comment_vector_amplification_is_rejected_before_reserving() {
        let count = 3_000_000u32;
        let mut data = Vec::new();
        data.extend(0u32.to_le_bytes());
        data.extend(count.to_le_bytes());
        for _ in 0..count {
            data.extend(1u32.to_le_bytes());
            data.push(b'=');
        }
        assert!(super::parse_raw_vorbis_comment(&data)
            .unwrap_err()
            .contains("128 MiB limit"));
    }
    #[test]
    fn absent_parsed_comments_preserve_the_raw_comment_block() {
        let raw = super::encode_raw_vorbis_comment(&super::RawVorbisComment {
            vendor_string: "vendor".to_string(),
            entries: vec![("TITLE".to_string(), "Keep".to_string())],
        });
        let mut tag = super::FlacTag::new();
        tag.push_block(super::FlacBlock::Unknown((4, raw.clone())));
        let metadata = super::FlacMetadata::new(tag, None);
        let blocks: Vec<_> = metadata.tag.blocks().collect();
        assert_eq!(blocks.len(), 1);
        assert!(matches!(blocks[0], super::FlacBlock::Unknown((4, bytes)) if bytes == &raw));
    }

    #[test]
    fn m4a_preflight_rejects_excessive_container_nesting() {
        let file = TestFile::new("m4a");
        let mut bytes = Vec::new();
        for index in (0..128).rev() {
            let mut container = Vec::new();
            container.extend(((bytes.len() + 8) as u32).to_be_bytes());
            container.extend(if index == 0 { b"moov" } else { b"udta" });
            container.extend(bytes);
            bytes = container;
        }
        fs::write(&file.0, bytes).unwrap();
        assert!(validate_m4a_metadata_allocations(&file.0).is_err());
    }

    fn flac_streaminfo(seed: u8) -> Vec<u8> {
        (0..34).map(|index| seed.wrapping_add(index)).collect()
    }

    fn flac_comments(vendor: &str, entries: &[(&str, &str)]) -> Vec<u8> {
        super::encode_raw_vorbis_comment(&super::RawVorbisComment {
            vendor_string: vendor.to_string(),
            entries: entries
                .iter()
                .map(|(key, value)| (key.to_string(), value.to_string()))
                .collect(),
        })
    }

    fn flac_picture(picture_type: u32, mime: &str, description: &str, image: &[u8]) -> Vec<u8> {
        let mut bytes = picture_type.to_be_bytes().to_vec();
        bytes.extend((mime.len() as u32).to_be_bytes());
        bytes.extend(mime.as_bytes());
        bytes.extend((description.len() as u32).to_be_bytes());
        bytes.extend(description.as_bytes());
        bytes.extend([0_u8; 16]);
        bytes.extend((image.len() as u32).to_be_bytes());
        bytes.extend(image);
        bytes
    }

    fn flac_cuesheet() -> Vec<u8> {
        let mut bytes = vec![0_u8; 128];
        bytes.extend(88_200_u64.to_be_bytes());
        bytes.push(0x80);
        bytes.extend([0_u8; 258]);
        bytes.push(1);
        bytes.extend(44_100_u64.to_be_bytes());
        bytes.push(1);
        bytes.extend([0_u8; 12]);
        bytes.push(0x40);
        bytes.extend([0_u8; 13]);
        bytes.push(1);
        bytes.extend(0_u64.to_be_bytes());
        bytes.push(1);
        bytes.extend([0_u8; 3]);
        bytes
    }

    /// A FLAC file with the given metadata blocks followed by fake audio frames.
    fn flac_file(blocks: &[(u8, Vec<u8>)]) -> Vec<u8> {
        let mut bytes = b"fLaC".to_vec();
        for (index, (kind, data)) in blocks.iter().enumerate() {
            let last = if index + 1 == blocks.len() { 0x80 } else { 0 };
            bytes.push(kind | last);
            bytes.extend(&(data.len() as u32).to_be_bytes()[1..]);
            bytes.extend(data);
        }
        bytes.extend([0xff, 0xf8, 1, 2, 3, 4, 5, 6, 7, 8]);
        bytes
    }

    fn flac_metadata_length(bytes: &[u8]) -> usize {
        let mut offset = 4;
        loop {
            let last = bytes[offset] & 0x80 != 0;
            let length =
                u32::from_be_bytes([0, bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]])
                    as usize;
            offset += 4 + length;
            if last {
                return offset;
            }
        }
    }

    fn flac_comment_block(bytes: &[u8]) -> Option<&[u8]> {
        let mut offset = 4;
        loop {
            let last = bytes[offset] & 0x80 != 0;
            let length =
                u32::from_be_bytes([0, bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]])
                    as usize;
            if bytes[offset] & 0x7f == 4 {
                return Some(&bytes[offset + 4..offset + 4 + length]);
            }
            offset += 4 + length;
            if last {
                return None;
            }
        }
    }

    fn assert_flac_reads_match_the_dependency_reader(bytes: &[u8]) {
        let file = TestFile::new("flac");
        fs::write(&file.0, bytes).unwrap();
        let comments =
            flac_comment_block(bytes).map(|data| super::parse_raw_vorbis_comment(data).unwrap());
        let expected =
            super::FlacMetadata::new(super::FlacTag::read_from_path(&file.0).unwrap(), comments);
        let actual = super::read_flac_metadata(&mut File::open(&file.0).unwrap()).unwrap();

        let describe = |metadata: &super::FlacMetadata| -> Vec<String> {
            metadata
                .tag
                .blocks()
                .map(|block| format!("{block:?}"))
                .collect()
        };
        assert_eq!(describe(&actual), describe(&expected));
        let encode = |metadata: &super::FlacMetadata| {
            let mut output = Vec::new();
            metadata.tag.clone().write_to(&mut output).unwrap();
            output
        };
        assert_eq!(encode(&actual), encode(&expected));
        assert_eq!(
            actual
                .comments
                .as_ref()
                .map(|c| (&c.vendor_string, &c.entries)),
            expected
                .comments
                .as_ref()
                .map(|c| (&c.vendor_string, &c.entries)),
        );
    }

    #[test]
    fn flac_single_pass_read_matches_the_dependency_reader() {
        let image = vec![0x89, b'P', b'N', b'G', 1, 2, 3, 4];
        let tagged = decode_hex(include_str!("../test-fixtures/flac/tagged.flac.hex"));
        let fixtures = [
            flac_file(&[(0, flac_streaminfo(1))]),
            flac_file(&[(0, flac_streaminfo(1)), (4, flac_comments("vendor", &[]))]),
            flac_file(&[
                (0, flac_streaminfo(2)),
                (
                    4,
                    flac_comments(
                        "vendor",
                        &[
                            ("ARTIST", "One"),
                            ("artist", "Two"),
                            ("Title", "Song"),
                            ("X", ""),
                        ],
                    ),
                ),
            ]),
            flac_file(&[
                (0, flac_streaminfo(3)),
                (6, flac_picture(3, "image/png", "front", &image)),
                (4, flac_comments("v", &[("TITLE", "T")])),
                (6, flac_picture(4, "image/png", "", &[])),
                (6, flac_picture(0, "", "other", &image)),
            ]),
            flac_file(&[
                (0, flac_streaminfo(4)),
                (1, vec![0; 300]),
                (3, vec![7; 36]),
                (2, [b"abcd".as_slice(), b"payload"].concat()),
                (5, flac_cuesheet()),
                (4, flac_comments("v", &[("TITLE", "T")])),
                (127, vec![1, 2, 3]),
                (1, vec![]),
                (6, flac_picture(3, "image/png", "front", &image)),
            ]),
            // A second stream information block is invalid FLAC, but the read
            // path has always accepted it; both readers must keep the last one.
            flac_file(&[
                (0, flac_streaminfo(5)),
                (4, flac_comments("v", &[])),
                (0, flac_streaminfo(9)),
            ]),
            tagged,
        ];
        for bytes in &fixtures {
            assert_flac_reads_match_the_dependency_reader(bytes);
        }
    }

    fn decode_hex(contents: &str) -> Vec<u8> {
        let digits: Vec<u8> = contents
            .bytes()
            .filter(|b| !b.is_ascii_whitespace())
            .collect();
        digits
            .chunks(2)
            .map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap())
            .collect()
    }

    struct CountingReader<R> {
        inner: R,
        consumed: usize,
    }

    impl<R: std::io::Read> std::io::Read for CountingReader<R> {
        fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
            let count = self.inner.read(buffer)?;
            self.consumed += count;
            Ok(count)
        }
    }

    #[test]
    fn flac_metadata_is_read_once_and_stops_after_the_last_block() {
        let bytes = flac_file(&[
            (0, flac_streaminfo(1)),
            (4, flac_comments("v", &[("TITLE", "T")])),
            (6, flac_picture(3, "image/png", "", &[9; 4096])),
        ]);
        let mut reader = CountingReader {
            inner: std::io::Cursor::new(bytes.clone()),
            consumed: 0,
        };
        super::read_flac_metadata(&mut reader).unwrap();
        assert_eq!(reader.consumed, flac_metadata_length(&bytes));
        assert!(reader.consumed < bytes.len(), "audio frames stay unread");
    }

    #[test]
    fn flac_metadata_with_too_many_empty_blocks_is_rejected() {
        let per_block = 4 + std::mem::size_of::<super::FlacBlock>();
        let count = MAX_PARSED_TAG_CACHE_BYTES / per_block + 1;
        let mut bytes = flac_file(&[(0, flac_streaminfo(1))]);
        // Clear the last-block flag on stream information, then append empty
        // padding blocks, the final one flagged as last.
        let audio = bytes.split_off(flac_metadata_length(&bytes));
        bytes[4] &= 0x7f;
        for index in 0..count {
            bytes.extend([if index + 1 == count { 0x81 } else { 0x01 }, 0, 0, 0]);
        }
        bytes.extend(audio);
        let error = super::read_flac_metadata(&mut std::io::Cursor::new(bytes))
            .map(|_| ())
            .expect_err("an unbounded number of blocks must be refused");
        assert_eq!(error, "FLAC metadata exceeds the 128 MiB limit.");
    }

    #[test]
    fn flac_read_rejects_invalid_blocks_without_panicking() {
        let image = [1_u8, 2, 3];
        let cases: Vec<(&str, Vec<u8>)> = vec![
            // The validator rejects an application block without its four-byte ID.
            (
                "short application",
                flac_file(&[(0, flac_streaminfo(1)), (2, vec![1, 2])]),
            ),
            ("truncated picture", {
                let mut picture = flac_picture(3, "image/png", "", &image);
                picture.truncate(picture.len() - 1);
                flac_file(&[(0, flac_streaminfo(1)), (6, picture)])
            }),
            (
                "duplicate comments",
                flac_file(&[
                    (0, flac_streaminfo(1)),
                    (4, flac_comments("v", &[])),
                    (4, flac_comments("v", &[])),
                ]),
            ),
            (
                "no stream info first",
                flac_file(&[(1, vec![0; 4]), (0, flac_streaminfo(1))]),
            ),
        ];
        for (name, bytes) in cases {
            let error =
                super::read_flac_metadata(&mut std::io::Cursor::new(bytes)).expect_err(name);
            assert!(
                error.contains("Could not read FLAC metadata"),
                "{name}: {error}"
            );
        }
    }
}
