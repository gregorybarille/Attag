use crate::model::{OperationInfo, Track, TrackId};
use crate::write::Previous;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};

/// What Rust last saw of a file. Commands take ids, never paths.
#[derive(Debug, Clone)]
pub struct FileRecord {
    pub path: PathBuf,
    pub size: u64,
    pub modified_ms: u64,
    /// The tags as last read, for rules that read them (Power Rename).
    pub track: Track,
}

#[derive(Default)]
pub struct Session {
    next_id: TrackId,
    files: HashMap<TrackId, FileRecord>,
    paths: HashSet<PathBuf>,
    /// Bumped by `clear`, so an import started before a clear can tell.
    generation: u64,
    /// Applied operations, oldest first. Kept for the whole app session, even across `clear`.
    pub journal: Vec<Operation>,
    next_op: u64,
}

/// What an applied operation changed in one file, and how to put it back.
#[derive(Debug, Clone)]
pub enum Change {
    Tags(Previous),
    /// The file was at `from`; `JournalEntry::path` is where it was moved.
    Renamed {
        from: PathBuf,
    },
    /// The front cover pictures the operation replaced (none if there were
    /// none), each kept whole in a file in the cache folder.
    Cover {
        stored: Vec<PathBuf>,
    },
}

/// One file of an applied operation: what to put back, and the file's size and
/// modified time right after the operation, to detect later changes.
#[derive(Debug, Clone)]
pub struct JournalEntry {
    pub path: PathBuf,
    pub change: Change,
    pub size: u64,
    pub modified_ms: u64,
    /// Size and modified time just before the write.
    pub before: (u64, u64),
}

#[derive(Debug, Clone)]
pub struct Operation {
    pub id: u64,
    pub label: String,
    pub time_ms: u64,
    pub entries: Vec<JournalEntry>,
}

impl Session {
    pub fn paths(&self) -> &HashSet<PathBuf> {
        &self.paths
    }

    /// Registers a file and returns its new id.
    pub fn insert(&mut self, mut record: FileRecord) -> TrackId {
        self.next_id += 1;
        record.track.id = self.next_id;
        self.paths.insert(record.path.clone());
        self.files.insert(self.next_id, record);
        self.next_id
    }

    pub fn remove(&mut self, ids: &[TrackId]) {
        for id in ids {
            if let Some(r) = self.files.remove(id) {
                self.paths.remove(&r.path);
            }
        }
    }

    pub fn get(&self, id: TrackId) -> Option<&FileRecord> {
        self.files.get(&id)
    }

    /// Updates a file's recorded size and modified time after a write.
    pub fn update(&mut self, id: TrackId, size: u64, modified_ms: u64) {
        if let Some(r) = self.files.get_mut(&id) {
            r.size = size;
            r.modified_ms = modified_ms;
        }
    }

    /// Records a file's tags as just read back.
    pub fn set_track(&mut self, id: TrackId, track: &Track) {
        if let Some(r) = self.files.get_mut(&id) {
            r.track = Track {
                id,
                ..track.clone()
            };
        }
    }

    /// Records that a file now lives at `path` (same row id) and returns its row.
    pub fn moved(&mut self, id: TrackId, path: &std::path::Path) -> Option<Track> {
        let r = self.files.get_mut(&id)?;
        self.paths.remove(&r.path);
        self.paths.insert(path.to_path_buf());
        r.path = path.to_path_buf();
        r.track.path = path.display().to_string();
        r.track.file_name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        r.track.folder = path
            .parent()
            .map(|p| p.display().to_string())
            .unwrap_or_default();
        Some(r.track.clone())
    }

    /// The ids of the rows showing the given paths, in one pass over the session.
    pub fn ids_of(&self, paths: &HashSet<&std::path::Path>) -> HashMap<PathBuf, TrackId> {
        self.files
            .iter()
            .filter(|(_, r)| paths.contains(r.path.as_path()))
            .map(|(id, r)| (r.path.clone(), *id))
            .collect()
    }

    pub fn push_operation(&mut self, label: String, time_ms: u64, entries: Vec<JournalEntry>) {
        self.next_op += 1;
        self.journal.push(Operation {
            id: self.next_op,
            label,
            time_ms,
            entries,
        });
    }

    pub fn history(&self) -> Vec<OperationInfo> {
        self.journal
            .iter()
            .rev()
            .map(|o| OperationInfo {
                id: o.id,
                label: o.label.clone(),
                files: o.entries.len(),
                time_ms: o.time_ms,
                kind: if o
                    .entries
                    .iter()
                    .any(|e| matches!(e.change, Change::Renamed { .. }))
                {
                    "rename"
                } else {
                    "save"
                },
            })
            .collect()
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn clear(&mut self) {
        self.generation += 1;
        self.files.clear();
        self.paths.clear();
    }
}

/// Locks, recovering from a poisoned mutex: the map stays valid even if a holder panicked.
pub fn lock(m: &Mutex<Session>) -> MutexGuard<'_, Session> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}
