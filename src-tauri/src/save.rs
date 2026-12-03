//! Save tags and undo it (SPEC 5.5, 5.6): parallel, cancellable between files,
//! one result per file, journaled.

use crate::log::WriteLog;
use crate::model::{FileError, FileResult, SaveItem, TaskEvent, TaskSummary, Track, TrackId};
use crate::read::read_track;
use crate::session::{Change, FileRecord, JournalEntry, Session, lock};
use crate::write::{self, WriteError};
use rayon::prelude::*;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

/// Files per streamed batch.
pub(crate) const BATCH: usize = 64;

/// A file with no row (row id 0: the list was cleared) cannot be named by the frontend, so its
/// error message starts with the path.
pub(crate) fn named(id: TrackId, path: &Path, mut err: FileError) -> FileError {
    if id == 0 {
        err.message = format!("{}: {}", path.display(), err.message);
    }
    err
}

pub(crate) fn file_error(e: WriteError) -> FileError {
    match e {
        WriteError::ChangedOnDisk => FileError {
            kind: "ChangedOnDisk",
            message: e.to_string(),
        },
        WriteError::Missing => FileError {
            kind: "Missing",
            message: e.to_string(),
        },
        e => FileError {
            kind: "Write",
            message: e.to_string(),
        },
    }
}

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

/// Reads a file back after a write. The write itself succeeded, so a read
/// failure still yields the new size and modified time for the journal.
pub(crate) fn read_back(path: &Path, id: TrackId) -> (Result<Track, FileError>, u64, u64) {
    match read_track(path) {
        Ok(mut t) => {
            t.id = id;
            let (size, mtime) = (t.size_bytes, t.modified_ms);
            (Ok(t), size, mtime)
        }
        Err(reason) => {
            let meta = std::fs::metadata(path).ok();
            let size = meta.as_ref().map_or(0, |m| m.len());
            let mtime = meta.as_ref().map_or(0, crate::read::modified_ms);
            let message = format!("Saved, but the file could not be read back: {reason}");
            (
                Err(FileError {
                    kind: "Write",
                    message,
                }),
                size,
                mtime,
            )
        }
    }
}

pub(crate) struct Done {
    pub id: TrackId,
    pub result: Result<Track, FileError>,
    /// Size and modified time after a write; `None` if nothing was written.
    pub written: Option<(u64, u64)>,
    /// What to journal for this file, for operations that are journaled.
    /// With the file's size and modified time just before the write.
    pub previous: Option<(std::path::PathBuf, Change, (u64, u64))>,
}

pub(crate) fn missing() -> FileError {
    FileError {
        kind: "Missing",
        message: "The row is no longer in the list.".into(),
    }
}

impl Done {
    pub(crate) fn failed(id: TrackId, e: FileError) -> Self {
        Done {
            id,
            result: Err(e),
            written: None,
            previous: None,
        }
    }
}

/// Runs `work` over `items` in parallel batches, streams the results, and
/// records each written file's new size and modified time in the session.
pub(crate) fn run_batches<T: Sync>(
    session: &Mutex<Session>,
    items: &[T],
    cancel: &AtomicBool,
    emit: &mut impl FnMut(TaskEvent),
    work: impl Fn(&T) -> Done + Sync,
) -> (TaskSummary, Vec<JournalEntry>) {
    let mut summary = TaskSummary::default();
    let mut entries = Vec::new();
    let mut done = 0;
    emit(TaskEvent::Started { total: items.len() });
    for chunk in items.chunks(BATCH) {
        let finished: Vec<Done> = chunk
            .par_iter()
            .filter_map(|item| (!cancel.load(Ordering::Relaxed)).then(|| work(item)))
            .collect();
        let mut results = Vec::with_capacity(finished.len());
        {
            let mut s = lock(session);
            for d in finished {
                done += 1;
                if let Some((size, modified_ms)) = d.written {
                    s.update(d.id, size, modified_ms);
                    if let Some((path, change, before)) = d.previous {
                        entries.push(JournalEntry {
                            path,
                            change,
                            size,
                            modified_ms,
                            before,
                        });
                    }
                }
                match d.result {
                    Ok(t) => {
                        s.set_track(d.id, &t);
                        summary.succeeded += 1;
                        results.push(FileResult {
                            id: d.id,
                            track: Some(t),
                            error: None,
                        });
                    }
                    Err(e) => {
                        summary.failed += 1;
                        results.push(FileResult {
                            id: d.id,
                            track: None,
                            error: Some(e),
                        });
                    }
                }
            }
        }
        emit(TaskEvent::Batch { results, done });
        if cancel.load(Ordering::Relaxed) {
            break;
        }
    }
    summary.cancelled = done < items.len();
    (summary, entries)
}

/// Writes each item's edits to its file and journals the previous tags as one operation.
pub fn save(
    session: &Mutex<Session>,
    items: &[SaveItem],
    safe: bool,
    cancel: &AtomicBool,
    log: &WriteLog,
    mut emit: impl FnMut(TaskEvent),
) -> TaskSummary {
    let records: Vec<(TrackId, Option<FileRecord>, &[crate::model::FieldEdit])> = {
        let s = lock(session);
        items
            .iter()
            .map(|i| (i.id, s.get(i.id).cloned(), i.edits.as_slice()))
            .collect()
    };
    let (summary, entries) = run_batches(
        session,
        &records,
        cancel,
        &mut emit,
        |(id, record, edits)| {
            let id = *id;
            let Some(r) = record else {
                return Done::failed(id, missing());
            };
            let written = write::check_unchanged(&r.path, r.size, r.modified_ms)
                .and_then(|()| write::save(&r.path, edits, safe));
            match written {
                Err(e) => {
                    let e = file_error(e);
                    log.record("save", &r.path, Err(&e));
                    Done::failed(id, e)
                }
                Ok(previous) => {
                    log.record("save", &r.path, Ok(()));
                    let (result, size, modified_ms) = read_back(&r.path, id);
                    let previous = Some((
                        r.path.clone(),
                        Change::Tags(previous),
                        (r.size, r.modified_ms),
                    ));
                    Done {
                        id,
                        result,
                        written: Some((size, modified_ms)),
                        previous,
                    }
                }
            }
        },
    );
    if !entries.is_empty() {
        let n = entries.len();
        let label = format!("Save tags ({n} {})", if n == 1 { "file" } else { "files" });
        lock(session).push_operation(label, now_ms(), entries);
    }
    emit(TaskEvent::Finished {
        summary: summary.clone(),
    });
    summary
}

/// Undoes the newest applied operation if its id is `op_id`; `None` if it is
/// not the newest. Not cancellable: a half-undone operation could not be
/// undone again, and restoring is as fast as saving. Files changed
/// since the operation are skipped with `ChangedOnDisk`. Results carry the id
/// of the row showing each file, or 0 if it is no longer in the list.
pub fn undo(
    session: &Mutex<Session>,
    op_id: u64,
    safe: bool,
    log: &WriteLog,
    mut emit: impl FnMut(TaskEvent),
) -> Option<TaskSummary> {
    let (op, ids) = {
        let mut s = lock(session);
        if s.journal.last().map(|o| o.id) != Some(op_id) {
            return None;
        }
        let op = s.journal.pop()?;
        let paths: HashSet<&Path> = op.entries.iter().map(|e| e.path.as_path()).collect();
        let ids = s.ids_of(&paths);
        (op, ids)
    };
    if op
        .entries
        .iter()
        .any(|e| matches!(e.change, Change::Renamed { .. }))
    {
        return Some(crate::rename::undo(session, &op, &ids, log, emit));
    }
    let (summary, restored) = run_batches(
        session,
        &op.entries,
        &AtomicBool::new(false),
        &mut emit,
        |e: &JournalEntry| {
            let id = ids.get(&e.path).copied().unwrap_or(0);
            let restored = write::check_unchanged(&e.path, e.size, e.modified_ms).and_then(|()| {
                match &e.change {
                    Change::Tags(previous) => write::restore(&e.path, previous, safe),
                    Change::Cover { stored } => crate::cover::load(stored)
                        .and_then(|p| write::restore_front(&e.path, p, safe)),
                    Change::Renamed { .. } => Err(WriteError::Unsupported),
                }
            });
            match restored {
                Err(err) => {
                    let err = file_error(err);
                    log.record("undo", &e.path, Err(&err));
                    Done::failed(id, named(id, &e.path, err))
                }
                Ok(()) => {
                    log.record("undo", &e.path, Ok(()));
                    let (result, size, modified_ms) = read_back(&e.path, id);
                    Done {
                        id,
                        result,
                        written: Some((size, modified_ms)),
                        // Returned so older entries for this file can take its new size and time.
                        previous: Some((e.path.clone(), e.change.clone(), e.before)),
                    }
                }
            }
        },
    );
    // Pictures kept for this operation's undo go, unless an older operation shares them.
    {
        let s = lock(session);
        let kept: HashSet<&Path> = s
            .journal
            .iter()
            .flat_map(|o| &o.entries)
            .filter_map(|e| match &e.change {
                Change::Cover { stored } => Some(stored.iter().map(PathBuf::as_path)),
                _ => None,
            })
            .flatten()
            .collect();
        for e in &op.entries {
            if let Change::Cover { stored } = &e.change {
                for p in stored.iter().filter(|p| !kept.contains(p.as_path())) {
                    drop(std::fs::remove_file(p));
                }
            }
        }
    }
    // The restore rewrote these files. An older entry that recorded a file
    // exactly as this operation found it is still valid and takes the new
    // size and time; one that does not (the file changed in between) stays
    // stale, so its undo is skipped as changed on disk.
    if !restored.is_empty() {
        let after: std::collections::HashMap<&Path, &JournalEntry> =
            restored.iter().map(|e| (e.path.as_path(), e)).collect();
        let mut s = lock(session);
        for entry in s.journal.iter_mut().flat_map(|o| o.entries.iter_mut()) {
            if let Some(r) = after.get(entry.path.as_path())
                && (entry.size, entry.modified_ms) == r.before
            {
                entry.size = r.size;
                entry.modified_ms = r.modified_ms;
            }
        }
    }
    emit(TaskEvent::Finished {
        summary: summary.clone(),
    });
    Some(summary)
}

/// Re-reads files (after `ChangedOnDisk`) and records their new size and modified time.
pub fn reload(session: &Mutex<Session>, ids: &[TrackId]) -> Vec<FileResult> {
    let records: Vec<_> = {
        let s = lock(session);
        ids.iter()
            .filter_map(|&id| s.get(id).map(|r| (id, r.path.clone())))
            .collect()
    };
    let read: Vec<_> = records
        .par_iter()
        .map(|(id, path)| (*id, read_track(path)))
        .collect();
    let mut s = lock(session);
    read.into_iter()
        .map(|(id, r)| match r {
            Ok(mut t) => {
                t.id = id;
                s.update(id, t.size_bytes, t.modified_ms);
                s.set_track(id, &t);
                FileResult {
                    id,
                    track: Some(t),
                    error: None,
                }
            }
            Err(message) => FileResult {
                id,
                track: None,
                error: Some(FileError {
                    kind: "Write",
                    message,
                }),
            },
        })
        .collect()
}
