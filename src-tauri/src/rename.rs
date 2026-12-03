//! Power Rename (iteration 3): text and regex rules over file names or one
//! tag field. `compute` is the only place a rule is evaluated: the preview
//! calls it, and Apply calls it again from the rule and the row ids, never
//! from values sent back by the frontend.

use crate::error::AppError;
use crate::log::WriteLog;
use crate::model::{FieldEdit, FileError, FileResult, TaskEvent, TaskSummary, Track, TrackId};
use crate::session::{Change, JournalEntry, Operation, Session, lock};
use fancy_regex::{NoExpand, Regex, RegexBuilder};
use icu_normalizer::{ComposingNormalizerBorrowed, DecomposingNormalizerBorrowed};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Backtracking steps per value before a pattern is refused (SPEC 5.9).
const BACKTRACK_LIMIT: usize = 100_000;
const MAX_NAME_BYTES: usize = 255;
/// Highest " (n)" suffix the duplicate fix tries.
const MAX_SUFFIX: usize = 9999;

#[derive(Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Target {
    FileName,
    Title,
    Artists,
    Album,
    AlbumArtist,
    Date,
    Genres,
    TrackNo,
    DiscNo,
}

#[derive(Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    ReplaceText,
    ReplaceRegex,
    KeepMatch,
    RemoveMatch,
    Pattern,
}

#[derive(Deserialize, Clone, Copy, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum Case {
    #[default]
    None,
    Lower,
    Upper,
    Title,
    Sentence,
}

#[derive(Deserialize, Clone, Debug)]
pub struct Rule {
    pub target: Target,
    pub mode: Mode,
    /// The text, regex or (pattern mode) name pattern.
    #[serde(default)]
    pub find: String,
    /// Replacement text, or a template with `$1` and `${name}` in regex mode.
    #[serde(default)]
    pub replace: String,
    /// Remove match: `find` is a regex rather than literal text.
    #[serde(default)]
    pub regex: bool,
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub trim: bool,
    #[serde(default)]
    pub collapse_spaces: bool,
    #[serde(default)]
    pub case: Case,
    /// Append " (2)", " (3)", ... to names that would collide.
    #[serde(default)]
    pub dedupe: bool,
    /// Warn about names that exFAT, FAT and Windows shares reject.
    #[serde(default)]
    pub portable_warnings: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Issue {
    pub kind: &'static str,
    pub message: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct Row {
    pub id: TrackId,
    pub old: String,
    pub new: String,
    pub conflicts: Vec<Issue>,
    pub warnings: Vec<Issue>,
}

/// A rule that cannot run, shown under the form field it is about.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct RuleError {
    pub field: &'static str,
    pub message: String,
}

#[derive(Serialize, Clone, Debug, Default)]
pub struct Preview {
    pub rows: Vec<Row>,
    pub changed: usize,
    pub unchanged: usize,
    /// Rows with at least one conflict.
    pub conflicts: usize,
    pub error: Option<RuleError>,
}

/// One row in scope: where the file is, and its tags as last read.
pub struct Item {
    pub id: TrackId,
    pub path: PathBuf,
    pub track: Track,
}

// Rule evaluation -----------------------------------------------------------

#[derive(Clone, Copy, Debug)]
enum Token {
    Track,
    Disc,
    Title,
    Artist,
    AlbumArtist,
    Album,
    Year,
    Genre,
}

impl Token {
    fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "track" => Token::Track,
            "disc" => Token::Disc,
            "title" => Token::Title,
            "artist" => Token::Artist,
            "albumartist" => Token::AlbumArtist,
            "album" => Token::Album,
            "year" => Token::Year,
            "genre" => Token::Genre,
            _ => return None,
        })
    }

    fn name(self) -> &'static str {
        match self {
            Token::Track => "track",
            Token::Disc => "disc",
            Token::Title => "title",
            Token::Artist => "artist",
            Token::AlbumArtist => "albumartist",
            Token::Album => "album",
            Token::Year => "year",
            Token::Genre => "genre",
        }
    }

    /// The tag's text, or `None` if the file has no such tag.
    fn value(self, t: &Track) -> Option<String> {
        let text = |v: &Option<String>| v.clone().filter(|s| !s.trim().is_empty());
        let list = |v: &[String]| (!v.is_empty()).then(|| v.join(", "));
        match self {
            Token::Track => t.track_no.map(|n| n.to_string()),
            Token::Disc => t.disc_no.map(|n| n.to_string()),
            Token::Title => text(&t.title),
            Token::Artist => list(&t.artists),
            Token::AlbumArtist => text(&t.album_artist),
            Token::Album => text(&t.album),
            Token::Year => t
                .date
                .as_deref()
                .and_then(|d| d.get(..4))
                .filter(|y| y.bytes().all(|b| b.is_ascii_digit()))
                .map(str::to_owned),
            Token::Genre => list(&t.genres),
        }
    }
}

enum Piece {
    Text(String),
    /// A token and its zero-padded width (0 for none).
    Token(Token, usize),
}

const TOKENS_HELP: &str =
    "Use {track}, {disc}, {title}, {artist}, {albumartist}, {album}, {year} or {genre}.";

fn parse_pattern(p: &str) -> Result<Vec<Piece>, RuleError> {
    let err = |message: String| RuleError {
        field: "find",
        message,
    };
    if p.contains(['/', '\0']) {
        return Err(err(
            "Path separators are not allowed: renames stay in the same folder.".into(),
        ));
    }
    let mut pieces = Vec::new();
    let mut rest = p;
    while let Some(i) = rest.find('{') {
        if i > 0 {
            pieces.push(Piece::Text(rest[..i].to_owned()));
        }
        let after = &rest[i + 1..];
        let Some(j) = after.find('}') else {
            return Err(err("A { is not closed.".into()));
        };
        let spec = &after[..j];
        let (name, pad) = match spec.split_once(':') {
            None => (spec, 0),
            Some((name, width)) => {
                let pad = width
                    .strip_prefix('0')
                    .and_then(|w| w.parse::<usize>().ok())
                    .filter(|w| (1..=9).contains(w))
                    .ok_or_else(|| {
                        err(format!(
                            "Write the padding as {{{name}:02}}: a 0, then a width from 1 to 9."
                        ))
                    })?;
                (name, pad)
            }
        };
        let token = Token::parse(name)
            .ok_or_else(|| err(format!("Unknown token {{{name}}}. {TOKENS_HELP}")))?;
        if pad > 0 && !matches!(token, Token::Track | Token::Disc) {
            return Err(err("Padding works with {track} and {disc} only.".into()));
        }
        pieces.push(Piece::Token(token, pad));
        rest = &after[j + 1..];
    }
    if !rest.is_empty() {
        pieces.push(Piece::Text(rest.to_owned()));
    }
    Ok(pieces)
}

/// Tag values in a file name: `/`, NUL and `:` become `_`.
fn sanitize(s: &str) -> String {
    s.replace(['/', '\0', ':'], "_")
}

struct Compiled {
    rule: Rule,
    /// The find pattern in composed form. `None` when the find field is
    /// empty: the rule then changes nothing.
    re: Option<Regex>,
    pattern: Vec<Piece>,
}

/// Composed Unicode (NFC), the form typed text has. Names stored decomposed
/// (NFD, common on older macOS volumes) are matched and edited in this form.
fn nfc(s: &str) -> String {
    ComposingNormalizerBorrowed::new_nfc()
        .normalize(s)
        .into_owned()
}

fn compile(rule: &Rule) -> Result<Compiled, RuleError> {
    let literal =
        matches!(rule.mode, Mode::ReplaceText) || (rule.mode == Mode::RemoveMatch && !rule.regex);
    let mut c = Compiled {
        rule: Rule {
            replace: nfc(&rule.replace),
            ..rule.clone()
        },
        re: None,
        pattern: Vec::new(),
    };
    if rule.mode == Mode::Pattern {
        if rule.target != Target::FileName {
            return Err(RuleError {
                field: "mode",
                message: "Pattern from tags works on file names only.".into(),
            });
        }
        c.pattern = parse_pattern(&rule.find)?;
        return Ok(c);
    }
    if rule.find.is_empty() {
        return Ok(c);
    }
    let build = |source: &str| {
        let source = if literal {
            fancy_regex::escape(source)
        } else {
            source.into()
        };
        RegexBuilder::new(&source)
            .case_insensitive(!rule.case_sensitive)
            .backtrack_limit(BACKTRACK_LIMIT)
            .build()
            .map_err(|e| RuleError {
                field: "find",
                message: e.to_string(),
            })
    };
    c.re = Some(build(&nfc(&rule.find))?);
    Ok(c)
}

fn runtime(e: fancy_regex::Error) -> RuleError {
    RuleError {
        field: "find",
        message: format!("The pattern cannot run on every value: {e}"),
    }
}

impl Compiled {
    /// The rule and post-processing applied to `old`, with any missing-tag
    /// conflicts. Rules run on the composed (NFC) value, so typed text with
    /// accents matches names stored decomposed and a precomposed letter is
    /// one character (marks with no precomposed form stay separate). A
    /// changed result is composed; one that differs from `old` only in
    /// Unicode form is no change and keeps `old`'s bytes.
    fn transform(&self, old: &str, track: &Track) -> Result<(String, Vec<Issue>), RuleError> {
        let composed = nfc(old);
        let mut missing = Vec::new();
        let ruled = if self.rule.mode == Mode::Pattern {
            self.fill(track, &mut missing)
        } else {
            self.step(self.re.as_ref(), &composed)?
        };
        let new = nfc(&post_process(&self.rule, ruled));
        Ok((
            if nfc(&new) == composed {
                old.to_owned()
            } else {
                new
            },
            missing,
        ))
    }

    /// The rule alone (no post-processing) on `text` with `re`.
    fn step(&self, re: Option<&Regex>, text: &str) -> Result<String, RuleError> {
        let Some(re) = re else {
            return Ok(text.to_owned());
        };
        Ok(match self.rule.mode {
            Mode::ReplaceText => re
                .try_replacen(text, 0, NoExpand(&self.rule.replace))
                .map_err(runtime)?
                .into_owned(),
            Mode::ReplaceRegex => re
                .try_replacen(text, 0, self.rule.replace.as_str())
                .map_err(runtime)?
                .into_owned(),
            Mode::RemoveMatch => re
                .try_replacen(text, 0, NoExpand(""))
                .map_err(runtime)?
                .into_owned(),
            Mode::KeepMatch => match re.find(text).map_err(runtime)? {
                Some(m) => m.as_str().to_owned(),
                None => text.to_owned(),
            },
            Mode::Pattern => text.to_owned(),
        })
    }

    fn fill(&self, t: &Track, missing: &mut Vec<Issue>) -> String {
        let mut out = String::new();
        for piece in &self.pattern {
            match piece {
                Piece::Text(s) => out.push_str(s),
                Piece::Token(token, pad) => match token.value(t) {
                    Some(v) => out.push_str(&sanitize(&format!("{v:0>pad$}"))),
                    None => missing.push(Issue {
                        kind: "MissingTag",
                        message: format!("This file has no {} tag.", token.name()),
                    }),
                },
            }
        }
        out
    }
}

/// Combining diacritical marks (the blocks that hold accents in decomposed text).
fn is_combining(c: char) -> bool {
    matches!(c, '\u{300}'..='\u{36F}' | '\u{1AB0}'..='\u{1AFF}' | '\u{1DC0}'..='\u{1DFF}' | '\u{20D0}'..='\u{20FF}' | '\u{FE20}'..='\u{FE2F}')
}

pub fn post_process(rule: &Rule, s: String) -> String {
    let s = if rule.collapse_spaces {
        let mut out = String::with_capacity(s.len());
        let mut space = false;
        for c in s.chars() {
            if c.is_whitespace() {
                if !space {
                    out.push(' ');
                }
                space = true;
            } else {
                out.push(c);
                space = false;
            }
        }
        out
    } else {
        s
    };
    let s = if rule.trim { s.trim().to_owned() } else { s };
    match rule.case {
        Case::None => s,
        Case::Lower => s.to_lowercase(),
        Case::Upper => s.to_uppercase(),
        Case::Title => {
            let mut out = String::with_capacity(s.len());
            let mut prev: Option<char> = None;
            for c in s.chars() {
                // A combining accent belongs to the letter before it.
                if is_combining(c) {
                    out.push(c);
                    continue;
                }
                // A word starts after anything but a letter, digit or apostrophe ("Don't").
                let starts = prev.is_none_or(|p| !(p.is_alphanumeric() || p == '\'' || p == '’'));
                if starts {
                    out.extend(c.to_uppercase());
                } else {
                    out.extend(c.to_lowercase());
                }
                prev = Some(c);
            }
            out
        }
        Case::Sentence => {
            let lower = s.to_lowercase();
            match lower.char_indices().find(|(_, c)| c.is_alphabetic()) {
                Some((i, c)) => {
                    let mut out = lower[..i].to_owned();
                    out.extend(c.to_uppercase());
                    out.push_str(&lower[i + c.len_utf8()..]);
                    out
                }
                None => lower,
            }
        }
    }
}

/// The text of the rule's target in a row: the whole file name, or the tag
/// as the table and the cell editor show it (lists joined with "; ").
fn target_text(target: Target, item: &Item) -> String {
    let t = &item.track;
    let opt = |v: &Option<String>| v.clone().unwrap_or_default();
    let num = |v: Option<u32>| v.map(|n| n.to_string()).unwrap_or_default();
    match target {
        Target::FileName => item
            .path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default(),
        Target::Title => opt(&t.title),
        Target::Artists => t.artists.join("; "),
        Target::Album => opt(&t.album),
        Target::AlbumArtist => opt(&t.album_artist),
        Target::Date => opt(&t.date),
        Target::Genres => t.genres.join("; "),
        Target::TrackNo => num(t.track_no),
        Target::DiscNo => num(t.disc_no),
    }
}

// Name comparison (SPEC 5.13) -------------------------------------------------

/// How a volume compares names: `insensitive` volumes (default macOS) treat
/// names differing only by case or Unicode normalization as the same file.
pub fn name_key(name: &str, insensitive: bool) -> String {
    if !insensitive {
        return name.to_owned();
    }
    let nfd = DecomposingNormalizerBorrowed::new_nfd();
    // Lowercasing is context-dependent for a final sigma; the volume folds both to σ.
    let lower = nfd.normalize(name).to_lowercase().replace('ς', "σ");
    nfd.normalize(&lower).into_owned()
}

/// Whether the volume holding `dir` compares names case-insensitively.
pub fn volume_insensitive(dir: &Path) -> bool {
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::ffi::OsStrExt;
        let Ok(c) = std::ffi::CString::new(dir.as_os_str().as_bytes()) else {
            return true;
        };
        // SAFETY: `c` is a valid NUL-terminated path for the duration of the call.
        let r = unsafe { libc::pathconf(c.as_ptr(), libc::_PC_CASE_SENSITIVE) };
        // 1 is case-sensitive; 0, or -1 (unknown), is the macOS default.
        r != 1
    }
    #[cfg(not(target_os = "macos"))]
    {
        // Linux filesystems are case-sensitive and byte-exact (SPEC 5.13).
        let _ = dir;
        false
    }
}

// Preview -------------------------------------------------------------------

enum Stop {
    Superseded,
    Rule(RuleError),
}

struct Work {
    row: Row,
    folder: PathBuf,
    /// The new name without its extension, and the extension with its dot.
    stem: String,
    ext: String,
    /// A file name that is not UTF-8 is left alone.
    unreadable: bool,
}

/// Evaluates `rule` on `items`. `insensitive` tells how each folder's volume
/// compares names; `live` returns false once a newer preview supersedes this
/// one (then `None` is returned).
pub fn compute(
    rule: &Rule,
    items: &[Item],
    insensitive: &(dyn Fn(&Path) -> bool + Sync),
    live: &(dyn Fn() -> bool + Sync),
) -> Option<Preview> {
    let compiled = match compile(rule) {
        Ok(c) => c,
        Err(e) => {
            return Some(Preview {
                error: Some(e),
                ..Preview::default()
            });
        }
    };
    let files = rule.target == Target::FileName;
    let work: Result<Vec<Work>, Stop> = items
        .par_iter()
        .map(|item| {
            if !live() {
                return Err(Stop::Superseded);
            }
            let old = target_text(rule.target, item);
            let folder = item
                .path
                .parent()
                .map(Path::to_path_buf)
                .unwrap_or_default();
            let unreadable = files && item.path.file_name().and_then(|n| n.to_str()).is_none();
            let (stem, ext) = if files {
                match (item.path.file_stem(), item.path.extension()) {
                    (Some(s), Some(e)) => (
                        s.to_string_lossy().into_owned(),
                        format!(".{}", e.to_string_lossy()),
                    ),
                    _ => (old.clone(), String::new()),
                }
            } else {
                (old.clone(), String::new())
            };
            let (stem, conflicts) = if unreadable {
                (stem, Vec::new())
            } else {
                compiled.transform(&stem, &item.track).map_err(Stop::Rule)?
            };
            let mut row = Row {
                id: item.id,
                new: format!("{stem}{ext}"),
                old,
                conflicts,
                warnings: Vec::new(),
            };
            if unreadable {
                // Left as it is; the rest of the batch can still be renamed.
                row.new = row.old.clone();
                row.warnings.push(Issue {
                    kind: "Encoding",
                    message: "This file name is not valid UTF-8; it is left as it is.".into(),
                });
            }
            Ok(Work {
                row,
                folder,
                stem,
                ext,
                unreadable,
            })
        })
        .collect();
    let mut work = match work {
        Ok(w) => w,
        Err(Stop::Superseded) => return None,
        Err(Stop::Rule(e)) => {
            return Some(Preview {
                error: Some(e),
                ..Preview::default()
            });
        }
    };
    if files && (!check_names(rule, items, &mut work, insensitive, live) || !live()) {
        return None;
    }
    let mut p = Preview::default();
    for w in work {
        if w.row.new == w.row.old {
            p.unchanged += 1;
        } else {
            p.changed += 1;
        }
        if !w.row.conflicts.is_empty() {
            p.conflicts += 1;
        }
        p.rows.push(w.row);
    }
    Some(p)
}

/// Duplicate fix, then every conflict and warning of new file names. False
/// if a newer preview superseded this one.
fn check_names(
    rule: &Rule,
    items: &[Item],
    work: &mut [Work],
    insensitive_of: &(dyn Fn(&Path) -> bool + Sync),
    live: &(dyn Fn() -> bool + Sync),
) -> bool {
    let mut volumes: HashMap<PathBuf, bool> = HashMap::new();
    for w in work.iter() {
        if !volumes.contains_key(&w.folder) {
            volumes.insert(w.folder.clone(), insensitive_of(&w.folder));
        }
    }
    let key = |folder: &Path, name: &str| {
        let insensitive = volumes.get(folder).copied().unwrap_or(false);
        (folder.to_path_buf(), name_key(name, insensitive))
    };
    // Names the batch's own files hold now: a target among them is a chain or a swap.
    let sources: HashSet<(PathBuf, String)> = work
        .iter()
        .zip(items)
        .map(|(w, i)| {
            let name = i
                .path
                .file_name()
                .map(|n| n.to_string_lossy())
                .unwrap_or_default();
            key(&w.folder, &name)
        })
        .collect();
    let exists_outside = |folder: &Path, name: &str| {
        !sources.contains(&key(folder, name))
            && std::fs::symlink_metadata(folder.join(name)).is_ok()
    };

    if rule.dedupe {
        let mut taken: HashSet<(PathBuf, String)> = work
            .iter()
            .filter(|w| w.row.new == w.row.old)
            .map(|w| key(&w.folder, &w.row.new))
            .collect();
        // The next suffix to try per wanted name, so many files wanting one
        // name cost one lookup each instead of one per earlier file.
        let mut next: HashMap<(PathBuf, String), usize> = HashMap::new();
        for (i, w) in work
            .iter_mut()
            .filter(|w| w.row.new != w.row.old)
            .enumerate()
        {
            if i % 256 == 0 && !live() {
                return false;
            }
            let wanted = key(&w.folder, &w.row.new);
            let mut n = next.get(&wanted).copied().unwrap_or(1);
            let suffixed = |n: usize| format!("{} ({n}){}", w.stem, w.ext);
            let mut name = if n == 1 {
                w.row.new.clone()
            } else {
                suffixed(n)
            };
            while n < MAX_SUFFIX
                && (taken.contains(&key(&w.folder, &name)) || exists_outside(&w.folder, &name))
            {
                n += 1;
                name = suffixed(n);
            }
            next.insert(wanted, n + 1);
            taken.insert(key(&w.folder, &name));
            w.row.new = name;
        }
    }

    let mut groups: HashMap<(PathBuf, String), usize> = HashMap::new();
    for w in work.iter() {
        *groups.entry(key(&w.folder, &w.row.new)).or_default() += 1;
    }
    let os_mac = cfg!(target_os = "macos");
    work.par_iter_mut()
        .filter(|w| w.row.new != w.row.old && !w.unreadable)
        .for_each(|w| {
            let name = w.row.new.as_str();
            let mut conflict = |kind: &'static str, message: &str| {
                w.row.conflicts.push(Issue {
                    kind,
                    message: message.into(),
                })
            };
            let empty = w.stem.is_empty() || name == "." || name == "..";
            let separator = name.contains(['/', '\0']);
            let too_long = name.len() > MAX_NAME_BYTES;
            if empty {
                conflict("Empty", "The new name is empty.");
            }
            if separator {
                conflict("Separator", "The name contains / or a NUL character.");
            }
            if too_long {
                conflict("TooLong", "The name is longer than 255 bytes.");
            }
            // "." or "a/b" would name the folder or another path: not looked up on disk.
            let invalid = empty || separator || too_long;
            if groups.get(&key(&w.folder, name)).copied().unwrap_or(0) > 1 {
                conflict(
                    "Duplicate",
                    "Another file in this folder gets the same name.",
                );
            } else if !invalid && exists_outside(&w.folder, name) {
                conflict(
                    "Exists",
                    "A file with this name already exists in the folder.",
                );
            }
            let mut warn = |kind: &'static str, message: &str| {
                w.row.warnings.push(Issue {
                    kind,
                    message: message.into(),
                })
            };
            if name.starts_with('.') {
                warn(
                    "Hidden",
                    "The name starts with a dot, which hides the file.",
                );
            }
            if os_mac && name.contains(':') {
                warn("Colon", "Finder shows : in a name as /.");
            }
            if rule.portable_warnings
                && (name.contains(['\\', ':', '*', '?', '"', '<', '>', '|'])
                    || name.ends_with(['.', ' ']))
            {
                warn(
                    "Portable",
                    "USB drives (exFAT, FAT) and Windows shares reject this name.",
                );
            }
        });
    true
}

/// Unsaved edits per row, sent with a preview or an apply so the rule reads
/// the values the table shows.
pub type Edits = HashMap<TrackId, Vec<FieldEdit>>;

fn items_of(session: &Mutex<Session>, ids: &[TrackId], edits: &Edits) -> Vec<Item> {
    let s = lock(session);
    ids.iter()
        .filter_map(|&id| {
            s.get(id).map(|r| {
                let mut track = r.track.clone();
                for e in edits.get(&id).into_iter().flatten() {
                    track.apply_edit(e);
                }
                Item {
                    id,
                    path: r.path.clone(),
                    track,
                }
            })
        })
        .collect()
}

/// The preview of `rule` on the rows `ids` with their unsaved `edits`, or `None` if superseded.
pub fn preview(
    session: &Mutex<Session>,
    rule: &Rule,
    ids: &[TrackId],
    edits: &Edits,
    live: &(dyn Fn() -> bool + Sync),
) -> Option<Preview> {
    let mut p = compute(
        rule,
        &items_of(session, ids, edits),
        &volume_insensitive,
        live,
    )?;
    // The frontend shows only changes and issues; the rest would be about 1 MB of JSON per 20,000 rows.
    p.rows
        .retain(|r| r.new != r.old || !r.conflicts.is_empty() || !r.warnings.is_empty());
    Some(p)
}

// Renaming on disk ----------------------------------------------------------

/// Renames `from` to `to`, failing with `AlreadyExists` instead of replacing
/// a file at `to`, atomically where the filesystem supports it.
pub fn rename_no_replace(from: &Path, to: &Path) -> io::Result<()> {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        let c = |p: &Path| {
            CString::new(p.as_os_str().as_bytes())
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "NUL in path"))
        };
        let (f, t) = (c(from)?, c(to)?);
        // SAFETY: both are valid NUL-terminated paths for the duration of the call.
        #[cfg(target_os = "macos")]
        let r = unsafe { libc::renamex_np(f.as_ptr(), t.as_ptr(), libc::RENAME_EXCL) };
        #[cfg(target_os = "linux")]
        let r = unsafe {
            libc::renameat2(
                libc::AT_FDCWD,
                f.as_ptr(),
                libc::AT_FDCWD,
                t.as_ptr(),
                libc::RENAME_NOREPLACE,
            )
        };
        if r == 0 {
            return Ok(());
        }
        let e = io::Error::last_os_error();
        // Filesystems without an exclusive rename fall through to check-then-rename.
        if !matches!(
            e.raw_os_error(),
            Some(libc::EINVAL | libc::ENOTSUP | libc::ENOSYS)
        ) {
            return Err(e);
        }
    }
    if std::fs::symlink_metadata(to).is_ok() {
        return Err(io::ErrorKind::AlreadyExists.into());
    }
    std::fs::rename(from, to)
}

/// Where a file ended up after `rename_all`, and why it is not at its target.
pub struct Moved {
    pub at: PathBuf,
    pub error: Option<String>,
}

fn describe(e: &io::Error) -> String {
    if e.kind() == io::ErrorKind::AlreadyExists {
        "A file with the new name appeared since the preview. Nothing was overwritten.".into()
    } else {
        e.to_string()
    }
}

/// Renames each `(from, to)` in its folder and never overwrites a file. A
/// target that is another move's source (a swap or chain) or the file itself
/// under another case goes through a temporary name. Every rename on disk is
/// logged as it happens, temporary steps included, so the log shows where
/// each file is even if the app stops midway.
pub fn rename_all(log: &WriteLog, moves: &[(PathBuf, PathBuf)]) -> Vec<Moved> {
    let step = |from: &Path, to: &Path| {
        let r = rename_no_replace(from, to);
        log.record_rename(from, to, r.as_ref().err().map(describe).as_deref());
        r
    };
    let sources: Vec<(PathBuf, String)> = moves.iter().map(|(from, _)| source_key(from)).collect();
    let source_set: HashSet<&(PathBuf, String)> = sources.iter().collect();
    let mut out: Vec<Option<Moved>> = moves.iter().map(|_| None).collect();
    let mut staged: Vec<(usize, PathBuf)> = Vec::new();
    // Moves whose file is still at its source because they failed.
    let mut stuck: HashSet<usize> = HashSet::new();
    for (i, (from, to)) in moves.iter().enumerate() {
        if source_set.contains(&source_key(to)) {
            let tmp = from.with_file_name(format!(".attag-rename-{}-{i}", std::process::id()));
            match step(from, &tmp) {
                Ok(()) => staged.push((i, tmp)),
                Err(e) => {
                    stuck.insert(i);
                    out[i] = Some(Moved {
                        at: from.clone(),
                        error: Some(e.to_string()),
                    });
                }
            }
        } else {
            out[i] = Some(match step(from, to) {
                Ok(()) => Moved {
                    at: to.clone(),
                    error: None,
                },
                Err(e) => {
                    stuck.insert(i);
                    Moved {
                        at: from.clone(),
                        error: Some(describe(&e)),
                    }
                }
            });
        }
    }
    // A staged move whose target is still held by a stuck file cannot finish;
    // it goes back, and then holds its own source. Repeat until settled, so a
    // cycle with one stuck file puts every file of the cycle back.
    let mut back: HashSet<usize> = HashSet::new();
    loop {
        let held: HashSet<&(PathBuf, String)> =
            stuck.iter().chain(&back).map(|&j| &sources[j]).collect();
        let before = back.len();
        for (i, _) in &staged {
            if !back.contains(i) && held.contains(&source_key(&moves[*i].1)) {
                back.insert(*i);
            }
        }
        if back.len() == before {
            break;
        }
    }
    let restore = |i: usize, tmp: &Path, why: String| {
        let from = &moves[i].0;
        match step(tmp, from) {
            Ok(()) => Moved {
                at: from.clone(),
                error: Some(why),
            },
            Err(e) => Moved {
                at: tmp.to_path_buf(),
                error: Some(format!(
                    "{why}; it could not be moved back either ({e}) and is now named {}",
                    tmp.display()
                )),
            },
        }
    };
    for (i, tmp) in staged.iter().filter(|(i, _)| back.contains(i)) {
        out[*i] = Some(restore(
            *i,
            tmp,
            "Another file of the swap or chain could not be renamed.".into(),
        ));
    }
    for (i, tmp) in staged.iter().filter(|(i, _)| !back.contains(i)) {
        out[*i] = Some(match step(tmp, &moves[*i].1) {
            Ok(()) => Moved {
                at: moves[*i].1.clone(),
                error: None,
            },
            Err(e) => restore(*i, tmp, describe(&e)),
        });
    }
    out.into_iter()
        .map(|m| {
            m.unwrap_or(Moved {
                at: PathBuf::new(),
                error: Some("Not renamed.".into()),
            })
        })
        .collect()
}

fn source_key(p: &Path) -> (PathBuf, String) {
    let folder = p.parent().map(Path::to_path_buf).unwrap_or_default();
    let name = p
        .file_name()
        .map(|n| n.to_string_lossy())
        .unwrap_or_default();
    let insensitive = volume_insensitive(&folder);
    (folder, name_key(&name, insensitive))
}

/// Size and modified time of a file, or zeros if it cannot be read.
fn stat(p: &Path) -> (u64, u64) {
    std::fs::symlink_metadata(p).map_or((0, 0), |m| (m.len(), crate::read::modified_ms(&m)))
}

/// Runs moves, updates the session rows and streams one result per file.
/// Returns the summary and the journal entries of the files that moved.
fn execute(
    session: &Mutex<Session>,
    moves: Vec<(TrackId, PathBuf, PathBuf)>,
    failed: Vec<FileResult>,
    log: &WriteLog,
    emit: &mut impl FnMut(TaskEvent),
) -> (TaskSummary, Vec<JournalEntry>) {
    let total = moves.len() + failed.len();
    emit(TaskEvent::Started { total });
    let pairs: Vec<(PathBuf, PathBuf)> = moves
        .iter()
        .map(|(_, f, t)| (f.clone(), t.clone()))
        .collect();
    let moved = rename_all(log, &pairs);
    // Stats outside the session lock; the lock is held only to update rows.
    let after: Vec<Option<(u64, u64)>> = moves
        .iter()
        .zip(&moved)
        .map(|((_, _, to), m)| (m.at == *to).then(|| stat(to)))
        .collect();
    let mut summary = TaskSummary {
        failed: failed.len(),
        ..TaskSummary::default()
    };
    let mut results = failed;
    let mut entries = Vec::new();
    {
        let mut s = lock(session);
        for (((id, from, to), m), after) in moves.into_iter().zip(moved).zip(after) {
            let track = if id != 0 && m.at != from {
                s.moved(id, &m.at)
            } else {
                s.get(id).map(|r| r.track.clone())
            };
            let error = m.error.map(|message| {
                crate::save::named(
                    id,
                    &from,
                    FileError {
                        kind: "Rename",
                        message,
                    },
                )
            });
            if let Some((size, modified_ms)) = after {
                entries.push(JournalEntry {
                    path: to,
                    change: Change::Renamed { from },
                    size,
                    modified_ms,
                    // A rename leaves size and modified time as they were.
                    before: (size, modified_ms),
                });
            }
            if error.is_some() {
                summary.failed += 1;
            } else {
                summary.succeeded += 1;
            }
            results.push(FileResult { id, track, error });
        }
    }
    for chunk in results.chunks(crate::save::BATCH) {
        emit(TaskEvent::Batch {
            results: chunk.to_vec(),
            done: total,
        });
    }
    (summary, entries)
}

/// Apply rename: recomputes the preview from `rule` and `ids`, and refuses if
/// it has an error or a conflict, or if its new names differ from `expected`
/// (the names the user saw: only compared, never used). Then renames on disk
/// and journals the operation.
pub fn apply(
    session: &Mutex<Session>,
    rule: &Rule,
    ids: &[TrackId],
    edits: &Edits,
    expected: &HashMap<TrackId, String>,
    log: &WriteLog,
    mut emit: impl FnMut(TaskEvent),
) -> Result<TaskSummary, AppError> {
    if rule.target != Target::FileName {
        return Err(AppError::Conflicts);
    }
    let items = items_of(session, ids, edits);
    let preview = compute(rule, &items, &volume_insensitive, &|| true).unwrap_or_default();
    if preview.error.is_some() || preview.conflicts > 0 {
        return Err(AppError::Conflicts);
    }
    let moves: Vec<(TrackId, PathBuf, PathBuf)> = items
        .iter()
        .zip(&preview.rows)
        .filter(|(_, r)| r.new != r.old)
        .map(|(i, r)| (i.id, i.path.clone(), i.path.with_file_name(&r.new)))
        .collect();
    let same = moves.len() == expected.len()
        && moves.iter().all(|(id, _, to)| {
            expected.get(id).map(String::as_str) == to.file_name().and_then(|n| n.to_str())
        });
    if !same {
        return Err(AppError::PreviewOutdated);
    }
    let (summary, entries) = execute(session, moves, Vec::new(), log, &mut emit);
    if !entries.is_empty() {
        let n = entries.len();
        let label = format!(
            "Apply rename ({n} {})",
            if n == 1 { "file" } else { "files" }
        );
        lock(session).push_operation(label, crate::save::now_ms(), entries);
    }
    emit(TaskEvent::Finished {
        summary: summary.clone(),
    });
    Ok(summary)
}

/// Undoes an Apply rename: moves each file back to its old name, skipping
/// files changed since (or no longer at their new name).
pub fn undo(
    session: &Mutex<Session>,
    op: &Operation,
    ids: &HashMap<PathBuf, TrackId>,
    log: &WriteLog,
    mut emit: impl FnMut(TaskEvent),
) -> TaskSummary {
    let mut moves = Vec::new();
    let mut failed = Vec::new();
    // For each file moved back: its state when this rename ran.
    let mut was: HashMap<PathBuf, (u64, u64)> = HashMap::new();
    for e in &op.entries {
        let id = ids.get(&e.path).copied().unwrap_or(0);
        let Change::Renamed { from } = &e.change else {
            continue;
        };
        match crate::write::check_unchanged(&e.path, e.size, e.modified_ms) {
            Ok(()) => {
                was.insert(from.clone(), e.before);
                moves.push((id, e.path.clone(), from.clone()));
            }
            Err(err) => {
                failed.push(FileResult {
                    id,
                    track: None,
                    error: Some(crate::save::named(
                        id,
                        &e.path,
                        crate::save::file_error(err),
                    )),
                });
            }
        }
    }
    let (summary, back) = execute(session, moves, failed, log, &mut emit);
    // Older entries recorded each file at its old name as it was when this
    // rename ran. If they still match that state, they take the file's state
    // now (a later save and its undo may have changed the time), so they can
    // still be undone; otherwise they stay stale.
    // `execute` journals the reverse move: `path` is the old name again.
    // Per old name: (size, mtime) when this rename ran, and now.
    type Stamps = ((u64, u64), (u64, u64));
    let moved: HashMap<&Path, Stamps> = back
        .iter()
        .filter_map(|b| {
            Some((
                b.path.as_path(),
                (*was.get(&b.path)?, (b.size, b.modified_ms)),
            ))
        })
        .collect();
    // One pass over the journal, under the session lock (a nested loop took seconds at 50,000 entries).
    let mut s = lock(session);
    for entry in s.journal.iter_mut().flat_map(|o| o.entries.iter_mut()) {
        if let Some(&(before, now)) = moved.get(entry.path.as_path())
            && (entry.size, entry.modified_ms) == before
        {
            (entry.size, entry.modified_ms) = now;
        }
    }
    drop(s);
    emit(TaskEvent::Finished {
        summary: summary.clone(),
    });
    summary
}
