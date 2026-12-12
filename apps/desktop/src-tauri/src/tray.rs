//! Ícone na bandeja com "Abrir" e "Sair".
//!
//! O Rust não tem i18n: os rótulos nascem em pt-BR (o idioma padrão) e a web
//! troca pelos do idioma da interface com o comando [`tray_set_labels`].

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{App, Manager, State, Wry};

use crate::main_window;

const ID_OPEN: &str = "open";
const ID_QUIT: &str = "quit";
const MAX_LABEL: usize = 64;

pub struct TrayMenu {
    open: MenuItem<Wry>,
    quit: MenuItem<Wry>,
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

    app.manage(TrayMenu { open, quit });
    Ok(())
}

fn valid_label(label: &str) -> bool {
    let trimmed = label.trim();
    !trimmed.is_empty()
        && trimmed.chars().count() <= MAX_LABEL
        && !trimmed.chars().any(char::is_control)
}

/// A web manda os rótulos traduzidos ("Abrir" e "Sair") ao trocar o idioma.
#[tauri::command]
pub fn tray_set_labels(
    state: State<'_, TrayMenu>,
    open: String,
    quit: String,
) -> Result<(), String> {
    if !valid_label(&open) || !valid_label(&quit) {
        return Err("rótulo inválido".to_string());
    }
    state
        .open
        .set_text(open.trim())
        .map_err(|err| err.to_string())?;
    state
        .quit
        .set_text(quit.trim())
        .map_err(|err| err.to_string())?;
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
}
