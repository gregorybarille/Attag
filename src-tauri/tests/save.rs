//! Save tags and undo through the journal (SPEC 5.5, 5.6).
mod common;

use attag_lib::import;
use attag_lib::log::WriteLog;
use attag_lib::model::{FieldEdit, SaveItem, TaskEvent, Track};
use attag_lib::read::read_track;
use attag_lib::save;
use attag_lib::session::{Session, lock};
use common::{TempDir, snapshot};
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::AtomicBool;

fn import_dir(dir: &TempDir) -> (Mutex<Session>, Vec<Track>) {
    let session = Mutex::new(Session::default());
    let mut tracks = Vec::new();
    import::run(
        &session,
        &[dir.path().to_path_buf()],
        &AtomicBool::new(false),
        |e| {
            if let attag_lib::model::ImportEvent::Batch { tracks: t, .. } = e {
                tracks.extend(t);
            }
        },
    );
    tracks.sort_by(|a, b| a.file_name.cmp(&b.file_name));
    (session, tracks)
}

fn title(t: &Track, s: &str) -> SaveItem {
    SaveItem {
        id: t.id,
        edits: vec![FieldEdit::Title(Some(s.into()))],
    }
}

fn results(events: &[TaskEvent]) -> Vec<attag_lib::model::FileResult> {
    events
        .iter()
        .filter_map(|e| match e {
            TaskEvent::Batch { results, .. } => Some(results.clone()),
            _ => None,
        })
        .flatten()
        .collect()
}

#[test]
fn a_failing_file_never_stops_the_batch() {
    let dir = TempDir::new();
    for n in ["a", "b", "c", "d"] {
        dir.copy("sample.mp3", &format!("{n}.mp3"));
    }
    let (session, tracks) = import_dir(&dir);
    let p = |n: &str| dir.path().join(n);
    // b changes on disk after import; c is read-only.
    std::fs::write(
        p("b.mp3"),
        std::fs::read(p("b.mp3"))
            .unwrap()
            .into_iter()
            .chain([0u8])
            .collect::<Vec<_>>(),
    )
    .unwrap();
    let mut perm = std::fs::metadata(p("c.mp3")).unwrap().permissions();
    perm.set_readonly(true);
    std::fs::set_permissions(p("c.mp3"), perm).unwrap();

    let items: Vec<_> = tracks.iter().map(|t| title(t, "New")).collect();
    let mut events = Vec::new();
    let summary = save::save(
        &session,
        &items,
        false,
        &AtomicBool::new(false),
        &WriteLog::disabled(),
        |e| events.push(e),
    );
    assert_eq!(
        (summary.succeeded, summary.failed, summary.cancelled),
        (2, 2, false)
    );
    assert!(matches!(events.last(), Some(TaskEvent::Finished { .. })));

    let by_name = |n: &str| {
        results(&events)
            .into_iter()
            .find(|r| r.id == tracks.iter().find(|t| t.file_name == n).unwrap().id)
            .unwrap()
    };
    assert_eq!(
        by_name("a.mp3").track.unwrap().title.as_deref(),
        Some("New")
    );
    assert_eq!(by_name("b.mp3").error.unwrap().kind, "ChangedOnDisk");
    assert_eq!(by_name("c.mp3").error.unwrap().kind, "Write");
    assert_eq!(
        by_name("d.mp3").track.unwrap().title.as_deref(),
        Some("New")
    );
    assert_ne!(
        read_track(&p("b.mp3")).unwrap().title.as_deref(),
        Some("New")
    );
    assert_ne!(
        read_track(&p("c.mp3")).unwrap().title.as_deref(),
        Some("New")
    );

    // One journal entry with only the written files.
    let history = lock(&session).history();
    assert_eq!(history.len(), 1);
    assert_eq!(
        (history[0].files, history[0].label.as_str()),
        (2, "Save tags (2 files)")
    );

    // The session took the new size and modified time: saving again is not ChangedOnDisk.
    let again = save::save(
        &session,
        &[title(&tracks[0], "Again")],
        false,
        &AtomicBool::new(false),
        &WriteLog::disabled(),
        |_| {},
    );
    assert_eq!(again.succeeded, 1);
}

#[test]
fn safe_mode_writes_the_same_file_as_in_place() {
    let dir = TempDir::new();
    for ext in ["mp3", "flac", "m4a", "ogg", "opus", "wav", "aiff"] {
        dir.copy(&format!("sample.{ext}"), &format!("in-{ext}.{ext}"));
        dir.copy(&format!("sample.{ext}"), &format!("safe-{ext}.{ext}"));
    }
    let (session, tracks) = import_dir(&dir);
    let edits = vec![
        FieldEdit::Title(Some("T".into())),
        FieldEdit::Artists(vec!["X".into(), "Y".into()]),
    ];
    let (inplace, safe): (Vec<_>, Vec<_>) =
        tracks.iter().partition(|t| t.file_name.starts_with("in-"));
    let items = |ts: &[&Track]| {
        ts.iter()
            .map(|t| SaveItem {
                id: t.id,
                edits: edits.clone(),
            })
            .collect::<Vec<_>>()
    };
    save::save(
        &session,
        &items(&inplace),
        false,
        &AtomicBool::new(false),
        &WriteLog::disabled(),
        |_| {},
    );
    save::save(
        &session,
        &items(&safe),
        true,
        &AtomicBool::new(false),
        &WriteLog::disabled(),
        |_| {},
    );
    for ext in ["mp3", "flac", "m4a", "ogg", "opus", "wav", "aiff"] {
        // Not bytes: lofty's ID3v2 frame order differs between two identical writes.
        let a = snapshot(&dir.path().join(format!("in-{ext}.{ext}")));
        let b = snapshot(&dir.path().join(format!("safe-{ext}.{ext}")));
        assert_eq!(a, b, "{ext}: safe mode wrote a different tag");
    }
    let names: Vec<PathBuf> = std::fs::read_dir(dir.path())
        .unwrap()
        .map(|e| e.unwrap().path())
        .collect();
    assert!(
        names
            .iter()
            .all(|p| !p.to_string_lossy().contains("attag-tmp"))
    );
}

#[test]
fn undo_restores_the_files_and_reports_rows() {
    let dir = TempDir::new();
    dir.copy("sample.flac", "a.flac");
    dir.copy("sample.mp3", "b.mp3");
    let (session, tracks) = import_dir(&dir);
    let before: Vec<_> = tracks.iter().map(|t| snapshot(t.path.as_ref())).collect();
    let items: Vec<_> = tracks.iter().map(|t| title(t, "Edited")).collect();
    save::save(
        &session,
        &items,
        false,
        &AtomicBool::new(false),
        &WriteLog::disabled(),
        |_| {},
    );
    let op = lock(&session).history()[0].id;

    assert!(
        save::undo(&session, op + 1, false, &WriteLog::disabled(), |_| {}).is_none(),
        "only the newest operation can be undone"
    );
    let mut events = Vec::new();
    let summary = save::undo(&session, op, false, &WriteLog::disabled(), |e| {
        events.push(e)
    })
    .unwrap();
    assert_eq!(summary.succeeded, 2);
    for r in results(&events) {
        let t = r.track.unwrap();
        assert_eq!(
            t.title,
            tracks.iter().find(|x| x.id == r.id).unwrap().title,
            "row reflects the undo"
        );
    }
    for (t, bytes) in tracks.iter().zip(&before) {
        assert_eq!(read_track(t.path.as_ref()).unwrap().title, t.title);
        assert_eq!(
            snapshot(t.path.as_ref()),
            *bytes,
            "{}: tag differs after undo",
            t.file_name
        );
    }
    assert!(lock(&session).history().is_empty());
    // Saving after undo works: the session has the restored size and time.
    assert_eq!(
        save::save(
            &session,
            &items,
            false,
            &AtomicBool::new(false),
            &WriteLog::disabled(),
            |_| {}
        )
        .succeeded,
        2
    );
}

#[test]
fn undo_skips_a_file_changed_since_the_save() {
    let dir = TempDir::new();
    dir.copy("sample.mp3", "a.mp3");
    dir.copy("sample.mp3", "b.mp3");
    let (session, tracks) = import_dir(&dir);
    let items: Vec<_> = tracks.iter().map(|t| title(t, "Edited")).collect();
    save::save(
        &session,
        &items,
        false,
        &AtomicBool::new(false),
        &WriteLog::disabled(),
        |_| {},
    );
    let changed = &tracks[1].path;
    std::fs::write(
        changed,
        std::fs::read(changed)
            .unwrap()
            .into_iter()
            .chain([0u8])
            .collect::<Vec<_>>(),
    )
    .unwrap();
    let op = lock(&session).history()[0].id;
    let mut events = Vec::new();
    let summary = save::undo(&session, op, false, &WriteLog::disabled(), |e| {
        events.push(e)
    })
    .unwrap();
    assert_eq!((summary.succeeded, summary.failed), (1, 1));
    let r = results(&events);
    assert_eq!(
        r.iter()
            .find(|r| r.id == tracks[1].id)
            .unwrap()
            .error
            .as_ref()
            .unwrap()
            .kind,
        "ChangedOnDisk"
    );
    assert_eq!(
        read_track(tracks[0].path.as_ref()).unwrap().title,
        tracks[0].title
    );
    assert_eq!(
        read_track(changed.as_ref()).unwrap().title.as_deref(),
        Some("Edited")
    );
}

#[test]
fn a_cancelled_save_writes_nothing_more_and_journals_what_was_written() {
    let dir = TempDir::new();
    dir.copy("sample.mp3", "a.mp3");
    let (session, tracks) = import_dir(&dir);
    let summary = save::save(
        &session,
        &[title(&tracks[0], "X")],
        false,
        &AtomicBool::new(true),
        &WriteLog::disabled(),
        |_| {},
    );
    assert_eq!((summary.succeeded, summary.cancelled), (0, true));
    assert_ne!(
        read_track(tracks[0].path.as_ref())
            .unwrap()
            .title
            .as_deref(),
        Some("X")
    );
    assert!(lock(&session).history().is_empty());
}

#[test]
fn reload_takes_the_new_state_of_a_changed_file() {
    let dir = TempDir::new();
    dir.copy("sample.mp3", "a.mp3");
    let (session, tracks) = import_dir(&dir);
    let p = &tracks[0].path;
    std::fs::write(
        p,
        std::fs::read(p)
            .unwrap()
            .into_iter()
            .chain([0u8])
            .collect::<Vec<_>>(),
    )
    .unwrap();
    assert_eq!(
        save::save(
            &session,
            &[title(&tracks[0], "X")],
            false,
            &AtomicBool::new(false),
            &WriteLog::disabled(),
            |_| {}
        )
        .failed,
        1
    );
    let r = save::reload(&session, &[tracks[0].id]);
    assert_eq!(
        r[0].track.as_ref().unwrap().size_bytes,
        tracks[0].size_bytes + 1
    );
    assert_eq!(
        save::save(
            &session,
            &[title(&tracks[0], "X")],
            false,
            &AtomicBool::new(false),
            &WriteLog::disabled(),
            |_| {}
        )
        .succeeded,
        1
    );
}

/// `cargo test --release --test save -- --ignored --nocapture`
#[test]
#[ignore]
fn bench_save_1000() {
    let dir = TempDir::new();
    let formats = ["mp3", "flac", "m4a", "ogg", "opus", "wav", "aiff"];
    for i in 0..1000 {
        let ext = formats[i % formats.len()];
        dir.copy(&format!("sample.{ext}"), &format!("{i:04}.{ext}"));
    }
    let (session, tracks) = import_dir(&dir);
    for (safe, label) in [(false, "in place"), (true, "safe mode")] {
        let items: Vec<_> = tracks.iter().map(|t| title(t, label)).collect();
        let start = std::time::Instant::now();
        let s = save::save(
            &session,
            &items,
            safe,
            &AtomicBool::new(false),
            &WriteLog::disabled(),
            |_| {},
        );
        eprintln!(
            "save 1000 files, {label}: {:?} ({} ok, {} failed)",
            start.elapsed(),
            s.succeeded,
            s.failed
        );
    }
}

#[test]
fn two_saves_of_one_file_can_both_be_undone() {
    let dir = TempDir::new();
    dir.copy("sample.mp3", "a.mp3");
    let (session, tracks) = import_dir(&dir);
    let original = tracks[0].title.clone();
    for t in ["One", "Two"] {
        save::save(
            &session,
            &[title(&tracks[0], t)],
            false,
            &AtomicBool::new(false),
            &WriteLog::disabled(),
            |_| {},
        );
    }
    let ops: Vec<u64> = lock(&session).history().iter().map(|o| o.id).collect();
    assert_eq!(
        save::undo(&session, ops[0], false, &WriteLog::disabled(), |_| {})
            .unwrap()
            .succeeded,
        1
    );
    assert_eq!(
        read_track(tracks[0].path.as_ref())
            .unwrap()
            .title
            .as_deref(),
        Some("One")
    );
    assert_eq!(
        save::undo(&session, ops[1], false, &WriteLog::disabled(), |_| {})
            .unwrap()
            .succeeded,
        1
    );
    assert_eq!(read_track(tracks[0].path.as_ref()).unwrap().title, original);
}

#[test]
fn every_write_is_logged() {
    let dir = TempDir::new();
    dir.copy("sample.mp3", "a.mp3");
    dir.copy("sample.mp3", "b.mp3");
    let (session, tracks) = import_dir(&dir);
    let log_path = dir.path().join("logs/writes.log");
    let log = attag_lib::log::WriteLog::open(&log_path).unwrap();
    let p = &tracks[1].path;
    std::fs::write(
        p,
        std::fs::read(p)
            .unwrap()
            .into_iter()
            .chain([0u8])
            .collect::<Vec<_>>(),
    )
    .unwrap();
    let items: Vec<_> = tracks.iter().map(|t| title(t, "X")).collect();
    save::save(
        &session,
        &items,
        false,
        &AtomicBool::new(false),
        &log,
        |_| {},
    );
    let op = lock(&session).history()[0].id;
    save::undo(&session, op, false, &log, |_| {});
    let text = std::fs::read_to_string(&log_path).unwrap();
    let lines: Vec<&str> = text.lines().collect();
    assert_eq!(lines.len(), 3, "{text}");
    assert!(
        lines
            .iter()
            .any(|l| l.contains("\tsave\tok\t") && l.ends_with("a.mp3")),
        "{text}"
    );
    assert!(
        lines
            .iter()
            .any(|l| l.contains("\tsave\tChangedOnDisk\t") && l.contains("b.mp3")),
        "{text}"
    );
    assert!(
        lines
            .iter()
            .any(|l| l.contains("\tundo\tok\t") && l.ends_with("a.mp3")),
        "{text}"
    );
}

#[test]
fn an_older_save_is_not_undone_over_an_outside_change() {
    let dir = TempDir::new();
    dir.copy("sample.mp3", "a.mp3");
    let (session, tracks) = import_dir(&dir);
    let p: &std::path::Path = tracks[0].path.as_ref();
    let no_log = WriteLog::disabled();
    save::save(
        &session,
        &[title(&tracks[0], "B")],
        false,
        &AtomicBool::new(false),
        &no_log,
        |_| {},
    );
    // Another tool edits the file; the user reloads it and saves again.
    attag_lib::write::save(p, &[FieldEdit::Artists(vec!["EXTERNAL".into()])], false).unwrap();
    save::reload(&session, &[tracks[0].id]);
    save::save(
        &session,
        &[title(&tracks[0], "C")],
        false,
        &AtomicBool::new(false),
        &no_log,
        |_| {},
    );
    let ops: Vec<u64> = lock(&session).history().iter().map(|o| o.id).collect();
    assert_eq!(
        save::undo(&session, ops[0], false, &no_log, |_| {})
            .unwrap()
            .succeeded,
        1
    );
    let older = save::undo(&session, ops[1], false, &no_log, |_| {}).unwrap();
    assert_eq!(
        (older.succeeded, older.failed),
        (0, 1),
        "the first save predates the outside change"
    );
    assert_eq!(read_track(p).unwrap().artists, ["EXTERNAL"]);
}

#[test]
fn a_file_deleted_since_import_is_reported_as_missing() {
    let dir = TempDir::new();
    dir.copy("sample.mp3", "gone.mp3");
    let (session, tracks) = import_dir(&dir);
    std::fs::remove_file(dir.path().join("gone.mp3")).unwrap();
    let mut events = Vec::new();
    save::save(
        &session,
        &[title(&tracks[0], "x")],
        false,
        &AtomicBool::new(false),
        &WriteLog::disabled(),
        |e| events.push(e),
    );
    let err = results(&events)[0].error.clone().unwrap();
    assert_eq!(err.kind, "Missing");
    assert!(err.message.contains("moved or deleted"), "{}", err.message);
}

#[test]
fn safe_mode_saves_a_file_with_the_longest_allowed_name() {
    let dir = TempDir::new();
    let name = format!("{}.mp3", "n".repeat(251));
    let p = dir.copy("sample.mp3", &name);
    attag_lib::write::save(&p, &[FieldEdit::Title(Some("x".into()))], true).unwrap();
    assert_eq!(read_track(&p).unwrap().title.as_deref(), Some("x"));
    assert_eq!(
        std::fs::read_dir(dir.path()).unwrap().count(),
        1,
        "temp file left"
    );
}

#[test]
fn a_file_name_with_a_newline_or_tab_stays_on_one_log_line() {
    let dir = TempDir::new();
    let path = dir.path().join("writes.log");
    let log = attag_lib::log::WriteLog::open(&path).unwrap();
    log.record("save", std::path::Path::new("/m/a\nb\tc\rd.mp3"), Ok(()));
    log.record_rename(
        std::path::Path::new("/m/x\ny.mp3"),
        std::path::Path::new("/m/z\tw.mp3"),
        None,
    );
    let text = std::fs::read_to_string(&path).unwrap();
    let lines: Vec<&str> = text.lines().collect();
    assert_eq!(lines.len(), 2, "{text:?}");
    assert!(!text.contains('\r'), "{text:?}");
    assert_eq!(lines[0].split('\t').count(), 4, "{text:?}");
    assert_eq!(lines[1].split('\t').count(), 5, "{text:?}");
}

#[test]
fn a_large_log_is_set_aside_when_opened() {
    let dir = TempDir::new();
    let path = dir.path().join("writes.log");
    std::fs::write(&path, vec![b'x'; 11 << 20]).unwrap();
    let log = attag_lib::log::WriteLog::open(&path).unwrap();
    log.record("save", std::path::Path::new("/m/a.mp3"), Ok(()));
    assert_eq!(
        std::fs::metadata(dir.path().join("writes.log.1"))
            .unwrap()
            .len(),
        11 << 20
    );
    assert!(std::fs::metadata(&path).unwrap().len() < 1000);
}

#[test]
fn a_failed_undo_of_a_row_no_longer_listed_names_its_file() {
    let dir = TempDir::new();
    dir.copy("sample.mp3", "a.mp3");
    let (session, tracks) = import_dir(&dir);
    save::save(
        &session,
        &[title(&tracks[0], "Edited")],
        false,
        &AtomicBool::new(false),
        &WriteLog::disabled(),
        |_| {},
    );
    let path = &tracks[0].path;
    std::fs::write(
        path,
        std::fs::read(path)
            .unwrap()
            .into_iter()
            .chain([0u8])
            .collect::<Vec<_>>(),
    )
    .unwrap();
    // The list is cleared: the file has no row, so the frontend cannot look its path up.
    lock(&session).clear();
    let op = lock(&session).history()[0].id;
    let mut events = Vec::new();
    save::undo(&session, op, false, &WriteLog::disabled(), |e| {
        events.push(e)
    })
    .unwrap();
    let r = results(&events);
    assert_eq!(r[0].id, 0);
    let message = &r[0].error.as_ref().unwrap().message;
    assert!(message.contains(path.as_str()), "{message}");
}

#[test]
fn a_log_that_cannot_be_set_aside_is_still_written() {
    let dir = TempDir::new();
    let path = dir.path().join("writes.log");
    std::fs::write(&path, vec![b'x'; 11 << 20]).unwrap();
    // A folder in the way makes the rename fail.
    std::fs::create_dir(dir.path().join("writes.log.1")).unwrap();
    std::fs::write(dir.path().join("writes.log.1").join("f"), "").unwrap();
    let log = attag_lib::log::WriteLog::open(&path).unwrap();
    log.record("save", std::path::Path::new("/m/a.mp3"), Ok(()));
    assert!(
        std::fs::read_to_string(&path)
            .unwrap()
            .ends_with("/m/a.mp3\n")
    );
}
