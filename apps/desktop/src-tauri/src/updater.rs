//! Atualização automática (spec m1/08 §Atualização), pelo `tauri-plugin-updater`.
//!
//! O plugin exige `plugins.updater.pubkey` na configuração e recusa subir sem ela. O
//! release a injeta por `--config` quando a chave existe (ver `.github/README.md` ›
//! Release). Por isso o plugin só é registrado quando a configuração tem uma chave
//! pública; sem ela, o app abre normal e a UI mostra "atualização automática
//! indisponível nesta build". Com o repositório privado, a checagem e o download vão
//! pelo token de leitura embutido no build (`updater_private.rs`).

use tauri::{AppHandle, Manager, Runtime};

/// Estado do updater guardado no app, lido pelo comando `updater_enabled`.
pub struct UpdaterState {
    pub enabled: bool,
}

/// Se `plugins.updater` tem uma `pubkey` não vazia.
pub fn configured(updater: Option<&serde_json::Value>) -> bool {
    updater
        .and_then(|updater| updater.get("pubkey"))
        .and_then(|pubkey| pubkey.as_str())
        .is_some_and(|pubkey| !pubkey.trim().is_empty())
}

/// Registra o plugin se houver chave pública. Nunca derruba o app: uma falha vira "indisponível".
pub fn setup<R: Runtime>(app: &AppHandle<R>) {
    let mut enabled = configured(app.config().plugins.0.get("updater"));
    if enabled {
        if let Err(error) = app.plugin(tauri_plugin_updater::Builder::new().build()) {
            eprintln!("updater: o plugin não subiu ({error}); atualização automática indisponível");
            enabled = false;
        }
    }
    app.manage(UpdaterState { enabled });
    app.manage(crate::updater_private::PrivateUpdater::default());
}

/// `{}` → `boolean`. `false` quando esta build não tem chave pública do updater.
#[tauri::command]
pub fn updater_enabled(state: tauri::State<'_, UpdaterState>) -> bool {
    state.enabled
}

#[cfg(test)]
mod tests {
    use super::configured;

    #[test]
    fn sem_updater_fica_desligado() {
        assert!(!configured(None));
        assert!(!configured(Some(&serde_json::json!({ "endpoints": [] }))));
    }

    #[test]
    fn chave_vazia_fica_desligado() {
        assert!(!configured(Some(&serde_json::json!({ "pubkey": "  " }))));
    }

    #[test]
    fn com_chave_liga() {
        assert!(configured(Some(
            &serde_json::json!({ "pubkey": "dW50cnVzdGVk", "endpoints": [] })
        )));
    }
}
