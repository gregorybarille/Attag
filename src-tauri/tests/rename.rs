//! Power Rename: rule evaluation, conflicts, name comparison, renames on disk
//! and their undo (iteration 3).
mod common;

use attag_lib::import;
use attag_lib::log::WriteLog;
use attag_lib::model::{ImportEvent, TaskEvent, Track};
use attag_lib::read::read_track;
use attag_lib::rename::{self, Case, Item, Mode, Preview, Rule, Target, compute, name_key};
use attag_lib::save;
use attag_lib::session::{Session, lock};
use common::{TempDir, fixtures};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

fn rule(target: Target, mode: Mode, find: &str, replace: &str) -> Rule {
    Rule {
        target,
        mode,
        find: find.into(),
        replace: replace.into(),
        regex: false,
        case_sensitive: false,
        trim: false,
        collapse_spaces: false,
        case: Case::None,
        dedupe: false,
        portable_warnings: false,
    }
}

fn base() -> Track {
    let mut t = read_track(&fixtures().join("sample.mp3")).unwrap();
    t.title = None;
    t.artists = vec![];
    t.album = None;
    t.album_artist = None;
    t.date = None;
    t.genres = vec![];
    t.track_no = None;
    t.disc_no = None;
    t
}

fn run(r: &Rule, items: &[Item], insensitive: bool) -> Preview {
    compute(r, items, &|_| insensitive, &|| true).unwrap()
}

/// The rule applied to one title.
fn on_title(r: &Rule, title: &str) -> String {
    let mut track = base();
    track.title = Some(title.into());
    let item = Item {
        id: 1,
        path: PathBuf::from("/nonexistent/x.mp3"),
        track,
    };
    let p = run(r, &[item], false);
    assert_eq!(p.error, None);
    p.rows[0].new.clone()
}

/// File items named `names` in `dir` (the files need not exist).
fn files(dir: &Path, names: &[&str]) -> Vec<Item> {
    names
        .iter()
        .enumerate()
        .map(|(i, n)| Item {
            id: i as u64 + 1,
            path: dir.join(n),
            track: base(),
        })
        .collect()
}

fn kinds(issues: &[rename::Issue]) -> Vec<&'static str> {
    issues.iter().map(|i| i.kind).collect()
}

#[test]
fn each_mode() {
    use Mode::*;
    let t = Target::Title;
    let cases: Vec<(Rule, &str, &str)> = vec![
        // Replace text: literal, case-insensitive by default, empty replacement.
        (
            rule(t, ReplaceText, " (Official Video)", ""),
            "Song (Official Video)",
            "Song",
        ),
        (
            rule(t, ReplaceText, "official", "x"),
            "song OFFICIAL one",
            "song x one",
        ),
        (rule(t, ReplaceText, "a.b", "-"), "a.b axb", "- axb"),
        (rule(t, ReplaceText, "é", "e"), "Café Été", "Cafe ete"),
        (rule(t, ReplaceText, "🎵", "♪"), "a🎵b", "a♪b"),
        (rule(t, ReplaceText, "", "x"), "same", "same"),
        // Replace regex with numbered and named groups.
        (
            rule(t, ReplaceRegex, r"^(\d+) - (.*)$", "$2 ($1)"),
            "01 - Intro",
            "Intro (01)",
        ),
        (
            rule(t, ReplaceRegex, r"(?<n>\d+)", "#${n}"),
            "Take 5",
            "Take #5",
        ),
        (rule(t, ReplaceRegex, r"\s+\d+$", ""), "Track 12", "Track"),
        // Keep match: the first match, or the value unchanged without one.
        (rule(t, KeepMatch, r"\d+", ""), "Track 12 of 20", "12"),
        (rule(t, KeepMatch, r"\d+", ""), "No digits", "No digits"),
        // Remove match: literal by default.
        (rule(t, RemoveMatch, " feat. x", ""), "Song FEAT. X", "Song"),
        (rule(t, RemoveMatch, "[HD]", ""), "Song [HD]", "Song "),
    ];
    for (r, input, want) in cases {
        assert_eq!(
            on_title(&r, input),
            want,
            "{:?} {:?} on {input:?}",
            r.mode,
            r.find
        );
    }
    let mut r = rule(t, RemoveMatch, r"\s*\[[^\]]*\]", "");
    r.regex = true;
    assert_eq!(on_title(&r, "Song [HD] [Live]"), "Song");
    let mut r = rule(t, ReplaceText, "official", "x");
    r.case_sensitive = true;
    assert_eq!(on_title(&r, "OFFICIAL official"), "OFFICIAL x");
}

#[test]
fn post_processing() {
    let with = |f: fn(&mut Rule)| {
        let mut r = rule(Target::Title, Mode::ReplaceText, "", "");
        f(&mut r);
        r
    };
    let cases: Vec<(Rule, &str, &str)> = vec![
        (with(|r| r.trim = true), "  a b  ", "a b"),
        (with(|r| r.collapse_spaces = true), "a   b \t c", "a b c"),
        (with(|r| r.case = Case::Lower), "ÉLAN Vital", "élan vital"),
        (with(|r| r.case = Case::Upper), "élan vital", "ÉLAN VITAL"),
        (
            with(|r| r.case = Case::Title),
            "hello wORLD don't (live)",
            "Hello World Don't (Live)",
        ),
        (with(|r| r.case = Case::Title), "élan vital", "Élan Vital"),
        (
            with(|r| r.case = Case::Sentence),
            "01 HELLO World",
            "01 Hello world",
        ),
    ];
    for (r, input, want) in cases {
        assert_eq!(on_title(&r, input), want, "{input:?}");
    }
}

#[test]
fn bad_patterns_are_errors() {
    let p = run(
        &rule(Target::Title, Mode::ReplaceRegex, "(", ""),
        &files(Path::new("/x"), &["a.mp3"]),
        false,
    );
    assert_eq!(p.error.unwrap().field, "find");
    // Exponential backtracking (a backreference makes fancy-regex use its backtracking VM).
    let mut track = base();
    track.title = Some(format!("{}c", "a".repeat(40)));
    let item = Item {
        id: 1,
        path: PathBuf::from("/x/a.mp3"),
        track,
    };
    let start = Instant::now();
    let p = run(
        &rule(Target::Title, Mode::ReplaceRegex, r"(a|a)+\1b", ""),
        &[item],
        false,
    );
    assert!(
        start.elapsed() < Duration::from_secs(2),
        "{:?}",
        start.elapsed()
    );
    assert_eq!(p.error.unwrap().field, "find");
}

#[test]
fn pattern_from_tags() {
    let dir = TempDir::new();
    let mut items = files(dir.path(), &["a.mp3", "b.flac", "c.mp3"]);
    items[0].track.track_no = Some(3);
    items[0].track.title = Some("A/B: c".into());
    items[0].track.artists = vec!["X".into(), "Y".into()];
    items[0].track.date = Some("2019-03-01".into());
    items[1].track.track_no = Some(12);
    items[1].track.title = Some("Two".into());
    items[1].track.artists = vec!["Z".into()];
    items[1].track.date = Some("2020".into());
    // c.mp3 has no title: a conflict, not an empty string.
    items[2].track.track_no = Some(1);
    let p = run(
        &rule(
            Target::FileName,
            Mode::Pattern,
            "{track:02} - {artist} - {title} ({year})",
            "",
        ),
        &items,
        false,
    );
    assert_eq!(p.error, None);
    assert_eq!(p.rows[0].new, "03 - X, Y - A_B_ c (2019).mp3");
    assert_eq!(p.rows[1].new, "12 - Z - Two (2020).flac");
    assert_eq!(
        kinds(&p.rows[2].conflicts),
        ["MissingTag", "MissingTag", "MissingTag"]
    );
    assert_eq!(p.conflicts, 1);

    for (pattern, field) in [
        ("{nope}", "find"),
        ("{title", "find"),
        ("{album}/{title}", "find"),
        ("{title:02}", "find"),
        ("{track:2}", "find"),
    ] {
        let p = run(
            &rule(Target::FileName, Mode::Pattern, pattern, ""),
            &items,
            false,
        );
        assert_eq!(p.error.map(|e| e.field), Some(field), "{pattern}");
    }
    let p = run(
        &rule(Target::Title, Mode::Pattern, "{title}", ""),
        &items,
        false,
    );
    assert_eq!(p.error.unwrap().field, "mode");
}

#[test]
fn conflicts() {
    let dir = TempDir::new();
    std::fs::write(dir.path().join("taken.mp3"), b"x").unwrap();
    let items = files(dir.path(), &["a.mp3", "b.mp3", "c.mp3", "noext"]);
    // The conflicts of row `row` when the stem matching `find` becomes `new`.
    let check = |find: &str, new: &str, row: usize| {
        let p = run(
            &rule(Target::FileName, Mode::ReplaceRegex, find, new),
            &items,
            false,
        );
        kinds(&p.rows[row].conflicts)
    };
    assert_eq!(check("^[ab]$", "same", 0), ["Duplicate"]);
    assert_eq!(check("^[ab]$", "same", 1), ["Duplicate"]);
    assert_eq!(
        check("^a$", "c", 0),
        ["Duplicate"],
        "the unchanged c.mp3 keeps its name"
    );
    assert_eq!(check("^a$", "taken", 0), ["Exists"]);
    assert_eq!(check("^a$", "", 0), ["Empty"]);
    assert_eq!(check("^noext$", ".", 3), ["Empty"]);
    assert_eq!(check("^noext$", "..", 3), ["Empty"]);
    assert_eq!(check("^a$", "x/y", 0), ["Separator"]);
    assert_eq!(check("^a$", "nul\0", 0), ["Separator"]);
    // The extension stays and counts toward the 255 bytes (126 x 2 + 4 = 256).
    assert_eq!(check("^a$", &"é".repeat(126), 0), ["TooLong"]);
    assert_eq!(check("^a$", &"é".repeat(125), 0), Vec::<&str>::new());
    let p = run(
        &rule(Target::FileName, Mode::ReplaceRegex, "^[ab]$", "same"),
        &items,
        false,
    );
    assert_eq!((p.changed, p.unchanged, p.conflicts), (2, 2, 2));
}

#[test]
fn warnings() {
    let dir = TempDir::new();
    let items = files(dir.path(), &["a.mp3", "b"]);
    let mut r = rule(Target::FileName, Mode::ReplaceRegex, "^a$", ".a");
    assert_eq!(kinds(&run(&r, &items, false).rows[0].warnings), ["Hidden"]);
    r.replace = "a?".into();
    assert!(run(&r, &items, false).rows[0].warnings.is_empty());
    r.portable_warnings = true;
    assert_eq!(
        kinds(&run(&r, &items, false).rows[0].warnings),
        ["Portable"]
    );
    r.find = "^b$".into();
    r.replace = "b.".into();
    assert_eq!(
        kinds(&run(&r, &items, false).rows[1].warnings),
        ["Portable"]
    );
    r.portable_warnings = false;
    r.find = "^a$".into();
    r.replace = "a:b".into();
    let w = kinds(&run(&r, &items, false).rows[0].warnings);
    assert_eq!(
        w,
        if cfg!(target_os = "macos") {
            vec!["Colon"]
        } else {
            vec![]
        }
    );
    // Warnings never block.
    assert_eq!(run(&r, &items, false).conflicts, 0);
}

#[test]
fn duplicate_fix() {
    let dir = TempDir::new();
    std::fs::write(dir.path().join("X (2).mp3"), b"x").unwrap();
    let items = files(dir.path(), &["a.mp3", "b.mp3", "c.mp3", "X.mp3"]);
    let mut r = rule(Target::FileName, Mode::ReplaceRegex, "^[abc]$", "X");
    r.dedupe = true;
    let p = run(&r, &items, false);
    let new: Vec<&str> = p.rows.iter().map(|r| r.new.as_str()).collect();
    // X.mp3 keeps its name; X (2).mp3 exists on disk.
    assert_eq!(new, ["X (3).mp3", "X (4).mp3", "X (5).mp3", "X.mp3"]);
    assert_eq!(p.conflicts, 0);
}

#[test]
fn name_comparison_follows_the_volume() {
    let nfc = "Caf\u{e9}";
    let nfd = "Cafe\u{301}";
    assert_eq!(name_key("Song.mp3", true), name_key("song.MP3", true));
    assert_eq!(name_key(nfc, true), name_key(nfd, true));
    assert_ne!(name_key("Song.mp3", false), name_key("song.mp3", false));
    assert_ne!(name_key(nfc, false), name_key(nfd, false));
    let dir = TempDir::new();
    for (x, y) in [("Song", "song"), (nfc, nfd)] {
        // c.mp3 becomes x.mp3 next to an unchanged y.mp3.
        let mut r = rule(Target::FileName, Mode::ReplaceRegex, "^c$", x);
        r.case_sensitive = true;
        let items = files(dir.path(), &["c.mp3", &format!("{y}.mp3")]);
        assert_eq!(
            kinds(&run(&r, &items, true).rows[0].conflicts),
            ["Duplicate"],
            "{x} vs {y}"
        );
        assert!(
            run(&r, &items, false).rows[0].conflicts.is_empty(),
            "{x} vs {y}"
        );
    }
}

// On disk ---------------------------------------------------------------------

fn import_dir(dir: &TempDir) -> (Mutex<Session>, Vec<Track>) {
    let session = Mutex::new(Session::default());
    let mut tracks = Vec::new();
    import::run(
        &session,
        &[dir.path().to_path_buf()],
        &AtomicBool::new(false),
        |e| {
            if let ImportEvent::Batch { tracks: t, .. } = e {
                tracks.extend(t);
            }
        },
    );
    tracks.sort_by(|a, b| a.file_name.cmp(&b.file_name));
    (session, tracks)
}

fn listing(dir: &TempDir) -> Vec<String> {
    let mut v: Vec<String> = std::fs::read_dir(dir.path())
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    v.sort();
    v
}

/// Copies distinct fixtures so each file can be told apart by size.
fn setup(names: &[(&str, &str)]) -> (TempDir, Mutex<Session>, Vec<Track>) {
    let dir = TempDir::new();
    for (fixture, name) in names {
        dir.copy(fixture, name);
    }
    let (session, tracks) = import_dir(&dir);
    (dir, session, tracks)
}

fn size(dir: &TempDir, name: &str) -> u64 {
    std::fs::metadata(dir.path().join(name)).unwrap().len()
}

/// The new names a preview shows, as the panel sends them to Apply.
fn expected(session: &Mutex<Session>, r: &Rule, ids: &[u64]) -> HashMap<u64, String> {
    let p = rename::preview(session, r, ids, &Default::default(), &|| true).unwrap();
    p.rows
        .into_iter()
        .filter(|row| row.new != row.old)
        .map(|row| (row.id, row.new))
        .collect()
}

fn apply_ids(
    session: &Mutex<Session>,
    r: &Rule,
    ids: &[u64],
    log: &WriteLog,
) -> Result<attag_lib::model::TaskSummary, attag_lib::error::AppError> {
    let want = expected(session, r, ids);
    rename::apply(session, r, ids, &Default::default(), &want, log, |_| {})
}

fn apply(session: &Mutex<Session>, r: &Rule, tracks: &[Track]) -> attag_lib::model::TaskSummary {
    let ids: Vec<u64> = tracks.iter().map(|t| t.id).collect();
    apply_ids(session, r, &ids, &WriteLog::disabled()).unwrap()
}

fn undo_newest(session: &Mutex<Session>) -> attag_lib::model::TaskSummary {
    let op = lock(session).history()[0].id;
    save::undo(session, op, false, &WriteLog::disabled(), |_| {}).unwrap()
}

#[test]
fn plain_rename_matches_preview_and_undoes() {
    let (dir, session, tracks) = setup(&[
        ("sample.mp3", "01 Song (Official Video).mp3"),
        ("sample.flac", "02 Other (Official Video).flac"),
        ("sample.ogg", "keep.ogg"),
    ]);
    let before = listing(&dir);
    let r = rule(Target::FileName, Mode::RemoveMatch, " (Official Video)", "");
    let ids: Vec<u64> = tracks.iter().map(|t| t.id).collect();
    let p = rename::preview(&session, &r, &ids, &Default::default(), &|| true).unwrap();
    let mut events = Vec::new();
    let want = expected(&session, &r, &ids);
    let summary = rename::apply(
        &session,
        &r,
        &ids,
        &Default::default(),
        &want,
        &WriteLog::disabled(),
        |e| events.push(e),
    )
    .unwrap();
    assert_eq!((summary.succeeded, summary.failed), (2, 0));
    // The preview lists the changed rows; keep.ogg is unchanged.
    let mut want: Vec<String> = p.rows.iter().map(|r| r.new.clone()).collect();
    want.push("keep.ogg".into());
    want.sort();
    assert_eq!(listing(&dir), want, "disk equals the preview");
    // Row ids stay; paths update in the session and the results.
    let s = lock(&session);
    assert_eq!(
        s.get(tracks[0].id).unwrap().path,
        dir.path().join("01 Song.mp3")
    );
    drop(s);
    let renamed: Vec<_> = events
        .iter()
        .filter_map(|e| match e {
            TaskEvent::Batch { results, .. } => Some(results.clone()),
            _ => None,
        })
        .flatten()
        .collect();
    assert_eq!(renamed.len(), 2);
    assert!(
        renamed
            .iter()
            .any(|r| r.id == tracks[0].id && r.track.as_ref().unwrap().file_name == "01 Song.mp3")
    );
    assert_eq!(lock(&session).history()[0].label, "Apply rename (2 files)");
    assert_eq!(undo_newest(&session).succeeded, 2);
    assert_eq!(listing(&dir), before);
    assert_eq!(
        lock(&session).get(tracks[0].id).unwrap().path,
        dir.path().join(&before[0])
    );
}

/// Sets each row's title in the session, for pattern rules.
fn set_titles(session: &Mutex<Session>, tracks: &[Track], titles: &[&str]) {
    let mut s = lock(session);
    for (t, title) in tracks.iter().zip(titles) {
        let track = Track {
            title: Some((*title).into()),
            ..s.get(t.id).unwrap().track.clone()
        };
        s.set_track(t.id, &track);
    }
}

#[test]
fn swap_and_chain() {
    let (dir, session, tracks) = setup(&[
        ("sample.mp3", "a.mp3"),
        ("sample.wav", "b.mp3"),
        ("sample.aiff", "c.mp3"),
    ]);
    let (a, b, c) = (
        size(&dir, "a.mp3"),
        size(&dir, "b.mp3"),
        size(&dir, "c.mp3"),
    );
    let by_title = rule(Target::FileName, Mode::Pattern, "{title}", "");
    // Chain: a -> b while b -> c while c -> d.
    set_titles(&session, &tracks, &["b", "c", "d"]);
    let summary = apply(&session, &by_title, &tracks);
    assert_eq!((summary.succeeded, summary.failed), (3, 0));
    assert_eq!(listing(&dir), ["b.mp3", "c.mp3", "d.mp3"]);
    assert_eq!(
        (
            size(&dir, "b.mp3"),
            size(&dir, "c.mp3"),
            size(&dir, "d.mp3")
        ),
        (a, b, c)
    );
    undo_newest(&session);
    assert_eq!(listing(&dir), ["a.mp3", "b.mp3", "c.mp3"]);
    assert_eq!(
        (
            size(&dir, "a.mp3"),
            size(&dir, "b.mp3"),
            size(&dir, "c.mp3")
        ),
        (a, b, c)
    );
    // Swap: a <-> b, c unchanged.
    set_titles(&session, &tracks, &["b", "a", "c"]);
    let summary = apply(&session, &by_title, &tracks);
    assert_eq!((summary.succeeded, summary.failed), (2, 0));
    assert_eq!((size(&dir, "a.mp3"), size(&dir, "b.mp3")), (b, a));
    undo_newest(&session);
    assert_eq!((size(&dir, "a.mp3"), size(&dir, "b.mp3")), (a, b));
    assert_eq!(
        listing(&dir),
        ["a.mp3", "b.mp3", "c.mp3"],
        "no temporary names left"
    );
}

#[test]
fn case_only_change() {
    let (dir, session, tracks) = setup(&[("sample.mp3", "song.mp3")]);
    let mut r = rule(Target::FileName, Mode::ReplaceText, "", "");
    r.case = Case::Title;
    let summary = apply(&session, &r, &tracks);
    assert_eq!((summary.succeeded, summary.failed), (1, 0));
    assert_eq!(listing(&dir), ["Song.mp3"]);
    undo_newest(&session);
    assert_eq!(listing(&dir), ["song.mp3"]);
}

#[test]
fn target_appearing_after_the_preview_is_never_overwritten() {
    let (dir, session, tracks) = setup(&[("sample.mp3", "a.mp3"), ("sample.flac", "b.flac")]);
    let r = rule(Target::FileName, Mode::ReplaceRegex, "^(.)$", "${1}2");
    let ids: Vec<u64> = tracks.iter().map(|t| t.id).collect();
    assert_eq!(
        rename::preview(&session, &r, &ids, &Default::default(), &|| true)
            .unwrap()
            .conflicts,
        0
    );
    let want = expected(&session, &r, &ids);
    std::fs::write(dir.path().join("a2.mp3"), b"intruder").unwrap();
    // Apply recomputes and refuses.
    assert!(
        rename::apply(
            &session,
            &r,
            &ids,
            &Default::default(),
            &want,
            &WriteLog::disabled(),
            |_| {}
        )
        .is_err()
    );
    // The renamer itself re-checks before each rename (the race after the recompute).
    let out = rename::rename_all(
        &WriteLog::disabled(),
        &[
            (dir.path().join("a.mp3"), dir.path().join("a2.mp3")),
            (dir.path().join("b.flac"), dir.path().join("b2.flac")),
        ],
    );
    assert!(out[0].error.as_deref().unwrap().contains("appeared"));
    assert_eq!(out[0].at, dir.path().join("a.mp3"));
    assert!(
        out[1].error.is_none(),
        "one failure does not stop the batch"
    );
    assert_eq!(
        std::fs::read(dir.path().join("a2.mp3")).unwrap(),
        b"intruder"
    );
    assert_eq!(listing(&dir), ["a.mp3", "a2.mp3", "b2.flac"]);
}

#[test]
fn undo_skips_a_file_changed_since() {
    let (dir, session, tracks) = setup(&[("sample.mp3", "a.mp3"), ("sample.flac", "b.flac")]);
    apply(
        &session,
        &rule(Target::FileName, Mode::ReplaceRegex, "^(.)$", "${1}2"),
        &tracks,
    );
    let p = dir.path().join("a2.mp3");
    let mut bytes = std::fs::read(&p).unwrap();
    bytes.push(0);
    std::fs::write(&p, bytes).unwrap();
    let summary = undo_newest(&session);
    assert_eq!((summary.succeeded, summary.failed), (1, 1));
    assert_eq!(listing(&dir), ["a2.mp3", "b.flac"]);
}

#[test]
fn rename_then_save_then_undo_both() {
    let (dir, session, tracks) = setup(&[("sample.mp3", "a.mp3")]);
    apply(
        &session,
        &rule(Target::FileName, Mode::ReplaceText, "a", "z"),
        &tracks,
    );
    let item = attag_lib::model::SaveItem {
        id: tracks[0].id,
        edits: vec![attag_lib::model::FieldEdit::Title(Some("New".into()))],
    };
    let s = save::save(
        &session,
        &[item],
        false,
        &AtomicBool::new(false),
        &WriteLog::disabled(),
        |_| {},
    );
    assert_eq!(s.succeeded, 1);
    assert_eq!(undo_newest(&session).succeeded, 1);
    assert_eq!(undo_newest(&session).succeeded, 1);
    assert_eq!(listing(&dir), ["a.mp3"]);
    assert_eq!(
        read_track(&dir.path().join("a.mp3")).unwrap().title,
        tracks[0].title
    );
}

#[test]
fn renames_are_logged() {
    let (dir, session, tracks) = setup(&[("sample.mp3", "a.mp3")]);
    let log_path = dir.path().join("logs/writes.log");
    let log = WriteLog::open(&log_path).unwrap();
    let ids: Vec<u64> = tracks.iter().map(|t| t.id).collect();
    apply_ids(
        &session,
        &rule(Target::FileName, Mode::ReplaceText, "a", "b"),
        &ids,
        &log,
    )
    .unwrap();
    let text = std::fs::read_to_string(&log_path).unwrap();
    assert!(
        text.contains("\trename\tok\t") && text.trim_end().ends_with("b.mp3"),
        "{text}"
    );
}

#[test]
#[ignore]
fn bench_preview_10000() {
    let dir = TempDir::new();
    let names: Vec<String> = (0..10_000)
        .map(|i| format!("{i:05} Song (Official Video).mp3"))
        .collect();
    let refs: Vec<&str> = names.iter().map(String::as_str).collect();
    let items = files(dir.path(), &refs);
    let r = rule(Target::FileName, Mode::RemoveMatch, " (Official Video)", "");
    let start = Instant::now();
    let p = compute(&r, &items, &rename::volume_insensitive, &|| true).unwrap();
    println!(
        "preview of 10000 names: {:?}, {} changed",
        start.elapsed(),
        p.changed
    );
}

#[test]
fn cleanup_pattern() {
    // Built by cleanupPattern in src/lib/rename.ts (checked there against this string).
    let p = r"\s*(?:\((?:Official Video|Lyrics|HD)\)|\[(?:Official Video|Lyrics|HD)\])";
    let mut r = rule(Target::Title, Mode::RemoveMatch, p, "");
    r.regex = true;
    r.trim = true;
    assert_eq!(on_title(&r, "Song (Official Video) [HD]"), "Song");
    assert_eq!(on_title(&r, "Song [official video]"), "Song");
    assert_eq!(on_title(&r, "Song (Live)"), "Song (Live)");
    assert_eq!(on_title(&r, "HD Song"), "HD Song");
}

// Review findings (iteration 3) ----------------------------------------------

#[test]
fn save_rename_save_undo_all_three() {
    let (dir, session, tracks) = setup(&[("sample.mp3", "a.mp3")]);
    let title = |s: &str| attag_lib::model::SaveItem {
        id: tracks[0].id,
        edits: vec![attag_lib::model::FieldEdit::Title(Some(s.into()))],
    };
    let no_log = WriteLog::disabled();
    save::save(
        &session,
        &[title("First")],
        false,
        &AtomicBool::new(false),
        &no_log,
        |_| {},
    );
    apply(
        &session,
        &rule(Target::FileName, Mode::ReplaceText, "a", "b"),
        &tracks,
    );
    save::save(
        &session,
        &[title("Second")],
        false,
        &AtomicBool::new(false),
        &no_log,
        |_| {},
    );
    for _ in 0..3 {
        let s = undo_newest(&session);
        assert_eq!((s.succeeded, s.failed), (1, 0));
    }
    assert_eq!(listing(&dir), ["a.mp3"]);
    assert_eq!(
        read_track(&dir.path().join("a.mp3")).unwrap().title,
        tracks[0].title
    );
}

#[test]
fn duplicate_fix_is_linear() {
    let dir = TempDir::new();
    let names: Vec<String> = (0..4000).map(|i| format!("{i}.mp3")).collect();
    let refs: Vec<&str> = names.iter().map(String::as_str).collect();
    let items = files(dir.path(), &refs);
    let mut r = rule(Target::FileName, Mode::ReplaceRegex, "^.*$", "same");
    r.dedupe = true;
    let start = Instant::now();
    let p = run(&r, &items, false);
    assert!(
        start.elapsed() < Duration::from_millis(1500),
        "{:?}",
        start.elapsed()
    );
    assert_eq!(p.conflicts, 0);
    assert_eq!(p.rows[3999].new, "same (4000).mp3");
}

#[test]
fn apply_refuses_when_the_duplicate_fix_would_pick_other_names() {
    let (dir, session, tracks) = setup(&[("sample.mp3", "a.mp3"), ("sample.flac", "b.mp3")]);
    let mut r = rule(Target::FileName, Mode::ReplaceRegex, "^.$", "x");
    r.dedupe = true;
    let ids: Vec<u64> = tracks.iter().map(|t| t.id).collect();
    let want = expected(&session, &r, &ids);
    assert_eq!(want.values().filter(|n| *n == "x (2).mp3").count(), 1);
    std::fs::write(dir.path().join("x (2).mp3"), b"new").unwrap();
    assert!(
        rename::apply(
            &session,
            &r,
            &ids,
            &Default::default(),
            &want,
            &WriteLog::disabled(),
            |_| {}
        )
        .is_err()
    );
    assert_eq!(listing(&dir), ["a.mp3", "b.mp3", "x (2).mp3"]);
}

#[test]
fn every_rename_step_is_logged() {
    let (dir, session, tracks) = setup(&[("sample.mp3", "a.mp3"), ("sample.flac", "b.mp3")]);
    let log_path = dir.path().join("logs/writes.log");
    let log = WriteLog::open(&log_path).unwrap();
    set_titles(&session, &tracks, &["b", "a"]);
    let ids: Vec<u64> = tracks.iter().map(|t| t.id).collect();
    apply_ids(
        &session,
        &rule(Target::FileName, Mode::Pattern, "{title}", ""),
        &ids,
        &log,
    )
    .unwrap();
    let text = std::fs::read_to_string(&log_path).unwrap();
    // A swap: each file to its temporary name, then to its target.
    assert_eq!(text.lines().count(), 4, "{text}");
    assert_eq!(
        text.lines()
            .filter(|l| l.contains(".attag-rename-"))
            .count(),
        4,
        "{text}"
    );
}

#[test]
fn a_failed_step_in_a_cycle_leaves_every_file_at_a_real_name() {
    let (dir, _session, _tracks) = setup(&[
        ("sample.mp3", "a.mp3"),
        ("sample.wav", "b.mp3"),
        ("sample.aiff", "c.mp3"),
    ]);
    let (a, b, c) = (
        size(&dir, "a.mp3"),
        size(&dir, "b.mp3"),
        size(&dir, "c.mp3"),
    );
    // The temporary name of the first move is taken, so a.mp3 cannot be staged.
    let blocker = format!(".attag-rename-{}-0", std::process::id());
    std::fs::write(dir.path().join(&blocker), b"x").unwrap();
    let p = |n: &str| dir.path().join(n);
    let out = rename::rename_all(
        &WriteLog::disabled(),
        &[
            (p("a.mp3"), p("b.mp3")),
            (p("b.mp3"), p("c.mp3")),
            (p("c.mp3"), p("a.mp3")),
        ],
    );
    assert!(
        out.iter().all(|m| m.error.is_some()),
        "a cycle with one stuck file cannot move"
    );
    let mut want = vec![
        blocker.clone(),
        "a.mp3".into(),
        "b.mp3".into(),
        "c.mp3".into(),
    ];
    want.sort();
    assert_eq!(listing(&dir), want);
    assert_eq!(
        (
            size(&dir, "a.mp3"),
            size(&dir, "b.mp3"),
            size(&dir, "c.mp3")
        ),
        (a, b, c)
    );
    assert_eq!(out[1].at, p("b.mp3"));
}

#[test]
fn decomposed_names_match_typed_text() {
    let dir = TempDir::new();
    let nfd = "Beyonce\u{301} - pokemon";
    let items = files(dir.path(), &[&format!("{nfd}.mp3"), "plain.mp3"]);
    // Typed text is composed (NFC); the name on disk is decomposed (NFD).
    let p = run(
        &rule(Target::FileName, Mode::ReplaceText, "Beyonc\u{e9}", "B"),
        &items,
        false,
    );
    assert_eq!(p.rows[0].new, "B - pokemon.mp3");
    // Rules see composed text: Title Case keeps the accent in its word.
    let mut r = rule(Target::FileName, Mode::ReplaceRegex, "", "");
    r.case = Case::Title;
    let items = files(dir.path(), &["poke\u{301}mon.mp3"]);
    assert_eq!(run(&r, &items, false).rows[0].new, "Pok\u{e9}mon.mp3");
    // A rule that changes nothing leaves a decomposed name as it is.
    let items = files(dir.path(), &[&format!("{nfd}.mp3")]);
    let p = run(
        &rule(Target::FileName, Mode::ReplaceText, "zzz", ""),
        &items,
        false,
    );
    assert_eq!(
        (p.changed, p.rows[0].new.as_str()),
        (0, format!("{nfd}.mp3").as_str())
    );
}

#[test]
fn greek_final_sigma_compares_like_the_volume() {
    assert_eq!(name_key("ΟΔΟΣ 1.mp3", true), name_key("οδοσ 1.mp3", true));
    assert_eq!(name_key("ΟΔΟΣ 1.mp3", true), name_key("οδος 1.mp3", true));
}

#[test]
fn a_non_utf8_name_does_not_block_the_batch() {
    use std::os::unix::ffi::OsStrExt;
    let dir = TempDir::new();
    let mut items = files(dir.path(), &["a.mp3"]);
    items.push(Item {
        id: 9,
        path: dir.path().join(std::ffi::OsStr::from_bytes(b"\xff.mp3")),
        track: base(),
    });
    let p = run(
        &rule(Target::FileName, Mode::ReplaceText, "a", "b"),
        &items,
        false,
    );
    assert_eq!((p.changed, p.conflicts), (1, 0));
    assert_eq!(kinds(&p.rows[1].warnings), ["Encoding"]);
}

#[test]
fn a_pattern_that_only_changes_unicode_form_changes_nothing() {
    let dir = TempDir::new();
    let mut items = files(dir.path(), &["Caf\u{e9}.mp3"]);
    items[0].track.title = Some("Cafe\u{301}".into());
    let p = run(
        &rule(Target::FileName, Mode::Pattern, "{title}", ""),
        &items,
        false,
    );
    assert_eq!((p.changed, p.rows[0].new.as_str()), (0, "Caf\u{e9}.mp3"));
}

#[test]
fn apply_refused_for_changed_names_says_so() {
    let (_dir, session, tracks) = setup(&[("sample.mp3", "a.mp3")]);
    let r = rule(Target::FileName, Mode::ReplaceText, "a", "b");
    let ids: Vec<u64> = tracks.iter().map(|t| t.id).collect();
    let wrong: HashMap<u64, String> = [(tracks[0].id, "c.mp3".to_string())].into();
    let e = rename::apply(
        &session,
        &r,
        &ids,
        &Default::default(),
        &wrong,
        &WriteLog::disabled(),
        |_| {},
    )
    .unwrap_err();
    assert!(
        matches!(e, attag_lib::error::AppError::PreviewOutdated),
        "{e:?}"
    );
}

#[test]
fn regex_rules_match_typed_accents_on_decomposed_names() {
    let dir = TempDir::new();
    let items = files(dir.path(), &["Cafe\u{301} Vide\u{301}o officielle.mp3"]);
    let p = run(
        &rule(Target::FileName, Mode::ReplaceRegex, "Caf\u{e9}", "X"),
        &items,
        false,
    );
    assert_eq!(p.rows[0].new, "X Vid\u{e9}o officielle.mp3");
    // The cleanup is a regex rule built from the phrases.
    let mut r = rule(
        Target::FileName,
        Mode::RemoveMatch,
        r"\s*Vid\x{e9}o officielle",
        "",
    );
    r.regex = true;
    assert_eq!(run(&r, &items, false).rows[0].new, "Caf\u{e9}.mp3");
    let p = run(
        &rule(Target::FileName, Mode::KeepMatch, "^.{4}", ""),
        &items,
        false,
    );
    assert_eq!(p.rows[0].new, "Caf\u{e9}.mp3");
}

#[test]
fn regex_rules_never_split_a_decomposed_accent() {
    let dir = TempDir::new();
    let items = files(dir.path(), &["Beyonce\u{301} - Cafe\u{301}.mp3"]);
    let cases = [
        (Mode::ReplaceRegex, "Beyonc[e\u{e9}]", "Beyonc\u{e9}"),
        (Mode::ReplaceRegex, "Cafe", "Caf\u{e9}"),
        (Mode::ReplaceRegex, "(C)afe", "$1-"),
        (Mode::KeepMatch, "Cafe", ""),
    ];
    for (mode, find, replace) in cases {
        let p = run(&rule(Target::FileName, mode, find, replace), &items, false);
        assert_eq!(p.changed, 0, "{find} -> {}", p.rows[0].new);
    }
    // One rule treats every accented letter alike, wherever it is in the name.
    let p = run(
        &rule(Target::FileName, Mode::ReplaceRegex, "e", "X"),
        &items,
        false,
    );
    assert_eq!(p.rows[0].new, "BXyonc\u{e9} - Caf\u{e9}.mp3");
}

#[test]
fn changed_names_are_written_composed() {
    let dir = TempDir::new();
    let mut items = files(dir.path(), &["a.mp3", "b.mp3"]);
    items[0].track.title = Some("Caf\u{e9}".into());
    items[1].track.title = Some("Cafe\u{301}".into());
    // Byte-exact volume: the two titles must still give one name, so they collide.
    let p = run(
        &rule(Target::FileName, Mode::Pattern, "{title}", ""),
        &items,
        false,
    );
    assert_eq!(p.rows[1].new, "Caf\u{e9}.mp3");
    assert_eq!(kinds(&p.rows[1].conflicts), ["Duplicate"]);
}

#[test]
fn preview_and_apply_read_unsaved_edits() {
    use attag_lib::model::FieldEdit;
    let (dir, session, tracks) = setup(&[("sample.mp3", "a.mp3")]);
    let id = tracks[0].id;
    let edits: rename::Edits =
        HashMap::from([(id, vec![FieldEdit::Title(Some("Edited Song".into()))])]);
    // A tag rule starts from the unsaved title, not the one on disk.
    let r = rule(Target::Title, Mode::ReplaceText, "Edited", "New");
    let p = rename::preview(&session, &r, &[id], &edits, &|| true).unwrap();
    assert_eq!(
        (p.rows[0].old.as_str(), p.rows[0].new.as_str()),
        ("Edited Song", "New Song")
    );
    // A pattern names the file from the unsaved title, and Apply agrees with that preview.
    let mut r = rule(Target::FileName, Mode::Pattern, "{title}", "");
    r.find = "{title}".into();
    let p = rename::preview(&session, &r, &[id], &edits, &|| true).unwrap();
    assert_eq!(p.rows[0].new, "Edited Song.mp3");
    let want = HashMap::from([(id, p.rows[0].new.clone())]);
    rename::apply(
        &session,
        &r,
        &[id],
        &edits,
        &want,
        &WriteLog::disabled(),
        |_| {},
    )
    .unwrap();
    assert_eq!(listing(&dir), vec!["Edited Song.mp3".to_string()]);
}

#[test]
fn preview_sends_only_rows_that_change_or_have_an_issue() {
    let (_dir, session, tracks) = setup(&[("sample.mp3", "a.mp3"), ("sample.mp3", "b.mp3")]);
    let ids: Vec<_> = tracks.iter().map(|t| t.id).collect();
    let r = rule(Target::FileName, Mode::ReplaceText, "a", "c");
    let p = rename::preview(&session, &r, &ids, &Default::default(), &|| true).unwrap();
    assert_eq!((p.changed, p.unchanged), (1, 1));
    assert_eq!(p.rows.len(), 1);
    assert_eq!(p.rows[0].new, "c.mp3");
    // Two files wanting one name: both rows stay, unchanged or not, because of the conflict.
    let r = rule(Target::FileName, Mode::ReplaceText, "b", "a");
    let p = rename::preview(&session, &r, &ids, &Default::default(), &|| true).unwrap();
    assert!(
        p.rows
            .iter()
            .all(|row| row.new != row.old || !row.conflicts.is_empty() || !row.warnings.is_empty())
    );
    assert!(p.conflicts > 0 && !p.rows.is_empty());
}

#[test]
fn a_chain_rename_keeps_every_file_known_so_reopening_adds_no_rows() {
    // x -> xx and xx -> xxx: the second file moves onto the first one's old name's successor,
    // and the first one lands where the second one was.
    let (dir, session, tracks) = setup(&[("sample.mp3", "x.mp3"), ("sample.mp3", "xx.mp3")]);
    let mut r = rule(Target::FileName, Mode::ReplaceRegex, "^x", "xx");
    r.regex = true;
    apply(&session, &r, &tracks);
    assert_eq!(listing(&dir), vec!["xx.mp3", "xxx.mp3"]);
    // Reopening the folder: both files are already in the list.
    let summary = attag_lib::import::run(
        &session,
        &[dir.path().to_path_buf()],
        &AtomicBool::new(false),
        |_| {},
    );
    assert_eq!(summary.imported, 0, "no duplicate rows");
}

#[test]
fn a_failed_rename_undo_of_a_row_no_longer_listed_names_its_file() {
    let (dir, session, tracks) = setup(&[("sample.mp3", "a.mp3")]);
    apply(
        &session,
        &rule(Target::FileName, Mode::ReplaceRegex, "^(.)$", "${1}2"),
        &tracks,
    );
    let p = dir.path().join("a2.mp3");
    let mut bytes = std::fs::read(&p).unwrap();
    bytes.push(0);
    std::fs::write(&p, bytes).unwrap();
    // The list is cleared: the file has no row, so the frontend cannot look its path up.
    lock(&session).clear();
    let op = lock(&session).history()[0].id;
    let mut events = Vec::new();
    save::undo(&session, op, false, &WriteLog::disabled(), |e| {
        events.push(e)
    })
    .unwrap();
    let failed: Vec<_> = events
        .into_iter()
        .flat_map(|e| match e {
            attag_lib::model::TaskEvent::Batch { results, .. } => results,
            _ => vec![],
        })
        .filter(|r| r.error.is_some())
        .collect();
    assert_eq!(failed[0].id, 0);
    let message = &failed[0].error.as_ref().unwrap().message;
    assert!(message.contains(p.to_str().unwrap()), "{message}");
}
