//! SPEC 5.5: lossless tag writes, per fixture format.
mod common;

use attag_lib::model::FieldEdit;
use attag_lib::read::{read_track, tag_type_name};
use attag_lib::write;
use common::{TempDir, snapshot};
use lofty::config::ParseOptions;
use lofty::file::{AudioFile, TaggedFileExt};
use lofty::mpeg::MpegFile;
use lofty::tag::TagType;
use std::fs::File;

const FORMATS: [&str; 7] = ["mp3", "flac", "m4a", "ogg", "opus", "wav", "aiff"];

fn v_is_cover(key: &str) -> bool {
    key == "Fourcc([99, 111, 118, 114])" // covr
}

fn is_title(key: &str) -> bool {
    // MP4 keys are the Debug text of the atom ident: ©nam is Fourcc([169, 110, 97, 109]).
    matches!(key, "TIT2" | "TITLE" | "Fourcc([169, 110, 97, 109])")
}

fn without_title(s: Vec<(String, String)>) -> Vec<(String, String)> {
    s.into_iter().filter(|(k, _)| !is_title(k)).collect()
}

#[test]
fn editing_the_title_changes_nothing_else() {
    let dir = TempDir::new();
    for ext in FORMATS {
        for safe in [false, true] {
            let p = dir.copy(&format!("sample.{ext}"), &format!("{safe}.{ext}"));
            let before = snapshot(&p);
            assert!(
                before.iter().any(|(k, _)| is_title(k)),
                "{ext}: fixture has no title: {:?}",
                before.iter().map(|x| &x.0).collect::<Vec<_>>()
            );
            // The fixtures carry an item the app does not display; it must be in the snapshot.
            if ext != "wav" && ext != "aiff" {
                assert!(
                    before
                        .iter()
                        .any(|(k, v)| k.contains("EXTRA") || v.contains("EXTRA")),
                    "{ext}: snapshot misses the extra item"
                );
            }
            assert!(
                before
                    .iter()
                    .any(|(k, _)| k.contains("PICTURE") || k == "APIC" || v_is_cover(k)),
                "{ext}: no picture"
            );
            write::save(&p, &[FieldEdit::Title(Some("New title".into()))], safe).unwrap();
            assert_eq!(
                read_track(&p).unwrap().title.as_deref(),
                Some("New title"),
                "{ext}"
            );
            assert_eq!(
                without_title(snapshot(&p)),
                without_title(before),
                "{ext} safe={safe}"
            );
        }
    }
}

#[test]
fn audio_data_is_untouched_by_a_tag_write() {
    let dir = TempDir::new();
    for ext in FORMATS {
        let p = dir.copy(&format!("sample.{ext}"), &format!("a.{ext}"));
        let before = read_track(&p).unwrap();
        write::save(&p, &[FieldEdit::Title(Some("x".into()))], false).unwrap();
        let after = read_track(&p).unwrap();
        assert_eq!(after.duration_ms, before.duration_ms, "{ext}");
        assert_eq!(after.sample_rate_hz, before.sample_rate_hz, "{ext}");
    }
}

#[test]
fn multi_value_fields_round_trip() {
    let dir = TempDir::new();
    let mut failed = Vec::new();
    for ext in FORMATS {
        let p = dir.copy(&format!("sample.{ext}"), &format!("m.{ext}"));
        let artists = vec!["Ann".to_owned(), "Bob".to_owned(), "Cy".to_owned()];
        let genres = vec!["Pop".to_owned(), "Folk".to_owned()];
        write::save(
            &p,
            &[
                FieldEdit::Artists(artists.clone()),
                FieldEdit::Genres(genres.clone()),
            ],
            false,
        )
        .unwrap();
        let t = read_track(&p).unwrap();
        if t.artists != artists || t.genres != genres {
            failed.push(format!("{ext}: {:?} {:?}", t.artists, t.genres));
        }
    }
    assert!(
        failed.is_empty(),
        "multi-value did not round-trip: {failed:?}"
    );
}

#[test]
fn every_field_round_trips_and_clears() {
    let dir = TempDir::new();
    for ext in FORMATS {
        let p = dir.copy(&format!("sample.{ext}"), &format!("f.{ext}"));
        let edits = [
            FieldEdit::TrackNo(Some(7)),
            FieldEdit::TrackTotal(Some(9)),
            FieldEdit::DiscNo(Some(2)),
            FieldEdit::DiscTotal(Some(3)),
            FieldEdit::AlbumArtist(Some("AA".into())),
            FieldEdit::Album(Some("Al".into())),
            FieldEdit::Date(Some("2001-02-03".into())),
        ];
        write::save(&p, &edits, false).unwrap();
        let t = read_track(&p).unwrap();
        assert_eq!(
            (t.track_no, t.track_total, t.disc_no, t.disc_total),
            (Some(7), Some(9), Some(2), Some(3)),
            "{ext}"
        );
        assert_eq!(
            (t.album_artist.as_deref(), t.album.as_deref()),
            (Some("AA"), Some("Al")),
            "{ext}"
        );
        assert_eq!(t.date.as_deref(), Some("2001-02-03"), "{ext}");

        // ID3v2 TRCK and MP4 trkn hold number and total together, so the pair is cleared together.
        let clear = [
            FieldEdit::Album(None),
            FieldEdit::Date(None),
            FieldEdit::TrackNo(None),
            FieldEdit::TrackTotal(None),
            FieldEdit::Artists(vec![]),
        ];
        write::save(&p, &clear, false).unwrap();
        let t = read_track(&p).unwrap();
        assert_eq!(
            (t.album, t.date, t.track_no, t.track_total),
            (None, None, None, None),
            "{ext}"
        );
        assert!(t.artists.is_empty(), "{ext}");
        assert_eq!(t.disc_no, Some(2), "{ext}");
    }
}

#[test]
fn a_file_without_a_tag_gets_the_default_tag_type() {
    let dir = TempDir::new();
    for ext in FORMATS {
        let p = dir.copy(&format!("sample.{ext}"), &format!("n.{ext}"));
        let tagged = lofty::read_from_path(&p).unwrap();
        let default = tagged.primary_tag_type();
        for t in tagged.tags() {
            t.tag_type()
                .remove_from_path(&p, Default::default())
                .unwrap();
        }
        assert!(
            read_track(&p).unwrap().title.is_none(),
            "{ext}: tags not stripped"
        );
        write::save(&p, &[FieldEdit::Title(Some("T".into()))], false).unwrap();
        let t = read_track(&p).unwrap();
        assert_eq!(t.tag_type.as_deref(), Some(tag_type_name(default)), "{ext}");
        assert_eq!(t.title.as_deref(), Some("T"), "{ext}");
    }
}

#[test]
fn restore_puts_back_the_previous_tag_exactly() {
    let dir = TempDir::new();
    for ext in FORMATS {
        let p = dir.copy(&format!("sample.{ext}"), &format!("u.{ext}"));
        let before = snapshot(&p);
        let edits = [
            FieldEdit::Title(None),
            FieldEdit::Artists(vec!["Z".into()]),
            FieldEdit::Date(Some("1999".into())),
        ];
        let prev = write::save(&p, &edits, false).unwrap();
        assert_ne!(snapshot(&p), before);
        write::restore(&p, &prev, false).unwrap();
        assert_eq!(snapshot(&p), before, "{ext}");
    }
}

#[test]
fn restore_of_a_file_that_had_no_tag_removes_the_tag() {
    let dir = TempDir::new();
    let p = dir.copy("sample.flac", "e.flac");
    TagType::VorbisComments
        .remove_from_path(&p, Default::default())
        .unwrap();
    let before = snapshot(&p);
    let prev = write::save(&p, &[FieldEdit::Title(Some("T".into()))], false).unwrap();
    write::restore(&p, &prev, false).unwrap();
    assert_eq!(snapshot(&p), before);
}

#[test]
fn id3v23_files_stay_at_v23() {
    let dir = TempDir::new();
    let p = dir.copy("sample.mp3", "v3.mp3");
    // Rewrite the fixture's tag as ID3v2.3 first.
    let file = MpegFile::read_from(&mut File::open(&p).unwrap(), ParseOptions::new()).unwrap();
    let mut opts = lofty::config::WriteOptions::default();
    opts.use_id3v23(true);
    file.save_to_path(&p, opts).unwrap();
    write::save(&p, &[FieldEdit::Title(Some("x".into()))], false).unwrap();
    let header = std::fs::read(&p).unwrap();
    assert_eq!(&header[..4], b"ID3\x03");
}

#[test]
fn changed_file_is_detected() {
    let dir = TempDir::new();
    let p = dir.copy("sample.mp3", "c.mp3");
    let t = read_track(&p).unwrap();
    write::check_unchanged(&p, t.size_bytes, t.modified_ms).unwrap();
    let err = write::check_unchanged(&p, t.size_bytes + 1, t.modified_ms).unwrap_err();
    assert!(matches!(err, write::WriteError::ChangedOnDisk));
}

#[test]
fn safe_mode_leaves_no_temp_file_on_failure() {
    let dir = TempDir::new();
    let p = dir.copy("corrupt.mp3", "bad.mp3");
    assert!(write::save(&p, &[FieldEdit::Title(Some("x".into()))], true).is_err());
    let names: Vec<_> = std::fs::read_dir(dir.path())
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    assert_eq!(names, ["bad.mp3"]);
}

/// Adds Vorbis items the app does not edit: ENCODER (lofty treats it as the
/// vendor string on merge) and alias keys lofty maps to canonical names.
fn add_vorbis_extras(p: &std::path::Path) {
    use lofty::ogg::tag::VorbisComments;
    let extra = |t: &mut VorbisComments| {
        t.push("ENCODER".into(), "dBpoweramp R17".into());
        t.push("TOTALTRACKS".into(), "12".into());
        t.push("ORGANIZATION".into(), "Some Label".into());
    };
    let f = &mut File::open(p).unwrap();
    let o = ParseOptions::new();
    match p.extension().unwrap().to_str().unwrap() {
        "flac" => {
            let mut file = lofty::flac::FlacFile::read_from(f, o).unwrap();
            extra(file.vorbis_comments_mut().unwrap());
            file.save_to_path(p, Default::default()).unwrap();
        }
        "ogg" => {
            let mut file = lofty::ogg::VorbisFile::read_from(f, o).unwrap();
            extra(file.vorbis_comments_mut());
            file.save_to_path(p, Default::default()).unwrap();
        }
        _ => {
            let mut file = lofty::ogg::OpusFile::read_from(f, o).unwrap();
            extra(file.vorbis_comments_mut());
            file.save_to_path(p, Default::default()).unwrap();
        }
    }
}

#[test]
fn vorbis_items_the_app_does_not_edit_survive_a_save_and_an_undo() {
    let dir = TempDir::new();
    for ext in ["flac", "ogg", "opus"] {
        let p = dir.copy(&format!("sample.{ext}"), &format!("v.{ext}"));
        add_vorbis_extras(&p);
        let before = snapshot(&p);
        assert!(
            before
                .iter()
                .any(|(k, v)| k == "ENCODER" && v == "dBpoweramp R17"),
            "{ext}: setup"
        );
        let prev = write::save(&p, &[FieldEdit::Title(Some("T".into()))], false).unwrap();
        assert_eq!(
            without_title(snapshot(&p)),
            without_title(before.clone()),
            "{ext}: save"
        );
        write::restore(&p, &prev, false).unwrap();
        assert_eq!(snapshot(&p), before, "{ext}: undo");
    }
}

#[test]
fn undo_keeps_the_pictures_of_a_flac_that_had_no_comment_block() {
    let dir = TempDir::new();
    let p = dir.copy("sample.flac", "nc.flac");
    // Drop the comment block but keep the PICTURE block.
    let mut file =
        lofty::flac::FlacFile::read_from(&mut File::open(&p).unwrap(), ParseOptions::new())
            .unwrap();
    drop(file.remove_vorbis_comments());
    file.save_to_path(&p, Default::default()).unwrap();
    let pictures = |p: &std::path::Path| {
        let file =
            lofty::flac::FlacFile::read_from(&mut File::open(p).unwrap(), ParseOptions::new())
                .unwrap();
        lofty::ogg::OggPictureStorage::pictures(&file).len()
    };
    let before = pictures(&p);
    assert_eq!(
        before, 1,
        "setup: the fixture's cover survives removing the comments"
    );
    let prev = write::save(&p, &[FieldEdit::Title(Some("T".into()))], false).unwrap();
    write::restore(&p, &prev, false).unwrap();
    assert_eq!(pictures(&p), before);
    assert!(read_track(&p).unwrap().title.is_none());
}
