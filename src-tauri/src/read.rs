use crate::model::{Format, Track};
use lofty::file::FileType;
use lofty::prelude::*;
use lofty::probe::Probe;
use lofty::tag::{Tag, TagType};
use std::path::Path;
use std::time::UNIX_EPOCH;

pub fn tag_type_name(t: TagType) -> &'static str {
    match t {
        TagType::Ape => "APE",
        TagType::Id3v1 => "ID3v1",
        TagType::Id3v2 => "ID3v2",
        TagType::Mp4Ilst => "MP4",
        TagType::VorbisComments => "Vorbis",
        TagType::RiffInfo => "RIFF INFO",
        TagType::AiffText => "AIFF text",
        _ => "Other",
    }
}

fn format_of(t: FileType) -> Option<Format> {
    Some(match t {
        FileType::Mpeg => Format::Mp3,
        FileType::Flac => Format::Flac,
        FileType::Mp4 => Format::M4a,
        FileType::Vorbis => Format::Ogg,
        FileType::Opus => Format::Opus,
        FileType::Wav => Format::Wav,
        FileType::Aiff => Format::Aiff,
        _ => return None,
    })
}

fn text(tag: Option<&Tag>, key: ItemKey) -> Option<String> {
    tag?.get_string(key)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn texts(tag: Option<&Tag>, key: ItemKey) -> Vec<String> {
    tag.map(|t| {
        t.get_strings(key)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect()
    })
    .unwrap_or_default()
}

/// Modified time in milliseconds since the Unix epoch, 0 if unknown.
pub fn modified_ms(meta: &std::fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as u64)
}

/// Reads one file's primary tag and audio properties. `id` is left at 0 for the caller.
/// Errors are human-readable reasons for the import error list.
pub fn read_track(path: &Path) -> Result<Track, String> {
    let meta = std::fs::metadata(path).map_err(|e| e.to_string())?;
    let file = Probe::open(path)
        .and_then(|p| Ok(p.guess_file_type()?))
        .and_then(|p| p.read())
        .map_err(|e| e.to_string())?;
    let format = format_of(file.file_type()).ok_or("unsupported audio format")?;
    let primary = file.primary_tag_type();
    let tag = file.tag(primary);
    let props = file.properties();
    let modified_ms = modified_ms(&meta);

    Ok(Track {
        id: 0,
        path: path.display().to_string(),
        file_name: path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default(),
        folder: path
            .parent()
            .map(|p| p.display().to_string())
            .unwrap_or_default(),
        format,
        tag_type: tag.map(|_| tag_type_name(primary).to_owned()),
        other_tags: file
            .tags()
            .iter()
            .map(|t| t.tag_type())
            .filter(|t| *t != primary)
            .map(|t| tag_type_name(t).to_owned())
            .collect(),
        track_no: tag.and_then(|t| t.track()),
        track_total: tag.and_then(|t| t.track_total()),
        disc_no: tag.and_then(|t| t.disk()),
        disc_total: tag.and_then(|t| t.disk_total()),
        title: text(tag, ItemKey::TrackTitle),
        artists: texts(tag, ItemKey::TrackArtist),
        album_artist: text(tag, ItemKey::AlbumArtist),
        album: text(tag, ItemKey::AlbumTitle),
        date: text(tag, ItemKey::RecordingDate).or_else(|| text(tag, ItemKey::Year)),
        genres: texts(tag, ItemKey::Genre),
        has_cover: tag.is_some_and(|t| !t.pictures().is_empty()),
        cover_hash: tag
            .and_then(|t| crate::cover::shown(t.pictures(), t.tag_type()))
            .map(|p| crate::cover::hash(p.data())),
        front_cover: tag.is_some_and(|t| crate::cover::front(t.pictures(), t.tag_type()).is_some()),
        duration_ms: props.duration().as_millis() as u64,
        bitrate_kbps: props
            .audio_bitrate()
            .or(props.overall_bitrate())
            .filter(|b| *b > 0),
        sample_rate_hz: props.sample_rate(),
        size_bytes: meta.len(),
        modified_ms,
    })
}
