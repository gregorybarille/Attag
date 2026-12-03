#![allow(dead_code)]
use lofty::config::ParseOptions;
use lofty::file::{AudioFile, FileType, TaggedFileExt};
use lofty::flac::FlacFile;
use lofty::iff::aiff::AiffFile;
use lofty::iff::wav::WavFile;
use lofty::mp4::Mp4File;
use lofty::mpeg::MpegFile;
use lofty::ogg::{OggPictureStorage, OpusFile, VorbisFile};
use std::fs::File;
use std::path::{Path, PathBuf};

use std::sync::atomic::{AtomicU32, Ordering};

pub fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures")
}

/// A fresh directory under the system temp dir, removed on drop.
pub struct TempDir(pub PathBuf);

impl TempDir {
    pub fn new() -> Self {
        static N: AtomicU32 = AtomicU32::new(0);
        let p = std::env::temp_dir().join(format!(
            "attag-test-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::SeqCst)
        ));
        std::fs::create_dir_all(&p).unwrap();
        // Real path (macOS temp is behind /var -> /private/var), as an import records it.
        TempDir(p.canonicalize().unwrap())
    }
    pub fn path(&self) -> &Path {
        &self.0
    }
    /// Copies a fixture into this dir under `name`.
    pub fn copy(&self, fixture: &str, name: &str) -> PathBuf {
        let to = self.0.join(name);
        if let Some(parent) = to.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::copy(fixtures().join(fixture), &to).unwrap();
        to
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Every piece of metadata in the file as `(key, debug text)`, sorted: the
/// primary tag frame by frame through its concrete type (so frames the generic
/// model drops are included), pictures with their bytes, and all other tags.
pub fn snapshot(path: &Path) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let f = &mut File::open(path).unwrap();
    // Raw, as stored: lofty's implicit conversions would hide rewritten frames.
    let o = ParseOptions::new().implicit_conversions(false);
    let id3 = |out: &mut Vec<_>, t: Option<&lofty::id3::v2::Id3v2Tag>| {
        for fr in t.into_iter().flatten() {
            out.push((fr.id_str().to_owned(), format!("{fr:?}")));
        }
    };
    let vorbis = |out: &mut Vec<_>, t: &lofty::ogg::tag::VorbisComments| {
        for (k, v) in t.items() {
            out.push((k.to_owned(), v.to_owned()));
        }
        for p in t.pictures() {
            out.push(("PICTURE".into(), format!("{p:?}")));
        }
    };
    match lofty::probe::Probe::open(path)
        .unwrap()
        .guess_file_type()
        .unwrap()
        .file_type()
        .unwrap()
    {
        FileType::Mpeg => id3(&mut out, MpegFile::read_from(f, o).unwrap().id3v2()),
        FileType::Wav => id3(&mut out, WavFile::read_from(f, o).unwrap().id3v2()),
        FileType::Aiff => id3(&mut out, AiffFile::read_from(f, o).unwrap().id3v2()),
        FileType::Flac => {
            let file = FlacFile::read_from(f, o).unwrap();
            file.vorbis_comments().inspect(|t| vorbis(&mut out, t));
            for p in file.pictures() {
                out.push(("FLAC_PICTURE".into(), format!("{p:?} {:?}", p.0.data())));
            }
        }
        FileType::Vorbis => vorbis(
            &mut out,
            VorbisFile::read_from(f, o).unwrap().vorbis_comments(),
        ),
        FileType::Opus => vorbis(
            &mut out,
            OpusFile::read_from(f, o).unwrap().vorbis_comments(),
        ),
        FileType::Mp4 => {
            for atom in Mp4File::read_from(f, o)
                .unwrap()
                .ilst()
                .into_iter()
                .flatten()
            {
                out.push((format!("{:?}", atom.ident()), format!("{atom:?}")));
            }
        }
        other => panic!("unexpected {other:?}"),
    }
    let tagged = lofty::read_from_path(path).unwrap();
    let primary = tagged.primary_tag_type();
    // Debug output elides picture bytes, so add them explicitly.
    for p in tagged
        .tag(primary)
        .map(|t| t.pictures())
        .unwrap_or_default()
    {
        out.push((
            "PICTURE_DATA".into(),
            format!("{:?} {:?}", p.pic_type(), p.data()),
        ));
    }
    for tag in tagged.tags().iter().filter(|t| t.tag_type() != primary) {
        out.push((
            format!("other {:?}", tag.tag_type()),
            format!("{:?} {:?}", tag.items().collect::<Vec<_>>(), tag.pictures()),
        ));
    }
    // Stable sort by key only: the order of values within one key (ARTIST, ARTIST) is checked.
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}
