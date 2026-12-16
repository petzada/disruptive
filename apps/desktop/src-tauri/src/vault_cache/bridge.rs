//! Canal local (loopback `127.0.0.1`) entre o processo nativo do desktop e o sidecar `ade-server`.
//!
//! - Nunca passa pelo webview nem por argumentos de linha de comando.
//! - O sidecar recebe `DISRUPTIVE_VAULT_BRIDGE_URL` e `DISRUPTIVE_VAULT_BRIDGE_TOKEN` apenas no
//!   bloco de ambiente na partida e apaga as variáveis imediatamente ao ler (`takeConfig`), antes
//!   de abrir qualquer processo filho (agentes, terminais, git).
//! - O token de ponte é gerado aleatoriamente (32 bytes hex) a cada execução do app e comparado em
//!   tempo constante.
//! - Estado sem credenciais em /pairing-status e /github-status. Token para operações Git em `POST /github-token` -> `200 {"token":"..."}` (com `Cache-Control: no-store`)
//!   ou `204 No Content` quando não há token do Vault disponível.

use std::fmt;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use super::crypto::ct_eq;
use super::VaultCache;
use crate::sidecar::new_token;

pub const BRIDGE_URL_ENV: &str = "DISRUPTIVE_VAULT_BRIDGE_URL";
pub const BRIDGE_TOKEN_ENV: &str = "DISRUPTIVE_VAULT_BRIDGE_TOKEN";

/// Credenciais efêmeras do canal local, passadas apenas ao sidecar pelo ambiente.
#[derive(Clone)]
pub struct VaultBridgeInfo {
    pub url: String,
    pub token: String,
}

impl fmt::Debug for VaultBridgeInfo {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VaultBridgeInfo")
            .field("url", &self.url)
            .field("token", &"<oculto>")
            .finish()
    }
}

/// Servidor loopback do canal nativo. Ao ser descartado ou encerrado, para de aceitar conexões.
pub struct VaultBridge {
    info: VaultBridgeInfo,
    stop: Arc<AtomicBool>,
}

impl VaultBridge {
    pub fn start(cache: VaultCache) -> Result<Self, String> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).map_err(|e| e.to_string())?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        listener.set_nonblocking(true).map_err(|e| e.to_string())?;
        let token = new_token()?;
        let info = VaultBridgeInfo {
            url: format!("http://127.0.0.1:{port}"),
            token: token.clone(),
        };
        let stop = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::clone(&stop);

        let slots = Arc::new(tokio::sync::Semaphore::new(8));
        std::thread::Builder::new()
            .name("ade-vault-bridge".into())
            .spawn(move || {
                while !stop_flag.load(Ordering::Relaxed) {
                    match listener.accept() {
                        Ok((stream, _)) => {
                            let cache = cache.clone();
                            let token = token.clone();
                            if let Ok(slot) = slots.clone().try_acquire_owned() {
                                std::thread::spawn(move || {
                                    let _slot = slot;
                                    handle_connection(stream, &token, &cache)
                                });
                            }
                        }
                        Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(25));
                        }
                        Err(_) => break,
                    }
                }
            })
            .map_err(|e| e.to_string())?;

        Ok(Self { info, stop })
    }

    pub fn info(&self) -> VaultBridgeInfo {
        self.info.clone()
    }

    pub fn shutdown(&self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

impl Drop for VaultBridge {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn handle_connection(mut stream: TcpStream, expected_token: &str, cache: &VaultCache) {
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));

    let mut reader = BufReader::new((&stream).take(16 * 1024));
    let mut complete = false;
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).unwrap_or(0) == 0 {
        return;
    }
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("");

    let mut auth_header: Option<String> = None;
    let mut has_origin = false;
    for _ in 0..64 {
        let mut line = String::new();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                let trimmed = line.trim_end_matches(['\r', '\n']);
                if trimmed.is_empty() && line.ends_with('\n') {
                    complete = true;
                    break;
                }
                if let Some((name, value)) = trimmed.split_once(':') {
                    if name.eq_ignore_ascii_case("authorization") {
                        auth_header = Some(value.trim().to_string());
                    } else if name.eq_ignore_ascii_case("origin") {
                        has_origin = true;
                    }
                }
            }
        }
    }

    // Recusa qualquer pedido com cabeçalho Origin (navegador/webview).
    if !complete || has_origin {
        write_response(&mut stream, "403 Forbidden", None);
        return;
    }

    let provided = auth_header
        .as_deref()
        .and_then(|v| {
            v.strip_prefix("Bearer ")
                .or_else(|| v.strip_prefix("bearer "))
        })
        .unwrap_or("");
    if !ct_eq(provided.as_bytes(), expected_token.as_bytes()) {
        write_response(&mut stream, "401 Unauthorized", None);
        return;
    }

    if method == "POST" && matches!(path, "/pairing-status" | "/github-status") {
        let state =
            tauri::async_runtime::block_on(cache.connection_status(path == "/github-status"));
        write_response(
            &mut stream,
            "200 OK",
            Some(&serde_json::json!(state).to_string()),
        );
        return;
    }
    if method != "POST" || path != "/github-token" {
        write_response(&mut stream, "404 Not Found", None);
        return;
    }

    match tauri::async_runtime::block_on(cache.resolve_github_token()) {
        Ok(Some(secret)) => {
            let body = serde_json::json!({ "token": secret.as_str() }).to_string();
            write_response(&mut stream, "200 OK", Some(&body));
        }
        Ok(None) | Err(_) => {
            write_response(&mut stream, "204 No Content", None);
        }
    }
}

fn write_response(stream: &mut TcpStream, status: &str, json_body: Option<&str>) {
    let response = match json_body {
        Some(body) => format!(
            "HTTP/1.1 {status}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        ),
        None => format!(
            "HTTP/1.1 {status}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        ),
    };
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}
