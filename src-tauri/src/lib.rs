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
pub mod settings;
pub mod write;

pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(commands::AppState::default());
    // Only macOS gets a menu, as with Tauri's default: on Linux one would add a menu bar whose
    // Undo item takes Ctrl+Z away from the app's own undo.
    #[cfg(target_os = "macos")]
    let builder = builder.menu(menu).on_menu_event(|app, event| {
        use tauri::Manager;
        if event.id() == QUIT {
            // Closing goes through the window's close request, where unsaved edits and
            // running writes are asked about first; the app quits once the window is gone.
            match app.get_webview_window("main") {
                Some(w) => drop(w.close()),
                None => app.exit(0),
            }
        }
    });
    let result = builder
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
            if let Ok(dir) = app.path().app_config_dir() {
                restore_window(app, &dir.join("window.json"));
                let _ = app.state::<commands::AppState>().config.set(dir);
            }
            // The window starts hidden so a restored size does not flash; it is shown whatever happens.
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
            }
            if let Ok(dir) = app.path().app_cache_dir() {
                crate::cover::clean_undo(&dir);
                // Off the main thread: thousands of files may be checked.
                let (http, thumbs) = (dir.join("http"), dir.join("thumbs"));
                std::thread::spawn(move || {
                    crate::cover::prune(&http, crate::search::MAX_AGE);
                    crate::cover::prune(&thumbs, std::time::Duration::from_secs(90 * 24 * 3600));
                });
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
            commands::clear_tracks,
            commands::rename_preview,
            commands::rename_apply,
            commands::cover_info,
            commands::cover_search,
            commands::cover_search_cancel,
            commands::cover_write,
            commands::settings_load,
            commands::settings_save,
        ])
        .build(tauri::generate_context!())
        .map(|app| {
            // Saved when the window is asked to close and when the app quits (Attag's Quit item closes the window first).
            app.run(|handle, event| {
                use tauri::Manager;
                let closing = matches!(
                    event,
                    tauri::RunEvent::ExitRequested { .. }
                        | tauri::RunEvent::Exit
                        | tauri::RunEvent::WindowEvent {
                            event: tauri::WindowEvent::CloseRequested { .. },
                            ..
                        }
                );
                if let (true, Some(w), Ok(dir)) = (
                    closing,
                    handle.get_webview_window("main"),
                    handle.path().app_config_dir(),
                ) {
                    remember_window(&w, &dir.join("window.json"));
                }
            })
        });
    if let Err(e) = result {
        eprintln!("Attag failed to start: {e}");
        std::process::exit(1);
    }
}

#[cfg(target_os = "macos")]
const QUIT: &str = "quit";

/// Tauri's default menu, with its Quit item replaced by one that closes the window. The standard
/// item (Cmd+Q) makes macOS terminate the app at once, with no close request the app could stop,
/// so unsaved edits were lost without a question.
#[cfg(target_os = "macos")]
fn menu<R: tauri::Runtime>(handle: &tauri::AppHandle<R>) -> tauri::Result<tauri::menu::Menu<R>> {
    use tauri::menu::{Menu, MenuItem};
    let menu = Menu::default(handle)?;
    if let Some(app_menu) = menu.items()?.first().and_then(|i| i.as_submenu().cloned()) {
        // Quit is the app menu's last item in tauri 2.13's default menu.
        if let Some(quit) = app_menu.items()?.last() {
            app_menu.remove(quit)?;
        }
        let name = &handle.package_info().name;
        app_menu.append(&MenuItem::with_id(
            handle,
            QUIT,
            format!("Quit {name}"),
            true,
            Some("CmdOrCtrl+Q"),
        )?)?;
    }
    Ok(menu)
}

/// Puts the window back where it was left, if that place is still on a screen.
fn restore_window(app: &tauri::App, path: &std::path::Path) {
    use tauri::Manager;
    let (Some(w), Some(saved)) = (app.get_webview_window("main"), settings::load_window(path))
    else {
        return;
    };
    let screens: Vec<_> = w
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| {
            let s = m.scale_factor();
            let (p, z) = (m.position(), m.size());
            (
                p.x as f64 / s,
                p.y as f64 / s,
                z.width as f64 / s,
                z.height as f64 / s,
            )
        })
        .collect();
    let (width, height, at) = settings::fit(&saved, &screens);
    let _ = w.set_size(tauri::LogicalSize::new(width, height));
    match at {
        Some((x, y)) => drop(w.set_position(tauri::LogicalPosition::new(x, y))),
        None => drop(w.center()),
    }
    if saved.maximized {
        let _ = w.maximize();
    }
}

/// Saves the window's size and position. A maximized window keeps the size
/// it had before (if one was saved), so un-maximizing after a relaunch restores it.
fn remember_window<R: tauri::Runtime>(w: &tauri::WebviewWindow<R>, path: &std::path::Path) {
    let maximized = w.is_maximized().unwrap_or(false);
    let s = w.scale_factor().unwrap_or(1.0);
    let current = match (w.inner_size(), w.outer_position()) {
        (Ok(size), Ok(pos)) => Some(settings::WindowState {
            width: size.width as f64 / s,
            height: size.height as f64 / s,
            x: pos.x as f64 / s,
            y: pos.y as f64 / s,
            maximized,
        }),
        _ => None,
    };
    let state = match (maximized, settings::load_window(path)) {
        (true, Some(before)) => Some(settings::WindowState {
            maximized: true,
            ..before
        }),
        _ => current,
    };
    // A window already torn down at exit can report 0x0: never overwrite a good file with that.
    if let Some(state) = state.filter(|s| s.width >= 200.0 && s.height >= 150.0) {
        let _ = settings::save_window(path, &state);
    }
}
