//! SPEC 5.5: a save changes only the edited fields, byte for byte as stored,
//! and refuses a file whose tag lofty cannot read in full.
mod common;

use attag_lib::model::FieldEdit;
use attag_lib::read::read_track;
use attag_lib::write;
use common::{TempDir, snapshot};
use lofty::TextEncoding;
use lofty::config::{ParseOptions, WriteOptions};
use lofty::file::AudioFile;
use lofty::flac::FlacFile;
use lofty::id3::v2::*;
use lofty::mp4::{Atom, AtomData, AtomIdent, DataType, Mp4File};
use lofty::mpeg::MpegFile;
use std::borrow::Cow;
use std::fs::File;
use std::path::Path;

fn raw() -> ParseOptions {
    ParseOptions::new().implicit_conversions(false)
}

fn not_key(s: Vec<(String, String)>, keys: &[&str]) -> Vec<(String, String)> {
    s.into_iter()
        .filter(|(k, _)| !keys.contains(&k.as_str()))
        .collect()
}

fn id(s: &'static str) -> FrameId<'static> {
    FrameId::Valid(Cow::Borrowed(s))
}

fn text(i: &'static str, v: &str) -> Frame<'static> {
    Frame::Text(TextInformationFrame::new(
        id(i),
        TextEncoding::Latin1,
        v.to_string(),
    ))
}

fn write_id3(p: &Path, tag: Id3v2Tag, v23: bool) {
    let mut f = MpegFile::read_from(&mut File::open(p).unwrap(), raw()).unwrap();
    f.set_id3v2(tag);
    let mut o = WriteOptions::default();
    o.use_id3v23(v23);
    f.save_to_path(p, o).unwrap();
}

#[test]
fn an_id3_title_edit_leaves_every_other_frame_as_stored() {
    let dir = TempDir::new();
    for v23 in [false, true] {
        let p = dir.copy("sample.mp3", &format!("v23-{v23}.mp3"));
        let mut t = Id3v2Tag::new();
        t.insert(text("TIT2", "Old"));
        t.insert(text("TCON", "(17)"));
        t.insert(text("TRCK", "03/12"));
        t.insert(text("TPOS", "01"));
        t.insert(text(if v23 { "TYER" } else { "TDRC" }, "2019"));
        t.insert(Frame::UserText(ExtendedTextFrame::new(
            TextEncoding::Latin1,
            "MusicBrainz Album Id",
            "rel-1",
        )));
        t.insert(Frame::Comment(CommentFrame::new(
            TextEncoding::Latin1,
            *b"eng",
            "",
            "a comment",
        )));
        t.insert(Frame::Popularimeter(PopularimeterFrame::new(
            "someone@example.com",
            196,
            7,
        )));
        write_id3(&p, t, v23);
        let before = snapshot(&p);
        let prev = write::save(&p, &[FieldEdit::Title(Some("New".into()))], false).unwrap();
        assert_eq!(
            not_key(snapshot(&p), &["TIT2"]),
            not_key(before.clone(), &["TIT2"]),
            "v2.3: {v23}"
        );
        assert_eq!(read_track(&p).unwrap().title.as_deref(), Some("New"));
        write::restore(&p, &prev, false).unwrap();
        assert_eq!(snapshot(&p), before, "undo, v2.3: {v23}");
    }
}

#[test]
fn an_id3v23_date_edit_leaves_no_stale_date_frames() {
    let dir = TempDir::new();
    let p = dir.copy("sample.mp3", "date.mp3");
    let mut t = Id3v2Tag::new();
    t.insert(text("TIT2", "Old"));
    t.insert(text("TYER", "2019"));
    t.insert(text("TDAT", "0103"));
    t.insert(text("TIME", "1200"));
    write_id3(&p, t, true);
    assert_eq!(
        read_track(&p).unwrap().date.as_deref(),
        Some("2019-03-01T12:00")
    );
    write::save(&p, &[FieldEdit::Date(Some("2021".into()))], false).unwrap();
    assert_eq!(read_track(&p).unwrap().date.as_deref(), Some("2021"));
    let keys: Vec<String> = snapshot(&p).into_iter().map(|x| x.0).collect();
    assert!(!keys.iter().any(|k| k == "TDAT" || k == "TIME"), "{keys:?}");
    write::save(&p, &[FieldEdit::Date(None)], false).unwrap();
    assert_eq!(read_track(&p).unwrap().date, None);
}

#[test]
fn a_vorbis_title_edit_keeps_track_and_disc_as_written_and_undo_is_exact() {
    let dir = TempDir::new();
    let p = dir.copy("sample.flac", "x.flac");
    let mut f = FlacFile::read_from(&mut File::open(&p).unwrap(), raw()).unwrap();
    let vc = f.vorbis_comments_mut().unwrap();
    for k in ["TRACKNUMBER", "DISCNUMBER", "TRACKTOTAL", "DISCTOTAL"] {
        drop(vc.remove(k));
    }
    vc.push("TRACKNUMBER".into(), "03".into());
    vc.push("DISCNUMBER".into(), "1/2".into());
    f.save_to_path(&p, WriteOptions::default()).unwrap();
    let before = snapshot(&p);
    let prev = write::save(&p, &[FieldEdit::Title(Some("New".into()))], false).unwrap();
    assert_eq!(
        not_key(snapshot(&p), &["TITLE"]),
        not_key(before.clone(), &["TITLE"])
    );
    write::restore(&p, &prev, false).unwrap();
    assert_eq!(snapshot(&p), before);
}

#[test]
fn an_mp4_title_edit_keeps_gnre_and_a_genre_edit_replaces_it() {
    let dir = TempDir::new();
    let p = dir.copy("sample.m4a", "x.m4a");
    let mut f = Mp4File::read_from(&mut File::open(&p).unwrap(), raw()).unwrap();
    let ilst = f.ilst_mut().unwrap();
    ilst.remove(&AtomIdent::Fourcc(*b"\xa9gen")).for_each(drop);
    ilst.insert(Atom::new(
        AtomIdent::Fourcc(*b"gnre"),
        AtomData::Unknown {
            code: DataType::Reserved,
            data: vec![0, 18],
        },
    ));
    f.save_to_path(&p, WriteOptions::default()).unwrap();
    let nam = "Fourcc([169, 110, 97, 109])";
    let before = snapshot(&p);
    write::save(&p, &[FieldEdit::Title(Some("New".into()))], false).unwrap();
    assert_eq!(not_key(snapshot(&p), &[nam]), not_key(before, &[nam]));
    write::save(&p, &[FieldEdit::Genres(vec!["Jazz".into()])], false).unwrap();
    assert_eq!(read_track(&p).unwrap().genres, vec!["Jazz".to_string()]);
    let keys: Vec<String> = snapshot(&p).into_iter().map(|x| x.0).collect();
    assert!(
        !keys.iter().any(|k| k == "Fourcc([103, 110, 114, 101])"),
        "gnre left behind: {keys:?}"
    );
}

/// Replaces the FLAC VORBIS_COMMENT block with raw items.
fn set_raw_vorbis(p: &Path, items: &[&[u8]]) {
    let b = std::fs::read(p).unwrap();
    assert_eq!(&b[..4], b"fLaC");
    let mut out = b"fLaC".to_vec();
    let mut i = 4;
    loop {
        let last = b[i] & 0x80 != 0;
        let ty = b[i] & 0x7f;
        let len = u32::from_be_bytes([0, b[i + 1], b[i + 2], b[i + 3]]) as usize;
        let body = if ty == 4 {
            let mut v = Vec::new();
            v.extend(7u32.to_le_bytes());
            v.extend(b"vendorx");
            v.extend((items.len() as u32).to_le_bytes());
            for it in items {
                v.extend((it.len() as u32).to_le_bytes());
                v.extend(*it);
            }
            v
        } else {
            b[i + 4..i + 4 + len].to_vec()
        };
        out.push(if last { 0x80 | ty } else { ty });
        out.extend(&(body.len() as u32).to_be_bytes()[1..]);
        out.extend(&body);
        i += 4 + len;
        if last {
            break;
        }
    }
    out.extend(&b[i..]);
    std::fs::write(p, out).unwrap();
}

#[test]
fn a_tag_with_unreadable_items_is_refused_not_trimmed() {
    let dir = TempDir::new();
    for bad in [&b"COMMENT=caf\xe9 latin1"[..], b"NOSEPARATOR"] {
        let p = dir.copy("sample.flac", "bad.flac");
        set_raw_vorbis(&p, &[b"TITLE=Old", bad, b"KEEP=yes"]);
        let bytes = std::fs::read(&p).unwrap();
        for safe in [false, true] {
            let Err(err) = write::save(&p, &[FieldEdit::Title(Some("New".into()))], safe) else {
                panic!("saved {:?}", String::from_utf8_lossy(bad))
            };
            assert!(err.to_string().contains("could not be read"), "{err}");
            assert_eq!(std::fs::read(&p).unwrap(), bytes, "file changed");
        }
    }
}

#[test]
fn a_flac_with_an_odd_picture_block_can_still_be_edited() {
    let dir = TempDir::new();
    let p = dir.copy("sample.flac", "pic.flac");
    // Give the PICTURE block a picture type above 255, which strict parsing refuses.
    let mut b = std::fs::read(&p).unwrap();
    let mut i = 4;
    loop {
        let len = u32::from_be_bytes([0, b[i + 1], b[i + 2], b[i + 3]]) as usize;
        if b[i] & 0x7f == 6 {
            b[i + 4..i + 8].copy_from_slice(&300u32.to_be_bytes());
            break;
        }
        assert!(b[i] & 0x80 == 0, "fixture has no PICTURE block");
        i += 4 + len;
    }
    std::fs::write(&p, b).unwrap();
    write::save(&p, &[FieldEdit::Title(Some("New".into()))], false).unwrap();
    assert_eq!(read_track(&p).unwrap().title.as_deref(), Some("New"));
}

#[test]
fn vorbis_number_and_total_stored_together_edit_separately() {
    let dir = TempDir::new();
    let p = dir.copy("sample.flac", "x.flac");
    let mut f = FlacFile::read_from(&mut File::open(&p).unwrap(), raw()).unwrap();
    let vc = f.vorbis_comments_mut().unwrap();
    for k in [
        "TRACKNUMBER",
        "DISCNUMBER",
        "TRACKTOTAL",
        "DISCTOTAL",
        "TOTALTRACKS",
        "TOTALDISCS",
    ] {
        drop(vc.remove(k));
    }
    vc.push("TRACKNUMBER".into(), "3/12".into());
    vc.push("DISCNUMBER".into(), "1/2".into());
    f.save_to_path(&p, WriteOptions::default()).unwrap();
    let t = read_track(&p).unwrap();
    assert_eq!(
        (t.track_no, t.track_total, t.disc_no, t.disc_total),
        (Some(3), Some(12), Some(1), Some(2))
    );

    // A new number keeps the total.
    write::save(
        &p,
        &[FieldEdit::TrackNo(Some(4)), FieldEdit::DiscNo(Some(2))],
        false,
    )
    .unwrap();
    let t = read_track(&p).unwrap();
    assert_eq!(
        (t.track_no, t.track_total, t.disc_no, t.disc_total),
        (Some(4), Some(12), Some(2), Some(2))
    );

    // A new total shows, and a cleared total stays cleared.
    let p2 = dir.copy("sample.flac", "y.flac");
    std::fs::copy(&p, &p2).unwrap();
    let mut f = FlacFile::read_from(&mut File::open(&p2).unwrap(), raw()).unwrap();
    let vc = f.vorbis_comments_mut().unwrap();
    for k in ["TRACKNUMBER", "TRACKTOTAL"] {
        drop(vc.remove(k));
    }
    vc.push("TRACKNUMBER".into(), "3/12".into());
    f.save_to_path(&p2, WriteOptions::default()).unwrap();
    write::save(&p2, &[FieldEdit::TrackTotal(Some(7))], false).unwrap();
    let t = read_track(&p2).unwrap();
    assert_eq!((t.track_no, t.track_total), (Some(3), Some(7)));
    write::save(&p2, &[FieldEdit::TrackTotal(None)], false).unwrap();
    let t = read_track(&p2).unwrap();
    assert_eq!((t.track_no, t.track_total), (Some(3), None));
}

#[test]
fn clearing_an_id3_number_does_not_leave_a_zero() {
    let dir = TempDir::new();
    for (fixture, name) in [
        ("sample.mp3", "x.mp3"),
        ("sample.wav", "x.wav"),
        ("sample.aiff", "x.aiff"),
    ] {
        let p = dir.copy(fixture, name);
        write::save(
            &p,
            &[
                FieldEdit::TrackNo(Some(3)),
                FieldEdit::TrackTotal(Some(12)),
                FieldEdit::DiscNo(Some(1)),
                FieldEdit::DiscTotal(Some(2)),
            ],
            false,
        )
        .unwrap();
        write::save(
            &p,
            &[FieldEdit::TrackNo(None), FieldEdit::DiscNo(None)],
            false,
        )
        .unwrap();
        let t = read_track(&p).unwrap();
        assert_eq!((t.track_no, t.disc_no), (None, None), "{name}");
    }
}

#[test]
fn an_id3_total_without_a_number_is_refused() {
    let dir = TempDir::new();
    for (fixture, name) in [
        ("sample.mp3", "x.mp3"),
        ("sample.wav", "x.wav"),
        ("sample.aiff", "x.aiff"),
    ] {
        let p = dir.copy(fixture, name);
        write::save(
            &p,
            &[FieldEdit::TrackNo(None), FieldEdit::DiscNo(None)],
            false,
        )
        .unwrap();
        let before = std::fs::read(&p).unwrap();
        // "0/12" would read back as track 0: refused, the file is untouched.
        for edit in [
            FieldEdit::TrackTotal(Some(12)),
            FieldEdit::DiscTotal(Some(2)),
        ] {
            let err = write::save(&p, &[edit], false).unwrap_err();
            assert!(
                matches!(err, write::WriteError::TotalWithoutNumber),
                "{name}: {err}"
            );
        }
        assert_eq!(std::fs::read(&p).unwrap(), before, "{name}");
        // With its number in the same save, a total is written.
        write::save(
            &p,
            &[FieldEdit::TrackNo(Some(3)), FieldEdit::TrackTotal(Some(12))],
            false,
        )
        .unwrap();
        let t = read_track(&p).unwrap();
        assert_eq!((t.track_no, t.track_total), (Some(3), Some(12)), "{name}");
    }
}
