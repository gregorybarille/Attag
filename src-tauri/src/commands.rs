use crate::error::AppError;
use crate::import;
use crate::log::WriteLog;
use crate::model::{
    FileResult, ImportEvent, ImportSummary, OperationInfo, SaveItem, TaskEvent, TaskSummary,
    TrackId,
};
use crate::rename::{self, Preview, Rule};
use crate::save;
use crate::session::{Session, lock};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::State;
use tauri::ipc::Channel;

pub struct AppState {
    session: Arc<Mutex<Session>>,
    cancel: Arc<AtomicBool>,
    /// Set while an import, save or undo runs; only one runs at a time.
    busy: Arc<AtomicBool>,
    /// Opened at startup in the app's log folder (`writes.log`).
    pub log: Arc<WriteLog>,
    /// Newest Power Rename preview request; older ones stop early.
    preview_seq: Arc<AtomicU64>,
    /// The app cache folder (thumbnails, downloads, undo pictures), set at startup.
    pub cache: Arc<std::sync::OnceLock<PathBuf>>,
    /// The app config folder (settings), set at startup.
    pub config: Arc<std::sync::OnceLock<PathBuf>>,
    /// Set while a cover search runs; one at a time.
    searching: Arc<AtomicBool>,
    search_cancel: Arc<AtomicBool>,
    http_limits: crate::search::Limits,
    /// Image requests decoded at once, so fast scrolling cannot flood the backend.
    pub image_slots: Arc<tokio::sync::Semaphore>,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            session: Default::default(),
            cancel: Default::default(),
            busy: Default::default(),
            log: Default::default(),
            preview_seq: Default::default(),
            cache: Default::default(),
            config: Default::default(),
            searching: Default::default(),
            search_cancel: Default::default(),
            http_limits: Default::default(),
            image_slots: Arc::new(tokio::sync::Semaphore::new(4)),
        }
    }
}

impl AppState {
    pub fn cache_dir(&self) -> PathBuf {
        self.cache
            .get()
            .cloned()
            .unwrap_or_else(|| std::env::temp_dir().join("attag-cache"))
    }

    /// Answers a `cover:` request: `thumb/<id>/<hash>[/<size>]`, `full/<id>/<hash>` or
    /// `cand/<key>`. The hash only names the picture so a changed cover gets a new URL.
    pub fn image(&self, path: &str) -> Option<(Vec<u8>, &'static str)> {
        let path = path
            .trim_start_matches('/')
            .replace("%2F", "/")
            .replace("%2f", "/");
        let parts: Vec<&str> = path.split('/').collect();
        let file = |id: &str| {
            let id: TrackId = id.parse().ok()?;
            lock(&self.session).get(id).map(|r| r.path.clone())
        };
        let hex = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_hexdigit());
        let cache = self.cache_dir();
        match parts.as_slice() {
            ["thumb", id, hash, size @ ..] if hex(hash) && size.len() <= 1 => {
                let size = crate::cover::thumb_size(size.first().copied())?;
                let path = file(id);
                let bytes = crate::cover::thumbnail(&cache, hash, size, || {
                    crate::cover::shown_bytes(path.as_deref())
                })
                .ok()?;
                Some((bytes, "image/jpeg"))
            }
            ["candthumb", key] if hex(key) => {
                let bytes = crate::cover::thumbnail(&cache, key, crate::cover::TILE_THUMB, || {
                    let body = crate::search::cached_body(&cache, key).ok_or("not cached")?;
                    Ok((body, (*key).to_owned()))
                })
                .ok()?;
                Some((bytes, "image/jpeg"))
            }
            ["full", id, _] => {
                let pic = crate::cover::read_shown(&file(id)?).ok()??;
                let mime = crate::cover::mime_of(pic.data());
                Some((pic.into_data(), mime))
            }
            ["cand", key] if hex(key) => {
                let body = crate::search::cached_body(&cache, key)?;
                let mime = crate::cover::mime_of(&body);
                Some((body, mime))
            }
            _ => None,
        }
    }
}

/// Clears the busy flag however the task ends.
struct Running(Arc<AtomicBool>);
impl Drop for Running {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

#[tauri::command]
pub async fn import_paths(
    paths: Vec<PathBuf>,
    on_event: Channel<ImportEvent>,
    state: State<'_, AppState>,
) -> Result<ImportSummary, AppError> {
    // A send only fails if the window is gone; the task then just finishes quietly.
    background(&state, move |session, cancel| {
        import::run(session, &paths, cancel, |e| drop(on_event.send(e)))
    })
    .await
}

/// Runs a long task on a blocking thread, one at a time.
async fn background<T: Send + 'static>(
    state: &AppState,
    task: impl FnOnce(&Mutex<Session>, &AtomicBool) -> T + Send + 'static,
) -> Result<T, AppError> {
    if state.busy.swap(true, Ordering::SeqCst) {
        return Err(AppError::Busy);
    }
    let running = Running(state.busy.clone());
    state.cancel.store(false, Ordering::SeqCst);
    let (session, cancel) = (state.session.clone(), state.cancel.clone());
    tauri::async_runtime::spawn_blocking(move || {
        let _running = running;
        task(&session, &cancel)
    })
    .await
    .map_err(|e| AppError::Task(e.to_string()))
}

#[tauri::command]
pub async fn save_tags(
    items: Vec<SaveItem>,
    safe: bool,
    on_event: Channel<TaskEvent>,
    state: State<'_, AppState>,
) -> Result<TaskSummary, AppError> {
    let log = state.log.clone();
    background(&state, move |session, cancel| {
        save::save(session, &items, safe, cancel, &log, |e| {
            drop(on_event.send(e))
        })
    })
    .await
}

/// Undoes the operation `id`, which must be the newest one (`Stale` otherwise).
#[tauri::command]
pub async fn undo_operation(
    id: u64,
    safe: bool,
    on_event: Channel<TaskEvent>,
    state: State<'_, AppState>,
) -> Result<TaskSummary, AppError> {
    let log = state.log.clone();
    background(&state, move |session, _| {
        save::undo(session, id, safe, &log, |e| drop(on_event.send(e)))
    })
    .await?
    .ok_or(AppError::Stale)
}

#[tauri::command]
pub fn history_list(state: State<'_, AppState>) -> Vec<OperationInfo> {
    lock(&state.session).history()
}

#[tauri::command]
pub async fn reload_tracks(
    ids: Vec<TrackId>,
    state: State<'_, AppState>,
) -> Result<Vec<FileResult>, AppError> {
    background(&state, move |session, _| save::reload(session, &ids)).await
}

#[tauri::command]
pub fn cancel_task(state: State<'_, AppState>) {
    state.cancel.store(true, Ordering::SeqCst);
}

#[tauri::command]
pub fn remove_tracks(ids: Vec<TrackId>, state: State<'_, AppState>) {
    lock(&state.session).remove(&ids);
}

#[tauri::command]
pub fn clear_tracks(state: State<'_, AppState>) {
    lock(&state.session).clear();
}

/// Evaluates a Power Rename rule on rows. `seq` orders requests: a newer one
/// makes this return `None` early. Runs beside other tasks; it only reads.
#[tauri::command]
pub async fn rename_preview(
    rule: Rule,
    ids: Vec<TrackId>,
    edits: Vec<SaveItem>,
    seq: u64,
    state: State<'_, AppState>,
) -> Result<Option<Preview>, AppError> {
    let edits = edits_by_row(edits);
    state.preview_seq.fetch_max(seq, Ordering::SeqCst);
    let (session, latest) = (state.session.clone(), state.preview_seq.clone());
    tauri::async_runtime::spawn_blocking(move || {
        rename::preview(&session, &rule, &ids, &edits, &|| {
            latest.load(Ordering::Relaxed) == seq
        })
    })
    .await
    .map_err(|e| AppError::Task(e.to_string()))
}

fn edits_by_row(items: Vec<SaveItem>) -> rename::Edits {
    items.into_iter().map(|i| (i.id, i.edits)).collect()
}

/// Apply rename: recomputes the rule in Rust and renames files on disk.
#[tauri::command]
pub async fn rename_apply(
    rule: Rule,
    ids: Vec<TrackId>,
    edits: Vec<SaveItem>,
    expected: std::collections::HashMap<TrackId, String>,
    on_event: Channel<TaskEvent>,
    state: State<'_, AppState>,
) -> Result<TaskSummary, AppError> {
    let log = state.log.clone();
    background(&state, move |session, _| {
        rename::apply(
            session,
            &rule,
            &ids,
            &edits_by_row(edits),
            &expected,
            &log,
            |e| drop(on_event.send(e)),
        )
    })
    .await?
}

impl AppState {
    fn settings_path(&self) -> Option<PathBuf> {
        self.config.get().map(|d| d.join("settings.json"))
    }
}

/// The saved settings, or `null` (defaults) when there are none or they are unreadable.
#[tauri::command]
pub async fn settings_load(state: State<'_, AppState>) -> Result<serde_json::Value, AppError> {
    let Some(path) = state.settings_path() else {
        return Ok(serde_json::Value::Null);
    };
    tauri::async_runtime::spawn_blocking(move || crate::settings::load(&path))
        .await
        .map_err(|e| AppError::Task(e.to_string()))?
        .map_err(|e| AppError::Settings(format!("settings.json cannot be read: {e}")))
}

#[tauri::command]
pub async fn settings_save(
    settings: serde_json::Value,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let Some(path) = state.settings_path() else {
        return Err(AppError::Settings("the app has no config folder".into()));
    };
    tauri::async_runtime::spawn_blocking(move || crate::settings::save(&path, &settings))
        .await
        .map_err(|e| AppError::Task(e.to_string()))?
        .map_err(|e| AppError::Settings(e.to_string()))
}

/// Size, dimensions and format of the cover a row shows; `None` without one.
#[tauri::command]
pub async fn cover_info(
    id: TrackId,
    state: State<'_, AppState>,
) -> Result<Option<crate::cover::ImageInfo>, AppError> {
    let path = lock(&state.session).get(id).map(|r| r.path.clone());
    let Some(path) = path else { return Ok(None) };
    tauri::async_runtime::spawn_blocking(move || {
        crate::cover::read_shown(&path)
            .ok()
            .flatten()
            .and_then(|p| crate::cover::image_info(p.data()).ok())
    })
    .await
    .map_err(|e| AppError::Task(e.to_string()))
}

/// Searches covers for the rows' albums. Runs beside other tasks (it writes
/// nothing); one search at a time.
#[tauri::command]
pub async fn cover_search(
    ids: Vec<TrackId>,
    max_dim: u32,
    on_event: Channel<crate::search::SearchEvent>,
    state: State<'_, AppState>,
) -> Result<crate::search::SearchSummary, AppError> {
    use crate::search::{self, SearchEvent};
    if state.searching.swap(true, Ordering::SeqCst) {
        return Err(AppError::Busy);
    }
    let _running = Running(state.searching.clone());
    state.search_cancel.store(false, Ordering::SeqCst);
    let (groups, skipped) = {
        let s = lock(&state.session);
        let tracks: Vec<_> = ids
            .iter()
            .filter_map(|&id| s.get(id).map(|r| r.track.clone()))
            .collect();
        search::group(&tracks)
    };
    let emit = |e| drop(on_event.send(e));
    emit(SearchEvent::Groups {
        groups: groups.clone(),
        skipped,
    });
    let http = search::Http::sharing(state.cache_dir(), state.http_limits.clone())
        .map_err(AppError::Task)?;
    let summary = search::search(&http, &groups, max_dim, &state.search_cancel, emit).await;
    emit(SearchEvent::Finished {
        summary: summary.clone(),
    });
    Ok(summary)
}

#[tauri::command]
pub fn cover_search_cancel(state: State<'_, AppState>) {
    state.search_cancel.store(true, Ordering::SeqCst);
}

/// Sets or removes front covers; one journaled operation.
#[tauri::command]
pub async fn cover_write(
    items: Vec<crate::cover::CoverItem>,
    embed: crate::cover::Embed,
    safe: bool,
    on_event: Channel<TaskEvent>,
    state: State<'_, AppState>,
) -> Result<TaskSummary, AppError> {
    let (log, cache) = (state.log.clone(), state.cache_dir());
    background(&state, move |session, cancel| {
        crate::cover::write_covers(session, &items, embed, &cache, safe, cancel, &log, |e| {
            drop(on_event.send(e))
        })
    })
    .await
}
