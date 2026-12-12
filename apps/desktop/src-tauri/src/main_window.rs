//! A janela principal (`main`), definida em `tauri.conf.json`.
//!
//! Fechar a janela (o X da barra de título ou `Alt+F4`) só a esconde: o app segue
//! na bandeja, com o sidecar e os turnos em andamento. "Sair" na bandeja encerra
//! de verdade. Na primeira vez que a janela se esconde, uma notificação do
//! sistema avisa que o app continua na bandeja.

use std::path::Path;

use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_notification::NotificationExt;

pub const LABEL: &str = "main";

/// Arquivo que marca que o aviso "continua na bandeja" já apareceu uma vez.
const HIDDEN_HINT_MARKER: &str = "tray-hint-shown";

/// Traz a janela principal para a frente (bandeja, segunda instância, deep link).
pub fn show<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Esconde a janela principal na bandeja (no lugar de fechar) e, na primeira vez,
/// avisa por notificação que o app continua rodando.
pub fn hide_to_tray<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.hide();
    }
    let Ok(dir) = app.path().app_local_data_dir() else {
        return;
    };
    if !first_time(&dir) {
        return;
    }
    let body = crate::tray::hidden_text(app);
    if let Err(error) = app
        .notification()
        .builder()
        .title("disruptive")
        .body(body)
        .show()
    {
        eprintln!("bandeja: a notificação não saiu ({error})");
    }
}

/// `true` só na primeira chamada para `dir` (em toda a vida da instalação): grava
/// um marcador. Se não der para gravar, não avisa, para não repetir a cada vez.
fn first_time(dir: &Path) -> bool {
    let marker = dir.join(HIDDEN_HINT_MARKER);
    if marker.exists() {
        return false;
    }
    std::fs::create_dir_all(dir).is_ok() && std::fs::write(&marker, b"").is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hint_only_the_first_time() {
        let dir = std::env::temp_dir().join(format!(
            "disruptive-tray-hint-{}-{}",
            std::process::id(),
            crate::sidecar::new_token().unwrap()
        ));
        assert!(first_time(&dir));
        assert!(!first_time(&dir));
        assert!(dir.join(HIDDEN_HINT_MARKER).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
