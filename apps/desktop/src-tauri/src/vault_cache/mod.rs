//! Cache nativo de segredos da ADE (issue #180, spec M2-08, ADR 0005).
//!
//! - Busca somente concessões ADE pelo endpoint `POST /api/v1/ade/secrets/:id/lease`.
//! - Mantém o valor em memória apenas no processo Rust (`SecretValue`, nunca `Serialize`, nunca
//!   exposto ao webview nem ao agente).
//! - Persiste em arquivo local cifrado com AES-256-GCM (AAD vinculando `device_id` e `secret_id`)
//!   e chave de 256 bits guardada no Credential Manager do Windows.
//! - Validade offline de até 7 dias exatos desde a última renovação online.
//! - Registra usos offline localmente e sincroniza via `POST /api/v1/ade/uses` com deduplicação.
//! - Limpa o cache ao revogar, desparear ou receber negativa (401/403/404 do lease).

pub mod bridge;
pub mod commands;
pub mod crypto;
pub mod store;

#[cfg(test)]
mod tests;

use std::fmt;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

use crate::bots::rules::valid_uuid;
use reqwest::header::{HeaderValue, AUTHORIZATION, CONTENT_TYPE};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use tauri::Url;
use zeroize::{Zeroize, Zeroizing};

use self::crypto::{KeyStore, SystemKeyStore};
use self::store::{default_cache_path, load_disk, remove_disk, save_disk, DiskCache};
use crate::bots::store::{Pairing, PairingStore, VaultStore};

/// Validade offline máxima a partir do horário da última renovação online: 7 dias exatos.
pub const OFFLINE_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const HTTP_TIMEOUT: Duration = Duration::from_secs(3);
const USER_AGENT: &str = "disruptive-desktop";
/// Até 1 MiB para cobrir segredos grandes (o servidor aceita até 512 KiB).
const MAX_LEASE_RESPONSE_BYTES: usize = 1024 * 1024;
const MAX_USES_BATCH: usize = 100;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CacheError {
    NotPaired,
    Revoked,
    Denied,
    Expired,
    Corrupted,
    Network,
    Protocol,
    Vault,
    Crypto,
    Io,
}

impl fmt::Display for CacheError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let code = match self {
            Self::NotPaired => "not_paired",
            Self::Revoked => "revoked",
            Self::Denied => "denied",
            Self::Expired => "expired",
            Self::Corrupted => "corrupted",
            Self::Network => "network",
            Self::Protocol => "protocol",
            Self::Vault => "vault",
            Self::Crypto => "crypto",
            Self::Io => "io",
        };
        f.write_str(code)
    }
}

/// Valor confidencial mantido apenas em memória no processo Rust.
/// Não implementa `Serialize`, oculta o valor em `Debug` e zera os bytes ao sair de escopo.
#[derive(Clone, PartialEq, Eq)]
pub struct SecretValue(String);

impl SecretValue {
    pub fn new(value: String) -> Self {
        Self(value)
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for SecretValue {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SecretValue(<oculto>)")
    }
}

impl Drop for SecretValue {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

/// Resultado interno de um lease. Nunca devolvido a comandos Tauri (não é `Serialize`).
#[derive(Clone, Debug)]
pub struct LeasedSecret {
    pub secret_id: String,
    pub value: SecretValue,
    pub version: u64,
    pub renewed_at_ms: i64,
    pub from_cache: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OfflineUse {
    pub id: String,
    pub secret_id: String,
    pub purpose: String,
    pub used_at: String,
}

/// Metadados seguros para a UI: sem nenhum valor de segredo.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultCacheStatus {
    pub cached_count: usize,
    pub pending_uses: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncResult {
    pub accepted: usize,
    pub deduplicated: usize,
    pub remaining: usize,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PlainEntry {
    value: String,
    version: u64,
    renewed_at_ms: i64,
    expires_at_ms: i64,
    purpose: String,
}

impl Drop for PlainEntry {
    fn drop(&mut self) {
        self.value.zeroize();
    }
}

pub trait Clock: Send + Sync {
    fn now_ms(&self) -> i64;
}

pub struct SystemClock;

impl Clock for SystemClock {
    fn now_ms(&self) -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    }
}

struct Inner {
    pairing_store: Arc<dyn PairingStore>,
    key_store: Arc<dyn KeyStore>,
    clock: Arc<dyn Clock>,
    cache_path: PathBuf,
    http: reqwest::Client,

    ops: tokio::sync::Mutex<()>,
}

/// Cache nativo gerenciado pelo Tauri. Barato de clonar.
#[derive(Clone)]
pub struct VaultCache {
    inner: Arc<Inner>,
}

fn ensure_crypto_provider() {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
}

fn build_http(allow_insecure_loopback: bool) -> reqwest::Client {
    ensure_crypto_provider();
    reqwest::Client::builder()
        .user_agent(USER_AGENT)
        .timeout(HTTP_TIMEOUT)
        // Nunca seguir redirecionamentos: o token e o segredo não podem sair da origem confirmada.
        .redirect(reqwest::redirect::Policy::none())
        .https_only(!allow_insecure_loopback)
        .build()
        .expect("native HTTPS client")
}

impl VaultCache {
    pub fn new_default() -> Self {
        Self::with_deps(
            Arc::new(VaultStore),
            Arc::new(SystemKeyStore),
            Arc::new(SystemClock),
            default_cache_path(),
            false,
        )
    }

    pub fn with_deps(
        pairing_store: Arc<dyn PairingStore>,
        key_store: Arc<dyn KeyStore>,
        clock: Arc<dyn Clock>,
        cache_path: PathBuf,
        allow_insecure_loopback: bool,
    ) -> Self {
        Self {
            inner: Arc::new(Inner {
                pairing_store,
                key_store,
                clock,
                cache_path,
                http: build_http(allow_insecure_loopback),

                ops: tokio::sync::Mutex::new(()),
            }),
        }
    }

    /// Busca um segredo com concessão ADE via `POST /api/v1/ade/secrets/:id/lease`.
    /// Em falha de rede/5xx, recorre ao cache local cifrado válido por até 7 dias desde a última
    /// renovação online e registra o uso offline para sincronização posterior.
    /// Em 401, limpa todo o cache; em 403/404, remove o segredo do cache.
    pub async fn lease(&self, secret_id: &str, purpose: &str) -> Result<LeasedSecret, CacheError> {
        let _guard = self.inner.ops.lock().await;
        let pairing = self.inner.pairing().await?;
        self.lease_unlocked(&pairing, secret_id, purpose).await
    }

    async fn lease_unlocked(
        &self,
        pairing: &Pairing,
        secret_id: &str,
        purpose: &str,
    ) -> Result<LeasedSecret, CacheError> {
        let secret_id = secret_id.to_ascii_lowercase();
        if !valid_uuid(&secret_id) {
            return Err(CacheError::Protocol);
        }
        let url = api_url(&pairing.origin, &format!("/ade/secrets/{secret_id}/lease"))?;
        match self
            .inner
            .send_authed(reqwest::Method::POST, url, &pairing.token, None)
            .await
        {
            Ok((StatusCode::OK, bytes)) => {
                #[derive(Deserialize)]
                #[serde(rename_all = "camelCase", deny_unknown_fields)]
                struct LeaseResponse {
                    value: String,
                    version: u64,
                    expires_at: String,
                }
                let bytes = Zeroizing::new(bytes);
                let parsed: LeaseResponse =
                    serde_json::from_slice(&bytes).map_err(|_| CacheError::Protocol)?;
                let now_ms = self.inner.clock.now_ms();
                let expires = OffsetDateTime::parse(&parsed.expires_at, &Rfc3339)
                    .map_err(|_| CacheError::Protocol)?;
                let expires_at_ms = (expires.unix_timestamp_nanos() / 1_000_000) as i64;
                if expires_at_ms <= now_ms {
                    self.inner
                        .evict_secret_unlocked(&pairing.device_id, &secret_id)
                        .await?;
                    return Err(CacheError::Expired);
                }
                let mut plain = PlainEntry {
                    value: parsed.value,
                    version: parsed.version,
                    renewed_at_ms: now_ms,
                    expires_at_ms,
                    purpose: purpose.to_owned(),
                };
                self.inner
                    .store_secret(&pairing.device_id, &secret_id, &plain)
                    .await?;

                Ok(LeasedSecret {
                    secret_id,
                    value: SecretValue::new(std::mem::take(&mut plain.value)),
                    version: plain.version,
                    renewed_at_ms: now_ms,
                    from_cache: false,
                })
            }
            Ok((StatusCode::UNAUTHORIZED, _)) => {
                self.inner.clear_unlocked().await?;
                Err(CacheError::Revoked)
            }
            Ok((StatusCode::FORBIDDEN | StatusCode::NOT_FOUND, _)) => {
                self.inner
                    .evict_secret_unlocked(&pairing.device_id, &secret_id)
                    .await?;
                Err(CacheError::Denied)
            }
            Ok((status, _)) if !status.is_server_error() => Err(CacheError::Protocol),
            Ok(_) | Err(CacheError::Network) => {
                self.inner
                    .read_offline_unlocked(&pairing.device_id, &secret_id, purpose)
                    .await
            }
            Err(e) => Err(e),
        }
    }

    pub(super) async fn connection_status(&self, github: bool) -> &'static str {
        let pairing = match self.inner.load_pairing().await {
            Ok(Some(p)) => p,
            Ok(None) => return "absent",
            Err(_) => return "unavailable",
        };
        let (method, path, body) = if github {
            (
                reqwest::Method::POST,
                "/connections/github/check",
                Some(serde_json::json!({})),
            )
        } else {
            (reqwest::Method::GET, "/devices?limit=1", None)
        };
        let Ok(url) = api_url(&pairing.origin, path) else {
            return "unavailable";
        };
        match self
            .inner
            .send_authed(method, url, &pairing.token, body)
            .await
        {
            Ok((StatusCode::OK, bytes)) if github => {
                let data = serde_json::from_slice::<serde_json::Value>(&bytes).unwrap_or_default();
                match data["state"].as_str() {
                    Some("ok") => "ok",
                    Some("invalid") => "invalid",
                    Some("absent") => "absent",
                    Some("missing_scope") => "missing_scope",
                    _ => "unavailable",
                }
            }
            Ok((StatusCode::OK, _)) => "ok",
            Ok((StatusCode::UNAUTHORIZED, _)) => "invalid",
            Ok((StatusCode::FORBIDDEN, _)) => "missing_scope",
            _ => "unavailable",
        }
    }

    pub async fn resolve_github_token(&self) -> Result<Option<SecretValue>, CacheError> {
        let _guard = self.inner.ops.lock().await;
        let pairing = self.inner.pairing().await?;
        let leased = match self.inner.discover(&pairing).await {
            Ok(Some(id)) => self.lease_unlocked(&pairing, &id, "github_master").await?,
            Ok(None) => return Ok(None),
            Err(CacheError::Network) => {
                let Some(id) = self.inner.disk(&pairing.device_id)?.github_secret_id else {
                    return Ok(None);
                };
                self.inner
                    .read_offline_unlocked(&pairing.device_id, &id, "github_master")
                    .await?
            }
            Err(e) => return Err(e),
        };
        if self.inner.load_pairing().await?.as_ref() != Some(&pairing) {
            self.inner.clear_unlocked().await?;
            return Err(CacheError::NotPaired);
        }
        if !leased.from_cache && self.status().pending_uses > 0 {
            let cache = self.clone();
            tauri::async_runtime::spawn(async move {
                let _ = cache.sync_uses().await;
            });
        }
        Ok(Some(leased.value))
    }

    pub async fn sync_uses(&self) -> Result<SyncResult, CacheError> {
        let _guard = self.inner.ops.lock().await;
        let pairing = self.inner.pairing().await?;
        let mut disk = self.inner.disk(&pairing.device_id)?;
        let mut result = SyncResult {
            accepted: 0,
            deduplicated: 0,
            remaining: 0,
        };
        #[derive(Deserialize)]
        struct Reply {
            accepted: usize,
            deduplicated: usize,
        }
        while !disk.pending_uses.is_empty() {
            let count = disk.pending_uses.len().min(MAX_USES_BATCH);
            let body = serde_json::json!({"items":&disk.pending_uses[..count]});
            let url = api_url(&pairing.origin, "/ade/uses")?;
            let (status, bytes) = self
                .inner
                .send_authed(reqwest::Method::POST, url, &pairing.token, Some(body))
                .await?;
            self.inner.check_status(status).await?;
            let reply: Reply = serde_json::from_slice(&bytes).map_err(|_| CacheError::Protocol)?;
            if reply.accepted.checked_add(reply.deduplicated) != Some(count) {
                return Err(CacheError::Protocol);
            }
            result.accepted += reply.accepted;
            result.deduplicated += reply.deduplicated;
            disk.pending_uses.drain(..count);
            save_disk(&self.inner.cache_path, &disk)?;
        }
        Ok(result)
    }

    pub async fn clear(&self) -> Result<(), CacheError> {
        let _guard = self.inner.ops.lock().await;
        self.inner.clear_unlocked().await
    }
    pub fn clear_in_background(&self) {
        let cache = self.clone();
        tauri::async_runtime::spawn(async move {
            let _ = cache.clear().await;
        });
    }
    pub fn status(&self) -> VaultCacheStatus {
        let disk = load_disk(&self.inner.cache_path).ok().flatten();
        VaultCacheStatus {
            cached_count: disk.as_ref().map_or(0, |d| d.entries.len()),
            pending_uses: disk.map_or(0, |d| d.pending_uses.len()),
        }
    }
}

impl Inner {
    fn disk(&self, device_id: &str) -> Result<DiskCache, CacheError> {
        match load_disk(&self.cache_path)? {
            Some(disk) if disk.device_id.eq_ignore_ascii_case(device_id) => Ok(disk),
            _ => Ok(DiskCache::empty(device_id.to_ascii_lowercase())),
        }
    }

    async fn check_status(&self, status: StatusCode) -> Result<(), CacheError> {
        match status {
            StatusCode::OK => Ok(()),
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN | StatusCode::NOT_FOUND => {
                self.clear_unlocked().await?;
                Err(CacheError::Denied)
            }
            _ if status.is_server_error() => Err(CacheError::Network),
            _ => Err(CacheError::Protocol),
        }
    }

    async fn discover(&self, pairing: &Pairing) -> Result<Option<String>, CacheError> {
        #[derive(Deserialize)]
        struct Access {
            ade: bool,
        }
        #[derive(Deserialize)]
        struct Item {
            id: String,
            #[serde(rename = "type")]
            kind: String,
            access: Access,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Page {
            items: Vec<Item>,
            next_cursor: Option<String>,
        }
        let mut url = api_url(&pairing.origin, "/secrets?limit=100")?;
        loop {
            let (status, bytes) = self
                .send_authed(reqwest::Method::GET, url.clone(), &pairing.token, None)
                .await?;
            self.check_status(status).await?;
            let page: Page = serde_json::from_slice(&bytes).map_err(|_| CacheError::Protocol)?;
            let found = page
                .items
                .into_iter()
                .find(|item| item.kind == "github_token" && item.access.ade)
                .map(|item| item.id.to_ascii_lowercase());
            if found.is_none() {
                if let Some(cursor) = page.next_cursor {
                    url.set_query(Some("limit=100"));
                    url.query_pairs_mut().append_pair("after", &cursor);
                    continue;
                }
            }
            let mut disk = self.disk(&pairing.device_id)?;
            if disk.github_secret_id != found {
                if let Some(old) = disk.github_secret_id.take() {
                    disk.entries.remove(&old);
                }
                disk.github_secret_id = found.clone();
                save_disk(&self.cache_path, &disk)?;
            }
            return Ok(found);
        }
    }

    async fn load_pairing(&self) -> Result<Option<Pairing>, CacheError> {
        let store = self.pairing_store.clone();
        tauri::async_runtime::spawn_blocking(move || store.load())
            .await
            .map_err(|_| CacheError::Vault)?
            .map_err(|_| CacheError::Vault)
    }

    async fn pairing(&self) -> Result<Pairing, CacheError> {
        if let Some(p) = self.load_pairing().await? {
            return Ok(p);
        }
        self.clear_unlocked().await?;
        Err(CacheError::NotPaired)
    }

    async fn delete_key(&self) -> Result<(), CacheError> {
        let store = self.key_store.clone();
        tauri::async_runtime::spawn_blocking(move || store.delete())
            .await
            .map_err(|_| CacheError::Vault)?
    }

    async fn key(&self, create: bool) -> Result<[u8; 32], CacheError> {
        let store = self.key_store.clone();
        tauri::async_runtime::spawn_blocking(move || {
            if let Some(key) = store.load()? {
                return Ok(key);
            }
            if !create {
                return Err(CacheError::Corrupted);
            }
            let key = crypto::new_key()?;
            store.save(&key)?;
            Ok(key)
        })
        .await
        .map_err(|_| CacheError::Vault)?
    }

    async fn store_secret(
        &self,
        device_id: &str,
        secret_id: &str,
        plain: &PlainEntry,
    ) -> Result<(), CacheError> {
        let mut disk = self.disk(device_id)?;
        let key = Zeroizing::new(self.key(disk.entries.is_empty()).await?);
        let mut bytes = serde_json::to_vec(plain).map_err(|_| CacheError::Crypto)?;
        let sealed = crypto::seal(&key, device_id, secret_id, &bytes);
        bytes.zeroize();
        disk.entries.insert(secret_id.to_owned(), sealed?);
        save_disk(&self.cache_path, &disk)
    }

    async fn read_offline_unlocked(
        &self,
        device_id: &str,
        secret_id: &str,
        purpose: &str,
    ) -> Result<LeasedSecret, CacheError> {
        let mut disk = self.disk(device_id)?;
        let sealed = disk.entries.get(secret_id).ok_or(CacheError::Network)?;
        let key = Zeroizing::new(self.key(false).await?);
        let mut bytes = crypto::open(&key, device_id, secret_id, sealed)?;
        let parsed = serde_json::from_slice::<PlainEntry>(&bytes);
        bytes.zeroize();
        let mut plain = parsed.map_err(|_| CacheError::Corrupted)?;
        let now_ms = self.clock.now_ms();
        if plain.purpose != purpose {
            return Err(CacheError::Corrupted);
        }
        if now_ms < plain.renewed_at_ms
            || now_ms >= plain.expires_at_ms
            || now_ms.saturating_sub(plain.renewed_at_ms) >= OFFLINE_TTL_MS
        {
            self.evict_secret_unlocked(device_id, secret_id).await?;
            return Err(CacheError::Expired);
        }
        let used_at = OffsetDateTime::from_unix_timestamp_nanos(i128::from(now_ms) * 1_000_000)
            .map_err(|_| CacheError::Protocol)?
            .format(&Rfc3339)
            .map_err(|_| CacheError::Protocol)?;
        disk.pending_uses.push(OfflineUse {
            id: crypto::new_uuid_v4()?,
            secret_id: secret_id.to_owned(),
            purpose: purpose.to_owned(),
            used_at,
        });
        save_disk(&self.cache_path, &disk)?;
        Ok(LeasedSecret {
            secret_id: secret_id.to_owned(),
            value: SecretValue::new(std::mem::take(&mut plain.value)),
            version: plain.version,
            renewed_at_ms: plain.renewed_at_ms,
            from_cache: true,
        })
    }

    async fn evict_secret_unlocked(
        &self,
        device_id: &str,
        secret_id: &str,
    ) -> Result<(), CacheError> {
        let mut disk = self.disk(device_id)?;
        disk.entries.remove(secret_id);
        if disk.github_secret_id.as_deref() == Some(secret_id) {
            disk.github_secret_id = None;
        }
        if save_disk(&self.cache_path, &disk).is_err() {
            self.clear_unlocked().await?;
        }
        Ok(())
    }

    async fn clear_unlocked(&self) -> Result<(), CacheError> {
        let disk = remove_disk(&self.cache_path);
        let key = self.delete_key().await;
        disk.and(key)
    }

    async fn send_authed(
        &self,
        method: reqwest::Method,
        url: Url,
        token: &str,
        body: Option<serde_json::Value>,
    ) -> Result<(StatusCode, Vec<u8>), CacheError> {
        let mut req = self.http.request(method, url);
        let mut auth =
            HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| CacheError::Protocol)?;
        auth.set_sensitive(true);
        req = req.header(AUTHORIZATION, auth);
        if let Some(body) = body {
            let encoded = serde_json::to_vec(&body).map_err(|_| CacheError::Protocol)?;
            req = req.header(CONTENT_TYPE, "application/json").body(encoded);
        }
        let mut resp = req.send().await.map_err(|_| CacheError::Network)?;
        let status = resp.status();
        if status != StatusCode::OK {
            return Ok((status, Vec::new()));
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = resp.chunk().await.map_err(|_| CacheError::Network)? {
            if bytes.len() + chunk.len() > MAX_LEASE_RESPONSE_BYTES {
                return Err(CacheError::Protocol);
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok((status, bytes))
    }
}

fn api_url(origin: &str, path: &str) -> Result<Url, CacheError> {
    let base = origin.trim_end_matches('/');
    Url::parse(&format!("{base}/api/v1{path}")).map_err(|_| CacheError::Protocol)
}
