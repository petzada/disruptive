//! Casca desktop do disruptive (Tauri 2). O Rust fica fino: janela, bandeja,
//! deep link, notificações e cofre do sistema. A interface é o `apps/web`.

mod commands;
mod deep_link;
mod main_window;
mod smoke;
mod tray;
pub mod vault;

use tauri::webview::PageLoadEvent;
use tauri_plugin_window_state::StateFlags;

/// Monta e roda o app. Devolve o código de saída do processo.
pub fn run() -> i32 {
    let smoke = smoke::enabled();
    vault::init();

    let mut builder = tauri::Builder::default();

    // A instância única vem primeiro: uma segunda abertura (por exemplo, um
    // `disruptive://` clicado no navegador) passa os argumentos à instância
    // aberta, que entrega o link ao plugin de deep link e vem para a frente.
    // No teste de fumaça fica de fora, para não "passar" só por achar o app aberto.
    if !smoke {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            main_window::show(app);
        }));
    }

    let app = builder
        .plugin(tauri_plugin_deep_link::init())
        .plugin(
            tauri_plugin_window_state::Builder::default()
                // Só tamanho, posição e estado; a moldura e a visibilidade vêm da configuração.
                .with_state_flags(
                    StateFlags::SIZE
                        | StateFlags::POSITION
                        | StateFlags::MAXIMIZED
                        | StateFlags::FULLSCREEN,
                )
                .build(),
        )
        .plugin(tauri_plugin_notification::init())
        .invoke_handler(tauri::generate_handler![
            commands::vault_set,
            commands::vault_has,
            commands::vault_delete,
            tray::tray_set_labels,
        ])
        .on_page_load(move |webview, payload| {
            if smoke && payload.event() == PageLoadEvent::Finished {
                smoke::page_loaded(webview, payload.url());
            }
        })
        .setup(move |app| {
            tray::setup(app)?;
            deep_link::setup(app.handle(), !smoke);
            if smoke {
                smoke::start_watchdog(app.handle().clone());
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("falha ao montar o app Tauri");

    // Fechar a janela principal encerra o app (o padrão do Tauri quando a última
    // janela fecha). Esconder na bandeja fica para depois, se o produto pedir.
    app.run_return(|_, _| {})
}
