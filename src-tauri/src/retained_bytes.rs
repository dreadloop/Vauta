//! How much memory parsed metadata holds, and the one limit on it. The metadata
//! readers and `id3_limits.rs` refuse a file above the limit, and the parsed-tag
//! cache evicts entries to stay within it. A frame type with no known size counts
//! as unmeasurable, so its file is refused instead of underestimated.

use crate::audio_metadata::AudioMetadata;
use id3::{
    frame::{Content, Frame},
    Tag, TagLike,
};

pub(crate) const MAX_PARSED_TAG_CACHE_BYTES: usize = 128 * 1024 * 1024;

pub(crate) fn add_retained_bytes(total: &mut usize, bytes: usize) -> Option<()> {
    *total = total.checked_add(bytes)?;
    Some(())
}

fn vector_allocation_bytes<T>(values: &Vec<T>) -> Option<usize> {
    values.capacity().checked_mul(std::mem::size_of::<T>())
}

fn frame_vector_retained_bytes(frames: &Vec<Frame>) -> Option<usize> {
    let mut bytes = vector_allocation_bytes(frames)?;
    for frame in frames {
        add_retained_bytes(&mut bytes, frame.id().len())?;
        add_retained_bytes(&mut bytes, content_retained_bytes(frame.content())?)?;
    }
    Some(bytes)
}

fn content_retained_bytes(content: &Content) -> Option<usize> {
    let mut bytes = 0;
    match content {
        Content::Text(value) | Content::Link(value) => {
            add_retained_bytes(&mut bytes, value.capacity())?;
        }
        Content::ExtendedText(value) => {
            add_retained_bytes(&mut bytes, value.description.capacity())?;
            add_retained_bytes(&mut bytes, value.value.capacity())?;
        }
        Content::ExtendedLink(value) => {
            add_retained_bytes(&mut bytes, value.description.capacity())?;
            add_retained_bytes(&mut bytes, value.link.capacity())?;
        }
        Content::Comment(value) => {
            add_retained_bytes(&mut bytes, value.lang.capacity())?;
            add_retained_bytes(&mut bytes, value.description.capacity())?;
            add_retained_bytes(&mut bytes, value.text.capacity())?;
        }
        Content::Popularimeter(value) => {
            add_retained_bytes(&mut bytes, value.user.capacity())?;
        }
        Content::Lyrics(value) => {
            add_retained_bytes(&mut bytes, value.lang.capacity())?;
            add_retained_bytes(&mut bytes, value.description.capacity())?;
            add_retained_bytes(&mut bytes, value.text.capacity())?;
        }
        Content::SynchronisedLyrics(value) => {
            add_retained_bytes(&mut bytes, value.lang.capacity())?;
            add_retained_bytes(&mut bytes, value.description.capacity())?;
            add_retained_bytes(&mut bytes, vector_allocation_bytes(&value.content)?)?;
            for (_, text) in &value.content {
                add_retained_bytes(&mut bytes, text.capacity())?;
            }
        }
        Content::Picture(value) => {
            add_retained_bytes(&mut bytes, value.mime_type.capacity())?;
            add_retained_bytes(&mut bytes, value.description.capacity())?;
            add_retained_bytes(&mut bytes, value.data.capacity())?;
        }
        Content::EncapsulatedObject(value) => {
            add_retained_bytes(&mut bytes, value.mime_type.capacity())?;
            add_retained_bytes(&mut bytes, value.filename.capacity())?;
            add_retained_bytes(&mut bytes, value.description.capacity())?;
            add_retained_bytes(&mut bytes, value.data.capacity())?;
        }
        Content::Chapter(value) => {
            add_retained_bytes(&mut bytes, value.element_id.capacity())?;
            add_retained_bytes(&mut bytes, frame_vector_retained_bytes(&value.frames)?)?;
        }
        Content::MpegLocationLookupTable(value) => {
            add_retained_bytes(&mut bytes, vector_allocation_bytes(&value.references)?)?;
        }
        Content::Private(value) => {
            add_retained_bytes(&mut bytes, value.owner_identifier.capacity())?;
            add_retained_bytes(&mut bytes, value.private_data.capacity())?;
        }
        Content::TableOfContents(value) => {
            add_retained_bytes(&mut bytes, value.element_id.capacity())?;
            add_retained_bytes(&mut bytes, vector_allocation_bytes(&value.elements)?)?;
            for element in &value.elements {
                add_retained_bytes(&mut bytes, element.capacity())?;
            }
            add_retained_bytes(&mut bytes, frame_vector_retained_bytes(&value.frames)?)?;
        }
        Content::UniqueFileIdentifier(value) => {
            add_retained_bytes(&mut bytes, value.owner_identifier.capacity())?;
            add_retained_bytes(&mut bytes, value.identifier.capacity())?;
        }
        Content::InvolvedPeopleList(value) => {
            add_retained_bytes(&mut bytes, vector_allocation_bytes(&value.items)?)?;
            for item in &value.items {
                add_retained_bytes(&mut bytes, item.involvement.capacity())?;
                add_retained_bytes(&mut bytes, item.involvee.capacity())?;
            }
        }
        Content::Unknown(value) => {
            add_retained_bytes(&mut bytes, value.data.capacity())?;
        }
        _ => return None,
    }
    Some(bytes)
}

fn retained_tag_bytes(tag: &Tag) -> Option<usize> {
    let mut bytes = std::mem::size_of::<Tag>();
    add_retained_bytes(&mut bytes, frame_vector_retained_bytes(tag.frames_vec())?)?;
    Some(bytes)
}

pub(crate) fn retained_audio_metadata_bytes(metadata: &AudioMetadata) -> Option<usize> {
    match metadata {
        AudioMetadata::Mp3(Some(tag)) => retained_tag_bytes(tag),
        AudioMetadata::Mp3(None) => Some(std::mem::size_of::<AudioMetadata>()),
        AudioMetadata::M4a(_) | AudioMetadata::Flac(_) => metadata.retained_payload_bytes(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use id3::{
        frame::{Chapter, ExtendedText, Lyrics, Picture, PictureType, Private, Unknown},
        Version,
    };

    #[test]
    fn parsed_tag_cache_byte_limit_matches_the_documented_runtime_limit() {
        // docs/ARCHITECTURE.md lists this value under "Runtime limits".
        assert_eq!(MAX_PARSED_TAG_CACHE_BYTES, 128 * 1024 * 1024);
    }

    #[test]
    fn parsed_tag_weight_counts_every_owned_frame_payload() {
        const PAYLOAD_SIZE: usize = 1_048_576;
        let mut tag = Tag::new();
        tag.add_frame(ExtendedText {
            description: "description".to_string(),
            value: "x".repeat(PAYLOAD_SIZE),
        });
        tag.add_frame(Lyrics {
            lang: "eng".to_string(),
            description: "lyrics".to_string(),
            text: "y".repeat(PAYLOAD_SIZE),
        });
        tag.add_frame(Private {
            owner_identifier: "vauta.test".to_string(),
            private_data: vec![1; PAYLOAD_SIZE],
        });
        tag.add_frame(Picture {
            mime_type: "image/jpeg".to_string(),
            picture_type: PictureType::CoverFront,
            description: String::new(),
            data: vec![2; PAYLOAD_SIZE],
        });
        tag.add_frame(Frame::with_content(
            "XVAU",
            Content::Unknown(Unknown {
                data: vec![3; PAYLOAD_SIZE],
                version: Version::Id3v24,
            }),
        ));
        tag.add_frame(Chapter {
            element_id: "chapter".to_string(),
            start_time: 0,
            end_time: 1,
            start_offset: u32::MAX,
            end_offset: u32::MAX,
            frames: vec![Frame::with_content(
                "TIT2",
                Content::Text("z".repeat(PAYLOAD_SIZE)),
            )],
        });

        let retained = retained_tag_bytes(&tag).expect("known frame types should be measurable");

        assert!(
            retained >= PAYLOAD_SIZE * 6,
            "retained byte weight was {retained}"
        );
    }
}
