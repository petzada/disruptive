//! Canal de eventos (`docs/contracts/bots-rpc.md` § Eventos e recuperação): ticket por HTTPS com o
//! token, WSS com o ticket no primeiro quadro, repasse dos quadros à web e reconexão de 1 a 30 s.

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
    let mut after_seq: Option<u64> = None;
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
        match session(&inner, &pairing, generation, &mut after_seq, &mut stop).await {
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
        .send(Method::POST, url, Some(&pairing.token), None)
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
    after_seq: &mut Option<u64>,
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
    if let Some(seq) = *after_seq {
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
                        match handle_frame(text.as_str(), &pairing.device_id, after_seq) {
                            Frame::Forward(value) => inner.emit_event(generation, value),
                            Frame::Revoked(value) => {
                                inner.emit_event(generation, value);
                                return Outcome::Revoked;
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
    Ignore,
}

/// Lê um quadro do servidor: avança o cursor, reconhece a revogação deste dispositivo e descarta o
/// que não tiver a forma do envelope v1. A web valida de novo com o schema do contrato.
pub(super) fn handle_frame(text: &str, device_id: &str, after_seq: &mut Option<u64>) -> Frame {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(text) else {
        return Frame::Ignore;
    };
    if value.get("v").and_then(serde_json::Value::as_u64) != Some(1) {
        return Frame::Ignore;
    }
    let Some(kind) = value.get("type").and_then(serde_json::Value::as_str) else {
        return Frame::Ignore;
    };
    if kind == "resync.required" {
        let Some(through) = value
            .pointer("/data/throughSeq")
            .and_then(serde_json::Value::as_u64)
        else {
            return Frame::Ignore;
        };
        *after_seq = Some(through);
        return Frame::Forward(value);
    }
    let Some(seq) = value.get("seq").and_then(serde_json::Value::as_u64) else {
        return Frame::Ignore;
    };
    if after_seq.is_some_and(|last| seq <= last) {
        return Frame::Ignore;
    }
    *after_seq = Some(seq);
    if kind == "device.revoked"
        && value
            .pointer("/data/deviceId")
            .and_then(serde_json::Value::as_str)
            == Some(device_id)
    {
        return Frame::Revoked(value);
    }
    Frame::Forward(value)
}
