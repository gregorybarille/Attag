//! Lossless tag writes (SPEC 5.5).
//!
//! The file is read as its concrete lofty type, the primary tag is split into
//! a generic `Tag` plus a remainder that keeps everything the generic model
//! cannot hold, only the changed keys are edited, and the two are merged back.
//! The whole concrete file is then saved, so other tags and FLAC picture
//! blocks are written back as read.

use crate::model::FieldEdit;
use lofty::config::{ParseOptions, WriteOptions};
use lofty::error::{FileEncodingError, FileParseError};
use lofty::file::{AudioFile, FileType};
use lofty::flac::FlacFile;
use lofty::id3::v2::{Id3v2Tag, Id3v2Version};
use lofty::iff::aiff::AiffFile;
use lofty::iff::wav::WavFile;
use lofty::mp4::{AtomIdent, Ilst, Mp4File};
use lofty::mpeg::MpegFile;
use lofty::ogg::tag::VorbisComments;
use lofty::ogg::{OggPictureStorage, OpusFile, VorbisFile};
use lofty::picture::{Picture, PictureType};
use lofty::prelude::*;
use lofty::probe::Probe;
use lofty::tag::{ItemValue, Tag, TagItem, TagType};
use std::fs::File;
use std::path::{Path, PathBuf};

#[derive(Debug, thiserror::Error)]
pub enum WriteError {
    #[error("The file changed on disk since it was read. Reload it first.")]
    ChangedOnDisk,
    #[error("{0}")]
    Io(#[from] std::io::Error),
    #[error("{0}")]
    Parse(#[from] FileParseError),
    #[error("{0}")]
    Encode(#[from] FileEncodingError),
    #[error("Unsupported file type.")]
    Unsupported,
    #[error("The file is no longer there: it was moved or deleted outside Attag.")]
    Missing,
    #[error("Part of the tag could not be read, so saving would lose it: {0}")]
    Unreadable(String),
    #[error("MP3, WAV and AIFF store the total with the number: set the number first.")]
    TotalWithoutNumber,
    #[error("Unreadable picture: {0}")]
    Picture(#[from] lofty::picture::error::PictureParseError),
}

/// A file's primary tag as its concrete type.
#[derive(Clone, Debug)]
pub enum PrimaryTag {
    Id3v2(Id3v2Tag),
    Vorbis(VorbisComments),
    Ilst(Ilst),
}

enum AnyFile {
    Mpeg(MpegFile),
    Flac(FlacFile),
    Mp4(Mp4File),
    Vorbis(VorbisFile),
    Opus(OpusFile),
    Wav(WavFile),
    Aiff(AiffFile),
}

impl AnyFile {
    fn open(path: &Path) -> Result<Self, WriteError> {
        let ty = Probe::open(path)?.guess_file_type()?.file_type();
        let f = &mut File::open(path)?;
        // As stored: lofty's implicit conversions would rewrite fields nobody edited.
        let o = ParseOptions::new().implicit_conversions(false);
        Ok(match ty.ok_or(WriteError::Unsupported)? {
            FileType::Mpeg => AnyFile::Mpeg(MpegFile::read_from(f, o)?),
            FileType::Flac => {
                let file = FlacFile::read_from(f, o)?;
                // lofty skips comment items it cannot read (bad UTF-8, no `=`) and the save
                // would drop them: compare with the stored count and refuse instead.
                // shortcut: Ogg and Opus are not counted (the comment packet spans pages), add it if such files turn up.
                if let (Some(stored), Some(vc)) =
                    (flac_comment_count(path)?, file.vorbis_comments())
                    && stored as usize != vc.items().count() + vc.pictures().len()
                {
                    let kept = vc.items().count() + vc.pictures().len();
                    return Err(WriteError::Unreadable(format!(
                        "{kept} of {stored} comment items are readable"
                    )));
                }
                AnyFile::Flac(file)
            }
            FileType::Mp4 => AnyFile::Mp4(Mp4File::read_from(f, o)?),
            FileType::Vorbis => AnyFile::Vorbis(VorbisFile::read_from(f, o)?),
            FileType::Opus => AnyFile::Opus(OpusFile::read_from(f, o)?),
            FileType::Wav => AnyFile::Wav(WavFile::read_from(f, o)?),
            FileType::Aiff => AnyFile::Aiff(AiffFile::read_from(f, o)?),
            _ => return Err(WriteError::Unsupported),
        })
    }

    fn primary_type(&self) -> TagType {
        match self {
            AnyFile::Mpeg(_) | AnyFile::Wav(_) | AnyFile::Aiff(_) => TagType::Id3v2,
            AnyFile::Flac(_) | AnyFile::Vorbis(_) | AnyFile::Opus(_) => TagType::VorbisComments,
            AnyFile::Mp4(_) => TagType::Mp4Ilst,
        }
    }

    /// Removes and returns the primary tag. Ogg files always carry one.
    fn take_primary(&mut self) -> Option<PrimaryTag> {
        match self {
            AnyFile::Mpeg(f) => f.remove_id3v2().map(PrimaryTag::Id3v2),
            AnyFile::Wav(f) => f.remove_id3v2().map(PrimaryTag::Id3v2),
            AnyFile::Aiff(f) => f.remove_id3v2().map(PrimaryTag::Id3v2),
            AnyFile::Flac(f) => f.remove_vorbis_comments().map(PrimaryTag::Vorbis),
            AnyFile::Mp4(f) => f.remove_ilst().map(PrimaryTag::Ilst),
            AnyFile::Vorbis(f) => Some(PrimaryTag::Vorbis(std::mem::take(f.vorbis_comments_mut()))),
            AnyFile::Opus(f) => Some(PrimaryTag::Vorbis(std::mem::take(f.vorbis_comments_mut()))),
        }
    }

    fn set_primary(&mut self, tag: PrimaryTag) -> Result<(), WriteError> {
        match (self, tag) {
            (AnyFile::Mpeg(f), PrimaryTag::Id3v2(t)) => drop(f.set_id3v2(t)),
            (AnyFile::Wav(f), PrimaryTag::Id3v2(t)) => drop(f.set_id3v2(t)),
            (AnyFile::Aiff(f), PrimaryTag::Id3v2(t)) => drop(f.set_id3v2(t)),
            (AnyFile::Flac(f), PrimaryTag::Vorbis(t)) => drop(f.set_vorbis_comments(t)),
            (AnyFile::Vorbis(f), PrimaryTag::Vorbis(t)) => *f.vorbis_comments_mut() = t,
            (AnyFile::Opus(f), PrimaryTag::Vorbis(t)) => *f.vorbis_comments_mut() = t,
            (AnyFile::Mp4(f), PrimaryTag::Ilst(t)) => drop(f.set_ilst(t)),
            _ => return Err(WriteError::Unsupported),
        }
        Ok(())
    }

    fn save(&self, path: &Path, opts: WriteOptions) -> Result<(), WriteError> {
        match self {
            AnyFile::Mpeg(f) => f.save_to_path(path, opts),
            AnyFile::Flac(f) => f.save_to_path(path, opts),
            AnyFile::Mp4(f) => f.save_to_path(path, opts),
            AnyFile::Vorbis(f) => f.save_to_path(path, opts),
            AnyFile::Opus(f) => f.save_to_path(path, opts),
            AnyFile::Wav(f) => f.save_to_path(path, opts),
            AnyFile::Aiff(f) => f.save_to_path(path, opts),
        }?;
        Ok(())
    }
}

/// Splits a concrete tag, lets `f` edit the generic part, and merges it back.
fn split_edit<T: SplitTag>(tag: T, f: impl FnOnce(&mut Tag)) -> <T::Remainder as MergeTag>::Merged {
    let (remainder, mut generic) = tag.split_tag();
    f(&mut generic);
    remainder.merge_tag(generic)
}

impl PrimaryTag {
    fn empty(ty: TagType) -> Self {
        match ty {
            TagType::Id3v2 => PrimaryTag::Id3v2(Id3v2Tag::new()),
            TagType::VorbisComments => PrimaryTag::Vorbis(VorbisComments::new()),
            _ => PrimaryTag::Ilst(Ilst::new()),
        }
    }

    /// Applies the field edits. ID3v2 and MP4 go through split and merge;
    /// Vorbis comments are edited directly, because lofty's Vorbis merge turns
    /// ENCODER into the vendor string, renames alias keys and reorders values.
    fn edit(self, edits: &[FieldEdit]) -> Result<Self, WriteError> {
        let apply_all = |g: &mut Tag| edits.iter().for_each(|e| apply(g, e));
        Ok(match self {
            PrimaryTag::Id3v2(t) => PrimaryTag::Id3v2(edit_id3(t, edits)?),
            PrimaryTag::Ilst(mut t) => {
                if edits.iter().any(|e| matches!(e, FieldEdit::Genres(_))) {
                    // A numeric genre would be read in place of the new one, or beside it.
                    t.remove(&AtomIdent::Fourcc(*b"gnre")).for_each(drop);
                }
                PrimaryTag::Ilst(split_edit(t, apply_all))
            }
            PrimaryTag::Vorbis(mut t) => {
                edit_vorbis(&mut t, edits);
                PrimaryTag::Vorbis(t)
            }
        })
    }

    /// The tag's pictures as stored (whole APIC frames, the covr atom, or Vorbis pictures).
    fn pictures(&self) -> Pictures {
        match self {
            PrimaryTag::Id3v2(t) => Pictures::Id3v2(
                t.into_iter()
                    .filter(|f| f.id_str() == "APIC")
                    .cloned()
                    .collect(),
            ),
            PrimaryTag::Ilst(t) => Pictures::Ilst(
                t.into_iter()
                    .filter(|a| *a.ident() == COVR)
                    .cloned()
                    .collect(),
            ),
            PrimaryTag::Vorbis(t) => Pictures::Vorbis(t.pictures().to_vec()),
        }
    }

    /// Same tag without picture data. A save never changes pictures, so the
    /// journal keeps the rest and takes pictures from the file on undo.
    fn without_pictures(mut self) -> Self {
        match &mut self {
            PrimaryTag::Id3v2(t) => t.retain(|f| f.id_str() != "APIC"),
            PrimaryTag::Ilst(t) => t.retain(|a| *a.ident() != COVR),
            PrimaryTag::Vorbis(t) => drop(t.remove_pictures()),
        }
        self
    }

    fn with_pictures(mut self, pictures: Pictures) -> Self {
        match (&mut self, pictures) {
            (PrimaryTag::Id3v2(t), Pictures::Id3v2(frames)) => {
                frames.into_iter().for_each(|f| drop(t.insert(f)))
            }
            (PrimaryTag::Ilst(t), Pictures::Ilst(atoms)) => {
                atoms.into_iter().for_each(|a| t.insert(a))
            }
            (PrimaryTag::Vorbis(t), Pictures::Vorbis(pics)) => {
                for (p, info) in pics {
                    drop(t.insert_picture(p, Some(info)));
                }
            }
            _ => {}
        }
        self
    }

    fn write_options(&self) -> WriteOptions {
        let mut opts = WriteOptions::default();
        if let PrimaryTag::Id3v2(t) = self {
            // Keep ID3v2.3 files at 2.3; everything else is written as 2.4.
            opts.use_id3v23(t.original_version() == Id3v2Version::V3);
        }
        opts
    }
}

const COVR: AtomIdent<'static> = AtomIdent::Fourcc(*b"covr");

enum Pictures {
    Id3v2(Vec<lofty::id3::v2::Frame<'static>>),
    Ilst(Vec<lofty::mp4::Atom<'static>>),
    Vorbis(Vec<(lofty::picture::Picture, lofty::picture::PictureInformation)>),
}

/// The number of items in a FLAC file's comment block as stored, or `None`
/// when the file has no block or does not start with the FLAC marker.
fn flac_comment_count(path: &Path) -> std::io::Result<Option<u32>> {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = File::open(path)?;
    let mut b = [0u8; 4];
    f.read_exact(&mut b)?;
    if &b != b"fLaC" {
        return Ok(None);
    }
    loop {
        f.read_exact(&mut b)?;
        let len = u32::from_be_bytes([0, b[1], b[2], b[3]]);
        if b[0] & 0x7f == 4 {
            f.read_exact(&mut b)?;
            f.seek(SeekFrom::Current(i64::from(u32::from_le_bytes(b))))?;
            f.read_exact(&mut b)?;
            return Ok(Some(u32::from_le_bytes(b)));
        }
        if b[0] & 0x80 != 0 {
            return Ok(None);
        }
        f.seek(SeekFrom::Current(i64::from(len)))?;
    }
}

/// ID3v2 frames that hold each field (v2.4 and v2.3 dates).
fn id3_frames(edit: &FieldEdit) -> &'static [&'static str] {
    match edit {
        FieldEdit::Title(_) => &["TIT2"],
        FieldEdit::Artists(_) => &["TPE1"],
        FieldEdit::AlbumArtist(_) => &["TPE2"],
        FieldEdit::Album(_) => &["TALB"],
        FieldEdit::Date(_) => &["TDRC", "TYER", "TDAT", "TIME", "TRDA"],
        FieldEdit::Genres(_) => &["TCON"],
        FieldEdit::TrackNo(_) | FieldEdit::TrackTotal(_) => &["TRCK"],
        FieldEdit::DiscNo(_) | FieldEdit::DiscTotal(_) => &["TPOS"],
    }
}

/// Sends only the frames of the edited fields through split and merge, so
/// every other frame keeps its value and text encoding as stored.
fn edit_id3(mut tag: Id3v2Tag, edits: &[FieldEdit]) -> Result<Id3v2Tag, WriteError> {
    let touched = |id: &str| edits.iter().any(|e| id3_frames(e).contains(&id));
    let mut part = Id3v2Tag::new();
    for f in (&tag).into_iter().filter(|f| touched(f.id_str())) {
        // A date edit replaces the whole date: old v2.3 TDAT/TIME frames must not survive it.
        if !(id3_frames(&FieldEdit::Date(None)).contains(&f.id_str())
            && edits.iter().any(|e| matches!(e, FieldEdit::Date(_))))
        {
            drop(part.insert(f.clone()));
        }
    }
    tag.retain(|f| !touched(f.id_str()));
    let mut alone = false;
    let part = split_edit(part, |g| {
        edits.iter().for_each(|e| apply(g, e));
        // TRCK and TPOS hold "number/total", so a total cannot stand alone: it would be written
        // "0/total" and read back as number 0. Clearing the number clears the total (the form
        // shows it); setting a total with no number is refused (the form refuses it first).
        let has = |f: fn(&FieldEdit) -> bool| edits.iter().any(f);
        if has(|e| matches!(e, FieldEdit::TrackNo(None)))
            && !has(|e| matches!(e, FieldEdit::TrackTotal(_)))
        {
            g.remove_key(ItemKey::TrackTotal);
        }
        if has(|e| matches!(e, FieldEdit::DiscNo(None)))
            && !has(|e| matches!(e, FieldEdit::DiscTotal(_)))
        {
            g.remove_key(ItemKey::DiscTotal);
        }
        alone = (has(|e| matches!(e, FieldEdit::TrackTotal(Some(_))))
            && g.get(ItemKey::TrackNumber).is_none())
            || (has(|e| matches!(e, FieldEdit::DiscTotal(Some(_))))
                && g.get(ItemKey::DiscNumber).is_none());
    });
    if alone {
        return Err(WriteError::TotalWithoutNumber);
    }
    for f in part {
        drop(tag.insert(f));
    }
    Ok(tag)
}

/// Vorbis keys per field. The first is written; all are cleared, since lofty reads each as the field.
fn vorbis_keys(edit: &FieldEdit) -> &'static [&'static str] {
    match edit {
        FieldEdit::TrackNo(_) => &["TRACKNUMBER"],
        FieldEdit::TrackTotal(_) => &["TRACKTOTAL", "TOTALTRACKS"],
        FieldEdit::DiscNo(_) => &["DISCNUMBER"],
        FieldEdit::DiscTotal(_) => &["DISCTOTAL", "TOTALDISCS"],
        FieldEdit::Title(_) => &["TITLE"],
        FieldEdit::Artists(_) => &["ARTIST"],
        FieldEdit::AlbumArtist(_) => &["ALBUMARTIST", "ALBUM ARTIST"],
        FieldEdit::Album(_) => &["ALBUM"],
        // A stale YEAR would show through when the date is cleared, since reads fall back to it.
        FieldEdit::Date(_) => &["DATE", "YEAR"],
        FieldEdit::Genres(_) => &["GENRE"],
    }
}

fn edit_values(edit: &FieldEdit) -> Vec<String> {
    let values: Vec<String> = match edit {
        FieldEdit::TrackNo(n)
        | FieldEdit::TrackTotal(n)
        | FieldEdit::DiscNo(n)
        | FieldEdit::DiscTotal(n) => n.map(|n| n.to_string()).into_iter().collect(),
        FieldEdit::Title(v)
        | FieldEdit::AlbumArtist(v)
        | FieldEdit::Album(v)
        | FieldEdit::Date(v) => v.iter().cloned().collect(),
        FieldEdit::Artists(v) | FieldEdit::Genres(v) => v.clone(),
    };
    values
        .into_iter()
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty())
        .collect()
}

/// Splits a stored `n/t` (`TRACKNUMBER=3/12`) into the number and its total key, in place, so an edit
/// of one keeps the other. Only called when the number or the total is edited: other edits keep `3/12`
/// as written. A total stored under its own key already wins, so none is added then.
fn split_number(items: &mut Vec<(String, String)>, number: &str, totals: &[&str]) {
    let has_total = items
        .iter()
        .any(|(k, _)| totals.iter().any(|t| t.eq_ignore_ascii_case(k)));
    let Some(i) = items
        .iter()
        .position(|(k, v)| k.eq_ignore_ascii_case(number) && v.contains('/'))
    else {
        return;
    };
    let (n, t) = items[i].1.split_once('/').unwrap_or_default();
    let (n, t) = (n.trim().to_owned(), t.trim().to_owned());
    items[i].1 = n;
    if !has_total && !t.is_empty() {
        items.insert(i + 1, (totals[0].to_owned(), t));
    }
}

/// Replaces the edited keys and keeps every other item, the vendor string and
/// the pictures as they were, in their original order.
fn edit_vorbis(tag: &mut VorbisComments, edits: &[FieldEdit]) {
    let cleared = |k: &str| {
        edits
            .iter()
            .any(|e| vorbis_keys(e).iter().any(|c| c.eq_ignore_ascii_case(k)))
    };
    let mut all: Vec<(String, String)> = tag
        .items()
        .map(|(k, v)| (k.to_owned(), v.to_owned()))
        .collect();
    let touches = |f: fn(&FieldEdit) -> bool| edits.iter().any(f);
    if touches(|e| matches!(e, FieldEdit::TrackNo(_) | FieldEdit::TrackTotal(_))) {
        split_number(&mut all, "TRACKNUMBER", &["TRACKTOTAL", "TOTALTRACKS"]);
    }
    if touches(|e| matches!(e, FieldEdit::DiscNo(_) | FieldEdit::DiscTotal(_))) {
        split_number(&mut all, "DISCNUMBER", &["DISCTOTAL", "TOTALDISCS"]);
    }
    // Empty the list first: `remove` reorders the items it leaves behind.
    for (k, _) in &all {
        drop(tag.remove(k));
    }
    for (k, v) in all.into_iter().filter(|(k, _)| !cleared(k)) {
        tag.push(k, v);
    }
    for e in edits {
        for v in edit_values(e) {
            tag.push(vorbis_keys(e)[0].to_owned(), v);
        }
    }
}

fn set_values(tag: &mut Tag, key: ItemKey, values: impl IntoIterator<Item = String>) {
    tag.remove_key(key);
    for v in values
        .into_iter()
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty())
    {
        tag.push(TagItem::new(key, ItemValue::Text(v)));
    }
}

fn apply(tag: &mut Tag, edit: &FieldEdit) {
    let num = |n: &Option<u32>| n.map(|n| n.to_string());
    match edit {
        FieldEdit::TrackNo(n) => set_values(tag, ItemKey::TrackNumber, num(n)),
        FieldEdit::TrackTotal(n) => set_values(tag, ItemKey::TrackTotal, num(n)),
        FieldEdit::DiscNo(n) => set_values(tag, ItemKey::DiscNumber, num(n)),
        FieldEdit::DiscTotal(n) => set_values(tag, ItemKey::DiscTotal, num(n)),
        FieldEdit::Title(v) => set_values(tag, ItemKey::TrackTitle, v.clone()),
        FieldEdit::Artists(v) => set_values(tag, ItemKey::TrackArtist, v.clone()),
        FieldEdit::AlbumArtist(v) => set_values(tag, ItemKey::AlbumArtist, v.clone()),
        FieldEdit::Album(v) => set_values(tag, ItemKey::AlbumTitle, v.clone()),
        FieldEdit::Genres(v) => set_values(tag, ItemKey::Genre, v.clone()),
        FieldEdit::Date(v) => {
            // A stale YEAR would show through when the date is cleared, since reads fall back to it.
            tag.remove_key(ItemKey::Year);
            set_values(tag, ItemKey::RecordingDate, v.clone());
        }
    }
}

/// Fails with `ChangedOnDisk` unless the file's size and modified time match.
pub fn check_unchanged(path: &Path, size: u64, modified_ms: u64) -> Result<(), WriteError> {
    let meta = std::fs::metadata(path).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => WriteError::Missing,
        _ => e.into(),
    })?;
    let mtime = crate::read::modified_ms(&meta);
    if meta.len() != size || mtime != modified_ms {
        return Err(WriteError::ChangedOnDisk);
    }
    Ok(())
}

/// Runs `f` on the file in place, or in safe mode on a copy in the same
/// folder that then replaces the original.
fn write_file(
    path: &Path,
    safe: bool,
    f: impl FnOnce(&Path) -> Result<(), WriteError>,
) -> Result<(), WriteError> {
    if !safe {
        return f(path);
    }
    // A short name: `.<name>.tmp` would pass the 255-byte limit for long names.
    static TMP: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = TMP.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp: PathBuf = path.with_file_name(format!(".attag-tmp-{}-{n}", std::process::id()));
    if let Err(e) = std::fs::copy(path, &tmp) {
        // A copy that fails midway (disk full) leaves a partial file behind.
        let _ = std::fs::remove_file(&tmp);
        return Err(e.into());
    }
    let result = f(&tmp).and_then(|()| {
        File::open(&tmp)?.sync_all()?;
        std::fs::rename(&tmp, path)?;
        Ok(())
    });
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

/// What a save replaced, enough to undo it.
#[derive(Clone, Debug)]
pub struct Previous {
    /// The primary tag before the save, without picture data; `None` if the file had none.
    pub tag: Option<PrimaryTag>,
    pub tag_type: TagType,
}

/// Applies `edits` to the file's primary tag. The caller checks for changes on disk first.
pub fn save(path: &Path, edits: &[FieldEdit], safe: bool) -> Result<Previous, WriteError> {
    let mut file = AnyFile::open(path)?;
    let tag_type = file.primary_type();
    let previous = file.take_primary();
    let opts = previous
        .as_ref()
        .map_or_else(WriteOptions::default, PrimaryTag::write_options);
    let edited = previous
        .clone()
        .unwrap_or_else(|| PrimaryTag::empty(tag_type))
        .edit(edits)?;
    file.set_primary(edited)?;
    write_file(path, safe, |p| file.save(p, opts))?;
    Ok(Previous {
        tag: previous.map(PrimaryTag::without_pictures),
        tag_type,
    })
}

/// Puts back the primary tag recorded by `save`, keeping the file's current pictures.
pub fn restore(path: &Path, previous: &Previous, safe: bool) -> Result<(), WriteError> {
    let mut file = AnyFile::open(path)?;
    let current = file.take_primary();
    let Some(prev) = previous.tag.clone() else {
        // The file had no tag before the save. A FLAC with PICTURE blocks is
        // saved without its comment block: lofty's `remove_from_path` would
        // drop the pictures too (and a save with no pictures and no comments
        // writes nothing). Other formats keep pictures inside the tag, which
        // had none, so removing the tag type is exact.
        if let AnyFile::Flac(f) = &file
            && !f.pictures().is_empty()
        {
            return write_file(path, safe, |p| file.save(p, WriteOptions::default()));
        }
        let ty = previous.tag_type;
        return write_file(path, safe, |p| {
            Ok(ty.remove_from_path(p, WriteOptions::default())?)
        });
    };
    let restored = match current.as_ref().map(PrimaryTag::pictures) {
        Some(pictures) => prev.with_pictures(pictures),
        None => prev,
    };
    let opts = restored.write_options();
    file.set_primary(restored)?;
    write_file(path, safe, |p| file.save(p, opts))
}

/// Puts `fronts` in place of the file's front cover pictures (none removes
/// them) and returns what `restore_front` needs to undo it. Every other
/// picture, tag and item stays as it was. In MP4, where pictures have no
/// type, the first `covr` image is the front cover. The caller checks for
/// changes on disk first.
pub fn set_front(
    path: &Path,
    fronts: Vec<Picture>,
    safe: bool,
) -> Result<Vec<Picture>, WriteError> {
    Ok(set_front_checked(path, fronts, safe, |_| Ok(()))?.unwrap_or_default())
}

/// `set_front` that first hands what it will replace to `keep` (to store it
/// for undo) and writes nothing if `keep` fails. `None` when the file needed
/// no change (nothing to remove), so nothing was written.
pub fn set_front_checked(
    path: &Path,
    fronts: Vec<Picture>,
    safe: bool,
    keep: impl FnOnce(&[Picture]) -> Result<(), WriteError>,
) -> Result<Option<Vec<Picture>>, WriteError> {
    change_pictures(path, PictureChange::Front(fronts), safe, keep)
}

/// Undoes `set_front` with what it returned.
pub fn restore_front(path: &Path, replaced: Vec<Picture>, safe: bool) -> Result<(), WriteError> {
    change_pictures(path, PictureChange::Restore(replaced), safe, |_| Ok(())).map(drop)
}

/// What `change_pictures` writes.
enum PictureChange {
    /// New front covers.
    Front(Vec<Picture>),
    /// What a `Front` change returned: the front covers it replaced, or in
    /// MP4 the whole picture list (removing the first picture there moves the
    /// next one into its place, so only the whole list can be put back).
    Restore(Vec<Picture>),
}

fn change_pictures(
    path: &Path,
    change: PictureChange,
    safe: bool,
    keep: impl FnOnce(&[Picture]) -> Result<(), WriteError>,
) -> Result<Option<Vec<Picture>>, WriteError> {
    let mut file = AnyFile::open(path)?;
    let tag_type = file.primary_type();
    let original = file.take_primary();
    let had_tag = original.is_some();
    let mut tag = original.unwrap_or_else(|| PrimaryTag::empty(tag_type));
    let opts = tag.write_options();
    let (PictureChange::Front(fronts) | PictureChange::Restore(fronts)) = &change;
    let fronts = fronts.clone();
    let previous = match (&mut file, &mut tag) {
        // FLAC keeps pictures in PICTURE blocks; a front cover inside the comments is dropped too.
        (AnyFile::Flac(f), PrimaryTag::Vorbis(c)) => {
            let mut previous = swap_ogg(c, Vec::new())?;
            previous.extend(swap_ogg(f, fronts.clone())?);
            previous
        }
        (_, PrimaryTag::Vorbis(c)) => swap_ogg(c, fronts.clone())?,
        (_, PrimaryTag::Id3v2(t)) => swap_id3(t, fronts.clone()),
        (_, PrimaryTag::Ilst(t)) => {
            let all: Vec<Picture> = t
                .pictures()
                .map(|i| i.cloned().collect())
                .unwrap_or_default();
            let new = match change {
                PictureChange::Front(_) => fronts
                    .iter()
                    .cloned()
                    .chain(all.iter().skip(1).cloned())
                    .collect(),
                PictureChange::Restore(_) => fronts.clone(),
            };
            if new == all {
                return Ok(None);
            }
            t.remove_pictures();
            for p in new {
                t.insert_picture(p);
            }
            all
        }
    };
    if previous.is_empty() && fronts.is_empty() {
        return Ok(None);
    }
    keep(&previous)?;
    // A file with no tag gets none just to hold nothing (a FLAC cover lives outside it).
    let empty = match &tag {
        PrimaryTag::Id3v2(t) => t.is_empty(),
        PrimaryTag::Vorbis(t) => t.is_empty(),
        PrimaryTag::Ilst(t) => t.is_empty(),
    };
    if had_tag || !empty {
        file.set_primary(tag)?;
    }
    write_file(path, safe, |p| file.save(p, opts))?;
    Ok(Some(previous))
}

fn is_front(p: &Picture) -> bool {
    p.pic_type() == PictureType::CoverFront
}

/// Puts `fronts` where the front covers were (the first in place of the
/// first, extra old ones removed, extra new ones appended), so picture order
/// survives a set and its undo.
fn swap_ogg<S: OggPictureStorage>(
    s: &mut S,
    fronts: Vec<Picture>,
) -> Result<Vec<Picture>, WriteError> {
    let at: Vec<usize> = (0..s.pictures().len())
        .filter(|&i| is_front(&s.pictures()[i].0))
        .collect();
    let previous = at.iter().map(|&i| s.pictures()[i].0.clone()).collect();
    let mut new = fronts.into_iter();
    let mut gone = Vec::new();
    for &i in &at {
        match new.next() {
            Some(p) => {
                let info = lofty::picture::PictureInformation::from_picture(&p)?;
                s.set_picture(i, p, info);
            }
            None => gone.push(i),
        }
    }
    for i in gone.into_iter().rev() {
        s.remove_picture(i);
    }
    for p in new {
        s.insert_picture(p, None)?;
    }
    Ok(previous)
}

/// Same as `swap_ogg` for ID3v2 `APIC` frames.
fn swap_id3(t: &mut Id3v2Tag, fronts: Vec<Picture>) -> Vec<Picture> {
    let mut previous = Vec::new();
    let mut new = fronts.into_iter();
    t.retain_mut(|f| match f {
        lofty::id3::v2::Frame::Picture(a) if is_front(&a.picture) => {
            previous.push(a.picture.clone().into_owned());
            match new.next() {
                Some(p) => {
                    a.picture = std::borrow::Cow::Owned(p);
                    true
                }
                None => false,
            }
        }
        _ => true,
    });
    for p in new {
        drop(t.insert_picture(p));
    }
    previous
}
