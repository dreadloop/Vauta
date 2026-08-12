use id3::{
    frame::{Picture, PictureType},
    no_tag_ok, Tag as Id3Tag, TagLike, Version,
};
use mp4ameta::{Data, Img, ReadConfig, Tag as Mp4Tag, WriteConfig};
use std::path::Path;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum AudioFormat {
    Mp3,
    M4a,
}

impl AudioFormat {
    pub(crate) fn from_path(path: &Path) -> Option<Self> {
        match path.extension().and_then(|extension| extension.to_str()) {
            Some(extension) if extension.eq_ignore_ascii_case("mp3") => Some(Self::Mp3),
            Some(extension) if extension.eq_ignore_ascii_case("m4a") => Some(Self::M4a),
            _ => None,
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) enum AudioMetadata {
    Mp3(Option<Id3Tag>),
    M4a(Mp4Tag),
}

impl AudioMetadata {
    pub(crate) fn read_from_path(path: &Path) -> Result<Self, String> {
        match AudioFormat::from_path(path) {
            Some(AudioFormat::Mp3) => no_tag_ok(Id3Tag::read_from_path(path))
                .map(Self::Mp3)
                .map_err(|error| format!("Could not read ID3 tags: {error}")),
            Some(AudioFormat::M4a) => {
                let config = ReadConfig {
                    read_meta_items: true,
                    read_image_data: true,
                    ..ReadConfig::NONE
                };
                Mp4Tag::read_with_path(path, &config)
                    .map(Self::M4a)
                    .map_err(|error| format!("Could not read M4A metadata: {error}"))
            }
            None => Err("Unsupported audio file type".to_string()),
        }
    }

    pub(crate) fn title(&self) -> &str {
        match self {
            Self::Mp3(tag) => tag.as_ref().and_then(TagLike::title).unwrap_or_default(),
            Self::M4a(tag) => tag.title().unwrap_or_default(),
        }
    }

    pub(crate) fn artist(&self) -> &str {
        match self {
            Self::Mp3(tag) => tag.as_ref().and_then(TagLike::artist).unwrap_or_default(),
            Self::M4a(tag) => tag.artist().unwrap_or_default(),
        }
    }

    pub(crate) fn album_artist(&self) -> &str {
        match self {
            Self::Mp3(tag) => tag
                .as_ref()
                .and_then(TagLike::album_artist)
                .unwrap_or_default(),
            Self::M4a(tag) => tag.album_artist().unwrap_or_default(),
        }
    }

    pub(crate) fn album(&self) -> &str {
        match self {
            Self::Mp3(tag) => tag.as_ref().and_then(TagLike::album).unwrap_or_default(),
            Self::M4a(tag) => tag.album().unwrap_or_default(),
        }
    }

    pub(crate) fn genre(&self) -> &str {
        match self {
            Self::Mp3(tag) => tag.as_ref().and_then(TagLike::genre).unwrap_or_default(),
            Self::M4a(tag) => tag.genre().unwrap_or_default(),
        }
    }

    pub(crate) fn track_number(&self) -> Option<u32> {
        match self {
            Self::Mp3(tag) => tag.as_ref().and_then(TagLike::track),
            Self::M4a(tag) => tag.track_number().map(u32::from),
        }
    }

    pub(crate) fn artwork(&self) -> Option<&[u8]> {
        match self {
            Self::Mp3(Some(tag)) => tag
                .pictures()
                .filter(|picture| picture.picture_type == PictureType::CoverFront)
                .chain(tag.pictures())
                .map(|picture| picture.data.as_slice())
                .find(|data| supported_image_data(data)),
            Self::Mp3(None) => None,
            Self::M4a(tag) => tag
                .artworks()
                .map(|image| image.data)
                .find(|data| supported_image_data(data)),
        }
    }

    pub(crate) fn set_title(&mut self, value: &str) {
        match self {
            Self::Mp3(tag) => Self::mp3_tag(tag).set_title(value),
            Self::M4a(tag) if value.is_empty() => tag.remove_title(),
            Self::M4a(tag) => tag.set_title(value),
        }
    }

    pub(crate) fn set_artist(&mut self, value: &str) {
        match self {
            Self::Mp3(tag) => Self::mp3_tag(tag).set_artist(value),
            Self::M4a(tag) if value.is_empty() => tag.remove_artists(),
            Self::M4a(tag) => tag.set_artist(value),
        }
    }

    pub(crate) fn set_album_artist(&mut self, value: &str) {
        match self {
            Self::Mp3(tag) if value.is_empty() => {
                if let Some(tag) = tag.as_mut() {
                    tag.remove_album_artist();
                }
            }
            Self::Mp3(tag) => Self::mp3_tag(tag).set_album_artist(value),
            Self::M4a(tag) if value.is_empty() => tag.remove_album_artists(),
            Self::M4a(tag) => tag.set_album_artist(value),
        }
    }

    pub(crate) fn set_album(&mut self, value: &str) {
        match self {
            Self::Mp3(tag) => Self::mp3_tag(tag).set_album(value),
            Self::M4a(tag) if value.is_empty() => tag.remove_album(),
            Self::M4a(tag) => tag.set_album(value),
        }
    }

    pub(crate) fn set_genre(&mut self, value: &str) {
        match self {
            Self::Mp3(tag) if value.is_empty() => {
                if let Some(tag) = tag.as_mut() {
                    tag.remove_genre();
                }
            }
            Self::Mp3(tag) => Self::mp3_tag(tag).set_genre(value),
            Self::M4a(tag) if value.is_empty() => tag.remove_genres(),
            Self::M4a(tag) => tag.set_genre(value),
        }
    }

    pub(crate) fn set_track_number(&mut self, value: Option<u32>) -> Result<(), String> {
        match self {
            Self::Mp3(tag) => {
                if let Some(number) = value {
                    Self::mp3_tag(tag).set_track(number);
                } else if let Some(tag) = tag.as_mut() {
                    tag.remove_track();
                }
                Ok(())
            }
            Self::M4a(tag) => {
                if let Some(number) = value {
                    let number = u16::try_from(number)
                        .map_err(|_| "M4A Track # must be between 1 and 65,535".to_string())?;
                    tag.set_track_number(number);
                } else {
                    tag.remove_track_number();
                }
                Ok(())
            }
        }
    }

    pub(crate) fn replace_artwork(
        &mut self,
        artwork: Option<(&str, Vec<u8>)>,
    ) -> Result<(), String> {
        match self {
            Self::Mp3(tag) => {
                let tag = Self::mp3_tag(tag);
                tag.remove_all_pictures();
                if let Some((mime_type, data)) = artwork {
                    tag.add_frame(Picture {
                        mime_type: mime_type.to_string(),
                        picture_type: PictureType::CoverFront,
                        description: String::new(),
                        data,
                    });
                }
            }
            Self::M4a(tag) => {
                tag.remove_artworks();
                if let Some((_, data)) = artwork {
                    let image = if data.starts_with(&[0xff, 0xd8, 0xff]) {
                        Img::jpeg(data)
                    } else if data.starts_with(b"\x89PNG\r\n\x1a\n") {
                        Img::png(data)
                    } else if data.starts_with(b"BM") {
                        Img::bmp(data)
                    } else {
                        return Err("M4A cover art must be JPEG, PNG, or BMP".to_string());
                    };
                    tag.set_artwork(image);
                }
            }
        }
        Ok(())
    }

    pub(crate) fn write_to_path(&self, path: &Path) -> Result<(), String> {
        match self {
            Self::Mp3(Some(tag)) => tag
                .write_to_path(path, Version::Id3v24)
                .map_err(|error| format!("Could not write ID3 tags: {error}")),
            Self::Mp3(None) => Ok(()),
            Self::M4a(tag) => {
                let config = WriteConfig {
                    write_meta_items: true,
                    ..WriteConfig::NONE
                };
                tag.write_with_path(path, &config)
                    .map_err(|error| format!("Could not write M4A metadata: {error}"))
            }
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
        }
    }

    fn mp3_tag(tag: &mut Option<Id3Tag>) -> &mut Id3Tag {
        tag.get_or_insert_with(Id3Tag::new)
    }
}

pub(crate) fn is_supported_audio(path: &Path) -> bool {
    AudioFormat::from_path(path).is_some()
}

fn supported_image_data(data: &[u8]) -> bool {
    data.starts_with(&[0xff, 0xd8, 0xff])
        || data.starts_with(b"\x89PNG\r\n\x1a\n")
        || (data.len() >= 12 && &data[0..4] == b"RIFF" && &data[8..12] == b"WEBP")
        || data.starts_with(b"GIF87a")
        || data.starts_with(b"GIF89a")
        || data.starts_with(b"BM")
}
