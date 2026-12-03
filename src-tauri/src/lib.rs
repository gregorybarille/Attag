mod commands;
pub mod cover;
pub mod error;
pub mod import;
pub mod log;
pub mod model;
pub mod read;
pub mod rename;
pub mod save;
pub mod scan;
pub mod search;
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
            if let Ok(dir) = app.path().app_cache_dir() {
                crate::cover::clean_undo(&dir);
                let _ = app.state::<commands::AppState>().cache.set(dir);
            }
            Ok(())
        })
        .register_asynchronous_uri_scheme_protocol("cover", |ctx, request, responder| {
            use tauri::Manager;
            let app = ctx.app_handle().clone();
            let path = request.uri().path().to_owned();
            tauri::async_runtime::spawn(async move {
                let state = app.state::<commands::AppState>();
                let slots = state.image_slots.clone();
                let _slot = slots.acquire().await;
                let app2 = app.clone();
                let found = tauri::async_runtime::spawn_blocking(move || {
                    app2.state::<commands::AppState>().image(&path)
                })
                .await
                .ok()
                .flatten();
                let response = match found {
                    // URLs name the picture's hash, so a response never goes stale.
                    Some((body, mime)) => tauri::http::Response::builder()
                        .header("Content-Type", mime)
                        .header("Cache-Control", "max-age=31536000, immutable")
                        .body(body),
                    None => tauri::http::Response::builder()
                        .status(404)
                        .body(Vec::new()),
                };
                if let Ok(r) = response {
                    responder.respond(r);
                }
            });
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
            commands::cover_info,
            commands::cover_search,
            commands::cover_search_cancel,
            commands::cover_write,
        ])
        .run(tauri::generate_context!());
    if let Err(e) = result {
        eprintln!("Attag failed to start: {e}");
        std::process::exit(1);
    }
}
