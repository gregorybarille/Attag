//! IPC payload types. `src/types.ts` mirrors this module by hand; change both together.

use serde::Serialize;

pub type TrackId = u64;

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum Format {
    Mp3,
    Flac,
    M4a,
    Ogg,
    Opus,
    Wav,
    Aiff,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Track {
    pub id: TrackId,
    pub path: String,
    pub file_name: String,
    pub folder: String,
    pub format: Format,
    /// Primary tag type found in the file, e.g. "ID3v2". `None` if the file has none.
    pub tag_type: Option<String>,
    /// Other tag types present, e.g. ["ID3v1"].
    pub other_tags: Vec<String>,
    pub track_no: Option<u32>,
    pub track_total: Option<u32>,
    pub disc_no: Option<u32>,
    pub disc_total: Option<u32>,
    pub title: Option<String>,
    pub artists: Vec<String>,
    pub album_artist: Option<String>,
    pub album: Option<String>,
    /// As stored: "2019" or "2019-03-01".
    pub date: Option<String>,
    pub genres: Vec<String>,
    pub has_cover: bool,
    pub duration_ms: u64,
    pub bitrate_kbps: Option<u32>,
    pub sample_rate_hz: Option<u32>,
    pub size_bytes: u64,
    /// Milliseconds since the Unix epoch.
    pub modified_ms: u64,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct ImportError {
    pub path: String,
    pub reason: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ImportEvent {
    /// Sent while walking folders, every few hundred files found.
    Scanning {
        found: usize,
    },
    Started {
        total: usize,
    },
    Batch {
        tracks: Vec<Track>,
        errors: Vec<ImportError>,
        done: usize,
    },
    /// Always the last event of an import. The frontend ends the import on it,
    /// because the command's reply can overtake large batches.
    Finished {
        summary: ImportSummary,
    },
}

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
pub struct ImportSummary {
    pub imported: usize,
    pub failed: usize,
    pub cancelled: bool,
}
