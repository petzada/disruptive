//! Comandos do cofre para a web. Assíncronos: uma chamada ao Credential Manager
//! pode levar até ~1 s e não pode travar a janela (verificação #22).

use crate::vault;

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
    blocking(move || vault::set(&account, &value)).await
}

/// Se a conta tem valor. O valor em si não volta ao webview.
#[tauri::command]
pub async fn vault_has(account: String) -> Result<bool, String> {
    blocking(move || vault::has(&account)).await
}

/// Apaga a conta. `false` quando não havia nada.
#[tauri::command]
pub async fn vault_delete(account: String) -> Result<bool, String> {
    blocking(move || vault::delete(&account)).await
}
