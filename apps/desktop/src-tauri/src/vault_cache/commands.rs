//! Comandos Tauri do cache nativo da ADE.
//! Nenhum comando devolve qualquer valor de segredo — apenas contagens e status de sincronização.

use tauri::State;

use super::{SyncResult, VaultCache, VaultCacheStatus};

#[tauri::command]
pub async fn ade_vault_status(cache: State<'_, VaultCache>) -> Result<VaultCacheStatus, String> {
    Ok(cache.inner().status())
}

#[tauri::command]
pub async fn ade_vault_sync(cache: State<'_, VaultCache>) -> Result<SyncResult, String> {
    cache
        .inner()
        .clone()
        .sync_uses()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn ade_vault_clear(cache: State<'_, VaultCache>) -> Result<(), String> {
    cache
        .inner()
        .clone()
        .clear()
        .await
        .map_err(|e| e.to_string())
}
