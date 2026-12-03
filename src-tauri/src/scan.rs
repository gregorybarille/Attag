use crate::model::ImportError;
use std::collections::HashSet;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use walkdir::WalkDir;

const EXTENSIONS: [&str; 10] = [
    "mp3", "flac", "m4a", "m4b", "ogg", "oga", "opus", "wav", "aif", "aiff",
];

fn is_supported(path: &Path) -> bool {
    path.extension()
        .and_then(OsStr::to_str)
        .is_some_and(|e| EXTENSIONS.iter().any(|x| x.eq_ignore_ascii_case(e)))
}

fn is_hidden(name: &OsStr) -> bool {
    name.as_encoded_bytes().first() == Some(&b'.')
}

/// Expands files and folders into supported audio files, recursively.
/// Skips hidden entries, never follows symlinks (a dropped one is reported),
/// and drops paths in `known` or seen earlier in this call. Each input is
/// resolved to its real path first, so one file reached by two spellings
/// (`a/../a`, `/tmp` and `/private/tmp`) gives one row.
/// shortcut: hard links still give one row per name; compare (dev, inode) if that matters. Unreadable entries are returned as errors.
/// Stops early when `cancel` is set; `on_found` gets the running count of new files.
pub fn collect(
    inputs: &[PathBuf],
    known: &HashSet<PathBuf>,
    cancel: &AtomicBool,
    mut on_found: impl FnMut(usize),
) -> (Vec<PathBuf>, Vec<ImportError>) {
    let mut seen = HashSet::new();
    let mut paths = Vec::new();
    let mut errors = Vec::new();
    for input in inputs {
        if std::fs::symlink_metadata(input).is_ok_and(|m| m.file_type().is_symlink()) {
            errors.push(ImportError {
                path: input.display().to_string(),
                reason: "Not opened: symbolic links are not followed.".into(),
            });
            continue;
        }
        // A missing input keeps its name, so the walk reports it.
        let input = &std::fs::canonicalize(input).unwrap_or_else(|_| input.clone());
        let walk = WalkDir::new(input)
            .follow_links(false)
            .follow_root_links(false)
            .sort_by_file_name()
            .into_iter()
            // An explicitly opened hidden folder is fine; hidden entries inside it are not.
            .filter_entry(|e| {
                e.depth() == 0 && e.file_type().is_dir() || !is_hidden(e.file_name())
            });
        for entry in walk {
            if cancel.load(Ordering::Relaxed) {
                return (paths, errors);
            }
            let entry = match entry {
                Ok(e) => e,
                Err(e) => {
                    let path = e.path().unwrap_or(input).display().to_string();
                    errors.push(ImportError {
                        path,
                        reason: e.to_string(),
                    });
                    continue;
                }
            };
            if !entry.file_type().is_file() || !is_supported(entry.path()) {
                continue;
            }
            let path = entry.into_path();
            if !known.contains(&path) && seen.insert(path.clone()) {
                paths.push(path);
                on_found(paths.len());
            }
        }
    }
    (paths, errors)
}
