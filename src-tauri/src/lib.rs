mod commands;
pub mod error;
pub mod import;
pub mod log;
pub mod model;
pub mod read;
pub mod rename;
pub mod save;
pub mod scan;
pub mod session;
pub mod write;

pub fn run() {
    let result = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(commands::AppState::default())
        .setup(|app| {
            use tauri::Manager;
            // A missing log never stops the app; writes then go unlogged.
            let opened = app
                .path()
                .app_log_dir()
                .map_err(|e| e.to_string())
                .map(|dir| dir.join("writes.log"))
                .and_then(|path| {
                    let log = &app.state::<commands::AppState>().log;
                    log.open_at(&path)
                        .map_err(|e| format!("{}: {e}", path.display()))
                });
            if let Err(e) = opened {
                eprintln!("Attag: writes will not be logged ({e})");
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::import_paths,
            commands::cancel_task,
            commands::save_tags,
            commands::undo_operation,
            commands::history_list,
            commands::reload_tracks,
            commands::remove_tracks,
            commands::clear_tracks,
            commands::rename_preview,
            commands::rename_apply,
        ])
        .run(tauri::generate_context!());
    if let Err(e) = result {
        eprintln!("Attag failed to start: {e}");
        std::process::exit(1);
    }
}
