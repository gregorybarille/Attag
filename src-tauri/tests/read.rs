mod common;
use attag_lib::model::Format;
use attag_lib::read::read_track;
use common::TempDir;

#[test]
fn reads_every_fixture_format() {
    let dir = TempDir::new();
    let cases = [
        ("sample.mp3", Format::Mp3, "ID3v2", vec!["ID3v1"]),
        ("sample.flac", Format::Flac, "Vorbis", vec![]),
        ("sample.m4a", Format::M4a, "MP4", vec![]),
        ("sample.ogg", Format::Ogg, "Vorbis", vec![]),
        ("sample.opus", Format::Opus, "Vorbis", vec![]),
        ("sample.wav", Format::Wav, "ID3v2", vec!["RIFF INFO"]), // ffmpeg writes an ISFT encoder item
        ("sample.aiff", Format::Aiff, "ID3v2", vec![]),
    ];
    for (name, format, tag_type, other) in cases {
        let path = dir.copy(name, name);
        let t = read_track(&path).unwrap_or_else(|e| panic!("{name}: {e}"));
        assert_eq!(t.format, format, "{name}");
        assert_eq!(t.tag_type.as_deref(), Some(tag_type), "{name}");
        assert_eq!(t.other_tags, other, "{name}");
        assert_eq!(t.title.as_deref(), Some(name), "{name}");
        assert_eq!(t.artists, ["Artist A", "Artist B"], "{name}");
        assert_eq!(t.album.as_deref(), Some("Fixture Album"), "{name}");
        assert_eq!(t.album_artist.as_deref(), Some("Various"), "{name}");
        assert_eq!(t.date.as_deref(), Some("2019-03-01"), "{name}");
        assert_eq!(t.genres, ["Rock", "Jazz"], "{name}");
        assert_eq!((t.track_no, t.track_total), (Some(3), Some(12)), "{name}");
        assert_eq!((t.disc_no, t.disc_total), (Some(1), Some(2)), "{name}");
        assert!(t.has_cover, "{name}");
        assert!(t.duration_ms > 0, "{name}");
        assert!(t.sample_rate_hz.is_some(), "{name}");
        assert_eq!(t.file_name, name);
        assert_eq!(t.size_bytes, std::fs::metadata(&path).unwrap().len());
        assert!(t.modified_ms > 0);
    }
}

#[test]
fn corrupt_file_is_an_error() {
    let dir = TempDir::new();
    let path = dir.copy("corrupt.mp3", "corrupt.mp3");
    assert!(read_track(&path).is_err());
}
