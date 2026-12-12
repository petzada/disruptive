//! Updater com o repositório privado (issue #139, ADR 0008).
//!
//! Os assets de release de um repositório privado só saem com autenticação, então o
//! endpoint público (`releases/latest/download/latest.json`) dá 404. O release embute
//! no binário um token de leitura (fine-grained, só `Contents: read` neste repositório)
//! por `DISRUPTIVE_UPDATER_TOKEN`, em tempo de compilação. O token fica só no Rust:
//! nunca vai para o webview, para log ou para um comando.
//!
//! Com o token, a checagem roda aqui:
//! 1. `GET /repos/{repo}/releases/latest` acha o asset `latest.json`;
//! 2. o `tauri-plugin-updater` lê o manifesto pela API do asset
//!    (`/repos/{repo}/releases/assets/{id}`, `Accept: application/octet-stream`);
//! 3. o manifesto aponta cada instalador também para a API do asset, e o download manda
//!    os mesmos cabeçalhos. A API responde com um redirect para outro host (o
//!    armazenamento dos assets), e o `reqwest` tira o `Authorization` em redirect entre
//!    hosts (`remove_sensitive_headers`), então o token não sai do `api.github.com`.
//!
//! Sem token, nada disto roda: vale o plugin com o endpoint da configuração.

use std::sync::Mutex;
use std::time::Duration;

use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, AUTHORIZATION};
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, Runtime, State, Url};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::updater::UpdaterState;

/// Repositório dos releases quando a build não diz outro (`DISRUPTIVE_UPDATER_REPO`).
pub const DEFAULT_REPO: &str = "petzada/disruptive";
const GITHUB_API: &str = "https://api.github.com";
const MANIFEST_ASSET: &str = "latest.json";
const OCTET_STREAM: &str = "application/octet-stream";
const USER_AGENT: &str = "disruptive-updater";
const TIMEOUT: Duration = Duration::from_secs(30);

/// O token embutido nesta build, se houver (vazio conta como sem token).
fn token() -> Option<&'static str> {
    non_empty(option_env!("DISRUPTIVE_UPDATER_TOKEN"))
}

/// O repositório dos releases: `DISRUPTIVE_UPDATER_REPO` no build, ou o padrão.
fn repo() -> &'static str {
    non_empty(option_env!("DISRUPTIVE_UPDATER_REPO"))
        .filter(|repo| valid_repo(repo))
        .unwrap_or(DEFAULT_REPO)
}

fn non_empty(value: Option<&'static str>) -> Option<&'static str> {
    value.map(str::trim).filter(|value| !value.is_empty())
}

/// `dono/repo` com só letras, números, `-`, `_` e `.`.
pub fn valid_repo(repo: &str) -> bool {
    let mut parts = repo.split('/');
    let ok = |part: Option<&str>| {
        part.is_some_and(|part| {
            !part.is_empty()
                && part
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        })
    };
    ok(parts.next()) && ok(parts.next()) && parts.next().is_none()
}

/// Se esta build tem o token de leitura do updater.
pub fn has_token() -> bool {
    token().is_some()
}

/// Cabeçalhos com o token. O valor fica marcado como sensível (o `Debug` não o mostra).
pub fn auth_headers(token: &str, accept: &'static str) -> Result<HeaderMap, String> {
    let mut auth = HeaderValue::from_str(&format!("Bearer {token}"))
        .map_err(|_| "o token do updater desta build é inválido".to_string())?;
    auth.set_sensitive(true);
    let mut headers = HeaderMap::new();
    headers.insert(AUTHORIZATION, auth);
    headers.insert(ACCEPT, HeaderValue::from_static(accept));
    Ok(headers)
}

/// URL da API de um asset de release. É a que o `latest.json` usa para os instaladores.
pub fn asset_api_url(api: &str, repo: &str, id: u64) -> String {
    format!("{api}/repos/{repo}/releases/assets/{id}")
}

#[derive(Deserialize)]
struct Release {
    #[serde(default)]
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    id: u64,
    name: String,
}

/// O id do asset `latest.json` na resposta de `releases/latest`.
pub fn manifest_asset_id(release: &[u8]) -> Result<u64, String> {
    let release: Release = serde_json::from_slice(release)
        .map_err(|_| "resposta inesperada da API de releases do GitHub".to_string())?;
    release
        .assets
        .iter()
        .find(|asset| asset.name == MANIFEST_ASSET)
        .map(|asset| asset.id)
        .ok_or_else(|| format!("o último release não tem o {MANIFEST_ASSET}"))
}

/// Cliente HTTP do passo 1, com o mesmo TLS do plugin.
fn client() -> Result<reqwest::Client, String> {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        // O mesmo provedor que o plugin instala (ring). Só falha se outro já instalou um no
        // meio tempo, o que também serve.
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    reqwest::Client::builder()
        .user_agent(USER_AGENT)
        .timeout(TIMEOUT)
        .build()
        .map_err(|error| format!("o cliente HTTP do updater não subiu: {error}"))
}

/// Passo 1: a URL da API do `latest.json` do último release (sem rascunhos nem pré-releases).
pub async fn manifest_url(
    client: &reqwest::Client,
    api: &str,
    repo: &str,
    token: &str,
) -> Result<Url, String> {
    let mut headers = auth_headers(token, "application/vnd.github+json")?;
    headers.insert(
        "X-GitHub-Api-Version",
        HeaderValue::from_static("2022-11-28"),
    );
    let response = client
        .get(format!("{api}/repos/{repo}/releases/latest"))
        .headers(headers)
        .send()
        .await
        .map_err(|error| {
            format!(
                "não deu para consultar os releases: {}",
                error.without_url()
            )
        })?;
    let status = response.status();
    if status == reqwest::StatusCode::NOT_FOUND {
        return Err(
            "nenhum release publicado, ou o token do updater não enxerga o repositório".into(),
        );
    }
    if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
        return Err(format!(
            "o GitHub recusou o token do updater (HTTP {})",
            status.as_u16()
        ));
    }
    if !status.is_success() {
        return Err(format!(
            "a API de releases do GitHub respondeu HTTP {}",
            status.as_u16()
        ));
    }
    let body = response
        .bytes()
        .await
        .map_err(|error| format!("não deu para ler o release: {}", error.without_url()))?;
    let id = manifest_asset_id(&body)?;
    Url::parse(&asset_api_url(api, repo, id)).map_err(|error| error.to_string())
}

/// Atualização achada pelo `updater_check`, guardada até instalar ou descartar.
#[derive(Default)]
pub struct PrivateUpdater {
    update: Mutex<Option<Update>>,
    bytes: Mutex<Option<Vec<u8>>>,
}

impl PrivateUpdater {
    fn reset(&self, update: Option<Update>) {
        *self.update.lock().unwrap_or_else(|e| e.into_inner()) = update;
        *self.bytes.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }

    fn pending(&self) -> Result<Update, String> {
        self.update
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
            .ok_or_else(|| "nenhuma atualização pendente".to_string())
    }
}

/// O que a web recebe de uma atualização (o mesmo formato do `check()` do plugin, sem o `rid`).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateMetadata {
    version: String,
    current_version: String,
    date: Option<String>,
    body: Option<String>,
}

/// Eventos do download, no formato do plugin (`{ event, data }`).
#[derive(Clone, Serialize)]
#[serde(tag = "event", content = "data")]
pub enum DownloadEvent {
    #[serde(rename_all = "camelCase")]
    Started {
        content_length: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    Progress {
        chunk_length: usize,
    },
    Finished,
}

/// Token da build, só quando o updater está ligado (com a chave pública).
fn require_token(state: &UpdaterState) -> Result<&'static str, String> {
    match token() {
        Some(token) if state.enabled => Ok(token),
        _ => Err("esta build não usa o updater com token".into()),
    }
}

/// `{}` → `boolean`. `true` quando esta build atualiza pelo repositório privado, com os
/// comandos `updater_check`, `updater_download`, `updater_install` e `updater_close`.
/// O token em si nunca sai do Rust.
#[tauri::command]
pub fn updater_private(state: State<'_, UpdaterState>) -> bool {
    state.enabled && has_token()
}

/// `{}` → `UpdateMetadata | null`. Procura a versão nova no último release.
#[tauri::command]
pub async fn updater_check<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, UpdaterState>,
    pending: State<'_, PrivateUpdater>,
) -> Result<Option<UpdateMetadata>, String> {
    let token = require_token(&state)?;
    let repo = repo();
    let endpoint = manifest_url(&client()?, GITHUB_API, repo, token).await?;
    let updater = app
        .updater_builder()
        .endpoints(vec![endpoint])
        .map_err(|error| error.to_string())?
        .headers(auth_headers(token, OCTET_STREAM)?)
        .timeout(TIMEOUT)
        // No Windows o instalador fecha o app com `std::process::exit`, sem `RunEvent::Exit`
        // nem a bandeja segurando a janela: o sidecar para aqui antes, de forma limpa.
        .on_before_exit({
            let app = app.clone();
            move || {
                if let Some(sidecar) = app.try_state::<crate::sidecar::Sidecar>() {
                    sidecar.shutdown();
                }
                app.cleanup_before_exit();
            }
        })
        .build()
        .map_err(|error| error.to_string())?;
    let update = updater.check().await.map_err(|error| error.to_string())?;
    let metadata = update.as_ref().map(|update| UpdateMetadata {
        version: update.version.clone(),
        current_version: update.current_version.clone(),
        date: update
            .raw_json
            .get("pub_date")
            .and_then(|date| date.as_str())
            .map(str::to_owned),
        body: update.body.clone(),
    });
    pending.reset(update);
    Ok(metadata)
}

/// `{ onEvent: Channel<DownloadEvent> }` → `void`. Baixa e confere a assinatura do instalador.
#[tauri::command]
pub async fn updater_download(
    state: State<'_, UpdaterState>,
    pending: State<'_, PrivateUpdater>,
    on_event: Channel<DownloadEvent>,
) -> Result<(), String> {
    require_token(&state)?;
    let update = pending.pending()?;
    let mut started = false;
    let bytes = update
        .download(
            |chunk_length, content_length| {
                if !started {
                    started = true;
                    let _ = on_event.send(DownloadEvent::Started { content_length });
                }
                let _ = on_event.send(DownloadEvent::Progress { chunk_length });
            },
            || {
                let _ = on_event.send(DownloadEvent::Finished);
            },
        )
        .await
        .map_err(|error| error.to_string())?;
    *pending.bytes.lock().unwrap_or_else(|e| e.into_inner()) = Some(bytes);
    Ok(())
}

/// `{}` → `void`. Roda o instalador baixado; no Windows ele fecha o app e o abre de novo.
#[tauri::command]
pub async fn updater_install(
    state: State<'_, UpdaterState>,
    pending: State<'_, PrivateUpdater>,
) -> Result<(), String> {
    require_token(&state)?;
    let update = pending.pending()?;
    let bytes = pending
        .bytes
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take()
        .ok_or_else(|| "a atualização ainda não foi baixada".to_string())?;
    update.install(bytes).map_err(|error| error.to_string())
}

/// `{}` → `void`. Descarta a atualização pendente.
#[tauri::command]
pub fn updater_close(pending: State<'_, PrivateUpdater>) {
    pending.reset(None);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::mpsc;

    /// Servidor HTTP de mentira: responde `responses` em ordem, uma por conexão, e devolve
    /// o texto de cada requisição recebida.
    fn serve(responses: Vec<String>) -> (String, mpsc::Receiver<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let (sender, receiver) = mpsc::channel();
        std::thread::spawn(move || {
            for response in responses {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = Vec::new();
                let mut buffer = [0u8; 4096];
                while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                    let read = stream.read(&mut buffer).unwrap();
                    if read == 0 {
                        break;
                    }
                    request.extend_from_slice(&buffer[..read]);
                }
                sender
                    .send(String::from_utf8_lossy(&request).to_lowercase())
                    .unwrap();
                stream.write_all(response.as_bytes()).unwrap();
            }
        });
        (base, receiver)
    }

    fn ok(body: &str) -> String {
        format!(
            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
            body.len()
        )
    }

    fn status(code: u16) -> String {
        format!("HTTP/1.1 {code} X\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
    }

    const RELEASE: &str = r#"{"tag_name":"v0.2.0","assets":[
        {"id":11,"name":"disruptive_0.2.0_x64-setup.exe"},
        {"id":12,"name":"latest.json"},
        {"id":13,"name":"disruptive_0.2.0_x64_en-US.msi"}]}"#;

    #[test]
    fn acha_o_latest_json_entre_os_assets() {
        assert_eq!(manifest_asset_id(RELEASE.as_bytes()), Ok(12));
    }

    #[test]
    fn release_sem_manifesto_vira_erro() {
        let release = r#"{"assets":[{"id":1,"name":"latest.json.sig"}]}"#;
        assert!(manifest_asset_id(release.as_bytes()).is_err());
        assert!(manifest_asset_id(b"{}").is_err());
        assert!(manifest_asset_id(b"<html>").is_err());
    }

    #[test]
    fn url_da_api_do_asset() {
        assert_eq!(
            asset_api_url(GITHUB_API, "petzada/disruptive", 42),
            "https://api.github.com/repos/petzada/disruptive/releases/assets/42"
        );
    }

    #[test]
    fn repo_valido() {
        assert!(valid_repo("petzada/disruptive"));
        assert!(valid_repo("a-b/c_d.e"));
        assert!(!valid_repo("petzada"));
        assert!(!valid_repo("a/b/c"));
        assert!(!valid_repo("a/"));
        assert!(!valid_repo("a/b?x=1"));
    }

    #[test]
    fn token_vai_como_bearer_sensivel() {
        let headers = auth_headers("ghp_fake", OCTET_STREAM).unwrap();
        let auth = &headers[AUTHORIZATION];
        assert_eq!(auth, "Bearer ghp_fake");
        assert!(auth.is_sensitive());
        assert!(!format!("{headers:?}").contains("ghp_fake"));
        assert_eq!(headers[ACCEPT], OCTET_STREAM);
        assert!(auth_headers("com\nquebra", OCTET_STREAM).is_err());
    }

    #[test]
    fn consulta_o_ultimo_release_com_o_token() {
        let (api, requests) = serve(vec![ok(RELEASE)]);
        let url = tauri::async_runtime::block_on(manifest_url(
            &client().unwrap(),
            &api,
            "petzada/disruptive",
            "ghp_fake",
        ))
        .unwrap();
        assert_eq!(
            url.as_str(),
            format!("{api}/repos/petzada/disruptive/releases/assets/12")
        );
        let request = requests.recv().unwrap();
        assert!(request.starts_with("get /repos/petzada/disruptive/releases/latest http/1.1"));
        assert!(request.contains("authorization: bearer ghp_fake"));
        assert!(request.contains("accept: application/vnd.github+json"));
        assert!(request.contains("user-agent: disruptive-updater"));
    }

    #[test]
    fn erros_da_api_viram_mensagem_sem_o_token() {
        for (code, expected) in [
            (404, "nenhum release"),
            (401, "recusou o token"),
            (403, "recusou o token"),
            (500, "HTTP 500"),
        ] {
            let (api, _requests) = serve(vec![status(code)]);
            let error = tauri::async_runtime::block_on(manifest_url(
                &client().unwrap(),
                &api,
                "petzada/disruptive",
                "ghp_fake",
            ))
            .unwrap_err();
            assert!(error.contains(expected), "{code}: {error}");
            assert!(!error.contains("ghp_fake"));
        }
    }

    /// O download do instalador passa pela API do asset, que redireciona para outro host. O
    /// `reqwest` (o mesmo do plugin) precisa tirar o `Authorization` nesse redirect.
    #[test]
    fn redirect_para_outro_host_nao_leva_o_token() {
        let (storage, storage_requests) = serve(vec![ok("instalador")]);
        let (api, api_requests) = serve(vec![format!(
            "HTTP/1.1 302 Found\r\nlocation: {storage}/asset?sig=x\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
        )]);
        let body = tauri::async_runtime::block_on(async {
            client()
                .unwrap()
                .get(asset_api_url(&api, "petzada/disruptive", 11))
                .headers(auth_headers("ghp_fake", OCTET_STREAM).unwrap())
                .send()
                .await
                .unwrap()
                .text()
                .await
                .unwrap()
        });
        assert_eq!(body, "instalador");
        let to_api = api_requests.recv().unwrap();
        assert!(to_api.contains("authorization: bearer ghp_fake"));
        assert!(to_api.contains("accept: application/octet-stream"));
        let to_storage = storage_requests.recv().unwrap();
        assert!(to_storage.starts_with("get /asset?sig=x"));
        assert!(!to_storage.contains("authorization"));
        assert!(!to_storage.contains("ghp_fake"));
    }
}
