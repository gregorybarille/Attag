//! Append-only log of every tag write (SPEC 5.5): one line per file,
//! `<unix ms>\t<save|undo>\t<ok|error kind>\t<path>[\t<message>]`, and for
//! renames `<unix ms>\trename\t<ok|Write>\t<from>\t<to>[\t<message>]`.

use crate::model::FileError;
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::Path;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Default)]
pub struct WriteLog(Mutex<Option<File>>);

impl WriteLog {
    /// A log that records nothing (tests, or when the log file cannot be opened).
    pub fn disabled() -> Self {
        Self::default()
    }

    pub fn open(path: &Path) -> std::io::Result<Self> {
        let log = Self::default();
        log.open_at(path)?;
        Ok(log)
    }

    /// Starts appending to `path`, creating its folder.
    pub fn open_at(&self, path: &Path) -> std::io::Result<()> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let file = OpenOptions::new().create(true).append(true).open(path)?;
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = Some(file);
        Ok(())
    }

    pub fn record(&self, op: &str, path: &Path, outcome: Result<(), &FileError>) {
        let line = match outcome {
            Ok(()) => format!("{op}\tok\t{}", path.display()),
            Err(e) => format!(
                "{op}\t{}\t{}\t{}",
                e.kind,
                path.display(),
                clean(&e.message)
            ),
        };
        self.write(&line);
    }

    /// `rename ok|Write <from> <to> [message]`.
    pub fn record_rename(&self, from: &Path, to: &Path, error: Option<&str>) {
        let (from, to) = (from.display(), to.display());
        self.write(&match error {
            None => format!("rename\tok\t{from}\t{to}"),
            Some(m) => format!("rename\tWrite\t{from}\t{to}\t{}", clean(m)),
        });
    }

    fn write(&self, line: &str) {
        let ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_millis());
        let line = format!("{ms}\t{line}\n");
        if let Some(f) = self.0.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
            // A failed log write must never fail the write it describes.
            let _ = f.write_all(line.as_bytes());
        }
    }
}

fn clean(m: &str) -> String {
    m.replace(['\n', '\t'], " ")
}
