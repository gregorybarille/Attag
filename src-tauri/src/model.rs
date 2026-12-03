//! IPC payload types. `src/types.ts` mirrors this module by hand; change both together.

use serde::{Deserialize, Serialize};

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
    /// Hash of the picture the row shows (the front cover, else the first picture).
    pub cover_hash: Option<String>,
    /// The primary tag holds a front cover (in MP4, any picture).
    pub front_cover: bool,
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

/// One field change sent by the frontend. `None` or an empty list clears the field.
#[derive(Deserialize, Clone, Debug, PartialEq)]
#[serde(tag = "field", content = "value", rename_all = "snake_case")]
pub enum FieldEdit {
    TrackNo(Option<u32>),
    TrackTotal(Option<u32>),
    DiscNo(Option<u32>),
    DiscTotal(Option<u32>),
    Title(Option<String>),
    Artists(Vec<String>),
    AlbumArtist(Option<String>),
    Album(Option<String>),
    Date(Option<String>),
    Genres(Vec<String>),
}

impl Track {
    /// The row's tags with an unsaved edit applied, as the table shows them.
    pub fn apply_edit(&mut self, edit: &FieldEdit) {
        match edit.clone() {
            FieldEdit::TrackNo(v) => self.track_no = v,
            FieldEdit::TrackTotal(v) => self.track_total = v,
            FieldEdit::DiscNo(v) => self.disc_no = v,
            FieldEdit::DiscTotal(v) => self.disc_total = v,
            FieldEdit::Title(v) => self.title = v,
            FieldEdit::Artists(v) => self.artists = v,
            FieldEdit::AlbumArtist(v) => self.album_artist = v,
            FieldEdit::Album(v) => self.album = v,
            FieldEdit::Date(v) => self.date = v,
            FieldEdit::Genres(v) => self.genres = v,
        }
    }
}

/// The edits for one row, as sent by `save_tags`.
#[derive(Deserialize, Clone, Debug)]
pub struct SaveItem {
    pub id: TrackId,
    pub edits: Vec<FieldEdit>,
}

/// Why one file of a save or undo failed. `kind` is stable:
/// `ChangedOnDisk`, `Missing` (row no longer in the list) or `Write`.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct FileError {
    pub kind: &'static str,
    pub message: String,
}

/// The outcome for one file. On success `track` is the file read back.
#[derive(Serialize, Clone, Debug)]
pub struct FileResult {
    pub id: TrackId,
    pub track: Option<Track>,
    pub error: Option<FileError>,
}

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
pub struct TaskSummary {
    pub succeeded: usize,
    pub failed: usize,
    pub cancelled: bool,
}

/// Streamed by `save_tags` and `undo_operation`. `finished` is always last.
#[derive(Serialize, Clone, Debug)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TaskEvent {
    Started {
        total: usize,
    },
    Batch {
        results: Vec<FileResult>,
        done: usize,
    },
    Finished {
        summary: TaskSummary,
    },
}

/// One applied operation as listed in the History panel, newest first.
#[derive(Serialize, Clone, Debug)]
pub struct OperationInfo {
    pub id: u64,
    pub label: String,
    pub files: usize,
    pub time_ms: u64,
    /// "save" or "rename".
    pub kind: &'static str,
}
