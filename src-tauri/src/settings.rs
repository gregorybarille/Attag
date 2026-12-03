//! Settings kept between launches, in the app config folder.
//!
//! `settings.json` belongs to the frontend: Rust stores and returns it without
//! reading its fields, and the frontend checks every value. `window.json`
//! holds the window's size and position, written by Rust when the window
//! closes or the app quits. A missing or corrupt file means defaults; a
//! settings file that exists but cannot be read is reported, never replaced.

use serde::{Deserialize, Serialize};
use std::path::Path;

/// The frontend's settings, or `null` when there are none or the file is
/// corrupt. A file that exists but cannot be read is an error: it may hold
/// real settings, so the frontend then saves nothing over it.
pub fn load(path: &Path) -> std::io::Result<serde_json::Value> {
    match std::fs::read(path) {
        Ok(b) => Ok(serde_json::from_slice(&b).unwrap_or(serde_json::Value::Null)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(serde_json::Value::Null),
        Err(e) => Err(e),
    }
}

/// Written atomically, so a crash mid-write leaves the old file.
pub fn save(path: &Path, value: &serde_json::Value) -> std::io::Result<()> {
    let bytes = serde_json::to_vec_pretty(value).map_err(std::io::Error::other)?;
    crate::cover::write_atomic(path, &bytes)
}

/// Window geometry in logical pixels.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct WindowState {
    pub width: f64,
    pub height: f64,
    pub x: f64,
    pub y: f64,
    #[serde(default)]
    pub maximized: bool,
}

pub fn load_window(path: &Path) -> Option<WindowState> {
    let w: WindowState = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    let sane = |v: f64| v.is_finite() && v.abs() < 100_000.0;
    (sane(w.x)
        && sane(w.y)
        && sane(w.width)
        && sane(w.height)
        && w.width >= 200.0
        && w.height >= 150.0)
        .then_some(w)
}

pub fn save_window(path: &Path, w: &WindowState) -> std::io::Result<()> {
    let bytes = serde_json::to_vec_pretty(w).map_err(std::io::Error::other)?;
    crate::cover::write_atomic(path, &bytes)
}

/// Whether a window whose top-left corner is at (x, y) shows at least its
/// title bar on one of the screens, given as (x, y, width, height) rectangles.
pub fn on_screen(x: f64, y: f64, width: f64, screens: &[(f64, f64, f64, f64)]) -> bool {
    screens.iter().any(|&(sx, sy, sw, sh)| {
        let visible = (x + width).min(sx + sw) - x.max(sx);
        y >= sy && y < sy + sh - 40.0 && visible >= 100.0
    })
}

/// Size and position for a restored window: the saved place if it is still
/// on a screen (moved up if it would run off the bottom), else `None` (centre
/// it); the size no bigger than that screen.
pub fn fit(w: &WindowState, screens: &[(f64, f64, f64, f64)]) -> (f64, f64, Option<(f64, f64)>) {
    let at = screens
        .iter()
        .find(|s| on_screen(w.x, w.y, w.width, std::slice::from_ref(s)));
    match (at, screens.first()) {
        (Some(&(_, sy, sw, sh)), _) => {
            // Moved up rather than shrunk, so a window saved near the bottom keeps its size.
            let height = w.height.min(sh);
            (
                w.width.min(sw),
                height,
                Some((w.x, w.y.min(sy + sh - height).max(sy))),
            )
        }
        (None, Some(&(_, _, sw, sh))) => (w.width.min(sw), w.height.min(sh), None),
        (None, None) => (w.width, w.height, Some((w.x, w.y))),
    }
}
