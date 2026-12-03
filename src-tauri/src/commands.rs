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

#[derive(Default)]
pub struct AppState {
    session: Arc<Mutex<Session>>,
    cancel: Arc<AtomicBool>,
    /// Set while an import, save or undo runs; only one runs at a time.
    busy: Arc<AtomicBool>,
    /// Opened at startup in the app's log folder (`writes.log`).
    pub log: Arc<WriteLog>,
    /// Newest Power Rename preview request; older ones stop early.
    preview_seq: Arc<AtomicU64>,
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
    seq: u64,
    state: State<'_, AppState>,
) -> Result<Option<Preview>, AppError> {
    state.preview_seq.fetch_max(seq, Ordering::SeqCst);
    let (session, latest) = (state.session.clone(), state.preview_seq.clone());
    tauri::async_runtime::spawn_blocking(move || {
        rename::preview(&session, &rule, &ids, &|| {
            latest.load(Ordering::Relaxed) == seq
        })
    })
    .await
    .map_err(|e| AppError::Task(e.to_string()))
}

/// Apply rename: recomputes the rule in Rust and renames files on disk.
#[tauri::command]
pub async fn rename_apply(
    rule: Rule,
    ids: Vec<TrackId>,
    expected: std::collections::HashMap<TrackId, String>,
    on_event: Channel<TaskEvent>,
    state: State<'_, AppState>,
) -> Result<TaskSummary, AppError> {
    let log = state.log.clone();
    background(&state, move |session, _| {
        rename::apply(session, &rule, &ids, &expected, &log, |e| {
            drop(on_event.send(e))
        })
    })
    .await?
}
