//! Casca desktop do disruptive (Tauri 2). O Rust fica fino: janela, bandeja,
//! deep link, notificações, cofre do sistema, updater e o sidecar do ade-server.
//! A interface é o `apps/web`.

pub mod bots;
mod commands;
mod deep_link;
#[cfg(windows)]
mod job;
mod main_window;
pub mod sidecar;
mod smoke;
mod tray;
mod updater;
mod updater_private;
pub mod vault;
pub mod vault_cache;

use std::sync::Arc;

use tauri::webview::PageLoadEvent;
use tauri::{Emitter, Manager, RunEvent, WindowEvent};
use tauri_plugin_window_state::StateFlags;

use crate::sidecar::{Sidecar, SidecarEvent};

/// Evento à UI a cada vez que o sidecar fica pronto (na abertura e depois de um
/// reinício), com `{ port, token }`. A porta e o token mudam a cada reinício.
pub const ADE_READY_EVENT: &str = "ade-ready";
/// Evento à UI quando o sidecar desistiu de voltar, com `{ reason }`.
pub const ADE_FAILED_EVENT: &str = "ade-failed";

#[derive(Clone, serde::Serialize)]
struct FailedPayload {
    reason: String,
}

/// Monta e roda o app. Devolve o código de saída do processo.
pub fn run() -> i32 {
    let smoke_sidecar = smoke::sidecar::enabled();
    let smoke = smoke::enabled();
    vault::init();

    let mut builder = tauri::Builder::default();

    // A instância única vem primeiro: uma segunda abertura (por exemplo, um
    // `disruptive://` clicado no navegador) passa os argumentos à instância
    // aberta, que entrega o link ao plugin de deep link e vem para a frente.
    // No teste de fumaça fica de fora, para não "passar" só por achar o app aberto.
    if !smoke && !smoke_sidecar {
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
        // "+ Projeto › Abrir pasta": seletor nativo de pasta (só `open`, pela capability).
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            commands::vault_set,
            commands::vault_has,
            commands::vault_delete,
            tray::tray_set_labels,
            commands::ade_connection,
            bots::commands::bots_status,
            bots::commands::bots_pair,
            bots::commands::bots_devices,
            bots::commands::bots_revoke,
            bots::commands::bots_unpair,
            bots::commands::bots_connect,
            bots::commands::bots_api,
            vault_cache::commands::ade_vault_status,
            vault_cache::commands::ade_vault_sync,
            vault_cache::commands::ade_vault_clear,
            updater::updater_enabled,
            updater_private::updater_private,
            updater_private::updater_check,
            updater_private::updater_download,
            updater_private::updater_install,
            updater_private::updater_close,
        ])
        // Fechar a janela principal só a esconde na bandeja; "Sair" encerra. Nos testes de
        // fumaça, não: lá o app sai pelo `app.exit`, e nada deve ficar escondido.
        .on_window_event(move |window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == main_window::LABEL && !smoke && !smoke_sidecar {
                    api.prevent_close();
                    main_window::hide_to_tray(window.app_handle());
                }
            }
        })
        .on_page_load(move |webview, payload| {
            if smoke && payload.event() == PageLoadEvent::Finished {
                smoke::page_loaded(webview, payload.url());
            }
        })
        .setup(move |app| {
            tray::setup(app)?;
            updater::setup(app.handle());
            deep_link::setup(app.handle(), !smoke && !smoke_sidecar);
            let vault_cache = vault_cache::VaultCache::new_default();
            app.manage(vault_cache.clone());
            let vault_bridge = vault_cache::bridge::VaultBridge::start(vault_cache.clone()).ok();
            let bridge_info = vault_bridge.as_ref().map(|b| b.info());
            if let Some(bridge) = vault_bridge {
                app.manage(bridge);
            }
            app.manage(bots_link(app.handle(), vault_cache));
            let sidecar = start_sidecar(app.handle(), smoke_sidecar, bridge_info);
            app.manage(sidecar.clone());
            if smoke {
                smoke::start_watchdog(app.handle().clone());
            }
            if smoke_sidecar {
                smoke::sidecar::start(app.handle().clone(), sidecar);
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("falha ao montar o app Tauri");

    // O app só sai por "Sair" na bandeja (`app.exit`), pelos testes de fumaça ou pelo
    // instalador da atualização (que encerra o sidecar antes, em `updater_private`).
    let code = app.run_return(|app, event| {
        if let RunEvent::Exit = event {
            if let Some(bridge) = app.try_state::<vault_cache::bridge::VaultBridge>() {
                bridge.shutdown();
            }
            if let Some(sidecar) = app.try_state::<Sidecar>() {
                sidecar.shutdown();
            }
        }
    });
    if smoke_sidecar {
        let _ = std::fs::remove_dir_all(smoke_data_dir());
    }
    code
}

/// Pasta de dados descartável do `--smoke-sidecar`, para não mexer nos dados reais.
fn smoke_data_dir() -> std::path::PathBuf {
    std::env::temp_dir().join(format!("disruptive-smoke-sidecar-{}", std::process::id()))
}

/// Conexão com a VPS (#160). Os eventos vão só para a janela principal; o token nunca vai.
/// Ao revogar ou desparear, limpa imediatamente o cache nativo do Vault (#180).
fn bots_link(app: &tauri::AppHandle, vault_cache: vault_cache::VaultCache) -> bots::BotsLink {
    let handle = app.clone();
    bots::BotsLink::new(
        Arc::new(bots::store::VaultStore),
        Arc::new(move |outbound| {
            let _ = match outbound {
                bots::Outbound::Link(link) => {
                    if matches!(
                        link.state,
                        bots::LinkState::Unpaired | bots::LinkState::Revoked
                    ) {
                        vault_cache.clear_in_background();
                    } else if matches!(link.state, bots::LinkState::Online) {
                        let cache = vault_cache.clone();
                        tauri::async_runtime::spawn(async move {
                            let _ = cache.sync_uses().await;
                        });
                    }
                    handle.emit_to(main_window::LABEL, bots::LINK_EVENT, link)
                }
                bots::Outbound::Event(frame) => {
                    handle.emit_to(main_window::LABEL, bots::SERVER_EVENT, frame)
                }
            };
        }),
    )
}

fn start_sidecar(
    app: &tauri::AppHandle,
    smoke_sidecar: bool,
    vault_bridge: Option<vault_cache::bridge::VaultBridgeInfo>,
) -> Sidecar {
    let mut options = sidecar::Options::beside_current_exe();
    if smoke_sidecar {
        options.data_dir = Some(smoke_data_dir());
    }
    options.vault_bridge = vault_bridge;
    let handle = app.clone();
    Sidecar::start(
        options,
        Arc::new(move |event| {
            // O payload leva o token para a UI; ele não passa por log nenhum.
            let _ = match event {
                SidecarEvent::Ready(connection) => handle.emit(ADE_READY_EVENT, connection),
                SidecarEvent::Failed(reason) => {
                    handle.emit(ADE_FAILED_EVENT, FailedPayload { reason })
                }
            };
        }),
    )
}
