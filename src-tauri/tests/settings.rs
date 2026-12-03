mod common;

use attag_lib::settings::{self, WindowState};
use common::TempDir;
use serde_json::json;

#[test]
fn settings_round_trip_and_bad_files_mean_defaults() {
    let dir = TempDir::new();
    let path = dir.path().join("config").join("settings.json");
    assert_eq!(settings::load(&path).unwrap(), json!(null), "missing file");
    let value = json!({ "version": 1, "theme": "dark", "presets": [{ "name": "x" }] });
    settings::save(&path, &value).unwrap();
    assert_eq!(settings::load(&path).unwrap(), value);
    std::fs::write(&path, b"{ \"theme\": ").unwrap();
    assert_eq!(settings::load(&path).unwrap(), json!(null), "corrupt file");
    std::fs::write(&path, [0xff, 0xfe, 0x00]).unwrap();
    assert_eq!(settings::load(&path).unwrap(), json!(null), "not text");
    // A file that exists but cannot be read may hold real settings: an error, so nothing overwrites it.
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o000)).unwrap();
    if std::fs::read(&path).is_err() {
        assert!(settings::load(&path).is_err(), "unreadable");
    }
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
}

#[test]
fn window_state_round_trips_and_rejects_nonsense() {
    let dir = TempDir::new();
    let path = dir.path().join("window.json");
    assert_eq!(settings::load_window(&path), None);
    let w = WindowState {
        width: 1000.0,
        height: 700.0,
        x: 40.0,
        y: 60.0,
        maximized: false,
    };
    settings::save_window(&path, &w).unwrap();
    assert_eq!(settings::load_window(&path), Some(w));
    std::fs::write(&path, br#"{"width": 10, "height": 700, "x": 0, "y": 0}"#).unwrap();
    assert_eq!(settings::load_window(&path), None, "too small");
    std::fs::write(&path, b"garbage").unwrap();
    assert_eq!(settings::load_window(&path), None);
}

#[test]
fn a_window_off_every_screen_is_not_restored_there() {
    let screens = [(0.0, 0.0, 1440.0, 900.0), (1440.0, 0.0, 1920.0, 1080.0)];
    assert!(settings::on_screen(100.0, 100.0, 800.0, &screens));
    assert!(
        settings::on_screen(2000.0, 500.0, 800.0, &screens),
        "second screen"
    );
    assert!(
        !settings::on_screen(4000.0, 100.0, 800.0, &screens),
        "screen unplugged"
    );
    assert!(
        !settings::on_screen(100.0, 2000.0, 800.0, &screens),
        "below every screen"
    );
    assert!(
        !settings::on_screen(-750.0, 100.0, 800.0, &screens),
        "only 50 px visible"
    );
}

#[test]
fn a_restored_window_fits_the_screen_it_opens_on() {
    let laptop = [(0.0, 0.0, 1440.0, 900.0)];
    // Saved on an external monitor that is gone: centred, and no bigger than the laptop screen.
    let big = WindowState {
        width: 2500.0,
        height: 1400.0,
        x: 1500.0,
        y: 100.0,
        maximized: false,
    };
    assert_eq!(settings::fit(&big, &laptop), (1440.0, 900.0, None));
    // On screen and small enough: kept as it was.
    let ok = WindowState {
        width: 1000.0,
        height: 700.0,
        x: 40.0,
        y: 60.0,
        maximized: false,
    };
    assert_eq!(
        settings::fit(&ok, &laptop),
        (1000.0, 700.0, Some((40.0, 60.0)))
    );
    // Taller than the screen: as tall as the screen, moved to its top.
    let tall = WindowState {
        width: 1000.0,
        height: 1200.0,
        x: 40.0,
        y: 100.0,
        maximized: false,
    };
    assert_eq!(
        settings::fit(&tall, &laptop),
        (1000.0, 900.0, Some((40.0, 0.0)))
    );
    // Near the bottom edge: moved up whole, not shrunk.
    let low = WindowState {
        width: 1000.0,
        height: 760.0,
        x: 40.0,
        y: 850.0,
        maximized: false,
    };
    assert_eq!(
        settings::fit(&low, &laptop),
        (1000.0, 760.0, Some((40.0, 140.0)))
    );
    // No screen information: left as saved.
    assert_eq!(settings::fit(&ok, &[]), (1000.0, 700.0, Some((40.0, 60.0))));
}
