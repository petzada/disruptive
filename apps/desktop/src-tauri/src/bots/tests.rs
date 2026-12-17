//! Testes da conexão com a VPS contra um servidor falso local (HTTP e WS no mesmo endereço de
//! loopback), com o cofre trocado por memória. Nenhum acesso à rede de fora.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, mpsc};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::Message;

use super::events::{handle_frame, Cursor, Frame, EVENT_TYPES, NOT_FORWARDED};
use super::rules::{ErrorCode, Policy};
use super::store::{Pairing, PairingStore};
use super::{BotsLink, LinkState, Outbound};

const CODE: &str = "12345678";
const TOKEN: &str = "tok_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const DEVICE: &str = "0b6f1c1e-6c2b-4d1a-9a7e-2f1d3c4b5a69";
const OTHER: &str = "1c7a2d2f-7d3c-4e2b-8b8f-3a2e4d5c6b7a";
const TICKET: &str = "ticket_0123456789abcdef";
const WAIT: Duration = Duration::from_secs(10);

// ---------------------------------------------------------------- cofre em memória

#[derive(Default)]
struct MemoryStore {
    value: Mutex<Option<Pairing>>,
    fail_save: AtomicBool,
}

impl PairingStore for MemoryStore {
    fn load(&self) -> Result<Option<Pairing>, super::rules::BotsError> {
        Ok(self.value.lock().unwrap().clone())
    }
    fn save(&self, pairing: &Pairing) -> Result<(), super::rules::BotsError> {
        if self.fail_save.load(Ordering::SeqCst) {
            return Err(ErrorCode::Vault.into());
        }
        *self.value.lock().unwrap() = Some(pairing.clone());
        Ok(())
    }
    fn clear(&self) -> Result<(), super::rules::BotsError> {
        *self.value.lock().unwrap() = None;
        Ok(())
    }
}

// ---------------------------------------------------------------- servidor falso

#[derive(Clone, Debug)]
struct Seen {
    method: String,
    path: String,
    authorization: Option<String>,
    origin_header: bool,
    body: String,
}

#[derive(Default)]
struct FakeState {
    seen: Vec<Seen>,
    revoked: bool,
    redirect_pairing: bool,
    ws_auth: Vec<serde_json::Value>,
}

/// Comandos para os WebSockets abertos.
#[derive(Clone, Debug)]
enum WsCommand {
    Send(String),
    Close(u16),
    Drop,
}

struct Fake {
    origin: String,
    state: Arc<Mutex<FakeState>>,
    ws: broadcast::Sender<WsCommand>,
}

impl Fake {
    async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let state = Arc::new(Mutex::new(FakeState::default()));
        let (ws, _) = broadcast::channel(16);
        let accept_state = state.clone();
        let accept_ws = ws.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let state = accept_state.clone();
                let ws = accept_ws.subscribe();
                tokio::spawn(serve(stream, state, ws));
            }
        });
        Self { origin, state, ws }
    }

    fn seen(&self) -> Vec<Seen> {
        self.state.lock().unwrap().seen.clone()
    }

    fn ws(&self, command: WsCommand) {
        let _ = self.ws.send(command);
    }
}

async fn read_head(stream: &mut TcpStream) -> Option<(String, Vec<u8>)> {
    let mut buf = vec![0u8; 16 * 1024];
    loop {
        let n = stream.peek(&mut buf).await.ok()?;
        if n == 0 {
            return None;
        }
        if let Some(end) = buf[..n].windows(4).position(|w| w == b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&buf[..end]).to_string();
            return Some((head, buf[..n].to_vec()));
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

fn header<'a>(head: &'a str, name: &str) -> Option<&'a str> {
    head.lines().skip(1).find_map(|line| {
        let (key, value) = line.split_once(':')?;
        key.trim()
            .eq_ignore_ascii_case(name)
            .then_some(value.trim())
    })
}

async fn serve(
    mut stream: TcpStream,
    state: Arc<Mutex<FakeState>>,
    ws: broadcast::Receiver<WsCommand>,
) {
    let Some((head, _)) = read_head(&mut stream).await else {
        return;
    };
    let mut first = head.lines().next().unwrap_or_default().split(' ');
    let method = first.next().unwrap_or_default().to_string();
    let path = first.next().unwrap_or_default().to_string();
    if header(&head, "upgrade").is_some_and(|v| v.eq_ignore_ascii_case("websocket")) {
        return serve_ws(stream, state, ws, path).await;
    }

    // Consome o cabeçalho e o corpo.
    let length: usize = header(&head, "content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    let mut skip = vec![0u8; head.len() + 4];
    stream.read_exact(&mut skip).await.unwrap();
    let mut body = vec![0u8; length];
    stream.read_exact(&mut body).await.unwrap();
    let body = String::from_utf8_lossy(&body).to_string();
    let authorization = header(&head, "authorization").map(str::to_string);
    let bearer_ok = authorization.as_deref() == Some(&format!("Bearer {TOKEN}"));

    let (status, payload) = {
        let mut state = state.lock().unwrap();
        state.seen.push(Seen {
            method: method.clone(),
            path: path.clone(),
            authorization: authorization.clone(),
            origin_header: header(&head, "origin").is_some(),
            body: body.clone(),
        });
        let authed = bearer_ok && !state.revoked;
        let unauth = (
            401,
            r#"{"error":{"code":"unauthenticated","requestId":"r"}}"#.to_string(),
        );
        match (method.as_str(), path.as_str()) {
            ("POST", "/api/v1/devices") if state.redirect_pairing => (302, String::new()),
            ("POST", "/api/v1/devices") => {
                let parsed: serde_json::Value = serde_json::from_str(&body).unwrap();
                if parsed["code"] == CODE && parsed["kind"] == "desktop" {
                    (
                        201,
                        format!(r#"{{"deviceId":"{DEVICE}","token":"{TOKEN}"}}"#),
                    )
                } else {
                    unauth
                }
            }
            ("GET", p) if p.starts_with("/api/v1/devices") => {
                if authed {
                    (
                        200,
                        format!(
                            r#"{{"items":[{{"id":"{DEVICE}","label":"PC","kind":"desktop","lastSeenAt":"2026-12-14T10:00:00.000Z"}},{{"id":"{OTHER}","label":"Celular","kind":"pwa"}}],"nextCursor":null}}"#
                        ),
                    )
                } else {
                    unauth
                }
            }
            ("DELETE", p) if p.starts_with("/api/v1/devices/") => {
                if authed {
                    if p.ends_with(DEVICE) {
                        state.revoked = true;
                    }
                    (204, String::new())
                } else {
                    unauth
                }
            }
            ("POST", "/api/v1/events/tickets") => {
                if authed {
                    (
                        201,
                        format!(
                            r#"{{"ticket":"{TICKET}","expiresAt":"2026-12-14T10:00:30.000Z"}}"#
                        ),
                    )
                } else {
                    unauth
                }
            }
            ("GET", "/api/v1/secrets?after=cursor_1&limit=50") if authed =>
                (200, r#"{"items":[],"nextCursor":null}"#.to_string()),
            ("DELETE", p) if authed && p.starts_with("/api/v1/secrets/") => (204, String::new()),
            ("POST", "/api/v1/secrets") | ("PATCH", "/api/v1/secrets/22222222-2222-4222-8222-222222222222")
                if authed => (409, format!(r#"{{"error":{{"code":"conflict","detail":{body}}}}}"#)),
            ("POST", p) if authed && p.starts_with("/api/v1/key-requests/") => (204, String::new()),
            ("GET", p) if p == "/api/v1/bots" || p.starts_with("/api/v1/bots?") => {
                if authed {
                    (200, r#"{"items":[],"nextCursor":null}"#.to_string())
                } else {
                    unauth
                }
            }
            ("POST", "/api/v1/bots") => {
                if !authed {
                    unauth
                } else if body.contains("Dup") {
                    (409, r#"{"error":{"code":"conflict","requestId":"r"}}"#.to_string())
                } else {
                    (
                        201,
                        format!(
                            r#"{{"id":"{OTHER}","name":"Tess","face":{{"color":"teal","accessory":"dish"}},"description":"","instructions":"","brain":{{"kind":"claude","model":"claude-sonnet-4-5"}},"status":"idle","conversationId":"{DEVICE}","projectId":"{DEVICE}"}}"#
                        ),
                    )
                }
            }
            ("GET", p) if p == "/api/v1/approvals" || p.starts_with("/api/v1/approvals?") => {
                if authed {
                    (200, r#"{"items":[],"nextCursor":null}"#.to_string())
                } else {
                    unauth
                }
            }
            ("GET", p) if p.starts_with("/api/v1/approvals/") && !p.ends_with("/decision") => {
                if authed {
                    (
                        200,
                        format!(
                            r#"{{"id":"{OTHER}","botId":"{DEVICE}","projectId":"{DEVICE}","runId":"{DEVICE}","action":"git.push","target":"origin/feat","risk":"medium","expiresAt":"2026-12-16T10:00:00.000Z","state":"pending","version":1}}"#
                        ),
                    )
                } else {
                    unauth
                }
            }
            ("POST", p) if p.starts_with("/api/v1/approvals/") && p.ends_with("/decision") => {
                if !authed {
                    unauth
                } else if body.contains("\"version\":99") {
                    (409, r#"{"error":{"code":"conflict","requestId":"r"}}"#.to_string())
                } else {
                    (
                        200,
                        format!(
                            r#"{{"id":"{OTHER}","botId":"{DEVICE}","projectId":"{DEVICE}","runId":"{DEVICE}","action":"git.push","target":"origin/feat","risk":"medium","expiresAt":"2026-12-16T10:00:00.000Z","state":"approved","version":2}}"#
                        ),
                    )
                }
            }
            _ => (
                404,
                r#"{"error":{"code":"not_found","requestId":"r"}}"#.to_string(),
            ),
        }
    };
    let reason = match status {
        200 => "OK",
        201 => "Created",
        204 => "No Content",
        302 => "Found",
        401 => "Unauthorized",
        409 => "Conflict",
        _ => "Not Found",
    };
    let location = if status == 302 {
        "Location: https://evil.example/collect\r\n"
    } else {
        ""
    };
    let response = format!(
        "HTTP/1.1 {status} {reason}\r\n{location}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
        payload.len()
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.shutdown().await;
}

async fn serve_ws(
    stream: TcpStream,
    state: Arc<Mutex<FakeState>>,
    mut commands: broadcast::Receiver<WsCommand>,
    path: String,
) {
    assert_eq!(path, "/api/v1/events");
    let Ok(mut socket) = tokio_tungstenite::accept_async(stream).await else {
        return;
    };
    let Some(Ok(Message::Text(first))) = socket.next().await else {
        return;
    };
    let auth: serde_json::Value = serde_json::from_str(first.as_str()).unwrap();
    state.lock().unwrap().ws_auth.push(auth.clone());
    if auth["ticket"] != TICKET {
        let _ = socket
            .close(Some(CloseFrame {
                code: CloseCode::from(4401),
                reason: "".into(),
            }))
            .await;
        return;
    }
    let _ = socket
        .send(Message::text(
            r#"{"v":1,"type":"resync.required","data":{"throughSeq":7}}"#,
        ))
        .await;
    loop {
        tokio::select! {
            command = commands.recv() => match command {
                Ok(WsCommand::Send(text)) => { let _ = socket.send(Message::text(text)).await; }
                Ok(WsCommand::Close(code)) => {
                    let _ = socket.close(Some(CloseFrame { code: CloseCode::from(code), reason: "".into() })).await;
                    return;
                }
                Ok(WsCommand::Drop) | Err(_) => return,
            },
            message = socket.next() => if message.is_none() { return },
        }
    }
}

// ---------------------------------------------------------------- ajudantes

struct Harness {
    link: BotsLink,
    store: Arc<MemoryStore>,
    out: mpsc::UnboundedReceiver<Outbound>,
    log: Arc<Mutex<Vec<String>>>,
}

fn harness_with(store: Arc<MemoryStore>) -> Harness {
    let (tx, out) = mpsc::unbounded_channel();
    let log = Arc::new(Mutex::new(Vec::new()));
    let emitted = log.clone();
    let link = BotsLink::with_policy(
        store.clone(),
        Arc::new(move |outbound: Outbound| {
            // Tudo o que sai para a web, serializado como sai de verdade.
            let json = match &outbound {
                Outbound::Link(link) => serde_json::to_string(link).unwrap(),
                Outbound::Event(frame) => frame.to_string(),
            };
            emitted.lock().unwrap().push(json);
            let _ = tx.send(outbound);
        }),
        Policy {
            allow_insecure_loopback: true,
        },
    );
    Harness {
        link,
        store,
        out,
        log,
    }
}

fn harness() -> Harness {
    harness_with(Arc::new(MemoryStore::default()))
}

impl Harness {
    async fn until_link(&mut self, state: LinkState) -> super::LinkSnapshot {
        let found = tokio::time::timeout(WAIT, async {
            while let Some(outbound) = self.out.recv().await {
                if let Outbound::Link(link) = outbound {
                    if link.state == state {
                        return link;
                    }
                }
            }
            panic!("canal fechado");
        })
        .await;
        found.unwrap_or_else(|_| panic!("não chegou ao estado {state:?}"))
    }

    async fn until_event(&mut self, kind: &str) -> serde_json::Value {
        tokio::time::timeout(WAIT, async {
            while let Some(outbound) = self.out.recv().await {
                if let Outbound::Event(frame) = outbound {
                    if frame["type"] == kind {
                        return frame;
                    }
                }
            }
            panic!("canal fechado");
        })
        .await
        .unwrap_or_else(|_| panic!("não chegou o evento {kind}"))
    }

    fn emitted_has_no_token(&self) {
        for line in self.log.lock().unwrap().iter() {
            assert!(!line.contains(TOKEN), "token vazou: {line}");
            assert!(!line.contains(TICKET), "ticket vazou: {line}");
        }
    }
}

async fn paired(fake: &Fake) -> Harness {
    let mut h = harness();
    h.link
        .pair(&fake.origin, CODE, "  PC da sala ")
        .await
        .unwrap();
    h.until_link(LinkState::Online).await;
    h
}

// ---------------------------------------------------------------- testes

#[tokio::test]
async fn pairs_keeps_the_token_only_in_the_store_and_connects() {
    let fake = Fake::start().await;
    let mut h = harness();
    let view = h
        .link
        .pair(&fake.origin, CODE, "  PC da sala ")
        .await
        .unwrap();
    assert!(view.paired);
    assert_eq!(view.origin.as_deref(), Some(fake.origin.as_str()));
    assert_eq!(view.device_id.as_deref(), Some(DEVICE));
    let json = serde_json::to_string(&view).unwrap();
    assert!(!json.contains(TOKEN));
    assert!(!json.to_lowercase().contains("token"));

    let stored = h.store.value.lock().unwrap().clone().unwrap();
    assert_eq!(stored.token, TOKEN);
    assert!(!format!("{stored:?}").contains(TOKEN));

    h.until_link(LinkState::Online).await;
    let resync = h.until_event("resync.required").await;
    assert_eq!(resync["data"]["throughSeq"], 7);

    let seen = fake.seen();
    let pairing = seen.iter().find(|s| s.path == "/api/v1/devices").unwrap();
    assert_eq!(pairing.method, "POST");
    assert!(pairing.authorization.is_none());
    let body: serde_json::Value = serde_json::from_str(&pairing.body).unwrap();
    assert_eq!(
        body,
        serde_json::json!({"code": CODE, "label": "PC da sala", "kind": "desktop"})
    );
    // O transporte nativo não manda `Origin` (o servidor trata como cliente nativo).
    assert!(seen.iter().all(|s| !s.origin_header));
    // Nenhuma credencial em URL.
    assert!(seen
        .iter()
        .all(|s| !s.path.contains(TOKEN) && !s.path.contains(CODE)));
    let ticket = seen
        .iter()
        .find(|s| s.path == "/api/v1/events/tickets")
        .unwrap();
    assert_eq!(
        ticket.authorization.as_deref(),
        Some(format!("Bearer {TOKEN}").as_str())
    );
    let auth = fake.state.lock().unwrap().ws_auth[0].clone();
    assert_eq!(auth, serde_json::json!({"type": "auth", "ticket": TICKET}));
    h.emitted_has_no_token();
}

#[tokio::test]
async fn refuses_bad_input_before_any_request() {
    let fake = Fake::start().await;
    let h = harness();
    let code = |r: Result<super::StatusView, super::rules::BotsError>| r.unwrap_err().code;
    assert_eq!(
        code(h.link.pair("http://example.com", CODE, "PC").await),
        ErrorCode::InvalidOrigin
    );
    assert_eq!(
        code(h.link.pair(&format!("{}/x", fake.origin), CODE, "PC").await),
        ErrorCode::InvalidOrigin
    );
    assert_eq!(
        code(h.link.pair(&fake.origin, "1234", "PC").await),
        ErrorCode::InvalidCode
    );
    assert_eq!(
        code(h.link.pair(&fake.origin, CODE, " \u{1} ").await),
        ErrorCode::InvalidLabel
    );
    assert!(fake.seen().is_empty());
    assert_eq!(
        h.link.devices(None).await.unwrap_err().code,
        ErrorCode::NotPaired
    );
    assert_eq!(
        h.link.revoke("x").await.unwrap_err().code,
        ErrorCode::InvalidInput
    );
}

#[tokio::test]
async fn wrong_code_redirect_and_offline_server_fail_without_pairing() {
    let fake = Fake::start().await;
    let h = harness();
    let err = h
        .link
        .pair(&fake.origin, "87654321", "PC")
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::Unauthenticated);

    fake.state.lock().unwrap().redirect_pairing = true;
    let err = h.link.pair(&fake.origin, CODE, "PC").await.unwrap_err();
    assert_eq!(err.code, ErrorCode::Protocol);
    // O redirecionamento não foi seguido.
    assert_eq!(fake.seen().len(), 2);

    // Porta fechada: VPS fora.
    let closed = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://127.0.0.1:{}", closed.local_addr().unwrap().port());
    drop(closed);
    let err = h.link.pair(&origin, CODE, "PC").await.unwrap_err();
    assert_eq!(err.code, ErrorCode::Network);
    assert!(h.store.value.lock().unwrap().is_none());
    assert!(!h.link.status().await.unwrap().paired);
}

#[tokio::test]
async fn vault_failure_revokes_the_new_device() {
    let fake = Fake::start().await;
    let store = Arc::new(MemoryStore::default());
    store.fail_save.store(true, Ordering::SeqCst);
    let h = harness_with(store);
    let err = h.link.pair(&fake.origin, CODE, "PC").await.unwrap_err();
    assert_eq!(err.code, ErrorCode::Vault);
    assert!(fake
        .seen()
        .iter()
        .any(|s| s.method == "DELETE" && s.path == format!("/api/v1/devices/{DEVICE}")));
    assert!(!h.link.status().await.unwrap().paired);
}

#[tokio::test]
async fn second_pairing_needs_disconnecting_first() {
    let fake = Fake::start().await;
    let h = paired(&fake).await;
    let err = h.link.pair(&fake.origin, CODE, "PC").await.unwrap_err();
    assert_eq!(err.code, ErrorCode::AlreadyPaired);
}

#[tokio::test]
async fn reopening_keeps_the_pairing_and_reconnects() {
    let fake = Fake::start().await;
    let first = paired(&fake).await;
    let store = first.store.clone();
    // Fechar o app encerra o canal.
    first.link.inner.stop();
    drop(first);

    // "Reabrir o app": outro BotsLink com o mesmo cofre.
    let mut h = harness_with(store);
    let view = h.link.status().await.unwrap();
    assert!(view.paired);
    assert_eq!(view.device_id.as_deref(), Some(DEVICE));
    assert_eq!(view.link.state, LinkState::Unpaired);
    h.link.connect().await.unwrap();
    h.until_link(LinkState::Online).await;
    h.until_event("resync.required").await;
    // Idempotente: um segundo connect não abre outro canal.
    h.link.connect().await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    let tickets = fake
        .seen()
        .iter()
        .filter(|s| s.path == "/api/v1/events/tickets")
        .count();
    assert_eq!(tickets, 2);
}

#[tokio::test]
async fn reconnects_after_a_drop_with_the_cursor() {
    let fake = Fake::start().await;
    let mut h = paired(&fake).await;
    h.until_event("resync.required").await;
    fake.ws(WsCommand::Send(
        r#"{"v":1,"eventId":"e8","seq":8,"type":"bot.changed","at":"2026-12-14T10:00:00.000Z","data":{"botId":"b","status":"idle"}}"#.into(),
    ));
    h.until_event("bot.changed").await;
    fake.ws(WsCommand::Drop);
    let offline = h.until_link(LinkState::Offline).await;
    assert!(offline
        .retry_in_ms
        .is_some_and(|ms| (1_000..=30_000).contains(&ms)));
    h.until_link(LinkState::Online).await;
    h.until_event("resync.required").await;
    let auths = fake.state.lock().unwrap().ws_auth.clone();
    assert_eq!(auths.len(), 2);
    assert_eq!(auths[1]["afterSeq"], 8);
    assert!(!h
        .log
        .lock()
        .unwrap()
        .iter()
        .any(|line| line.contains("\"e10\"")));
    h.emitted_has_no_token();
}

#[tokio::test]
async fn lists_and_revokes_other_devices_then_itself() {
    let fake = Fake::start().await;
    let mut h = paired(&fake).await;
    let list = h.link.devices(None).await.unwrap();
    assert_eq!(list.items.len(), 2);
    assert_eq!(list.items[1].last_seen_at, None);
    let json = serde_json::to_string(&list).unwrap();
    assert!(!json.contains("lastSeenAt\":null"));

    h.link.revoke(OTHER).await.unwrap();
    assert!(h.link.status().await.unwrap().paired);

    h.link.revoke(&DEVICE.to_uppercase()).await.unwrap();
    h.until_link(LinkState::Unpaired).await;
    assert!(h.store.value.lock().unwrap().is_none());
    assert!(!h.link.status().await.unwrap().paired);
}

#[tokio::test]
async fn revoked_elsewhere_returns_to_the_connection_screen() {
    let fake = Fake::start().await;
    let mut h = paired(&fake).await;
    // Revogado pela web: o próximo pedido autenticado recebe 401.
    fake.state.lock().unwrap().revoked = true;
    let err = h.link.devices(None).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::Unauthenticated);
    h.until_link(LinkState::Revoked).await;
    assert!(h.store.value.lock().unwrap().is_none());
    let view = h.link.status().await.unwrap();
    assert!(!view.paired);
    assert_eq!(view.link.state, LinkState::Revoked);
}

#[tokio::test]
async fn device_revoked_event_ends_the_pairing() {
    let fake = Fake::start().await;
    let mut h = paired(&fake).await;
    // Revogação de outro dispositivo só é repassada.
    fake.ws(WsCommand::Send(format!(
        r#"{{"v":1,"eventId":"e8","seq":8,"type":"device.revoked","at":"2026-12-14T10:00:00.000Z","data":{{"deviceId":"{OTHER}"}}}}"#
    )));
    h.until_event("device.revoked").await;
    assert!(h.link.status().await.unwrap().paired);
    fake.ws(WsCommand::Send(format!(
        r#"{{"v":1,"eventId":"e9","seq":9,"type":"device.revoked","at":"2026-12-14T10:00:00.000Z","data":{{"deviceId":"{DEVICE}"}}}}"#
    )));
    h.until_link(LinkState::Revoked).await;
    assert!(h.store.value.lock().unwrap().is_none());
}

#[tokio::test]
async fn close_4401_then_refused_ticket_means_revoked() {
    let fake = Fake::start().await;
    let mut h = paired(&fake).await;
    fake.state.lock().unwrap().revoked = true;
    fake.ws(WsCommand::Close(4401));
    h.until_link(LinkState::Revoked).await;
    assert!(!h.link.status().await.unwrap().paired);
}

#[tokio::test]
async fn disconnecting_with_the_vps_offline_still_forgets_locally() {
    let fake = Fake::start().await;
    let h = paired(&fake).await;
    let result = h.link.unpair().await.unwrap();
    assert!(result.remote_revoked);
    assert!(!h.link.status().await.unwrap().paired);

    // VPS fora: o pareamento local some e a web avisa que a VPS não confirmou.
    let store = Arc::new(MemoryStore::default());
    let closed = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://127.0.0.1:{}", closed.local_addr().unwrap().port());
    drop(closed);
    *store.value.lock().unwrap() = Some(Pairing {
        origin,
        device_id: DEVICE.into(),
        token: TOKEN.into(),
    });
    let mut h = harness_with(store);
    h.link.connect().await.unwrap();
    h.until_link(LinkState::Offline).await;
    let result = h.link.unpair().await.unwrap();
    assert!(!result.remote_revoked);
    assert!(h.store.value.lock().unwrap().is_none());
    h.until_link(LinkState::Unpaired).await;
}

fn event(id: &str, seq: u64) -> String {
    format!(
        r#"{{"v":1,"eventId":"{id}","seq":{seq},"type":"bot.changed","at":"2026-12-14T10:00:00.000Z","data":{{"botId":"b","status":"idle"}}}}"#
    )
}

#[test]
fn frames_advance_the_cursor_and_drop_garbage() {
    let mut cursor = Cursor::default();
    assert_eq!(handle_frame("not json", DEVICE, &mut cursor), Frame::Ignore);
    assert_eq!(
        handle_frame(r#"{"v":2,"type":"x","seq":1}"#, DEVICE, &mut cursor),
        Frame::Ignore
    );
    assert!(matches!(
        handle_frame(
            r#"{"v":1,"type":"resync.required","data":{"throughSeq":3}}"#,
            DEVICE,
            &mut cursor
        ),
        Frame::Forward(_)
    ));
    assert_eq!(cursor.last(), Some(3));
    assert!(matches!(
        handle_frame(&event("a", 4), DEVICE, &mut cursor),
        Frame::Forward(_)
    ));
    assert_eq!(cursor.last(), Some(4));
    // Repetido.
    assert_eq!(
        handle_frame(&event("a", 4), DEVICE, &mut cursor),
        Frame::Ignore
    );
    let revoked = format!(
        r#"{{"v":1,"eventId":"b","seq":5,"type":"device.revoked","at":"x","data":{{"deviceId":"{DEVICE}"}}}}"#
    );
    assert!(matches!(
        handle_frame(&revoked, DEVICE, &mut cursor),
        Frame::Revoked(_)
    ));
}

#[test]
fn invalid_envelopes_never_move_the_cursor() {
    let mut cursor = Cursor::default();
    handle_frame(
        r#"{"v":1,"type":"resync.required","data":{"throughSeq":10}}"#,
        DEVICE,
        &mut cursor,
    );
    let bad = [
        // Sem eventId, sem at, data não objeto, tipo desconhecido malformado, seq fora do inteiro seguro.
        r#"{"v":1,"seq":11,"type":"bot.changed","at":"x","data":{}}"#.to_string(),
        r#"{"v":1,"eventId":"z","seq":11,"type":"bot.changed","data":{}}"#.to_string(),
        r#"{"v":1,"eventId":"z","seq":11,"type":"bot.changed","at":"x","data":[]}"#.to_string(),
        r#"{"v":1,"eventId":"z","seq":11,"type":"inventado","at":"x"}"#.to_string(),
        r#"{"v":1,"eventId":"z","seq":9007199254740992,"type":"bot.changed","at":"x","data":{}}"#
            .to_string(),
        r#"{"v":1,"eventId":"z","seq":11,"type":"device.revoked","at":"x","data":{}}"#.to_string(),
        r#"{"v":1,"type":"resync.required","data":{"throughSeq":-1}}"#.to_string(),
    ];
    for frame in &bad {
        assert_eq!(
            handle_frame(frame, DEVICE, &mut cursor),
            Frame::Ignore,
            "{frame}"
        );
        assert_eq!(cursor.last(), Some(10));
    }
}

/// Tipos de `EventData` no contrato, na ordem do arquivo. Lê as chaves entre `export const EventData = {`
/// e `} as const;`, uma por linha, no formato `  "tipo": ...` que o Biome mantém.
fn contract_event_types() -> Vec<&'static str> {
    let source = include_str!("../../../../../packages/contracts/src/bots/events.ts");
    let start = source
        .find("export const EventData = {")
        .expect("EventData no contrato");
    let body = &source[start..];
    let end = body.find("} as const;").expect("fim de EventData");
    body[..end]
        .lines()
        .filter_map(|line| line.strip_prefix("  \""))
        .filter_map(|rest| rest.split_once("\":").map(|(kind, _)| kind))
        .collect()
}

#[test]
fn event_types_match_the_contract() {
    let contract = contract_event_types();
    // Garante que a leitura do contrato funcionou: hoje são 22 tipos.
    assert!(
        contract.len() >= 22,
        "contrato lido pela metade: {contract:?}"
    );
    let mut desktop: Vec<&str> = EVENT_TYPES
        .iter()
        .copied()
        .chain(NOT_FORWARDED.iter().map(|(kind, _)| *kind))
        .collect();
    for (kind, reason) in NOT_FORWARDED {
        assert!(!EVENT_TYPES.contains(&kind), "{kind} está nas duas listas");
        assert!(!reason.trim().is_empty(), "{kind} fora da lista sem motivo");
    }
    let mut expected = contract.clone();
    desktop.sort_unstable();
    expected.sort_unstable();
    assert_eq!(
        desktop, expected,
        "EVENT_TYPES em events.rs divergiu de EventData em packages/contracts/src/bots/events.ts"
    );
}

#[test]
fn every_contract_event_reaches_the_web_whole() {
    let mut cursor = Cursor::default();
    handle_frame(
        r#"{"v":1,"type":"resync.required","data":{"throughSeq":0}}"#,
        DEVICE,
        &mut cursor,
    );
    for (index, kind) in EVENT_TYPES.iter().enumerate() {
        let seq = index as u64 + 1;
        // Campos extras de cada tipo (como `qr` do WhatsApp) passam sem filtro.
        let frame = format!(
            r#"{{"v":1,"eventId":"t{seq}","seq":{seq},"type":"{kind}","at":"2026-12-14T10:00:00.000Z","data":{{"deviceId":"{OTHER}","extra":{{"qr":"x","list":[1,2]}}}}}}"#
        );
        let expected: serde_json::Value = serde_json::from_str(&frame).unwrap();
        assert_eq!(
            handle_frame(&frame, DEVICE, &mut cursor),
            Frame::Forward(expected),
            "{kind}"
        );
        assert_eq!(cursor.last(), Some(seq));
    }
}

#[test]
fn unknown_types_advance_the_cursor_without_reaching_the_web() {
    let mut cursor = Cursor::default();
    handle_frame(
        r#"{"v":1,"type":"resync.required","data":{"throughSeq":10}}"#,
        DEVICE,
        &mut cursor,
    );
    // Tipo que o servidor grava fora do contrato (como `routine.changed`) ou de versão mais nova.
    let unknown = r#"{"v":1,"eventId":"u11","seq":11,"type":"routine.changed","at":"x","data":{}}"#;
    assert_eq!(handle_frame(unknown, DEVICE, &mut cursor), Frame::Ignore);
    assert_eq!(cursor.last(), Some(11));
    // O seguinte não é lacuna, e o repetido continua descartado.
    assert!(matches!(
        handle_frame(&event("e12", 12), DEVICE, &mut cursor),
        Frame::Forward(_)
    ));
    assert_eq!(handle_frame(unknown, DEVICE, &mut cursor), Frame::Ignore);
    assert_eq!(cursor.last(), Some(12));
}

#[test]
fn a_gap_keeps_the_last_accepted_and_ids_are_deduplicated() {
    let mut cursor = Cursor::default();
    handle_frame(
        r#"{"v":1,"type":"resync.required","data":{"throughSeq":10}}"#,
        DEVICE,
        &mut cursor,
    );
    assert!(matches!(
        handle_frame(&event("e11", 11), DEVICE, &mut cursor),
        Frame::Forward(_)
    ));
    // 12 não veio: 13 é lacuna e não avança o cursor.
    assert_eq!(
        handle_frame(&event("e13", 13), DEVICE, &mut cursor),
        Frame::Gap
    );
    assert_eq!(cursor.last(), Some(11));
    // O mesmo id com outro seq também é repetido.
    assert_eq!(
        handle_frame(&event("e11", 12), DEVICE, &mut cursor),
        Frame::Ignore
    );
    assert!(matches!(
        handle_frame(&event("e12", 12), DEVICE, &mut cursor),
        Frame::Forward(_)
    ));
    // A memória de ids é limitada: os mais antigos saem, o cursor segue barrando seq antigo.
    for seq in 13..13 + 600 {
        handle_frame(&event(&format!("e{seq}"), seq), DEVICE, &mut cursor);
    }
    assert_eq!(cursor.last(), Some(612));
    assert_eq!(
        handle_frame(&event("e11", 11), DEVICE, &mut cursor),
        Frame::Ignore
    );
}

#[tokio::test]
async fn a_gap_reconnects_from_the_last_accepted_event() {
    let fake = Fake::start().await;
    let mut h = paired(&fake).await;
    h.until_event("resync.required").await;
    fake.ws(WsCommand::Send(event("e8", 8)));
    h.until_event("bot.changed").await;
    // O 9 se perdeu: o 10 não é repassado e o canal reconecta pedindo depois do 8.
    fake.ws(WsCommand::Send(event("e10", 10)));
    h.until_link(LinkState::Offline).await;
    h.until_link(LinkState::Online).await;
    h.until_event("resync.required").await;
    let auths = fake.state.lock().unwrap().ws_auth.clone();
    assert_eq!(auths.len(), 2);
    assert_eq!(auths[1]["afterSeq"], 8);
    h.emitted_has_no_token();
}

#[tokio::test]
async fn bots_api_injects_token_forwards_json_and_blocks_outside_routes() {
    let fake = Fake::start().await;
    let h = paired(&fake).await;

    let listed = h.link.api("GET", "/bots", None, None).await.unwrap();
    assert_eq!(listed.status, 200);
    assert_eq!(listed.body["items"], serde_json::json!([]));

    let idem = "22222222-2222-4222-8222-222222222222";
    let created = h
        .link
        .api(
            "POST",
            "/bots",
            Some(serde_json::json!({ "name": "Tess" })),
            Some(idem),
        )
        .await
        .unwrap();
    assert_eq!(created.status, 201);
    assert_eq!(created.body["name"], "Tess");

    let conflict = h
        .link
        .api(
            "POST",
            "/bots",
            Some(serde_json::json!({ "name": "Dup" })),
            Some(idem),
        )
        .await
        .unwrap_err();
    assert_eq!(conflict.code, ErrorCode::Conflict);

    // Rotas de aprovação aceitas pela lista fechada (GET /approvals, GET /approvals/:id, POST /approvals/:id/decision).
    let pending_approvals = h
        .link
        .api("GET", "/approvals?state=pending&limit=20", None, None)
        .await
        .unwrap();
    assert_eq!(pending_approvals.status, 200);
    assert_eq!(pending_approvals.body["items"], serde_json::json!([]));

    let card = h
        .link
        .api("GET", &format!("/approvals/{OTHER}"), None, None)
        .await
        .unwrap();
    assert_eq!(card.status, 200);
    assert_eq!(card.body["state"], "pending");

    let decided = h
        .link
        .api(
            "POST",
            &format!("/approvals/{OTHER}/decision"),
            Some(serde_json::json!({ "version": 1, "decision": "approve" })),
            Some(idem),
        )
        .await
        .unwrap();
    assert_eq!(decided.status, 200);
    assert_eq!(decided.body["state"], "approved");

    let decision_conflict = h
        .link
        .api(
            "POST",
            &format!("/approvals/{OTHER}/decision"),
            Some(serde_json::json!({ "version": 99, "decision": "deny" })),
            Some(idem),
        )
        .await
        .unwrap_err();
    assert_eq!(decision_conflict.code, ErrorCode::Conflict);

    // Rota fora da lista fechada e traversal são barrados antes de qualquer chamada HTTP.
    let before = fake.seen().len();
    assert_eq!(
        h.link.api("GET", "/ade/secrets", None, None).await.unwrap_err().code,
        ErrorCode::InvalidInput
    );
    assert_eq!(
        h.link
            .api("GET", "/bots/../devices", None, None)
            .await
            .unwrap_err()
            .code,
        ErrorCode::InvalidInput
    );
    assert_eq!(fake.seen().len(), before);

    // Confere que o token saiu no cabeçalho e nunca vazou em eventos.
    let bots_seen: Vec<_> = fake
        .seen()
        .into_iter()
        .filter(|s| s.path.starts_with("/api/v1/bots"))
        .collect();
    assert!(bots_seen
        .iter()
        .all(|s| s.authorization.as_deref() == Some(&format!("Bearer {TOKEN}"))));
    h.emitted_has_no_token();
}

#[tokio::test]
async fn bots_api_maps_unreachable_vps_to_network_error() {
    // Porta fechada em loopback simula VPS sem resposta.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dead_origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    drop(listener);

    let store = Arc::new(MemoryStore::default());
    store
        .save(&Pairing {
            origin: dead_origin,
            device_id: DEVICE.to_string(),
            token: TOKEN.to_string(),
        })
        .unwrap();
    let link = BotsLink::with_policy(
        store,
        Arc::new(|_| {}),
        Policy {
            allow_insecure_loopback: true,
        },
    );
    let err = link.api("GET", "/bots", None, None).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::Network);
}

// A ponte não tem logger. Proteja também os canais de diagnóstico que
// escapariam do coletor de eventos do harness.
#[test]
fn vault_transport_has_no_diagnostic_output() {
    for source in [include_str!("commands.rs"), include_str!("mod.rs")] {
        for sink in ["println!", "print!", "dbg!", "log::", "tracing::"] {
            assert!(!source.contains(sink), "revisar diagnóstico na ponte: {sink}");
        }
    }
}

#[tokio::test]
async fn vault_routes_keep_write_body_out_of_errors_and_event_log() {
    let fake = Fake::start().await;
    let h = paired(&fake).await;
    let id = "22222222-2222-4222-8222-222222222222";
    let item = format!("/secrets/{id}");
    let marker = "vault-test-sentinel";
    let body = serde_json::json!({"value":marker});
    h.link.api("GET", "/secrets?after=cursor_1&limit=50", None, None).await.unwrap();
    for (method, path) in [("POST", "/secrets"), ("PATCH", item.as_str())] {
        let error = h.link.api(method, path, Some(body.clone()), Some(id)).await.unwrap_err();
        assert_eq!(error.code, ErrorCode::Conflict);
        assert!(!format!("{error:?}").contains(marker));
    }
    assert!(h.link.api("DELETE", &item, Some(body), Some(id)).await.is_err());
    h.link.api("DELETE", &item, None, Some(id)).await.unwrap();
    h.link.api("POST", &format!("/key-requests/{id}/resolve"), Some(serde_json::json!({})), Some(id)).await.unwrap();
    assert!(h.log.lock().unwrap().iter().all(|line| !line.contains(marker)));
}

#[test]
fn connection_checks_only_allow_known_providers_and_no_query() {
    use super::rules::validate_api_request;
    assert!(validate_api_request("GET", "/connections", None).is_some());
    for provider in ["github", "cloudflare", "anthropic", "claude"] {
        let path = format!("/connections/{provider}/check");
        assert!(validate_api_request("POST", &path, None).is_some());
        assert!(validate_api_request("GET", &path, None).is_none());
    }
    for (method, path) in [
        ("GET", "/connections?limit=1"),
        ("POST", "/connections"),
        ("POST", "/connections/tailscale/check"),
        ("POST", "/connections/github/check?secretId=x"),
        ("DELETE", "/connections/claude/check"),
    ] {
        assert!(validate_api_request(method, path, None).is_none());
    }
}
