use crate::model::{ImportError, ImportEvent, ImportSummary};
use crate::read::read_track;
use crate::scan;
use crate::session::{FileRecord, Session, lock};
use rayon::prelude::*;
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

/// Files per streamed batch. Small enough that rows appear quickly.
const BATCH: usize = 256;
/// Found files between two scan progress events.
const SCAN_REPORT: usize = 500;

/// Scans `inputs`, reads tags in parallel, and streams results through `emit`.
/// Checks `cancel` before each file; rows already sent stay registered.
pub fn run(
    session: &Mutex<Session>,
    inputs: &[PathBuf],
    cancel: &AtomicBool,
    mut emit: impl FnMut(ImportEvent),
) -> ImportSummary {
    let (known, generation) = {
        let s = lock(session);
        (s.paths().clone(), s.generation())
    };
    let (paths, scan_errors) = scan::collect(inputs, &known, cancel, |found| {
        if found % SCAN_REPORT == 0 {
            emit(ImportEvent::Scanning { found });
        }
    });
    let mut summary = ImportSummary {
        failed: scan_errors.len(),
        ..Default::default()
    };
    emit(ImportEvent::Started { total: paths.len() });
    if !scan_errors.is_empty() {
        emit(ImportEvent::Batch {
            tracks: vec![],
            errors: scan_errors,
            done: 0,
        });
    }

    let mut done = 0;
    for chunk in paths.chunks(BATCH) {
        let results: Vec<_> = chunk
            .par_iter()
            .map(|p| (!cancel.load(Ordering::Relaxed)).then(|| (p, read_track(p))))
            .collect();
        let mut tracks = Vec::with_capacity(chunk.len());
        let mut errors = Vec::new();
        {
            let mut s = lock(session);
            // The list was cleared (for example by a webview reload): these rows have no table.
            if s.generation() != generation {
                summary.cancelled = true;
                break;
            }
            for (path, result) in results.into_iter().flatten() {
                done += 1;
                match result {
                    Ok(mut t) => {
                        t.id = s.insert(FileRecord {
                            path: path.clone(),
                            size: t.size_bytes,
                            modified_ms: t.modified_ms,
                            track: t.clone(),
                        });
                        tracks.push(t);
                    }
                    Err(reason) => errors.push(ImportError {
                        path: path.display().to_string(),
                        reason,
                    }),
                }
            }
        }
        summary.imported += tracks.len();
        summary.failed += errors.len();
        emit(ImportEvent::Batch {
            tracks,
            errors,
            done,
        });
        if cancel.load(Ordering::Relaxed) {
            summary.cancelled = true;
            break;
        }
    }
    summary.cancelled |= cancel.load(Ordering::Relaxed);
    emit(ImportEvent::Finished {
        summary: summary.clone(),
    });
    summary
}
