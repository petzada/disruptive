//! Comandos da conexão com a VPS para a web. Nenhum devolve o token.

use tauri::State;

use super::rules::BotsError;
use super::{ApiResponse, BotsLink, DeviceList, LinkSnapshot, StatusView, UnpairResult};

/// Pareamento (origem e id, sem token) e estado da ligação.
#[tauri::command]
pub async fn bots_status(link: State<'_, BotsLink>) -> Result<StatusView, BotsError> {
    link.inner().clone().status().await
}

/// Envia o código à origem confirmada e guarda o token no cofre.
#[tauri::command]
pub async fn bots_pair(
    link: State<'_, BotsLink>,
    origin: String,
    code: String,
    label: String,
) -> Result<StatusView, BotsError> {
    link.inner().clone().pair(&origin, &code, &label).await
}

#[tauri::command]
pub async fn bots_devices(
    link: State<'_, BotsLink>,
    after: Option<String>,
) -> Result<DeviceList, BotsError> {
    link.inner().clone().devices(after.as_deref()).await
}

#[tauri::command]
pub async fn bots_revoke(link: State<'_, BotsLink>, device_id: String) -> Result<(), BotsError> {
    link.inner().clone().revoke(&device_id).await
}

#[tauri::command]
pub async fn bots_unpair(link: State<'_, BotsLink>) -> Result<UnpairResult, BotsError> {
    link.inner().clone().unpair().await
}

/// Liga o canal de eventos se houver pareamento. Idempotente.
#[tauri::command]
pub async fn bots_connect(link: State<'_, BotsLink>) -> Result<LinkSnapshot, BotsError> {
    link.inner().clone().connect().await
}

/// Chama uma rota permitida de bots/DMs/execuções sob `/api/v1`, com o token do cofre.
#[tauri::command]
pub async fn bots_api(
    link: State<'_, BotsLink>,
    method: String,
    path: String,
    body: Option<serde_json::Value>,
    idempotency_key: Option<String>,
) -> Result<ApiResponse, BotsError> {
    link.inner()
        .clone()
        .api(&method, &path, body, idempotency_key.as_deref())
        .await
}
