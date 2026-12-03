mod common;
use attag_lib::import;
use attag_lib::model::{ImportEvent, Track};
use attag_lib::scan::collect;
use attag_lib::session::{Session, lock};
use common::TempDir;
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

fn names(paths: &[PathBuf]) -> Vec<String> {
    let mut v: Vec<_> = paths
        .iter()
        .map(|p| p.file_name().unwrap().to_string_lossy().into_owned())
        .collect();
    v.sort();
    v
}

#[test]
fn scan_filters_hidden_unsupported_and_symlinks() {
    let dir = TempDir::new();
    dir.copy("sample.mp3", "a.mp3");
    dir.copy("sample.flac", "sub/b.FLAC");
    dir.copy("sample.mp3", ".hidden.mp3");
    dir.copy("sample.mp3", ".hiddendir/c.mp3");
    dir.copy("sample.m4a", "video.mp4");
    std::fs::write(dir.path().join("notes.txt"), "x").unwrap();
    let outside = TempDir::new();
    outside.copy("sample.mp3", "linked.mp3");
    std::os::unix::fs::symlink(
        outside.path().join("linked.mp3"),
        dir.path().join("link.mp3"),
    )
    .unwrap();
    std::os::unix::fs::symlink(outside.path(), dir.path().join("linkdir")).unwrap();

    let (paths, errors) = collect(
        &[dir.path().to_path_buf()],
        &HashSet::new(),
        &AtomicBool::new(false),
        |_| {},
    );
    assert_eq!(names(&paths), ["a.mp3", "b.FLAC"]);
    assert!(errors.is_empty());

    // A dropped symlink is not followed either, and says so.
    let (paths, errors) = collect(
        &[dir.path().join("linkdir"), dir.path().join("link.mp3")],
        &HashSet::new(),
        &AtomicBool::new(false),
        |_| {},
    );
    assert!(paths.is_empty());
    assert_eq!(errors.len(), 2, "{errors:?}");
    assert!(errors[0].reason.contains("symbolic link"), "{errors:?}");
}

#[test]
fn one_file_reached_by_two_spellings_is_imported_once() {
    let dir = TempDir::new();
    dir.copy("sample.mp3", "real/a.mp3");
    let real = dir.path().join("real");
    let alias = real.join("..").join("real");
    let (paths, _) = collect(
        &[real.clone(), alias.clone()],
        &HashSet::new(),
        &AtomicBool::new(false),
        |_| {},
    );
    assert_eq!(paths.len(), 1, "{paths:?}");
    // Already in the session under its plain path: the alias adds nothing.
    let (paths, _) = collect(
        &[alias],
        &paths.into_iter().collect(),
        &AtomicBool::new(false),
        |_| {},
    );
    assert!(paths.is_empty(), "{paths:?}");
}

#[test]
fn scan_deduplicates_paths() {
    let dir = TempDir::new();
    let a = dir.copy("sample.mp3", "a.mp3");
    let b = dir.copy("sample.mp3", "b.mp3");
    let root = dir.path().to_path_buf();
    let (paths, _) = collect(
        &[root.clone(), a.clone(), root.clone()],
        &HashSet::new(),
        &AtomicBool::new(false),
        |_| {},
    );
    assert_eq!(paths.len(), 2);
    // Paths already in the session are skipped.
    let known: HashSet<_> = [a].into_iter().collect();
    let (paths, _) = collect(&[root], &known, &AtomicBool::new(false), |_| {});
    assert_eq!(paths, [b]);
}

fn run(
    session: &Mutex<Session>,
    inputs: &[PathBuf],
    cancel: &AtomicBool,
) -> (Vec<Track>, Vec<String>, attag_lib::model::ImportSummary) {
    let (mut tracks, mut errors) = (vec![], vec![]);
    let summary = import::run(session, inputs, cancel, |e| {
        if let ImportEvent::Batch {
            tracks: t,
            errors: e,
            ..
        } = e
        {
            tracks.extend(t);
            errors.extend(e.into_iter().map(|e| e.path));
        }
    });
    (tracks, errors, summary)
}

#[test]
fn corrupt_file_goes_to_error_list_and_import_continues() {
    let dir = TempDir::new();
    dir.copy("sample.mp3", "1.mp3");
    dir.copy("corrupt.mp3", "2.mp3");
    dir.copy("sample.flac", "3.flac");
    let session = Mutex::new(Session::default());
    let (tracks, errors, summary) = run(
        &session,
        &[dir.path().to_path_buf()],
        &AtomicBool::new(false),
    );
    assert_eq!(tracks.len(), 2);
    assert_eq!(errors.len(), 1);
    assert!(errors[0].ends_with("2.mp3"));
    assert_eq!(
        (summary.imported, summary.failed, summary.cancelled),
        (2, 1, false)
    );
    // Ids are unique and registered.
    let ids: HashSet<_> = tracks.iter().map(|t| t.id).collect();
    assert_eq!(ids.len(), 2);
    assert_eq!(lock(&session).paths().len(), 2);

    // Importing again adds nothing.
    let (tracks, _, _) = run(
        &session,
        &[dir.path().to_path_buf()],
        &AtomicBool::new(false),
    );
    assert!(tracks.is_empty());

    // After removal, a path can be imported again.
    let first = ids.into_iter().next().unwrap();
    lock(&session).remove(&[first]);
    let (tracks, _, _) = run(
        &session,
        &[dir.path().to_path_buf()],
        &AtomicBool::new(false),
    );
    assert_eq!(tracks.len(), 1);
}

#[test]
fn cancel_keeps_rows_already_sent() {
    let dir = TempDir::new();
    for i in 0..600 {
        dir.copy("sample.mp3", &format!("{i:04}.mp3"));
    }
    let session = Mutex::new(Session::default());
    let cancel = AtomicBool::new(false);
    let mut sent = 0;
    let summary = import::run(&session, &[dir.path().to_path_buf()], &cancel, |e| {
        if let ImportEvent::Batch { tracks, .. } = e {
            sent += tracks.len();
            cancel.store(true, Ordering::Relaxed);
        }
    });
    assert!(summary.cancelled);
    assert!(sent > 0 && sent < 600, "sent {sent}");
    assert_eq!(lock(&session).paths().len(), sent);
    assert_eq!(summary.imported, sent);
}

#[test]
fn import_does_not_modify_files() {
    let dir = TempDir::new();
    let p = dir.copy("sample.m4a", "a.m4a");
    let before = (
        std::fs::read(&p).unwrap(),
        std::fs::metadata(&p).unwrap().modified().unwrap(),
    );
    run(
        &Mutex::new(Session::default()),
        std::slice::from_ref(&p),
        &AtomicBool::new(false),
    );
    let after = (
        std::fs::read(&p).unwrap(),
        std::fs::metadata(&p).unwrap().modified().unwrap(),
    );
    assert!(before == after);
}

/// Measures the import pipeline without the UI.
/// `ATTAG_BENCH_DIR=<folder> cargo test --release --test import -- --ignored --nocapture`
#[test]
#[ignore = "benchmark; needs ATTAG_BENCH_DIR"]
fn bench_import() {
    let dir = PathBuf::from(std::env::var("ATTAG_BENCH_DIR").expect("set ATTAG_BENCH_DIR"));
    let start = std::time::Instant::now();
    let mut first_batch = None;
    let summary = import::run(
        &Mutex::new(Session::default()),
        &[dir],
        &AtomicBool::new(false),
        |e| {
            if matches!(e, ImportEvent::Batch { .. }) && first_batch.is_none() {
                first_batch = Some(start.elapsed());
            }
        },
    );
    println!(
        "{summary:?} first batch after {:?}, total {:?}",
        first_batch.unwrap_or_default(),
        start.elapsed()
    );
}

#[test]
fn cancel_stops_the_folder_scan() {
    let dir = TempDir::new();
    for i in 0..50 {
        dir.copy("sample.mp3", &format!("d{i}/a.mp3"));
    }
    let cancel = AtomicBool::new(false);
    let mut entries = 0;
    let (paths, _) = attag_lib::scan::collect(
        &[dir.path().to_path_buf()],
        &HashSet::new(),
        &cancel,
        |_| {
            entries += 1;
            if entries == 10 {
                cancel.store(true, Ordering::Relaxed);
            }
        },
    );
    assert!(
        paths.len() < 50,
        "scan ignored cancel: {} files",
        paths.len()
    );
}

#[test]
fn import_ends_with_a_finished_event() {
    let dir = TempDir::new();
    dir.copy("sample.mp3", "a.mp3");
    let mut last = None;
    import::run(
        &Mutex::new(Session::default()),
        &[dir.path().to_path_buf()],
        &AtomicBool::new(false),
        |e| last = Some(e),
    );
    assert!(matches!(last, Some(ImportEvent::Finished { summary }) if summary.imported == 1));
}

#[test]
fn an_import_running_when_the_list_is_cleared_adds_nothing_to_the_new_session() {
    // A webview reload clears the session while an import from the old page runs.
    let dir = TempDir::new();
    dir.copy("sample.mp3", "a.mp3");
    dir.copy("sample.flac", "b.flac");
    let session = Mutex::new(Session::default());
    let mut rows = 0;
    import::run(
        &session,
        &[dir.path().to_path_buf()],
        &AtomicBool::new(false),
        |e| match e {
            ImportEvent::Started { .. } => lock(&session).clear(),
            ImportEvent::Batch { tracks, .. } => rows += tracks.len(),
            _ => {}
        },
    );
    assert_eq!(lock(&session).paths().len(), 0);
    assert_eq!(rows, 0);
}
