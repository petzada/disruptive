//! Spike 0.5.4: gravar, ler e apagar uma credencial no Credential Manager do
//! Windows a partir de um app Tauri 2, com três comandos próprios.

pub mod selftest;
pub mod vault;

use serde::Serialize;
use tauri::{AppHandle, State};

// Comandos Tauri `vault_*`: wrappers finos sobre `vault`, usados pela UI e pelo self-test.
pub mod commands;

// --- Suporte ao teste automático pelo webview (`--ipc-test=<fase>`).

pub struct SpikeState {
    pub mode: String,
}

#[derive(Serialize)]
pub struct ModeInfo {
    mode: String,
    service: &'static str,
}

#[tauri::command]
fn spike_mode(state: State<'_, SpikeState>) -> ModeInfo {
    ModeInfo { mode: state.mode.clone(), service: vault::SERVICE }
}

/// Confere a entrada no Credential Manager por fora (`cmdkey`), para a UI mostrar.
#[tauri::command]
fn spike_cmdkey(account: String) -> bool {
    selftest::cmdkey_has(&vault::target_name(&account))
}

/// A UI manda o relatório final; imprimimos no stdout e saímos com 0 ou 1.
#[tauri::command]
fn spike_report(app: AppHandle, report: serde_json::Value) {
    let ok = report.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
    println!("JSON: {report}");
    println!("{}", if ok { "RESULTADO: PASSOU" } else { "RESULTADO: FALHOU" });
    app.exit(if ok { 0 } else { 1 });
}

pub fn run(mode: String) -> i32 {
    vault::init();
    let app = tauri::Builder::default()
        .manage(SpikeState { mode })
        .invoke_handler(tauri::generate_handler![
            commands::vault_set,
            commands::vault_get,
            commands::vault_delete,
            spike_mode,
            spike_cmdkey,
            spike_report
        ])
        .build(tauri::generate_context!())
        .expect("falha ao montar o app Tauri");
    app.run_return(|_, _| {})
}
