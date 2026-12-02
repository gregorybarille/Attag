use crate::error::AppError;
use crate::import;
use crate::model::{ImportEvent, ImportSummary, TrackId};
use crate::session::{Session, lock};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::State;
use tauri::ipc::Channel;

#[derive(Default)]
pub struct AppState {
    session: Arc<Mutex<Session>>,
    cancel: Arc<AtomicBool>,
    importing: Arc<AtomicBool>,
}

/// Clears the "import running" flag however the import ends.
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
    if state.importing.swap(true, Ordering::SeqCst) {
        return Err(AppError::Busy);
    }
    let running = Running(state.importing.clone());
    state.cancel.store(false, Ordering::SeqCst);
    let (session, cancel) = (state.session.clone(), state.cancel.clone());
    tauri::async_runtime::spawn_blocking(move || {
        let _running = running;
        // A send only fails if the window is gone; the import then just finishes quietly.
        import::run(&session, &paths, &cancel, |e| drop(on_event.send(e)))
    })
    .await
    .map_err(|e| AppError::Task(e.to_string()))
}

#[tauri::command]
pub fn cancel_import(state: State<'_, AppState>) {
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
