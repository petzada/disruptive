//! Comandos do cofre para a web. Assíncronos: uma chamada ao Credential Manager
//! pode levar até ~1 s e não pode travar a janela (verificação #22).

use crate::bots::store::reserved_account;
use crate::vault;
use crate::vault_cache;

/// O pareamento com a VPS (#160) e a chave do cache da ADE (#180) são só do Rust: o webview não lê, troca nem apaga essas contas.
fn guard(account: &str) -> Result<(), String> {
    if reserved_account(account) || vault_cache::crypto::reserved_account(account) {
        return Err("conta reservada".to_string());
    }
    Ok(())
}

async fn blocking<T: Send + 'static>(
    job: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(job)
        .await
        .map_err(|_| "a tarefa do cofre falhou".to_string())?
}

/// Grava (ou troca) o valor da conta.
#[tauri::command]
pub async fn vault_set(account: String, value: String) -> Result<(), String> {
    guard(&account)?;
    blocking(move || vault::set(&account, &value)).await
}

/// Se a conta tem valor. O valor em si não volta ao webview.
#[tauri::command]
pub async fn vault_has(account: String) -> Result<bool, String> {
    guard(&account)?;
    blocking(move || vault::has(&account)).await
}

/// Apaga a conta. `false` quando não havia nada.
#[tauri::command]
pub async fn vault_delete(account: String) -> Result<bool, String> {
    guard(&account)?;
    blocking(move || vault::delete(&account)).await
}

/// Até quanto o `ade_connection` espera o sidecar ficar pronto. Cobre a partida
/// e os reinícios (4 partidas de até 15 s, mais o backoff).
const ADE_WAIT: std::time::Duration = std::time::Duration::from_secs(75);

/// `{ port, token }` do ade-server. Se a UI chamar cedo, ou durante um reinício,
/// espera o sidecar ficar pronto. Erro com o motivo se ele desistiu.
#[tauri::command]
pub async fn ade_connection(
    sidecar: tauri::State<'_, crate::sidecar::Sidecar>,
) -> Result<crate::sidecar::Connection, String> {
    let sidecar = sidecar.inner().clone();
    tauri::async_runtime::spawn_blocking(move || sidecar.connection(ADE_WAIT))
        .await
        .map_err(|_| "a tarefa do sidecar falhou".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_webview_cannot_touch_the_bots_pairing() {
        assert_eq!(guard("bots-device").unwrap_err(), "conta reservada");
        assert_eq!(guard("BOTS-DEVICE").unwrap_err(), "conta reservada");
        assert!(guard("ADE-VAULT-CACHE-KEY").is_err());
        assert!(guard("anthropic-api-key").is_ok());
        let set = tauri::async_runtime::block_on(vault_set("bots-device".into(), "x".into()));
        assert_eq!(set.unwrap_err(), "conta reservada");
        let has = tauri::async_runtime::block_on(vault_has("bots-device".into()));
        assert_eq!(has.unwrap_err(), "conta reservada");
        let delete = tauri::async_runtime::block_on(vault_delete("bots-device".into()));
        assert_eq!(delete.unwrap_err(), "conta reservada");
    }
}
