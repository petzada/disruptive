//! Canal de eventos (`docs/contracts/bots-rpc.md` § Eventos e recuperação): ticket por HTTPS com o
//! token, WSS com o ticket no primeiro quadro, repasse dos quadros à web e reconexão de 1 a 30 s.

use std::collections::{HashSet, VecDeque};
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use reqwest::{Method, StatusCode};
use tokio::sync::watch;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message;

use super::rules::{self, ErrorCode};
use super::store::Pairing;
use super::{Inner, LinkSnapshot, LinkState};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const PING_EVERY: Duration = Duration::from_secs(25);
/// Sem nenhum quadro (nem pong) por esse tempo, a conexão está morta.
const IDLE_LIMIT: Duration = Duration::from_secs(70);
/// Uma conexão que ficou de pé esse tempo zera a contagem de tentativas.
const STABLE_AFTER: Duration = Duration::from_secs(30);
const MAX_FRAME_BYTES: usize = 1024 * 1024;

enum Outcome {
    Stopped,
    Revoked,
    Retry { stable: bool },
}

pub(super) async fn run(
    inner: Arc<Inner>,
    pairing: Pairing,
    generation: u64,
    mut stop: watch::Receiver<bool>,
) {
    let mut attempt: u32 = 0;
    let mut cursor = Cursor::default();
    loop {
        if *stop.borrow() {
            return;
        }
        inner.set_link(
            Some(generation),
            LinkSnapshot {
                state: LinkState::Connecting,
                retry_in_ms: None,
            },
        );
        match session(&inner, &pairing, generation, &mut cursor, &mut stop).await {
            Outcome::Stopped => return,
            Outcome::Revoked => {
                inner.revoked_by_server(generation).await;
                return;
            }
            Outcome::Retry { stable } => {
                attempt = if stable { 1 } else { attempt.saturating_add(1) };
                let delay = rules::reconnect_delay_ms(attempt, rules::random_unit());
                inner.set_link(
                    Some(generation),
                    LinkSnapshot {
                        state: LinkState::Offline,
                        retry_in_ms: Some(delay),
                    },
                );
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_millis(delay)) => {}
                    _ = stop.changed() => return,
                }
            }
        }
    }
}

async fn ticket(inner: &Inner, pairing: &Pairing) -> Result<String, ErrorCode> {
    let origin = pairing.origin_url().map_err(|e| e.code)?;
    let url = rules::api_url(&origin, "/events/tickets");
    let (status, bytes) = inner
        .send(Method::POST, url, Some(&pairing.token), None, None)
        .await
        .map_err(|e| e.code)?;
    if status != StatusCode::CREATED {
        return Err(rules::error_from_response(status.as_u16(), &bytes).code);
    }
    let value: serde_json::Value =
        serde_json::from_slice(&bytes).map_err(|_| ErrorCode::Protocol)?;
    value
        .get("ticket")
        .and_then(serde_json::Value::as_str)
        .filter(|ticket| rules::valid_opaque(ticket, 16, 512))
        .map(str::to_string)
        .ok_or(ErrorCode::Protocol)
}

async fn session(
    inner: &Inner,
    pairing: &Pairing,
    generation: u64,
    cursor: &mut Cursor,
    stop: &mut watch::Receiver<bool>,
) -> Outcome {
    let ticket = tokio::select! {
        result = ticket(inner, pairing) => result,
        _ = stop.changed() => return Outcome::Stopped,
    };
    let ticket = match ticket {
        Ok(ticket) => ticket,
        Err(ErrorCode::Unauthenticated) => return Outcome::Revoked,
        Err(_) => return Outcome::Retry { stable: false },
    };

    let Ok(origin) = pairing.origin_url() else {
        return Outcome::Revoked;
    };
    super::ensure_crypto_provider();
    let mut config = WebSocketConfig::default();
    config.max_message_size = Some(MAX_FRAME_BYTES);
    config.max_frame_size = Some(MAX_FRAME_BYTES);
    let connect = tokio_tungstenite::connect_async_with_config(
        rules::events_url(&origin),
        Some(config),
        false,
    );
    let socket = tokio::select! {
        result = tokio::time::timeout(CONNECT_TIMEOUT, connect) => result,
        _ = stop.changed() => return Outcome::Stopped,
    };
    let Ok(Ok((mut socket, _))) = socket else {
        return Outcome::Retry { stable: false };
    };

    let mut auth = serde_json::json!({ "type": "auth", "ticket": ticket });
    if let Some(seq) = cursor.last() {
        auth["afterSeq"] = serde_json::json!(seq);
    }
    if socket.send(Message::text(auth.to_string())).await.is_err() {
        return Outcome::Retry { stable: false };
    }
    inner.set_link(
        Some(generation),
        LinkSnapshot {
            state: LinkState::Online,
            retry_in_ms: None,
        },
    );
    let opened = Instant::now();
    let stable = || opened.elapsed() >= STABLE_AFTER;

    let mut ping = tokio::time::interval(PING_EVERY);
    ping.tick().await;
    let mut last_frame = Instant::now();
    loop {
        tokio::select! {
            _ = stop.changed() => {
                let _ = socket.close(None).await;
                return Outcome::Stopped;
            }
            _ = ping.tick() => {
                if last_frame.elapsed() >= IDLE_LIMIT
                    || socket.send(Message::Ping(Vec::new().into())).await.is_err()
                {
                    return Outcome::Retry { stable: stable() };
                }
            }
            message = socket.next() => {
                last_frame = Instant::now();
                match message {
                    Some(Ok(Message::Text(text))) => {
                        match handle_frame(text.as_str(), &pairing.device_id, cursor) {
                            Frame::Forward(value) => inner.emit_event(generation, value),
                            Frame::Revoked(value) => {
                                inner.emit_event(generation, value);
                                return Outcome::Revoked;
                            }
                            // Faltou evento: fecha e volta a pedir a partir do último aceito.
                            Frame::Gap => {
                                let _ = socket.close(None).await;
                                return Outcome::Retry { stable: true };
                            }
                            Frame::Ignore => {}
                        }
                    }
                    Some(Ok(Message::Close(frame))) => {
                        // 4401: ticket recusado ou dispositivo revogado. O próximo ticket diz qual.
                        let unauthorized = frame
                            .as_ref()
                            .is_some_and(|f| f.code == CloseCode::from(rules::CLOSE_UNAUTHORIZED));
                        return Outcome::Retry { stable: stable() || unauthorized };
                    }
                    Some(Ok(_)) => {}
                    Some(Err(_)) | None => return Outcome::Retry { stable: stable() },
                }
            }
        }
    }
}

#[derive(Debug, PartialEq)]
pub(super) enum Frame {
    Forward(serde_json::Value),
    Revoked(serde_json::Value),
    /// O `seq` pulou: falta evento entre o último aceito e este. Reconectar com `afterSeq` do
    /// último aceito para o servidor repetir a lacuna (ou pedir recarga).
    Gap,
    Ignore,
}

/// Quantos `eventId` recentes ficam guardados para descartar repetidos.
const SEEN_IDS: usize = 512;
/// Maior inteiro seguro do JavaScript: o contrato limita `seq` a ele.
const MAX_SAFE_SEQ: u64 = (1 << 53) - 1;
/// Tipos repassados à web: os de `EventData` em `packages/contracts/src/bots/events.ts`, na mesma ordem.
/// O teste `event_types_match_the_contract` lê o contrato e falha se as listas divergirem. Um tipo que não
/// deve chegar à UI sai daqui e entra em [`NOT_FORWARDED`] com o motivo.
pub(super) const EVENT_TYPES: [&str; 23] = [
    "decision.changed",
    "ade-suggestion.created",
    "bot.changed",
    "message.created",
    "run.changed",
    "run.delta",
    "approval.changed",
    "proposal.changed",
    "key-request.changed",
    "connection.changed",
    "device.revoked",
    "board.changed",
    "project.changed",
    "handoff.created",
    "skill.changed",
    "connector.changed",
    "connector-tools.changed",
    "mail-account.changed",
    // WhatsApp (#292): o QR e o código de pareamento chegam só neste evento, ao vivo; o tile os guarda em memória.
    "whatsapp.changed",
    "whatsapp-chat.changed",
    "channel.changed",
    "router.decided",
    "browser.changed",
];

/// Tipos do contrato que o desktop recebe mas não repassa à web, cada um com o motivo. Hoje nenhum: todo
/// evento do contrato serve a alguma tela. Eles ainda avançam o cursor, como qualquer tipo fora da lista.
pub(super) const NOT_FORWARDED: [(&str, &str); 0] = [];

/// Cursor do canal: o último `seq` aceito e os `eventId` recentes. Sobrevive às reconexões.
#[derive(Debug, Default)]
pub(super) struct Cursor {
    last: Option<u64>,
    seen: VecDeque<String>,
    seen_set: HashSet<String>,
}

impl Cursor {
    pub(super) fn last(&self) -> Option<u64> {
        self.last
    }

    fn remember(&mut self, id: &str) {
        if self.seen_set.insert(id.to_string()) {
            self.seen.push_back(id.to_string());
            while self.seen.len() > SEEN_IDS {
                if let Some(old) = self.seen.pop_front() {
                    self.seen_set.remove(&old);
                }
            }
        }
    }
}

fn safe_seq(value: Option<&serde_json::Value>) -> Option<u64> {
    value
        .and_then(serde_json::Value::as_u64)
        .filter(|seq| *seq <= MAX_SAFE_SEQ)
}

/// Lê um quadro do servidor. Só avança o cursor com um envelope v1 completo e com o `seq` seguinte ao
/// último aceito; repetido (por id ou por `seq`) é descartado e lacuna pede reconexão. Só os tipos de
/// [`EVENT_TYPES`] chegam à web, com o `data` inteiro, sem filtrar campos; a web valida de novo com o
/// schema do contrato.
pub(super) fn handle_frame(text: &str, device_id: &str, cursor: &mut Cursor) -> Frame {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(text) else {
        return Frame::Ignore;
    };
    if !value.is_object() || value.get("v").and_then(serde_json::Value::as_u64) != Some(1) {
        return Frame::Ignore;
    }
    let Some(kind) = value.get("type").and_then(serde_json::Value::as_str) else {
        return Frame::Ignore;
    };
    if kind == "resync.required" {
        let Some(through) = safe_seq(value.pointer("/data/throughSeq")) else {
            return Frame::Ignore;
        };
        cursor.last = Some(through);
        return Frame::Forward(value);
    }
    // Tipo fora da lista (de versão mais nova do servidor ou fora do contrato) ainda ocupa um `seq`: o
    // envelope válido avança o cursor sem chegar à web. Descartá-lo antes faria o próximo evento parecer
    // lacuna, e a reconexão repetiria o mesmo evento sem fim.
    let forward = EVENT_TYPES.contains(&kind);
    let Some(event_id) = value
        .get("eventId")
        .and_then(serde_json::Value::as_str)
        .filter(|id| !id.is_empty() && id.len() <= 128)
    else {
        return Frame::Ignore;
    };
    let Some(seq) = safe_seq(value.get("seq")) else {
        return Frame::Ignore;
    };
    let at_ok = value
        .get("at")
        .and_then(serde_json::Value::as_str)
        .is_some_and(|at| !at.is_empty() && at.len() <= 64);
    let Some(data) = value.get("data").filter(|data| data.is_object()) else {
        return Frame::Ignore;
    };
    if !at_ok {
        return Frame::Ignore;
    }
    let revoked_id = if forward && kind == "device.revoked" {
        let Some(id) = data.get("deviceId").and_then(serde_json::Value::as_str) else {
            return Frame::Ignore;
        };
        Some(id)
    } else {
        None
    };
    if cursor.seen_set.contains(event_id) {
        return Frame::Ignore;
    }
    match cursor.last {
        Some(last) if seq <= last => return Frame::Ignore,
        Some(last) if seq > last + 1 => return Frame::Gap,
        _ => {}
    }
    cursor.last = Some(seq);
    cursor.remember(event_id);
    if !forward {
        return Frame::Ignore;
    }
    if revoked_id == Some(device_id) {
        return Frame::Revoked(value);
    }
    Frame::Forward(value)
}
