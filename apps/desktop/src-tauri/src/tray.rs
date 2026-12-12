//! Ícone na bandeja com "Abrir" e "Sair". "Abrir" e o clique esquerdo no ícone
//! trazem a janela de volta; "Sair" encerra o app (e o sidecar, no `RunEvent::Exit`).
//!
//! O Rust não tem i18n: os rótulos e o texto do aviso "continua na bandeja" nascem
//! em pt-BR (o idioma padrão) e a web troca pelos do idioma da interface com o
//! comando [`tray_set_labels`].

use std::sync::Mutex;

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{App, AppHandle, Manager, Runtime, State, Wry};

use crate::main_window;

const ID_OPEN: &str = "open";
const ID_QUIT: &str = "quit";
const MAX_LABEL: usize = 64;
const MAX_HIDDEN_TEXT: usize = 200;
const DEFAULT_HIDDEN_TEXT: &str = "O disruptive continua rodando na bandeja";

pub struct TrayMenu {
    open: MenuItem<Wry>,
    quit: MenuItem<Wry>,
    /// Corpo da notificação da primeira vez que a janela se esconde.
    hidden: Mutex<String>,
}

/// O texto do aviso "continua na bandeja", no idioma da interface.
pub fn hidden_text<R: Runtime>(app: &AppHandle<R>) -> String {
    app.try_state::<TrayMenu>()
        .map(|menu| {
            menu.hidden
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
        })
        .unwrap_or_else(|| DEFAULT_HIDDEN_TEXT.to_string())
}

pub fn setup(app: &App) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, ID_OPEN, "Abrir", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, ID_QUIT, "Sair", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quit])?;

    let mut tray = TrayIconBuilder::with_id("main")
        .tooltip("disruptive")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            ID_OPEN => main_window::show(app),
            ID_QUIT => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                main_window::show(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;

    app.manage(TrayMenu {
        open,
        quit,
        hidden: Mutex::new(DEFAULT_HIDDEN_TEXT.to_string()),
    });
    Ok(())
}

fn valid_text(text: &str, max: usize) -> bool {
    let trimmed = text.trim();
    !trimmed.is_empty() && trimmed.chars().count() <= max && !trimmed.chars().any(char::is_control)
}

fn valid_label(label: &str) -> bool {
    valid_text(label, MAX_LABEL)
}

/// A web manda os rótulos traduzidos ("Abrir" e "Sair") e o texto do aviso
/// "continua na bandeja" (`hidden`, opcional) ao abrir e ao trocar o idioma.
#[tauri::command]
pub fn tray_set_labels(
    state: State<'_, TrayMenu>,
    open: String,
    quit: String,
    hidden: Option<String>,
) -> Result<(), String> {
    if !valid_label(&open) || !valid_label(&quit) {
        return Err("rótulo inválido".to_string());
    }
    if let Some(hidden) = &hidden {
        if !valid_text(hidden, MAX_HIDDEN_TEXT) {
            return Err("texto do aviso inválido".to_string());
        }
    }
    state
        .open
        .set_text(open.trim())
        .map_err(|err| err.to_string())?;
    state
        .quit
        .set_text(quit.trim())
        .map_err(|err| err.to_string())?;
    if let Some(hidden) = hidden {
        *state.hidden.lock().unwrap_or_else(|e| e.into_inner()) = hidden.trim().to_string();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_labels() {
        assert!(valid_label("Open"));
        assert!(valid_label("  Sair "));
        assert!(!valid_label(""));
        assert!(!valid_label("   "));
        assert!(!valid_label("a\nb"));
        assert!(!valid_label(&"x".repeat(MAX_LABEL + 1)));
    }

    #[test]
    fn validates_the_hidden_text() {
        assert!(valid_text(DEFAULT_HIDDEN_TEXT, MAX_HIDDEN_TEXT));
        assert!(valid_text(
            "disruptive is still running in the tray",
            MAX_HIDDEN_TEXT
        ));
        assert!(!valid_text("", MAX_HIDDEN_TEXT));
        assert!(!valid_text("a\u{7}b", MAX_HIDDEN_TEXT));
        assert!(!valid_text(
            &"x".repeat(MAX_HIDDEN_TEXT + 1),
            MAX_HIDDEN_TEXT
        ));
    }
}
