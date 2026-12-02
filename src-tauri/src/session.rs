use crate::model::TrackId;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};

/// What Rust last saw of a file. Commands take ids, never paths.
#[derive(Debug, Clone)]
pub struct FileRecord {
    pub path: PathBuf,
    pub size: u64,
    pub modified_ms: u64,
}

#[derive(Default)]
pub struct Session {
    next_id: TrackId,
    files: HashMap<TrackId, FileRecord>,
    paths: HashSet<PathBuf>,
}

impl Session {
    pub fn paths(&self) -> &HashSet<PathBuf> {
        &self.paths
    }

    /// Registers a file and returns its new id.
    pub fn insert(&mut self, record: FileRecord) -> TrackId {
        self.next_id += 1;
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

    pub fn clear(&mut self) {
        self.files.clear();
        self.paths.clear();
    }
}

/// Locks, recovering from a poisoned mutex: the map stays valid even if a holder panicked.
pub fn lock(m: &Mutex<Session>) -> MutexGuard<'_, Session> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}
