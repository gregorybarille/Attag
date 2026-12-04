//! Cover search (SPEC 5.11): groups the selection by album and asks
//! MusicBrainz for the album, then the Cover Art Archive for its front cover. Every request is rate limited per host and
//! cached on disk, so a repeated search makes no request. Nothing here runs
//! except from an explicit search.

use crate::cover::{self, ImageInfo};
use crate::model::{Track, TrackId};
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;
use tokio::time::Instant;

/// One album: the files sharing (album artist, or first artist) and album.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Group {
    pub artist: String,
    pub album: String,
    pub ids: Vec<TrackId>,
    /// A file already holding a front cover, as (row id, cover hash), to show next to the candidates.
    pub current: Option<(TrackId, String)>,
}

/// Groups rows by album, in the order given. Rows with no album are skipped.
pub fn group<'a>(tracks: impl IntoIterator<Item = &'a Track>) -> (Vec<Group>, Vec<TrackId>) {
    let mut groups: Vec<Group> = Vec::new();
    let mut index: HashMap<(String, String), usize> = HashMap::new();
    let mut skipped = Vec::new();
    for t in tracks {
        let album = t.album.as_deref().map(str::trim).unwrap_or_default();
        if album.is_empty() {
            skipped.push(t.id);
            continue;
        }
        let artist = t
            .album_artist
            .as_deref()
            .or(t.artists.first().map(String::as_str))
            .map(str::trim)
            .unwrap_or_default();
        let key = (artist.to_owned(), album.to_owned());
        let i = *index.entry(key).or_insert_with(|| {
            groups.push(Group {
                artist: artist.to_owned(),
                album: album.to_owned(),
                ids: Vec::new(),
                current: None,
            });
            groups.len() - 1
        });
        let g = &mut groups[i];
        g.ids.push(t.id);
        if g.current.is_none()
            && t.front_cover
            && let Some(h) = &t.cover_hash
        {
            g.current = Some((t.id, h.clone()));
        }
    }
    (groups, skipped)
}

/// Spaces calls to one host at least `interval` apart, however many callers wait.
pub struct RateLimiter {
    interval: Duration,
    next: tokio::sync::Mutex<Option<Instant>>,
}

impl RateLimiter {
    pub fn new(interval: Duration) -> Self {
        Self {
            interval,
            next: tokio::sync::Mutex::new(None),
        }
    }

    /// Returns when the next call may start. Waiters hold the lock while
    /// sleeping, so they go one at a time.
    pub async fn wait(&self) {
        let mut next = self.next.lock().await;
        if let Some(at) = *next {
            tokio::time::sleep_until(at).await;
        }
        *next = Some(Instant::now() + self.interval);
    }
}

/// Minimum time between requests per host, from each provider's documentation
/// (see ARCHITECTURE.md). Other hosts (image servers) get the default.
fn interval_for(host: &str) -> Duration {
    Duration::from_millis(match host {
        "musicbrainz.org" => 1100,
        _ => 250,
    })
}

/// Cached responses are fetched again after this long.
pub const MAX_AGE: Duration = Duration::from_secs(30 * 24 * 3600);
/// Larger responses are refused.
const MAX_BODY: u64 = 25 * 1024 * 1024;

pub fn user_agent() -> String {
    format!(
        "Attag/{} ( https://github.com/gregorybarille/Attag )",
        env!("CARGO_PKG_VERSION")
    )
}

/// A cached response: "200\n" or "404\n", then the body.
fn read_cache(path: &Path) -> Option<(u16, Vec<u8>)> {
    let age = std::fs::metadata(path)
        .ok()?
        .modified()
        .ok()?
        .elapsed()
        .ok()?;
    if age > MAX_AGE {
        return None;
    }
    let mut bytes = std::fs::read(path).ok()?;
    let status = std::str::from_utf8(bytes.get(..4)?)
        .ok()?
        .trim()
        .parse()
        .ok()?;
    bytes.drain(..4);
    Some((status, bytes))
}

/// The body of a cached successful response, by its key.
pub fn cached_body(cache: &Path, key: &str) -> Option<Vec<u8>> {
    match read_cache(&cache.join("http").join(key)) {
        Some((200, body)) => Some(body),
        _ => None,
    }
}

/// HTTP GET with a per-host rate limit and an on-disk cache.
/// Rate limiters per host, kept across searches so a new search cannot start early.
pub type Limits = std::sync::Arc<std::sync::Mutex<HashMap<String, std::sync::Arc<RateLimiter>>>>;

pub struct Http {
    client: reqwest::Client,
    cache: PathBuf,
    limits: Limits,
    /// Requests that went to the network.
    pub requests: AtomicUsize,
}

impl Http {
    pub fn new(cache: PathBuf) -> Result<Self, String> {
        Self::sharing(cache, Limits::default())
    }

    pub fn sharing(cache: PathBuf, limits: Limits) -> Result<Self, String> {
        let client = reqwest::Client::builder()
            .user_agent(user_agent())
            .timeout(Duration::from_secs(20))
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Self {
            client,
            cache,
            limits,
            requests: AtomicUsize::new(0),
        })
    }

    fn limiter(&self, host: &str) -> std::sync::Arc<RateLimiter> {
        let mut limits = self.limits.lock().unwrap_or_else(|e| e.into_inner());
        limits
            .entry(host.to_owned())
            .or_insert_with(|| std::sync::Arc::new(RateLimiter::new(interval_for(host))))
            .clone()
    }

    /// The body, or `None` for 404. Returns the cache key with it.
    pub async fn get(&self, url: &str) -> Result<(String, Option<Vec<u8>>), String> {
        let key = cover::hash(url.as_bytes());
        let path = self.cache.join("http").join(&key);
        let p = path.clone();
        let cached = tokio::task::spawn_blocking(move || read_cache(&p))
            .await
            .ok()
            .flatten();
        if let Some((status, body)) = cached {
            return Ok((key, (status == 200).then_some(body)));
        }
        let parsed = reqwest::Url::parse(url).map_err(|e| e.to_string())?;
        self.limiter(parsed.host_str().unwrap_or_default())
            .wait()
            .await;
        self.requests.fetch_add(1, Ordering::Relaxed);
        let mut resp = self.client.get(parsed).send().await.map_err(describe)?;
        let status = resp.status();
        let body = if status == reqwest::StatusCode::NOT_FOUND {
            None
        } else if status.is_success() {
            // A server may send no length, so the cap is checked as the body arrives.
            let mut body = Vec::new();
            while let Some(chunk) = resp.chunk().await.map_err(describe)? {
                if (body.len() + chunk.len()) as u64 > MAX_BODY {
                    return Err("the response is too large".into());
                }
                body.extend_from_slice(&chunk);
            }
            Some(body)
        } else {
            return Err(format!("the server answered {status}"));
        };
        let mut stored = format!("{:<3}\n", status.as_u16()).into_bytes();
        stored.extend_from_slice(body.as_deref().unwrap_or_default());
        // Written whole or not at all; an unwritable cache only costs a repeated request.
        let _ = tokio::task::spawn_blocking(move || cover::write_atomic(&path, &stored)).await;
        Ok((key, body))
    }

    /// Stores a response as if it had been fetched (tests).
    pub fn seed(&self, url: &str, status: u16, body: &[u8]) -> std::io::Result<()> {
        let path = self.cache.join("http").join(cover::hash(url.as_bytes()));
        std::fs::create_dir_all(path.parent().unwrap_or(&self.cache))?;
        let mut stored = format!("{status:<3}\n").into_bytes();
        stored.extend_from_slice(body);
        std::fs::write(path, stored)
    }
}

fn describe(e: reqwest::Error) -> String {
    if e.is_timeout() {
        "the request timed out".into()
    } else if e.is_connect() {
        "cannot connect (offline?)".into()
    } else {
        e.to_string()
    }
}

/// A downloaded cover offered for a group.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Candidate {
    /// Cache key of the downloaded image.
    pub key: String,
    /// Where the image comes from (always "MusicBrainz" now).
    pub source: &'static str,
    #[serde(flatten)]
    pub info: ImageInfo,
}

/// Lucene phrase: quotes and backslashes escaped.
fn phrase(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

/// Candidates kept per group.
const PER_GROUP: usize = 3;

pub fn musicbrainz_url(artist: &str, album: &str) -> String {
    let mut q = format!("releasegroup:{}", phrase(album));
    if !artist.is_empty() {
        q.push_str(&format!(" AND artist:{}", phrase(artist)));
    }
    let params = [("query", q.as_str()), ("fmt", "json"), ("limit", "5")];
    reqwest::Url::parse_with_params("https://musicbrainz.org/ws/2/release-group/", params)
        .map(String::from)
        .unwrap_or_default()
}

/// Release-group ids of good matches, best first. `score` is 0 to 100.
pub fn parse_musicbrainz(json: &[u8]) -> Vec<String> {
    let Ok(v) = serde_json::from_slice::<Value>(json) else {
        return Vec::new();
    };
    let score = |g: &Value| match &g["score"] {
        Value::Number(n) => n.as_u64().unwrap_or(0),
        Value::String(s) => s.parse().unwrap_or(0),
        _ => 0,
    };
    v["release-groups"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|g| score(g) >= 90)
        .filter_map(|g| g["id"].as_str().map(str::to_owned))
        .take(PER_GROUP)
        .collect()
}

/// The Cover Art Archive's front image for a release group, as URLs to try in
/// order: the 1200 px thumbnail (often missing) when that is enough, then the original.
pub fn parse_caa(json: &[u8], max_dim: u32) -> Vec<String> {
    let Ok(v) = serde_json::from_slice::<Value>(json) else {
        return Vec::new();
    };
    let Some(front) = v["images"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|i| i["front"].as_bool() == Some(true))
    else {
        return Vec::new();
    };
    let thumb = (max_dim <= 1200)
        .then(|| front["thumbnails"]["1200"].as_str())
        .flatten();
    thumb
        .into_iter()
        .chain(front["image"].as_str())
        .map(|u| u.replacen("http://", "https://", 1))
        .collect()
}

#[derive(Serialize, Clone, Debug)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SearchEvent {
    Groups {
        groups: Vec<Group>,
        skipped: Vec<TrackId>,
    },
    Searching {
        group: usize,
    },
    Found {
        group: usize,
        candidates: Vec<Candidate>,
    },
    Failed {
        group: usize,
        message: String,
    },
    Finished {
        summary: SearchSummary,
    },
}

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
pub struct SearchSummary {
    pub groups: usize,
    pub found: usize,
    pub failed: usize,
    pub cancelled: bool,
    /// Requests that went to the network (the rest came from the cache).
    pub requests: usize,
}

/// Downloads the first URL that answers with an image.
async fn download(
    http: &Http,
    urls: &[String],
    source: &'static str,
) -> Result<Option<Candidate>, String> {
    let mut last = Ok(None);
    for url in urls {
        match http.get(url).await {
            Ok((key, Some(body))) => match cover::image_info(&body) {
                Ok(info) => return Ok(Some(Candidate { key, source, info })),
                Err(e) => last = Err(e),
            },
            Ok((_, None)) => {}
            Err(e) => last = Err(e),
        }
    }
    last
}

/// A group's candidates: good MusicBrainz matches that have a front cover.
async fn find(
    http: &Http,
    g: &Group,
    max_dim: u32,
    cancel: &AtomicBool,
) -> Result<Vec<Candidate>, String> {
    let (_, body) = http.get(&musicbrainz_url(&g.artist, &g.album)).await?;
    let mut found = Vec::new();
    let mut failure = None;
    for id in parse_musicbrainz(&body.unwrap_or_default()) {
        if cancel.load(Ordering::Relaxed) {
            break;
        }
        let caa = format!("https://coverartarchive.org/release-group/{id}");
        // One release that fails (a timeout, a server error) does not drop the covers already found.
        let json = match http.get(&caa).await {
            Ok((_, Some(json))) => json,
            Ok((_, None)) => continue,
            Err(e) => {
                failure = Some(e);
                continue;
            }
        };
        // One image that fails does not hide the others.
        if let Ok(Some(c)) = download(http, &parse_caa(&json, max_dim), "MusicBrainz").await
            && !found.iter().any(|f: &Candidate| f.key == c.key)
        {
            found.push(c);
        }
    }
    // Nothing found because of failures is a failure, not "no cover".
    match failure {
        Some(e) if found.is_empty() => Err(e),
        _ => Ok(found),
    }
}

/// Searches each group in turn. Cancellation is checked between requests.
pub async fn search(
    http: &Http,
    groups: &[Group],
    max_dim: u32,
    cancel: &AtomicBool,
    emit: impl Fn(SearchEvent),
) -> SearchSummary {
    let mut summary = SearchSummary {
        groups: groups.len(),
        ..Default::default()
    };
    for (i, g) in groups.iter().enumerate() {
        if cancel.load(Ordering::Relaxed) {
            break;
        }
        emit(SearchEvent::Searching { group: i });
        match find(http, g, max_dim, cancel).await {
            Ok(candidates) => {
                summary.found += usize::from(!candidates.is_empty());
                emit(SearchEvent::Found {
                    group: i,
                    candidates,
                });
            }
            Err(e) => {
                summary.failed += 1;
                emit(SearchEvent::Failed {
                    group: i,
                    message: format!("MusicBrainz: {e}"),
                });
            }
        }
    }
    summary.cancelled = cancel.load(Ordering::Relaxed);
    summary.requests = http.requests.load(Ordering::Relaxed);
    summary
}
