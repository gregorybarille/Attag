//! Writes tags into the untagged audio files made by scripts/make-fixtures.sh.
//! Usage: make_fixtures <fixtures dir> <cover.jpg>

use lofty::TextEncoding;
use lofty::config::WriteOptions;
use lofty::id3::v1::Id3v1Tag;
use lofty::id3::v2::{ExtendedTextFrame, Frame, Id3v2Tag};
use lofty::mp4::{Atom, AtomData, AtomIdent, Ilst};
use lofty::ogg::tag::VorbisComments;
use lofty::picture::{MimeType, Picture, PictureType};
use lofty::prelude::*;
use lofty::tag::{ItemValue, Tag, TagItem, TagType};
use std::borrow::Cow;
use std::path::{Path, PathBuf};

fn generic(tag_type: TagType, title: &str, cover: &[u8]) -> Tag {
    let mut tag = Tag::new(tag_type);
    let text = |k, v: &str| TagItem::new(k, ItemValue::Text(v.to_string()));
    tag.insert(text(ItemKey::TrackTitle, title));
    tag.push(text(ItemKey::TrackArtist, "Artist A"));
    tag.push(text(ItemKey::TrackArtist, "Artist B"));
    tag.insert(text(ItemKey::AlbumTitle, "Fixture Album"));
    tag.insert(text(ItemKey::AlbumArtist, "Various"));
    tag.insert(text(ItemKey::RecordingDate, "2019-03-01"));
    tag.push(text(ItemKey::Genre, "Rock"));
    tag.push(text(ItemKey::Genre, "Jazz"));
    tag.set_track(3);
    tag.set_track_total(12);
    tag.set_disk(1);
    tag.set_disk_total(2);
    tag.push_picture(
        Picture::unchecked(cover.to_vec())
            .pic_type(PictureType::CoverFront)
            .mime_type(MimeType::Jpeg)
            .build(),
    );
    tag
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<PathBuf> = std::env::args_os().skip(1).map(PathBuf::from).collect();
    let [dir, cover] = args.as_slice() else {
        return Err("usage: make_fixtures <dir> <cover.jpg>".into());
    };
    let cover = std::fs::read(cover)?;
    let opts = WriteOptions::default();
    let at = |name: &str| -> PathBuf { Path::new(dir).join(name) };

    for name in ["sample.mp3", "sample.wav", "sample.aiff"] {
        let mut id3 = Id3v2Tag::from(generic(TagType::Id3v2, name, &cover));
        // A frame the app does not display; must survive every write.
        id3.insert(Frame::UserText(ExtendedTextFrame::new(
            TextEncoding::UTF8,
            Cow::Borrowed("ATTAG_EXTRA"),
            Cow::Borrowed("keep me"),
        )));
        id3.save_to_path(at(name), opts)?;
    }
    // A second tag type on the MP3, for other_tags.
    let mut v1 = Id3v1Tag::new();
    v1.set_title("v1 title".into());
    v1.save_to_path(at("sample.mp3"), opts)?;

    for name in ["sample.flac", "sample.ogg", "sample.opus"] {
        let mut vc = VorbisComments::from(generic(TagType::VorbisComments, name, &cover));
        vc.push("ATTAG_EXTRA".into(), "keep me".into());
        vc.save_to_path(at(name), opts)?;
    }

    let mut ilst = Ilst::from(generic(TagType::Mp4Ilst, "sample.m4a", &cover));
    ilst.insert(Atom::new(
        AtomIdent::Freeform {
            mean: Cow::Borrowed("com.attag"),
            name: Cow::Borrowed("EXTRA"),
        },
        AtomData::UTF8("keep me".into()),
    ));
    ilst.save_to_path(at("sample.m4a"), opts)?;
    Ok(())
}
