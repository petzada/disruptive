//! A janela principal (`main`), definida em `tauri.conf.json`.

use tauri::{AppHandle, Manager, Runtime};

pub const LABEL: &str = "main";

/// Traz a janela principal para a frente (bandeja, segunda instância, deep link).
pub fn show<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}
