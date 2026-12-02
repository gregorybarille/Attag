mod commands;
pub mod error;
pub mod import;
pub mod model;
pub mod read;
pub mod scan;
pub mod session;

pub fn run() {
    let result = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(commands::AppState::default())
        .invoke_handler(tauri::generate_handler![
            commands::import_paths,
            commands::cancel_import,
            commands::remove_tracks,
            commands::clear_tracks,
        ])
        .run(tauri::generate_context!());
    if let Err(e) = result {
        eprintln!("Attag failed to start: {e}");
        std::process::exit(1);
    }
}
