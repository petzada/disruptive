//! Conexão do desktop com a VPS dos bots (issue #160, spec M2-02, ADR 0002).
//!
//! - O token do dispositivo nasce na resposta de `POST /api/v1/devices`, vai direto para o cofre do
//!   Windows e só é lido aqui. Ele nunca volta ao webview, a log ou a um evento: a web só sabe se há
//!   pareamento, a origem e o id do dispositivo.
//! - Todo pedido autenticado (HTTPS) e o canal de eventos (WSS) saem deste processo, direto para a
//!   origem confirmada pela pessoa. Sem redirecionamentos, sem credencial na URL.
//! - Um 401 num pedido autenticado, ou `device.revoked` deste dispositivo, apaga o pareamento local:
//!   a web volta à tela de conexão.
//! - A VPS fora não afeta a ADE: aqui só se tenta de novo, de 1 a 30 s.

pub mod commands;
mod events;
pub mod rules;
pub mod store;

use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use reqwest::header::{HeaderValue, AUTHORIZATION, CONTENT_TYPE};
use reqwest::{Method, StatusCode};
use serde::{Deserialize, Serialize};
use tauri::Url;
use tokio::sync::watch;

use self::rules::{BotsError, ErrorCode, Policy};
use self::store::{Pairing, PairingStore};

/// Evento à web com o estado da ligação ([`LinkSnapshot`]).
pub const LINK_EVENT: &str = "bots-link";
/// Evento à web com cada quadro do servidor (envelope v1 ou `resync.required`), já sem nada local.
pub const SERVER_EVENT: &str = "bots-event";

const HTTP_TIMEOUT: Duration = Duration::from_secs(15);
const USER_AGENT: &str = "disruptive-desktop";
/// Resposta maior que isso não é do contrato (listas têm até 100 itens).
const MAX_RESPONSE_BYTES: usize = rules::MAX_API_RESPONSE_BYTES;

/// Corpo já codificado de um pedido: o tipo e os bytes.
type Payload = (&'static str, Vec<u8>);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LinkState {
    /// Sem pareamento.
    Unpaired,
    Connecting,
    Online,
    /// Sem resposta da VPS; tenta de novo em `retryInMs`.
    Offline,
    /// A VPS revogou este dispositivo; o pareamento local foi apagado.
    Revoked,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkSnapshot {
    pub state: LinkState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_in_ms: Option<u64>,
}

/// O que a web pode saber do pareamento. Sem token.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusView {
    pub paired: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    pub link: LinkSnapshot,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceSummary {
    pub id: String,
    pub label: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_seen_at: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceList {
    pub items: Vec<DeviceSummary>,
    pub next_cursor: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnpairResult {
    /// `false` quando a VPS não respondeu: o token pode seguir válido lá até ser revogado pela web.
    pub remote_revoked: bool,
}

/// Resposta JSON de uma operação autenticada pelo comando estreito `bots_api`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiResponse {
    pub status: u16,
    pub body: serde_json::Value,
}

/// Saída para a web: o estado da ligação ou um quadro do servidor.
#[derive(Clone, Debug)]
pub enum Outbound {
    Link(LinkSnapshot),
    Event(serde_json::Value),
}

pub type Emit = Arc<dyn Fn(Outbound) + Send + Sync>;

struct Running {
    generation: u64,
    stop: watch::Sender<bool>,
}

struct State {
    /// `None` = ainda não lido do cofre.
    pairing: Option<Option<Pairing>>,
    link: LinkSnapshot,
    running: Option<Running>,
    generation: u64,
}

pub(crate) struct Inner {
    store: Arc<dyn PairingStore>,
    emit: Emit,
    http: reqwest::Client,
    policy: Policy,
    state: Mutex<State>,
    /// Serializa parear, desconectar e revogar, para um não desfazer o outro no meio.
    ops: tokio::sync::Mutex<()>,
}

/// Estado gerenciado pelo Tauri. Barato de clonar.
#[derive(Clone)]
pub struct BotsLink {
    inner: Arc<Inner>,
}

/// O mesmo provedor do rustls que o updater usa (ring), instalado uma vez.
fn ensure_crypto_provider() {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
}

fn http_client(policy: Policy) -> reqwest::Client {
    ensure_crypto_provider();
    reqwest::Client::builder()
        .user_agent(USER_AGENT)
        .timeout(HTTP_TIMEOUT)
        // Um redirecionamento levaria o código ou o token para outro lugar: nunca seguir.
        .redirect(reqwest::redirect::Policy::none())
        .https_only(!policy.allow_insecure_loopback)
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

fn unpaired() -> LinkSnapshot {
    LinkSnapshot {
        state: LinkState::Unpaired,
        retry_in_ms: None,
    }
}

impl BotsLink {
    pub fn new(store: Arc<dyn PairingStore>, emit: Emit) -> Self {
        Self::with_policy(store, emit, Policy::default())
    }

    pub(crate) fn with_policy(store: Arc<dyn PairingStore>, emit: Emit, policy: Policy) -> Self {
        Self {
            inner: Arc::new(Inner {
                store,
                emit,
                http: http_client(policy),
                policy,
                state: Mutex::new(State {
                    pairing: None,
                    link: unpaired(),
                    running: None,
                    generation: 0,
                }),
                ops: tokio::sync::Mutex::new(()),
            }),
        }
    }

    /// Pareamento (sem token) e estado da ligação.
    pub async fn status(&self) -> Result<StatusView, BotsError> {
        let pairing = self.inner.pairing().await?;
        Ok(self.inner.view(pairing.as_ref()))
    }

    /// Troca o código por um token e guarda no cofre. `origin` é a origem que a pessoa confirmou.
    pub async fn pair(
        &self,
        origin: &str,
        code: &str,
        label: &str,
    ) -> Result<StatusView, BotsError> {
        let origin_url =
            rules::parse_origin(origin, self.inner.policy).ok_or(ErrorCode::InvalidOrigin)?;
        if !rules::valid_code(code) {
            return Err(ErrorCode::InvalidCode.into());
        }
        let label = rules::normalize_label(label).ok_or(ErrorCode::InvalidLabel)?;
        let _op = self.inner.ops.lock().await;
        if self.inner.pairing().await?.is_some() {
            return Err(ErrorCode::AlreadyPaired.into());
        }

        let body = serde_json::json!({ "code": code, "label": label, "kind": "desktop" });
        let (status, bytes) = self
            .inner
            .send(
                Method::POST,
                rules::api_url(&origin_url, "/devices"),
                None,
                Some(body),
                None,
            )
            .await?;
        if status != StatusCode::CREATED {
            return Err(rules::error_from_response(status.as_u16(), &bytes));
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Created {
            device_id: String,
            token: String,
        }
        let created: Created =
            serde_json::from_slice(&bytes).map_err(|_| BotsError::new(ErrorCode::Protocol))?;
        if !rules::valid_uuid(&created.device_id) || !rules::valid_opaque(&created.token, 16, 512) {
            return Err(ErrorCode::Protocol.into());
        }
        let pairing = Pairing {
            origin: origin_url.origin().ascii_serialization(),
            device_id: created.device_id.to_ascii_lowercase(),
            token: created.token,
        };
        let store = self.inner.store.clone();
        let saved = pairing.clone();
        if blocking(move || store.save(&saved)).await.is_err() {
            // Sem cofre o token se perderia: revoga na hora para não deixar um dispositivo órfão.
            let _ = self.inner.revoke_remote(&pairing, &pairing.device_id).await;
            return Err(ErrorCode::Vault.into());
        }
        self.inner.lock().pairing = Some(Some(pairing.clone()));
        self.inner.start(&pairing);
        Ok(self.inner.view(Some(&pairing)))
    }

    /// `GET /devices` com o token deste dispositivo.
    pub async fn devices(&self, after: Option<&str>) -> Result<DeviceList, BotsError> {
        if let Some(after) = after {
            if !rules::valid_opaque(after, 1, 128) {
                return Err(ErrorCode::InvalidInput.into());
            }
        }
        let pairing = self.inner.pairing().await?.ok_or(ErrorCode::NotPaired)?;
        let mut url = rules::api_url(&pairing.origin_url()?, "/devices");
        if let Some(after) = after {
            url.query_pairs_mut().append_pair("after", after);
        }
        let (status, bytes) = self.inner.authed(&pairing, Method::GET, url).await?;
        if status != StatusCode::OK {
            return Err(rules::error_from_response(status.as_u16(), &bytes));
        }
        let list: DeviceList =
            serde_json::from_slice(&bytes).map_err(|_| BotsError::new(ErrorCode::Protocol))?;
        Ok(list)
    }

    /// `DELETE /devices/:id`. Revogar este próprio dispositivo apaga o pareamento local.
    pub async fn revoke(&self, device_id: &str) -> Result<(), BotsError> {
        if !rules::valid_uuid(device_id) {
            return Err(ErrorCode::InvalidInput.into());
        }
        let device_id = device_id.to_ascii_lowercase();
        let _op = self.inner.ops.lock().await;
        let pairing = self.inner.pairing().await?.ok_or(ErrorCode::NotPaired)?;
        self.inner.revoke_remote(&pairing, &device_id).await?;
        if device_id == pairing.device_id {
            self.inner.forget(LinkState::Unpaired).await?;
        }
        Ok(())
    }

    /// Desconecta este computador: revoga na VPS (se ela responder) e apaga o pareamento local.
    pub async fn unpair(&self) -> Result<UnpairResult, BotsError> {
        let _op = self.inner.ops.lock().await;
        let Some(pairing) = self.inner.pairing().await? else {
            return Ok(UnpairResult {
                remote_revoked: true,
            });
        };
        let remote_revoked = match self.inner.revoke_remote(&pairing, &pairing.device_id).await {
            Ok(()) => true,
            // Já revogado na VPS.
            Err(err) => matches!(err.code, ErrorCode::Unauthenticated | ErrorCode::NotFound),
        };
        self.inner.forget(LinkState::Unpaired).await?;
        Ok(UnpairResult { remote_revoked })
    }

    /// Liga o canal de eventos se houver pareamento (idempotente). Chamado ao abrir o app.
    pub async fn connect(&self) -> Result<LinkSnapshot, BotsError> {
        if let Some(pairing) = self.inner.pairing().await? {
            self.inner.start(&pairing);
        }
        Ok(self.inner.lock().link.clone())
    }

    /// Transporte estreito para as rotas de bots/DMs/execuções sob `/api/v1`.
    /// Valida método, caminho, query e `Idempotency-Key` contra a lista fechada em `rules.rs`,
    /// injeta o token do dispositivo do cofre e nunca devolve credenciais.
    pub async fn api(
        &self,
        method: &str,
        path: &str,
        body: Option<serde_json::Value>,
        idempotency_key: Option<&str>,
    ) -> Result<ApiResponse, BotsError> {
        self.api_with(method, path, body, None, idempotency_key).await
    }

    /// Como [`Self::api`], aceitando também o corpo binário (em base64) da única rota que o recebe: a
    /// importação de skills por zip (#306). Corpo JSON e binário nunca vão juntos, e cada rota tem o seu limite.
    pub async fn api_with(
        &self,
        method: &str,
        path: &str,
        body: Option<serde_json::Value>,
        body_base64: Option<&str>,
        idempotency_key: Option<&str>,
    ) -> Result<ApiResponse, BotsError> {
        let validated =
            rules::validate_api_request(method, path, idempotency_key).ok_or(ErrorCode::InvalidInput)?;
        let reads = matches!(validated.method, rules::ApiMethod::Get | rules::ApiMethod::Delete);
        if reads && (body.is_some() || body_base64.is_some()) {
            return Err(ErrorCode::InvalidInput.into());
        }
        let payload: Option<Payload> = match (validated.body, body, body_base64) {
            (rules::BodyKind::Zip, None, Some(encoded)) => {
                let bytes = rules::decode_base64(encoded, rules::MAX_SKILL_ZIP_BYTES)
                    .filter(|bytes| !bytes.is_empty())
                    .ok_or(ErrorCode::InvalidInput)?;
                Some(("application/zip", bytes))
            }
            (rules::BodyKind::Json(limit), body, None) => match body {
                Some(body) => {
                    let encoded =
                        serde_json::to_vec(&body).map_err(|_| BotsError::new(ErrorCode::Protocol))?;
                    if encoded.len() > limit {
                        return Err(ErrorCode::InvalidInput.into());
                    }
                    Some(("application/json", encoded))
                }
                None => None,
            },
            _ => return Err(ErrorCode::InvalidInput.into()),
        };
        let pairing = self.inner.pairing().await?.ok_or(ErrorCode::NotPaired)?;
        let url = rules::build_api_url(&pairing.origin_url()?, &validated);
        let reqwest_method = match validated.method {
            rules::ApiMethod::Get => Method::GET,
            rules::ApiMethod::Post => Method::POST,
            rules::ApiMethod::Put => Method::PUT,
            rules::ApiMethod::Patch => Method::PATCH,
            rules::ApiMethod::Delete => Method::DELETE,
        };
        let (status, bytes) = self
            .inner
            .authed_raw(
                &pairing,
                reqwest_method,
                url,
                payload,
                validated.idempotency_key.as_deref(),
                validated.max_response_bytes,
            )
            .await?;
        if !status.is_success() {
            return Err(rules::error_from_response(status.as_u16(), &bytes));
        }
        let parsed = if bytes.is_empty() {
            serde_json::Value::Null
        } else {
            serde_json::from_slice(&bytes).map_err(|_| BotsError::new(ErrorCode::Protocol))?
        };
        Ok(ApiResponse {
            status: status.as_u16(),
            body: parsed,
        })
    }
}

impl Inner {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn view(&self, pairing: Option<&Pairing>) -> StatusView {
        StatusView {
            paired: pairing.is_some(),
            origin: pairing.map(|p| p.origin.clone()),
            device_id: pairing.map(|p| p.device_id.clone()),
            link: self.lock().link.clone(),
        }
    }

    async fn pairing(&self) -> Result<Option<Pairing>, BotsError> {
        if let Some(cached) = self.lock().pairing.clone() {
            return Ok(cached);
        }
        let store = self.store.clone();
        let loaded = blocking(move || store.load()).await?;
        // Um pareamento do cofre com origem que não passa mais na validação é descartado.
        let loaded = loaded.filter(|p| rules::parse_origin(&p.origin, self.policy).is_some());
        let mut state = self.lock();
        let current = state.pairing.get_or_insert(loaded).clone();
        Ok(current)
    }

    fn set_link(&self, generation: Option<u64>, link: LinkSnapshot) {
        {
            let mut state = self.lock();
            if let Some(generation) = generation {
                let current = state.running.as_ref().map(|r| r.generation);
                if current != Some(generation) {
                    return;
                }
            }
            if state.link == link {
                return;
            }
            state.link = link.clone();
        }
        (self.emit)(Outbound::Link(link));
    }

    fn emit_event(&self, generation: u64, frame: serde_json::Value) {
        let current = self.lock().running.as_ref().map(|r| r.generation);
        if current == Some(generation) {
            (self.emit)(Outbound::Event(frame));
        }
    }

    fn start(self: &Arc<Self>, pairing: &Pairing) {
        let (generation, stop) = {
            let mut state = self.lock();
            if state.running.is_some() {
                return;
            }
            state.generation += 1;
            let generation = state.generation;
            let (stop, stopped) = watch::channel(false);
            state.running = Some(Running { generation, stop });
            (generation, stopped)
        };
        self.set_link(
            Some(generation),
            LinkSnapshot {
                state: LinkState::Connecting,
                retry_in_ms: None,
            },
        );
        let inner = self.clone();
        let pairing = pairing.clone();
        tauri::async_runtime::spawn(async move {
            events::run(inner, pairing, generation, stop).await;
        });
    }

    fn stop(&self) {
        if let Some(running) = self.lock().running.take() {
            let _ = running.stop.send(true);
        }
    }

    /// Apaga o pareamento local e para o canal. `Revoked` quando foi a VPS que cortou.
    async fn forget(&self, state: LinkState) -> Result<(), BotsError> {
        self.stop();
        let store = self.store.clone();
        let cleared = blocking(move || store.clear()).await;
        self.lock().pairing = Some(None);
        self.set_link(
            None,
            LinkSnapshot {
                state,
                retry_in_ms: None,
            },
        );
        cleared
    }

    /// Chamado pelo canal quando a VPS recusou o token: só age se o pareamento ainda é o mesmo.
    async fn revoked_by_server(&self, generation: u64) {
        let current = self.lock().running.as_ref().map(|r| r.generation);
        if current == Some(generation) {
            let _ = self.forget(LinkState::Revoked).await;
        }
    }

    async fn revoke_remote(&self, pairing: &Pairing, device_id: &str) -> Result<(), BotsError> {
        let url = rules::api_url(&pairing.origin_url()?, &format!("/devices/{device_id}"));
        let (status, bytes) = self.authed(pairing, Method::DELETE, url).await?;
        if status == StatusCode::NO_CONTENT {
            return Ok(());
        }
        Err(rules::error_from_response(status.as_u16(), &bytes))
    }

    /// Pedido com o token. Um 401 significa dispositivo revogado (ou token desconhecido): apaga o
    /// pareamento local, desde que ainda seja o mesmo.
    async fn authed(
        &self,
        pairing: &Pairing,
        method: Method,
        url: Url,
    ) -> Result<(StatusCode, Vec<u8>), BotsError> {
        self.authed_request(pairing, method, url, None, None).await
    }

    async fn authed_request(
        &self,
        pairing: &Pairing,
        method: Method,
        url: Url,
        body: Option<serde_json::Value>,
        idempotency_key: Option<&str>,
    ) -> Result<(StatusCode, Vec<u8>), BotsError> {
        let payload = json_payload(body)?;
        self.authed_raw(pairing, method, url, payload, idempotency_key, MAX_RESPONSE_BYTES)
            .await
    }

    async fn authed_raw(
        &self,
        pairing: &Pairing,
        method: Method,
        url: Url,
        payload: Option<Payload>,
        idempotency_key: Option<&str>,
        max_response: usize,
    ) -> Result<(StatusCode, Vec<u8>), BotsError> {
        let (status, bytes) = self
            .send_raw(method, url, Some(&pairing.token), payload, idempotency_key, max_response)
            .await?;
        if status == StatusCode::UNAUTHORIZED {
            let same =
                matches!(&self.lock().pairing, Some(Some(p)) if p.device_id == pairing.device_id);
            if same {
                let _ = self.forget(LinkState::Revoked).await;
            }
        }
        Ok((status, bytes))
    }

    async fn send(
        &self,
        method: Method,
        url: Url,
        token: Option<&str>,
        body: Option<serde_json::Value>,
        idempotency_key: Option<&str>,
    ) -> Result<(StatusCode, Vec<u8>), BotsError> {
        let payload = json_payload(body)?;
        self.send_raw(method, url, token, payload, idempotency_key, MAX_RESPONSE_BYTES)
            .await
    }

    async fn send_raw(
        &self,
        method: Method,
        url: Url,
        token: Option<&str>,
        payload: Option<Payload>,
        idempotency_key: Option<&str>,
        max_response: usize,
    ) -> Result<(StatusCode, Vec<u8>), BotsError> {
        let mut request = self.http.request(method, url);
        if let Some(token) = token {
            let mut value = HeaderValue::from_str(&format!("Bearer {token}"))
                .map_err(|_| BotsError::new(ErrorCode::Protocol))?;
            value.set_sensitive(true);
            request = request.header(AUTHORIZATION, value);
        }
        if let Some(key) = idempotency_key {
            let value = HeaderValue::from_str(key)
                .map_err(|_| BotsError::new(ErrorCode::InvalidInput))?;
            request = request.header("Idempotency-Key", value);
        }
        if let Some((content_type, bytes)) = payload {
            request = request.header(CONTENT_TYPE, content_type).body(bytes);
        }
        let response = request
            .send()
            .await
            .map_err(|_| BotsError::new(ErrorCode::Network))?;
        let status = response.status();
        let bytes = read_limited(response, max_response).await?;
        Ok((status, bytes))
    }
}

/// Corpo JSON padrão, até [`rules::MAX_API_REQUEST_BYTES`].
fn json_payload(body: Option<serde_json::Value>) -> Result<Option<Payload>, BotsError> {
    let Some(body) = body else {
        return Ok(None);
    };
    let encoded = serde_json::to_vec(&body).map_err(|_| BotsError::new(ErrorCode::Protocol))?;
    if encoded.len() > rules::MAX_API_REQUEST_BYTES {
        return Err(ErrorCode::InvalidInput.into());
    }
    Ok(Some(("application/json", encoded)))
}

async fn read_limited(mut response: reqwest::Response, max: usize) -> Result<Vec<u8>, BotsError> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| BotsError::new(ErrorCode::Network))?
    {
        if bytes.len() + chunk.len() > max {
            return Err(ErrorCode::Protocol.into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

/// O cofre pode levar até ~1 s por chamada: fora da thread do runtime.
async fn blocking<T: Send + 'static>(
    job: impl FnOnce() -> Result<T, BotsError> + Send + 'static,
) -> Result<T, BotsError> {
    tauri::async_runtime::spawn_blocking(job)
        .await
        .map_err(|_| BotsError::new(ErrorCode::Vault))?
}

#[cfg(test)]
mod tests;
