//! Iteration 4: cover art. No live network: provider responses come from
//! `tests/data` and the on-disk cache.
mod common;

use attag_lib::cover::{self, CoverItem, Embed, Source};
use attag_lib::import;
use attag_lib::log::WriteLog;
use attag_lib::model::{Format, ImportEvent, TaskEvent, Track};
use attag_lib::save;
use attag_lib::search::{self, Http, RateLimiter, SearchEvent};
use attag_lib::session::Session;
use common::{TempDir, snapshot};
use image::{DynamicImage, ImageFormat, RgbImage};
use lofty::file::TaggedFileExt;
use lofty::picture::{MimeType, Picture, PictureType};
use lofty::tag::TagExt;
use std::io::Cursor;
use std::path::Path;
use std::sync::Mutex;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

const FORMATS: [&str; 7] = ["mp3", "flac", "m4a", "ogg", "opus", "wav", "aiff"];

fn data(name: &str) -> Vec<u8> {
    std::fs::read(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/data")
            .join(name),
    )
    .unwrap()
}

fn image(w: u32, h: u32, format: ImageFormat) -> Vec<u8> {
    let img = DynamicImage::ImageRgb8(RgbImage::from_fn(w, h, |x, y| {
        image::Rgb([x as u8, y as u8, 90])
    }));
    let mut out = Cursor::new(Vec::new());
    img.write_to(&mut out, format).unwrap();
    out.into_inner()
}

fn track(
    id: u64,
    album_artist: Option<&str>,
    artist: Option<&str>,
    album: Option<&str>,
    front: bool,
) -> Track {
    Track {
        id,
        path: String::new(),
        file_name: String::new(),
        folder: String::new(),
        format: Format::Mp3,
        tag_type: None,
        other_tags: vec![],
        track_no: None,
        track_total: None,
        disc_no: None,
        disc_total: None,
        title: None,
        artists: artist.map(str::to_owned).into_iter().collect(),
        album_artist: album_artist.map(str::to_owned),
        album: album.map(str::to_owned),
        date: None,
        genres: vec![],
        has_cover: front,
        cover_hash: front.then(|| format!("{id:016x}")),
        front_cover: front,
        duration_ms: 0,
        bitrate_kbps: None,
        sample_rate_hz: None,
        size_bytes: 0,
        modified_ms: 0,
    }
}

#[test]
fn grouping() {
    let tracks = [
        track(1, None, Some("Miles Davis"), Some("Kind of Blue"), false),
        track(2, None, Some("Miles Davis"), Some("Kind of Blue"), true),
        track(
            3,
            Some("Various"),
            Some("Miles Davis"),
            Some("Jazz Hits"),
            false,
        ),
        track(
            4,
            Some("Various"),
            Some("Coltrane"),
            Some("Jazz Hits"),
            false,
        ),
        track(5, None, Some("Miles Davis"), None, false),
        track(6, None, Some("Miles Davis"), Some("  "), false),
        track(7, None, None, Some("Untitled"), false),
    ];
    let (groups, skipped) = search::group(&tracks);
    let summary: Vec<_> = groups
        .iter()
        .map(|g| (g.artist.as_str(), g.album.as_str(), g.ids.clone()))
        .collect();
    assert_eq!(
        summary,
        [
            ("Miles Davis", "Kind of Blue", vec![1, 2]),
            // The album artist wins over each track's artist.
            ("Various", "Jazz Hits", vec![3, 4]),
            ("", "Untitled", vec![7]),
        ]
    );
    assert_eq!(skipped, [5, 6]);
    assert_eq!(groups[0].current, Some((2, format!("{:016x}", 2))));
    assert_eq!(groups[1].current, None);
}

#[test]
fn provider_responses_parse() {
    let ids = search::parse_musicbrainz(&data("musicbrainz.json"));
    // Scores as numbers and as strings; the weak match is dropped.
    assert_eq!(
        ids,
        [
            "f5093c06-23e3-404f-aeaa-40f72885ee3a",
            "2c0f3f5e-1a2b-4c3d-8e4f-5a6b7c8d9e0f"
        ]
    );
    let caa = search::parse_caa(&data("caa.json"), 1200);
    assert_eq!(
        caa,
        [
            "https://coverartarchive.org/release/8a6a6d6b-0f8a-4b3c-9c7a-1d1b1e1f1a1a/222-1200.jpg",
            "https://coverartarchive.org/release/8a6a6d6b-0f8a-4b3c-9c7a-1d1b1e1f1a1a/222.jpg",
        ]
    );
    // Larger than the thumbnail: the original only.
    assert_eq!(search::parse_caa(&data("caa.json"), 2000).len(), 1);
    assert!(search::parse_musicbrainz(b"not json").is_empty());
    assert!(search::parse_caa(b"{}", 1200).is_empty());
    // Queries quote the names.
    let url = search::musicbrainz_url("A \"B\"", "C");
    assert!(url.contains("fmt=json"), "{url}");
    let q = reqwest::Url::parse(&url).unwrap();
    let query = q.query_pairs().find(|(k, _)| k == "query").unwrap().1;
    assert_eq!(query, r#"releasegroup:"C" AND artist:"A \"B\"""#);
}

#[test]
fn rate_limiter_never_exceeds_its_rate() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();
    let times = rt.block_on(async {
        let limiter = std::sync::Arc::new(RateLimiter::new(Duration::from_millis(40)));
        let tasks: Vec<_> = (0..6)
            .map(|_| {
                let l = limiter.clone();
                tokio::spawn(async move {
                    l.wait().await;
                    Instant::now()
                })
            })
            .collect();
        let mut times = Vec::new();
        for t in tasks {
            times.push(t.await.unwrap());
        }
        times.sort();
        times
    });
    for w in times.windows(2) {
        assert!(
            w[1] - w[0] >= Duration::from_millis(40),
            "{:?}",
            w[1] - w[0]
        );
    }
}

#[test]
fn resize_and_reencode_rules() {
    let e = Embed {
        max_dim: 1200,
        quality: 85,
    };
    let info = |p: &Picture| cover::image_info(p.data()).unwrap();
    // JPEG and PNG within the limit are embedded byte for byte.
    for (fmt, mime) in [
        (ImageFormat::Jpeg, MimeType::Jpeg),
        (ImageFormat::Png, MimeType::Png),
    ] {
        let bytes = image(600, 400, fmt);
        let p = cover::prepare(bytes.clone(), e).unwrap();
        assert_eq!(p.data(), bytes.as_slice());
        assert_eq!(p.mime_type(), Some(&mime));
        assert_eq!(p.pic_type(), PictureType::CoverFront);
    }
    // Too large: resized to fit, keeping the aspect ratio, as JPEG.
    for fmt in [ImageFormat::Jpeg, ImageFormat::Png] {
        let p = cover::prepare(image(2400, 1200, fmt), e).unwrap();
        let i = info(&p);
        assert_eq!((i.width, i.height, i.format.as_str()), (1200, 600, "JPEG"));
        assert_eq!(p.mime_type(), Some(&MimeType::Jpeg));
    }
    // Another format within the limit: re-encoded as JPEG at the same size.
    let p = cover::prepare(image(300, 300, ImageFormat::Bmp), e).unwrap();
    assert_eq!((info(&p).width, info(&p).format.as_str()), (300, "JPEG"));
    // The quality setting is used.
    let big = image(1600, 1600, ImageFormat::Png);
    let low = cover::prepare(
        big.clone(),
        Embed {
            max_dim: 800,
            quality: 20,
        },
    )
    .unwrap();
    let high = cover::prepare(
        big,
        Embed {
            max_dim: 800,
            quality: 95,
        },
    )
    .unwrap();
    assert!(low.data().len() < high.data().len());
    assert!(cover::prepare(b"not an image".to_vec(), e).is_err());
}

/// All pictures as (type, bytes), front covers left out (MP4: the first picture).
type Pics = (Option<Vec<u8>>, Vec<(PictureType, Vec<u8>)>);

fn pictures(path: &Path) -> Pics {
    let f = lofty::read_from_path(path).unwrap();
    let Some(tag) = f.tag(f.primary_tag_type()) else {
        return (None, vec![]);
    };
    let front = cover::front(tag.pictures(), tag.tag_type()).map(|p| p.data().to_vec());
    let mut others: Vec<_> = tag
        .pictures()
        .iter()
        .map(|p| (p.pic_type(), p.data().to_vec()))
        .collect();
    if let Some(fr) = &front {
        let i = others.iter().position(|(_, d)| d == fr).unwrap();
        others.remove(i);
    }
    others.sort_by_key(|(t, d)| (t.as_u8(), d.clone()));
    (front, others)
}

fn is_picture(key: &str) -> bool {
    matches!(
        key,
        "APIC" | "PICTURE" | "FLAC_PICTURE" | "PICTURE_DATA" | "Fourcc([99, 111, 118, 114])"
    )
}

fn without_pictures(s: Vec<(String, String)>) -> Vec<(String, String)> {
    s.into_iter().filter(|(k, _)| !is_picture(k)).collect()
}

fn sorted(mut s: Vec<(String, String)>) -> Vec<(String, String)> {
    s.sort();
    s
}

/// Copies every fixture and adds a back cover, so "other pictures" exist.
fn corpus(dir: &Path) {
    for ext in FORMATS {
        let p = dir.join(format!("song.{ext}"));
        std::fs::copy(common::fixtures().join(format!("sample.{ext}")), &p).unwrap();
        let mut f = lofty::read_from_path(&p).unwrap();
        let ty = f.primary_tag_type();
        let tag = f.tag_mut(ty).unwrap();
        tag.push_picture(
            Picture::unchecked(image(20, 20, ImageFormat::Png))
                .pic_type(PictureType::CoverBack)
                .mime_type(MimeType::Png)
                .build(),
        );
        tag.save_to_path(&p, lofty::config::WriteOptions::default())
            .unwrap();
    }
}

fn import_dir(dir: &Path) -> (Mutex<Session>, Vec<Track>) {
    let session = Mutex::new(Session::default());
    let mut tracks = Vec::new();
    import::run(
        &session,
        &[dir.to_path_buf()],
        &AtomicBool::new(false),
        |e| {
            if let ImportEvent::Batch { tracks: t, .. } = e {
                tracks.extend(t);
            }
        },
    );
    (session, tracks)
}

fn write(
    session: &Mutex<Session>,
    items: &[CoverItem],
    cache: &Path,
    safe: bool,
) -> Vec<attag_lib::model::FileResult> {
    let mut results = Vec::new();
    let embed = Embed {
        max_dim: 1200,
        quality: 85,
    };
    cover::write_covers(
        session,
        items,
        embed,
        cache,
        safe,
        &AtomicBool::new(false),
        &WriteLog::disabled(),
        |e| {
            if let TaskEvent::Batch { results: r, .. } = e {
                results.extend(r);
            }
        },
    );
    results
}

fn undo_newest(session: &Mutex<Session>) {
    let id = attag_lib::session::lock(session).journal.last().unwrap().id;
    save::undo(session, id, false, &WriteLog::disabled(), |_| {}).unwrap();
}

#[test]
fn set_and_remove_cover_for_every_format_and_undo() {
    let dir = TempDir::new();
    let music = dir.path().join("music");
    let cache = dir.path().join("cache");
    std::fs::create_dir_all(&music).unwrap();
    corpus(&music);
    let new = image(300, 300, ImageFormat::Png);
    let file = dir.path().join("new.png");
    std::fs::write(&file, &new).unwrap();
    for safe in [false, true] {
        let (session, tracks) = import_dir(&music);
        assert_eq!(tracks.len(), FORMATS.len());
        let ids: Vec<_> = tracks.iter().map(|t| t.id).collect();
        let before: Vec<_> = tracks
            .iter()
            .map(|t| (snapshot(Path::new(&t.path)), pictures(Path::new(&t.path))))
            .collect();
        for (t, (_, (front, others))) in tracks.iter().zip(&before) {
            assert!(
                front.is_some() && !others.is_empty(),
                "{}: fixture lacks a front or back cover",
                t.path
            );
            assert!(t.front_cover);
        }

        // Set: the front cover is the new image; nothing else changed.
        let results = write(
            &session,
            &[CoverItem {
                ids: ids.clone(),
                source: Source::File { path: file.clone() },
            }],
            &cache,
            safe,
        );
        assert!(results.iter().all(|r| r.error.is_none()), "{results:?}");
        for (t, (snap, (_, others))) in tracks.iter().zip(&before) {
            let p = Path::new(&t.path);
            let (front, now_others) = pictures(p);
            assert_eq!(front.as_deref(), Some(new.as_slice()), "{}", t.path);
            assert_eq!(&now_others, others, "{}: other pictures", t.path);
            assert_eq!(
                without_pictures(snapshot(p)),
                without_pictures(snap.clone()),
                "{}: other metadata",
                t.path
            );
        }
        let read = &results[0].track.as_ref().unwrap();
        assert_eq!(read.cover_hash, Some(cover::hash(&new)));

        // Undo puts back the previous picture exactly.
        undo_newest(&session);
        for (t, (snap, _)) in tracks.iter().zip(&before) {
            assert_eq!(
                sorted(snapshot(Path::new(&t.path))),
                sorted(snap.clone()),
                "{} safe={safe}: undo of set",
                t.path
            );
        }
        assert_eq!(
            std::fs::read_dir(cover::undo_dir(&cache))
                .map(|d| d.count())
                .unwrap_or(0),
            0,
            "undo pictures removed"
        );

        // Remove: no front cover, other pictures kept. Then set and undo: absent again.
        write(
            &session,
            &[CoverItem {
                ids: ids.clone(),
                source: Source::Remove,
            }],
            &cache,
            safe,
        );
        let removed: Vec<_> = tracks
            .iter()
            .map(|t| snapshot(Path::new(&t.path)))
            .collect();
        for (t, (_, (_, others))) in tracks.iter().zip(&before) {
            let (front, now_others) = pictures(Path::new(&t.path));
            if t.path.ends_with(".m4a") {
                // MP4 has no picture types: the back cover is now first, so it counts as the front.
                assert_eq!(front.into_iter().count() + now_others.len(), others.len());
            } else {
                assert_eq!(front, None, "{}", t.path);
                assert_eq!(&now_others, others, "{}", t.path);
            }
        }
        write(
            &session,
            &[CoverItem {
                ids: ids.clone(),
                source: Source::File { path: file.clone() },
            }],
            &cache,
            safe,
        );
        undo_newest(&session);
        for (t, snap) in tracks.iter().zip(&removed) {
            assert_eq!(
                sorted(snapshot(Path::new(&t.path))),
                sorted(snap.clone()),
                "{}: undo to no cover",
                t.path
            );
        }
        // And undo the removal: back to the start.
        undo_newest(&session);
        for (t, (snap, _)) in tracks.iter().zip(&before) {
            assert_eq!(
                sorted(snapshot(Path::new(&t.path))),
                sorted(snap.clone()),
                "{}: undo of remove",
                t.path
            );
        }
    }
}

#[test]
fn a_file_without_any_tag_gets_a_cover_and_loses_it_on_undo() {
    let dir = TempDir::new();
    let p = dir.copy("sample.mp3", "music/bare.mp3");
    lofty::tag::TagType::Id3v2
        .remove_from_path(&p, Default::default())
        .unwrap();
    lofty::tag::TagType::Id3v1
        .remove_from_path(&p, Default::default())
        .unwrap();
    let new = image(64, 64, ImageFormat::Jpeg);
    let previous = attag_lib::write::set_front(
        &p,
        vec![
            cover::prepare(
                new.clone(),
                Embed {
                    max_dim: 1200,
                    quality: 85,
                },
            )
            .unwrap(),
        ],
        false,
    )
    .unwrap();
    assert!(previous.is_empty());
    assert_eq!(pictures(&p).0.as_deref(), Some(new.as_slice()));
    attag_lib::write::restore_front(&p, previous, false).unwrap();
    assert_eq!(pictures(&p).0, None);
    // Removing from a file with nothing to remove writes nothing.
    let before = std::fs::read(&p).unwrap();
    attag_lib::write::set_front(&p, vec![], false).unwrap();
    assert_eq!(std::fs::read(&p).unwrap(), before);
}

#[test]
fn thumbnails_are_cached_by_hash() {
    let dir = TempDir::new();
    let p = dir.copy("sample.flac", "a.flac");
    let cache = dir.path().join("cache");
    let pic = cover::read_shown(&p).unwrap().unwrap();
    let h = cover::hash(pic.data());
    let thumb = cover::thumbnail(&cache, &h, cover::ROW_THUMB, || {
        cover::shown_bytes(Some(&p))
    })
    .unwrap();
    let i = cover::image_info(&thumb).unwrap();
    assert!(
        i.width <= cover::ROW_THUMB && i.height <= cover::ROW_THUMB && i.format == "JPEG",
        "{i:?}"
    );
    // Served from the cache without the file.
    assert_eq!(
        cover::thumbnail(&cache, &h, cover::ROW_THUMB, || Err("not read".into())).unwrap(),
        thumb
    );
    // A large image comes out within the size.
    let big = cover::thumbnail(&cache, "abc", cover::TILE_THUMB, || {
        Ok((image(1000, 500, ImageFormat::Png), "abc".into()))
    })
    .unwrap();
    let i = cover::image_info(&big).unwrap();
    assert_eq!(
        (i.width, i.height),
        (cover::TILE_THUMB, cover::TILE_THUMB / 2)
    );
}

#[test]
fn a_repeated_search_makes_no_request() {
    let dir = TempDir::new();
    let http = Http::new(dir.path().to_path_buf()).unwrap();
    let mb = search::musicbrainz_url("Miles Davis", "Kind of Blue");
    http.seed(&mb, 200, &data("musicbrainz.json")).unwrap();
    let caa = |id: &str| format!("https://coverartarchive.org/release-group/{id}");
    http.seed(
        &caa("f5093c06-23e3-404f-aeaa-40f72885ee3a"),
        200,
        &data("caa.json"),
    )
    .unwrap();
    http.seed(&caa("2c0f3f5e-1a2b-4c3d-8e4f-5a6b7c8d9e0f"), 404, b"")
        .unwrap();
    let art = image(500, 500, ImageFormat::Jpeg);
    http.seed(
        "https://coverartarchive.org/release/8a6a6d6b-0f8a-4b3c-9c7a-1d1b1e1f1a1a/222-1200.jpg",
        404,
        b"",
    )
    .unwrap();
    http.seed(
        "https://coverartarchive.org/release/8a6a6d6b-0f8a-4b3c-9c7a-1d1b1e1f1a1a/222.jpg",
        200,
        &art,
    )
    .unwrap();

    let tracks = [track(
        1,
        None,
        Some("Miles Davis"),
        Some("Kind of Blue"),
        false,
    )];
    let (groups, _) = search::group(&tracks);
    let events = Mutex::new(Vec::new());
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let summary = rt.block_on(search::search(
        &http,
        &groups,
        1200,
        &AtomicBool::new(false),
        |e| events.lock().unwrap().push(e),
    ));
    assert_eq!(summary.requests, 0, "{:?}", events.lock().unwrap());
    assert_eq!((summary.found, summary.failed), (1, 0));
    let events = events.into_inner().unwrap();
    let Some(SearchEvent::Found { candidates, .. }) = events
        .iter()
        .find(|e| matches!(e, SearchEvent::Found { .. }))
    else {
        panic!("{events:?}")
    };
    // The missing 1200 px thumbnail falls back to the original image.
    assert_eq!(candidates.len(), 1);
    assert_eq!(
        (candidates[0].info.width, candidates[0].source),
        (500, "MusicBrainz")
    );
    assert_eq!(
        search::cached_body(dir.path(), &candidates[0].key).unwrap(),
        art
    );
}

#[test]
fn user_agent_identifies_the_app() {
    let ua = search::user_agent();
    assert!(
        ua.starts_with("Attag/") && ua.contains("https://github.com/gregorybarille/Attag"),
        "{ua}"
    );
}

/// Pictures in stored order, as (type, bytes).
fn picture_order(path: &Path) -> Vec<(u8, Vec<u8>)> {
    let f = lofty::read_from_path(path).unwrap();
    f.tag(f.primary_tag_type())
        .map(|t| {
            t.pictures()
                .iter()
                .map(|p| (p.pic_type().as_u8(), p.data().to_vec()))
                .collect()
        })
        .unwrap_or_default()
}

#[test]
fn the_front_cover_keeps_its_place_and_undo_restores_the_order() {
    let dir = TempDir::new();
    let music = dir.path().join("music");
    std::fs::create_dir_all(&music).unwrap();
    corpus(&music);
    let (session, tracks) = import_dir(&music);
    let cache = dir.path().join("cache");
    let file = dir.path().join("new.png");
    std::fs::write(&file, image(40, 40, ImageFormat::Png)).unwrap();
    let before: Vec<_> = tracks
        .iter()
        .map(|t| picture_order(Path::new(&t.path)))
        .collect();
    let ids: Vec<_> = tracks.iter().map(|t| t.id).collect();
    write(
        &session,
        &[CoverItem {
            ids,
            source: Source::File { path: file },
        }],
        &cache,
        false,
    );
    for (t, b) in tracks.iter().zip(&before) {
        let types: Vec<_> = picture_order(Path::new(&t.path))
            .iter()
            .map(|p| p.0)
            .collect();
        assert_eq!(
            types,
            b.iter().map(|p| p.0).collect::<Vec<_>>(),
            "{}: picture order after set",
            t.path
        );
    }
    undo_newest(&session);
    for (t, b) in tracks.iter().zip(&before) {
        assert_eq!(
            &picture_order(Path::new(&t.path)),
            b,
            "{}: picture order after undo",
            t.path
        );
    }
}

#[test]
fn a_cover_is_not_written_when_its_undo_cannot_be_stored() {
    let dir = TempDir::new();
    let music = dir.path().join("music");
    std::fs::create_dir_all(&music).unwrap();
    std::fs::copy(common::fixtures().join("sample.mp3"), music.join("a.mp3")).unwrap();
    let (session, tracks) = import_dir(&music);
    let cache = dir.path().join("cache");
    std::fs::create_dir_all(&cache).unwrap();
    // A file where the undo folder should be: storing fails.
    std::fs::write(cache.join("undo"), b"").unwrap();
    let before = std::fs::read(&tracks[0].path).unwrap();
    let results = write(
        &session,
        &[CoverItem {
            ids: vec![tracks[0].id],
            source: Source::Remove,
        }],
        &cache,
        false,
    );
    assert!(results[0].error.is_some(), "{results:?}");
    assert_eq!(
        std::fs::read(&tracks[0].path).unwrap(),
        before,
        "file untouched"
    );
}

#[test]
fn identical_replaced_covers_are_stored_once_and_removing_nothing_journals_nothing() {
    let dir = TempDir::new();
    let music = dir.path().join("music");
    std::fs::create_dir_all(&music).unwrap();
    for n in ["a", "b", "c"] {
        std::fs::copy(
            common::fixtures().join("sample.mp3"),
            music.join(format!("{n}.mp3")),
        )
        .unwrap();
    }
    let (session, tracks) = import_dir(&music);
    let cache = dir.path().join("cache");
    let ids: Vec<_> = tracks.iter().map(|t| t.id).collect();
    write(
        &session,
        &[CoverItem {
            ids: ids.clone(),
            source: Source::Remove,
        }],
        &cache,
        false,
    );
    assert_eq!(
        std::fs::read_dir(cover::undo_dir(&cache)).unwrap().count(),
        1,
        "one stored copy of the shared cover"
    );
    let ops = attag_lib::session::lock(&session).journal.len();
    let results = write(
        &session,
        &[CoverItem {
            ids,
            source: Source::Remove,
        }],
        &cache,
        false,
    );
    assert!(results.iter().all(|r| r.error.is_none()), "{results:?}");
    assert_eq!(
        attag_lib::session::lock(&session).journal.len(),
        ops,
        "nothing removed, nothing journaled"
    );
    undo_newest(&session);
    assert!(
        tracks
            .iter()
            .all(|t| pictures(Path::new(&t.path)).0.is_some())
    );
}

#[test]
fn huge_images_are_refused_before_decoding() {
    let wide = image(10_001, 1, ImageFormat::Png);
    let err = cover::prepare(
        wide.clone(),
        Embed {
            max_dim: 1200,
            quality: 85,
        },
    )
    .unwrap_err();
    assert!(err.contains("too large"), "{err}");
    assert!(
        cover::thumbnail(Path::new("/nonexistent"), "x", 48, || Ok((
            wide,
            "x".into()
        )))
        .is_err()
    );
}

#[test]
fn a_response_without_length_is_still_capped() {
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        let (mut s, _) = listener.accept().unwrap();
        let mut buf = [0u8; 1024];
        let _ = s.read(&mut buf);
        let _ = s.write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n");
        let chunk = vec![0u8; 1 << 20];
        for _ in 0..40 {
            if s.write_all(&chunk).is_err() {
                return;
            }
        }
    });
    let dir = TempDir::new();
    let http = Http::new(dir.path().to_path_buf()).unwrap();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let got = rt.block_on(http.get(&format!("http://127.0.0.1:{port}/big")));
    assert!(got.is_err(), "40 MB accepted");
}

#[test]
fn startup_cleans_only_undo_folders_of_closed_instances() {
    let dir = TempDir::new();
    let cache = dir.path();
    let mine = cover::undo_dir(cache);
    std::fs::create_dir_all(&mine).unwrap();
    std::fs::write(mine.join("a.pic"), b"x").unwrap();
    // A pid far above any real one stands for an instance that has quit.
    let gone = cache.join("undo").join("2147483000");
    std::fs::create_dir_all(&gone).unwrap();
    std::fs::write(cache.join("undo").join("old.pic"), b"x").unwrap();
    cover::clean_undo(cache);
    assert!(
        mine.join("a.pic").exists(),
        "a running instance keeps its undo pictures"
    );
    assert!(!gone.exists() && !cache.join("undo").join("old.pic").exists());
}

#[test]
fn a_thumbnail_url_naming_an_old_picture_is_not_answered_with_the_new_one() {
    let dir = TempDir::new();
    let p = dir.copy("sample.mp3", "c.mp3");
    let old_hash = attag_lib::read::read_track(&p).unwrap().cover_hash.unwrap();
    let mut png = Vec::new();
    image::DynamicImage::new_rgb8(64, 64)
        .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
        .unwrap();
    let pic = cover::prepare(
        png,
        cover::Embed {
            max_dim: 1200,
            quality: 85,
        },
    )
    .unwrap();
    attag_lib::write::set_front(&p, vec![pic.clone()], false).unwrap();
    let cache = dir.path().join("cache");
    // The webview caches each URL forever: the old URL must not get the new picture.
    assert!(
        cover::thumbnail(&cache, &old_hash, cover::ROW_THUMB, || cover::shown_bytes(
            Some(&p)
        ))
        .is_err()
    );
    let new_hash = cover::hash(pic.data());
    assert!(
        cover::thumbnail(&cache, &new_hash, cover::ROW_THUMB, || cover::shown_bytes(
            Some(&p)
        ))
        .is_ok()
    );
}

#[test]
fn a_cover_undo_with_its_stored_copy_gone_does_not_say_the_music_file_is_gone() {
    let dir = TempDir::new();
    let music = dir.path().join("music");
    let cache = dir.path().join("cache");
    dir.copy("sample.mp3", "music/a.mp3");
    let file = dir.path().join("new.png");
    std::fs::write(&file, image(300, 300, ImageFormat::Png)).unwrap();
    let (session, tracks) = import_dir(&music);
    write(
        &session,
        &[CoverItem {
            ids: vec![tracks[0].id],
            source: Source::File { path: file },
        }],
        &cache,
        false,
    );
    std::fs::remove_dir_all(&cache).unwrap();
    let id = attag_lib::session::lock(&session)
        .journal
        .last()
        .unwrap()
        .id;
    let mut errors = Vec::new();
    save::undo(&session, id, false, &WriteLog::disabled(), |e| {
        if let TaskEvent::Batch { results, .. } = e {
            errors.extend(results.into_iter().filter_map(|r| r.error));
        }
    })
    .unwrap();
    assert_eq!(errors.len(), 1);
    assert_ne!(errors[0].kind, "Missing", "{}", errors[0].message);
}

#[test]
fn thumb_size_allows_only_the_known_sizes() {
    assert_eq!(cover::thumb_size(None), Some(cover::ROW_THUMB));
    assert_eq!(cover::thumb_size(Some("192")), Some(cover::TILE_THUMB));
    assert_eq!(cover::thumb_size(Some("320")), Some(cover::ZOOM_THUMB));
    assert_eq!(cover::thumb_size(Some("100")), None);
    assert_eq!(cover::thumb_size(Some("x")), None);
}

#[test]
fn a_huge_image_file_is_refused_before_it_is_read() {
    let dir = TempDir::new();
    let music = dir.path().join("music");
    std::fs::create_dir_all(&music).unwrap();
    std::fs::copy(common::fixtures().join("sample.mp3"), music.join("a.mp3")).unwrap();
    let (session, tracks) = import_dir(&music);
    // Sparse: 3 GB on paper, nothing on disk. Reading it whole would take 3 GB of memory.
    let file = dir.path().join("huge.jpg");
    std::fs::File::create(&file)
        .unwrap()
        .set_len(3 << 30)
        .unwrap();
    let results = write(
        &session,
        &[CoverItem {
            ids: vec![tracks[0].id],
            source: Source::File { path: file },
        }],
        &dir.path().join("cache"),
        false,
    );
    let err = results[0].error.as_ref().expect("refused");
    assert!(err.message.contains("too large"), "{}", err.message);
}

#[test]
fn pruning_deletes_only_files_older_than_the_limit() {
    let dir = TempDir::new();
    let old = dir.path().join("old");
    let new = dir.path().join("new");
    std::fs::write(&old, b"x").unwrap();
    std::fs::write(&new, b"x").unwrap();
    let long_ago = std::time::SystemTime::now() - std::time::Duration::from_secs(40 * 24 * 3600);
    std::fs::File::options()
        .write(true)
        .open(&old)
        .unwrap()
        .set_modified(long_ago)
        .unwrap();
    cover::prune(dir.path(), std::time::Duration::from_secs(30 * 24 * 3600));
    assert!(!old.exists() && new.exists());
    // A missing folder is not an error.
    cover::prune(&dir.path().join("none"), std::time::Duration::from_secs(1));
}
