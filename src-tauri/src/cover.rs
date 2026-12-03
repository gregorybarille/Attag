//! Cover art (SPEC 5.10): which picture a row shows, thumbnails, preparing an
//! image for embedding, and setting or removing the front cover of many files
//! as one journaled operation.

use crate::log::WriteLog;
use crate::model::{FileError, TaskEvent, TaskSummary, TrackId};
use crate::save::{self, Done};
use crate::session::{Change, FileRecord, Session, lock};
use crate::write::{self, WriteError};
use image::ImageReader;
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use lofty::config::ParsingMode;
use lofty::picture::{MimeType, Picture, PictureInformation, PictureType};
use lofty::prelude::*;
use lofty::probe::Probe;
use lofty::tag::TagType;
use serde::{Deserialize, Serialize};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

/// Thumbnail sizes in pixels, sharp at 2x: the table's cover column at the
/// default row height, search candidates and larger rows, and the 160 px
/// hover zoom.
pub const ROW_THUMB: u32 = 48;
pub const TILE_THUMB: u32 = 192;
pub const ZOOM_THUMB: u32 = 320;

/// The size a `thumb/<id>/<hash>[/<size>]` request asks for: 48 px when
/// absent, else one of the sizes above (any other value is refused, so a
/// request cannot fill the cache with sizes).
pub fn thumb_size(requested: Option<&str>) -> Option<u32> {
    match requested {
        None => Some(ROW_THUMB),
        Some(s) => s
            .parse()
            .ok()
            .filter(|n| [ROW_THUMB, TILE_THUMB, ZOOM_THUMB].contains(n)),
    }
}

/// The front cover: the first picture typed as one, or in MP4 (no types) the first picture.
pub fn front(pictures: &[Picture], ty: TagType) -> Option<&Picture> {
    if ty == TagType::Mp4Ilst {
        return pictures.first();
    }
    pictures
        .iter()
        .find(|p| p.pic_type() == PictureType::CoverFront)
}

/// The picture a row shows: the front cover, else the first picture.
pub fn shown(pictures: &[Picture], ty: TagType) -> Option<&Picture> {
    front(pictures, ty).or(pictures.first())
}

/// Names a picture's bytes in URLs and the thumbnail cache. A toolchain
/// update may change it; the cache then just fills again.
pub fn hash(data: &[u8]) -> String {
    let mut h = DefaultHasher::new();
    data.hash(&mut h);
    format!("{:016x}", h.finish())
}

/// The picture a file's row shows, read from disk.
pub fn read_shown(path: &Path) -> Result<Option<Picture>, String> {
    let file = Probe::open(path)
        .and_then(|p| Ok(p.guess_file_type()?))
        .and_then(|p| p.read())
        .map_err(|e| e.to_string())?;
    Ok(file
        .tag(file.primary_tag_type())
        .and_then(|t| shown(t.pictures(), t.tag_type()).cloned()))
}

fn encode_jpeg(img: &image::DynamicImage, quality: u8) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    // shortcut: transparency is dropped, not blended on white; blend if covers with alpha look wrong.
    JpegEncoder::new_with_quality(&mut out, quality)
        .encode_image(&img.to_rgb8())
        .map_err(|e| e.to_string())?;
    Ok(out)
}

pub(crate) fn write_atomic(path: &Path, data: &[u8]) -> std::io::Result<()> {
    static TMP: AtomicU64 = AtomicU64::new(0);
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let n = TMP.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("tmp{}-{n}", std::process::id()));
    std::fs::write(&tmp, data)?;
    std::fs::rename(&tmp, path).inspect_err(|_| drop(std::fs::remove_file(&tmp)))
}

/// Largest image file accepted from disk; downloads are capped at 25 MB.
const MAX_FILE_BYTES: u64 = 50 << 20;

/// Largest image side decoded; bigger images are refused before decoding,
/// so a small file cannot expand into gigabytes.
const MAX_SIDE: u32 = 10_000;

fn decode(data: &[u8]) -> Result<image::DynamicImage, String> {
    let mut reader = ImageReader::new(Cursor::new(data))
        .with_guessed_format()
        .map_err(|e| e.to_string())?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_SIDE);
    limits.max_image_height = Some(MAX_SIDE);
    reader.limits(limits);
    reader.decode().map_err(|e| match e {
        image::ImageError::Limits(_) => {
            format!("The image is too large (over {MAX_SIDE} px on a side).")
        }
        e => e.to_string(),
    })
}

/// A JPEG thumbnail of the picture named `name`, from the cache, or made from
/// what `load` returns: the image bytes and the name to cache them under.
pub fn thumbnail(
    cache: &Path,
    name: &str,
    size: u32,
    load: impl FnOnce() -> Result<(Vec<u8>, String), String>,
) -> Result<Vec<u8>, String> {
    let file = |n: &str| cache.join("thumbs").join(format!("{n}-{size}.jpg"));
    if let Ok(b) = std::fs::read(file(name)) {
        return Ok(b);
    }
    let (data, store) = load()?;
    let img = decode(&data)?.thumbnail(size, size);
    let bytes = encode_jpeg(&img, 85)?;
    // A cache that cannot be written only costs a regeneration next time.
    let _ = write_atomic(&file(&store), &bytes);
    // The URL names another picture (the file changed since its row was read):
    // answering would cache the wrong image under that URL for good.
    if store != name {
        return Err("The cover changed since the row was read.".into());
    }
    Ok(bytes)
}

/// Loads the picture a file shows, named by the hash of what it holds now
/// (the file may have changed since its row was read).
pub fn shown_bytes(path: Option<&Path>) -> Result<(Vec<u8>, String), String> {
    let path = path.ok_or("The row is no longer in the list.")?;
    let pic = read_shown(path)?.ok_or("The file has no cover.")?;
    let h = hash(pic.data());
    Ok((pic.into_data(), h))
}

/// What the cover preview shows next to the image.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct ImageInfo {
    pub width: u32,
    pub height: u32,
    /// "JPEG", "PNG", ...
    pub format: String,
    pub bytes: u64,
}

pub fn image_info(data: &[u8]) -> Result<ImageInfo, String> {
    let reader = ImageReader::new(Cursor::new(data))
        .with_guessed_format()
        .map_err(|e| e.to_string())?;
    let format = reader.format().ok_or("Not a known image format.")?;
    let (width, height) = reader.into_dimensions().map_err(|e| e.to_string())?;
    Ok(ImageInfo {
        width,
        height,
        format: format!("{format:?}").to_uppercase(),
        bytes: data.len() as u64,
    })
}

/// The content type of image bytes, for the URI scheme.
pub fn mime_of(data: &[u8]) -> &'static str {
    match image::guess_format(data) {
        Ok(image::ImageFormat::Png) => "image/png",
        Ok(image::ImageFormat::Gif) => "image/gif",
        Ok(image::ImageFormat::WebP) => "image/webp",
        Ok(image::ImageFormat::Bmp) => "image/bmp",
        _ => "image/jpeg",
    }
}

/// Embedding settings.
#[derive(Deserialize, Clone, Copy, Debug)]
pub struct Embed {
    /// Longer side in pixels.
    pub max_dim: u32,
    /// JPEG quality, 1 to 100.
    pub quality: u8,
}

/// A front cover ready to embed: a JPEG or PNG within `max_dim` is kept as
/// is; anything else is resized to fit and encoded as JPEG.
pub fn prepare(data: Vec<u8>, embed: Embed) -> Result<Picture, String> {
    let info = image_info(&data)?;
    let max = embed.max_dim.max(1);
    let kept = match info.format.as_str() {
        "JPEG" => Some(MimeType::Jpeg),
        "PNG" => Some(MimeType::Png),
        _ => None,
    };
    let (data, mime) = match kept {
        Some(mime) if info.width.max(info.height) <= max => (data, mime),
        _ => {
            let img = decode(&data)?;
            let img = if info.width.max(info.height) > max {
                img.resize(max, max, FilterType::Lanczos3)
            } else {
                img
            };
            (
                encode_jpeg(&img, embed.quality.clamp(1, 100))?,
                MimeType::Jpeg,
            )
        }
    };
    Ok(Picture::unchecked(data)
        .pic_type(PictureType::CoverFront)
        .mime_type(mime)
        .build())
}

/// This instance's folder for undo pictures. Each running instance has its
/// own, so starting a second one cannot delete the first one's undo data.
pub fn undo_dir(cache: &Path) -> PathBuf {
    cache.join("undo").join(std::process::id().to_string())
}

/// Deletes the files in `dir` last modified more than `max_age` ago: the download cache and the
/// thumbnails only grow otherwise. A thumbnail deleted while still in use is made again on demand.
pub fn prune(dir: &Path, max_age: std::time::Duration) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for e in entries.flatten() {
        let old = e
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age > max_age);
        if old {
            drop(std::fs::remove_file(e.path()));
        }
    }
}

/// Deletes undo pictures of instances that are no longer running: the
/// journal that referred to them died with them.
pub fn clean_undo(cache: &Path) {
    let Ok(entries) = std::fs::read_dir(cache.join("undo")) else {
        return;
    };
    for e in entries.flatten() {
        let pid = e
            .file_name()
            .to_str()
            .and_then(|n| n.parse::<libc::pid_t>().ok());
        let running = pid.is_some_and(|pid| {
            // SAFETY: signal 0 only checks that the process exists.
            let alive = unsafe { libc::kill(pid, 0) == 0 };
            alive || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
        });
        if !running {
            let p = e.path();
            drop(std::fs::remove_dir_all(&p).or_else(|_| std::fs::remove_file(&p)));
        }
    }
}

/// Keeps replaced pictures on disk for undo, whole (type, MIME type,
/// description and data, in the FLAC picture layout), one file per distinct
/// picture: an album's shared cover is stored once.
pub fn store(dir: &Path, pictures: &[Picture]) -> std::io::Result<Vec<PathBuf>> {
    pictures
        .iter()
        .map(|p| {
            let info = PictureInformation::from_picture(p).unwrap_or_default();
            let bytes = p.as_flac_bytes(info, false);
            let path = dir.join(format!("{}.pic", hash(&bytes)));
            if !path.exists() {
                write_atomic(&path, &bytes)?;
            }
            Ok(path)
        })
        .collect()
}

pub fn load(paths: &[PathBuf]) -> Result<Vec<Picture>, WriteError> {
    paths
        .iter()
        .map(|p| {
            let bytes = std::fs::read(p)?;
            Ok(Picture::from_flac_bytes(&bytes, false, ParsingMode::BestAttempt)?.0)
        })
        .collect()
}

/// Where a cover comes from.
#[derive(Deserialize, Clone, Debug)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Source {
    /// An image downloaded by a cover search, by its cache key.
    Candidate {
        key: String,
    },
    /// An image file chosen with the dialog.
    File {
        path: PathBuf,
    },
    Remove,
}

/// Files that get the same cover.
#[derive(Deserialize, Clone, Debug)]
pub struct CoverItem {
    pub ids: Vec<TrackId>,
    pub source: Source,
}

fn picture_of(source: &Source, cache: &Path, embed: Embed) -> Result<Option<Picture>, String> {
    let bytes = match source {
        Source::Remove => return Ok(None),
        // Keys are hex names in the download cache, never paths.
        Source::Candidate { key }
            if !key.is_empty() && key.chars().all(|c| c.is_ascii_hexdigit()) =>
        {
            crate::search::cached_body(cache, key)
                .ok_or("The downloaded image is no longer in the cache. Search again.")?
        }
        Source::Candidate { .. } => return Err("Invalid image key.".into()),
        Source::File { path } => {
            let failed = |e: std::io::Error| format!("{}: {e}", path.display());
            // Checked before reading: the file is read whole into memory.
            if std::fs::metadata(path).map_err(failed)?.len() > MAX_FILE_BYTES {
                return Err(format!(
                    "The image file is too large (over {} MB).",
                    MAX_FILE_BYTES >> 20
                ));
            }
            std::fs::read(path).map_err(failed)?
        }
    };
    prepare(bytes, embed).map(Some)
}

/// A file to write, and the picture it gets (`None` removes the front cover).
type Job = (
    TrackId,
    Option<FileRecord>,
    Arc<Result<Option<Picture>, String>>,
);

/// Sets or removes the front cover of each item's files, as one journaled
/// operation whose replaced pictures are kept in `cache/undo`.
#[allow(clippy::too_many_arguments)] // Mirrors save::save plus the cover settings.
pub fn write_covers(
    session: &Mutex<Session>,
    items: &[CoverItem],
    embed: Embed,
    cache: &Path,
    safe: bool,
    cancel: &AtomicBool,
    log: &WriteLog,
    mut emit: impl FnMut(TaskEvent),
) -> TaskSummary {
    let undo_dir = undo_dir(cache);
    let jobs: Vec<Job> = {
        let pictures: Vec<_> = items
            .iter()
            .map(|i| Arc::new(picture_of(&i.source, cache, embed)))
            .collect();
        let s = lock(session);
        items
            .iter()
            .zip(pictures)
            .flat_map(|(i, p)| i.ids.iter().map(move |&id| (id, p.clone())))
            .map(|(id, p)| (id, s.get(id).cloned(), p))
            .collect()
    };
    let (summary, entries) = save::run_batches(
        session,
        &jobs,
        cancel,
        &mut emit,
        |(id, record, picture)| {
            let id = *id;
            let Some(r) = record else {
                return Done::failed(id, save::missing());
            };
            let picture = match picture.as_ref() {
                Ok(p) => p.clone(),
                Err(m) => {
                    return Done::failed(
                        id,
                        FileError {
                            kind: "Write",
                            message: m.clone(),
                        },
                    );
                }
            };
            // The replaced pictures are stored before the file is written: no undo, no write.
            let mut stored = Vec::new();
            let written = write::check_unchanged(&r.path, r.size, r.modified_ms).and_then(|()| {
                write::set_front_checked(&r.path, picture.into_iter().collect(), safe, |previous| {
                    stored = store(&undo_dir, previous)?;
                    Ok(())
                })
            });
            match written {
                Err(e) => {
                    let e = save::file_error(e);
                    log.record("cover", &r.path, Err(&e));
                    Done::failed(id, e)
                }
                // Nothing to remove: the file is left as it is.
                Ok(None) => Done {
                    id,
                    result: Ok(r.track.clone()),
                    written: None,
                    previous: None,
                },
                Ok(Some(_)) => {
                    log.record("cover", &r.path, Ok(()));
                    let (result, size, modified_ms) = save::read_back(&r.path, id);
                    let change = Change::Cover {
                        stored: std::mem::take(&mut stored),
                    };
                    Done {
                        id,
                        result,
                        written: Some((size, modified_ms)),
                        previous: Some((r.path.clone(), change, (r.size, r.modified_ms))),
                    }
                }
            }
        },
    );
    if !entries.is_empty() {
        let n = entries.len();
        let verb = if items.iter().all(|i| matches!(i.source, Source::Remove)) {
            "Remove"
        } else {
            "Set"
        };
        let label = format!(
            "{verb} cover ({n} {})",
            if n == 1 { "file" } else { "files" }
        );
        lock(session).push_operation(label, save::now_ms(), entries);
    }
    emit(TaskEvent::Finished {
        summary: summary.clone(),
    });
    summary
}
