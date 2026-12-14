//! Regras puras da conexão com a VPS (#160): validação do que a web manda, URLs, espera de
//! reconexão e o mapeamento de erros do contrato v1 (`docs/contracts/bots-rpc.md`).

use serde::Serialize;
use tauri::Url;

/// Oito dígitos, zeros à esquerda contam (`PAIRING_CODE_PATTERN` em `packages/contracts`).
pub const PAIRING_CODE_LEN: usize = 8;
/// Nome do dispositivo em unidades UTF-16, como o servidor mede (`label.length`).
pub const LABEL_MAX_UTF16: usize = 60;
pub const RECONNECT_MIN_MS: u64 = 1_000;
pub const RECONNECT_MAX_MS: u64 = 30_000;
pub const API_PREFIX: &str = "/api/v1";
pub const EVENTS_PATH: &str = "/api/v1/events";
/// Fechamento do WebSocket para ticket inválido ou dispositivo revogado.
pub const CLOSE_UNAUTHORIZED: u16 = 4401;

/// Quem pode ser servidor. Em produção, só HTTPS. Os testes ligam `http://127.0.0.1` para o
/// servidor falso local; a web nunca escolhe isso.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Policy {
    pub allow_insecure_loopback: bool,
}

/// Códigos de erro que a web recebe. Os do servidor são os do contrato v1; os outros são locais.
/// Nunca carregam texto do servidor, URL, token ou corpo.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    InvalidInput,
    Unauthenticated,
    Forbidden,
    NotFound,
    Conflict,
    Expired,
    RateLimited,
    Unavailable,
    /// A origem não é `https://host[:porta]` na forma canônica.
    InvalidOrigin,
    InvalidCode,
    InvalidLabel,
    /// Já há um pareamento: desconecte antes de parear de novo.
    AlreadyPaired,
    NotPaired,
    /// Sem resposta (VPS fora, DNS, TLS, tempo esgotado).
    Network,
    /// Resposta fora do contrato (inclusive redirecionamento).
    Protocol,
    /// O cofre do Windows recusou.
    Vault,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotsError {
    pub code: ErrorCode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after_ms: Option<u64>,
}

impl BotsError {
    pub fn new(code: ErrorCode) -> Self {
        Self {
            code,
            retry_after_ms: None,
        }
    }
}

impl From<ErrorCode> for BotsError {
    fn from(code: ErrorCode) -> Self {
        Self::new(code)
    }
}

/// Lê a origem confirmada pela pessoa. Aceita só `https://host[:porta]` exatamente na forma que o
/// navegador serializa (`URL.origin`), sem caminho, consulta, fragmento ou credenciais.
pub fn parse_origin(value: &str, policy: Policy) -> Option<Url> {
    if value.len() > 512 {
        return None;
    }
    let url = Url::parse(value).ok()?;
    let scheme_ok = match url.scheme() {
        "https" => true,
        "http" => policy.allow_insecure_loopback && url.host_str() == Some("127.0.0.1"),
        _ => false,
    };
    if !scheme_ok
        || url.username() != ""
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
        || url.host_str().is_none_or(str::is_empty)
    {
        return None;
    }
    (url.origin().ascii_serialization() == value).then_some(url)
}

pub fn valid_code(code: &str) -> bool {
    code.len() == PAIRING_CODE_LEN && code.bytes().all(|b| b.is_ascii_digit())
}

/// Apara e confere o nome como o servidor: 1 a 60 unidades UTF-16, sem caractere de controle.
pub fn normalize_label(value: &str) -> Option<String> {
    let label = value.trim();
    let size = label.encode_utf16().count();
    if size == 0 || size > LABEL_MAX_UTF16 || label.chars().any(char::is_control) {
        return None;
    }
    Some(label.to_string())
}

/// UUID na forma do contrato (ids opacos), em minúsculas.
pub fn valid_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => *b == b'-',
            _ => b.is_ascii_hexdigit(),
        })
}

/// Token de dispositivo ou ticket: base64url, sem nada que precise de escape num cabeçalho.
pub fn valid_opaque(value: &str, min: usize, max: usize) -> bool {
    (min..=max).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// `https://host/api/v1/<path>`.
pub fn api_url(origin: &Url, path: &str) -> Url {
    let mut url = origin.clone();
    url.set_path(&format!("{API_PREFIX}{path}"));
    url
}

/// `wss://host/api/v1/events` (ou `ws://` no servidor de teste).
pub fn events_url(origin: &Url) -> String {
    let scheme = if origin.scheme() == "https" {
        "wss"
    } else {
        "ws"
    };
    let host = origin.host_str().unwrap_or_default();
    match origin.port() {
        Some(port) => format!("{scheme}://{host}:{port}{EVENTS_PATH}"),
        None => format!("{scheme}://{host}{EVENTS_PATH}"),
    }
}

/// Espera antes da tentativa `attempt` (1, 2, 3…): dobra a partir de 1 s até 30 s, com variação de
/// até metade para baixo. A mesma conta de `reconnectDelayMs` em `packages/contracts`.
pub fn reconnect_delay_ms(attempt: u32, random: f64) -> u64 {
    let step = attempt.max(1);
    let base = RECONNECT_MAX_MS.min(RECONNECT_MIN_MS << (step - 1).min(16));
    let jitter = ((base / 2) as f64 * random.clamp(0.0, 0.999_999)).floor() as u64;
    RECONNECT_MIN_MS.max(base - jitter)
}

/// Número aleatório em [0, 1) para a variação da espera.
pub fn random_unit() -> f64 {
    let mut bytes = [0u8; 4];
    if getrandom::fill(&mut bytes).is_err() {
        return 0.5;
    }
    f64::from(u32::from_le_bytes(bytes)) / (f64::from(u32::MAX) + 1.0)
}

/// Traduz uma resposta de erro do servidor para o código da web. Lê só `error.code` e
/// `error.retryAfterMs` do corpo; o resto é descartado.
pub fn error_from_response(status: u16, body: &[u8]) -> BotsError {
    let parsed = serde_json::from_slice::<serde_json::Value>(body).ok();
    let error = parsed.as_ref().and_then(|value| value.get("error"));
    let retry_after_ms = error
        .and_then(|error| error.get("retryAfterMs"))
        .and_then(serde_json::Value::as_u64);
    let by_body = error
        .and_then(|error| error.get("code"))
        .and_then(serde_json::Value::as_str)
        .and_then(server_code);
    let code = by_body.unwrap_or(match status {
        400 => ErrorCode::InvalidInput,
        401 => ErrorCode::Unauthenticated,
        403 => ErrorCode::Forbidden,
        404 => ErrorCode::NotFound,
        409 => ErrorCode::Conflict,
        410 => ErrorCode::Expired,
        429 => ErrorCode::RateLimited,
        500..=599 => ErrorCode::Unavailable,
        _ => ErrorCode::Protocol,
    });
    BotsError {
        code,
        retry_after_ms: if code == ErrorCode::RateLimited {
            retry_after_ms
        } else {
            None
        },
    }
}

fn server_code(code: &str) -> Option<ErrorCode> {
    Some(match code {
        "invalid_input" => ErrorCode::InvalidInput,
        "unauthenticated" => ErrorCode::Unauthenticated,
        "forbidden" => ErrorCode::Forbidden,
        "not_found" => ErrorCode::NotFound,
        "conflict" => ErrorCode::Conflict,
        "expired" => ErrorCode::Expired,
        "rate_limited" => ErrorCode::RateLimited,
        "unavailable" => ErrorCode::Unavailable,
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const STRICT: Policy = Policy {
        allow_insecure_loopback: false,
    };
    const LOOPBACK: Policy = Policy {
        allow_insecure_loopback: true,
    };

    #[test]
    fn accepts_only_canonical_https_origins() {
        assert!(parse_origin("https://vps.example.ts.net", STRICT).is_some());
        assert!(parse_origin("https://vps.example.ts.net:8443", STRICT).is_some());
        for bad in [
            "http://vps.example.ts.net",
            "https://vps.example.ts.net/",
            "https://vps.example.ts.net/api",
            "https://vps.example.ts.net?x=1",
            "https://vps.example.ts.net#x",
            "https://user:pw@vps.example.ts.net",
            "https://VPS.example.ts.net",
            "https://vps.example.ts.net:443",
            "vps.example.ts.net",
            "wss://vps.example.ts.net",
            "javascript:alert(1)",
            "",
        ] {
            assert!(parse_origin(bad, STRICT).is_none(), "{bad}");
        }
        assert!(parse_origin(&format!("https://{}.ts.net", "a".repeat(600)), STRICT).is_none());
    }

    #[test]
    fn plain_http_only_for_the_test_loopback() {
        assert!(parse_origin("http://127.0.0.1:4000", STRICT).is_none());
        assert!(parse_origin("http://127.0.0.1:4000", LOOPBACK).is_some());
        assert!(parse_origin("http://localhost:4000", LOOPBACK).is_none());
        assert!(parse_origin("http://10.0.0.2:4000", LOOPBACK).is_none());
    }

    #[test]
    fn validates_code_label_and_ids() {
        assert!(valid_code("01234567"));
        assert!(!valid_code("1234567"));
        assert!(!valid_code("123456789"));
        assert!(!valid_code("1234 567"));
        assert!(!valid_code("１２３４５６７８"));
        assert_eq!(
            normalize_label("  PC da sala "),
            Some("PC da sala".to_string())
        );
        assert_eq!(normalize_label("   "), None);
        assert_eq!(normalize_label("a\u{7}b"), None);
        assert_eq!(normalize_label(&"a".repeat(60)), Some("a".repeat(60)));
        assert_eq!(normalize_label(&"a".repeat(61)), None);
        // 30 emojis = 60 unidades UTF-16: passa; 31 não.
        assert!(normalize_label(&"🚀".repeat(30)).is_some());
        assert!(normalize_label(&"🚀".repeat(31)).is_none());
        assert!(valid_uuid("0b6f1c1e-6c2b-4d1a-9a7e-2f1d3c4b5a69"));
        assert!(!valid_uuid("0b6f1c1e-6c2b-4d1a-9a7e-2f1d3c4b5a6"));
        assert!(!valid_uuid("../../devices/x-6c2b-4d1a-9a7e-2f1d3c4b5a69"));
        assert!(valid_opaque("abc_DEF-123", 4, 64));
        assert!(!valid_opaque("abc DEF", 4, 64));
        assert!(!valid_opaque("abc\r\nX: y", 4, 64));
    }

    #[test]
    fn builds_api_and_event_urls() {
        let origin = parse_origin("https://vps.example.ts.net", STRICT).unwrap();
        assert_eq!(
            api_url(&origin, "/devices").as_str(),
            "https://vps.example.ts.net/api/v1/devices"
        );
        assert_eq!(
            events_url(&origin),
            "wss://vps.example.ts.net/api/v1/events"
        );
        let with_port = parse_origin("https://vps.example.ts.net:8443", STRICT).unwrap();
        assert_eq!(
            events_url(&with_port),
            "wss://vps.example.ts.net:8443/api/v1/events"
        );
        let local = parse_origin("http://127.0.0.1:4000", LOOPBACK).unwrap();
        assert_eq!(events_url(&local), "ws://127.0.0.1:4000/api/v1/events");
    }

    #[test]
    fn backoff_goes_from_one_to_thirty_seconds() {
        assert_eq!(reconnect_delay_ms(1, 0.0), 1_000);
        assert_eq!(reconnect_delay_ms(2, 0.0), 2_000);
        assert_eq!(reconnect_delay_ms(3, 0.0), 4_000);
        assert_eq!(reconnect_delay_ms(6, 0.0), 30_000);
        assert_eq!(reconnect_delay_ms(60, 0.0), 30_000);
        assert_eq!(reconnect_delay_ms(0, 0.0), 1_000);
        assert_eq!(reconnect_delay_ms(6, 0.999_999_9), 15_001);
        assert_eq!(reconnect_delay_ms(1, 0.999), 1_000);
        for _ in 0..100 {
            let r = random_unit();
            assert!((0.0..1.0).contains(&r));
        }
    }

    #[test]
    fn maps_server_errors_without_keeping_text() {
        let body = br#"{"error":{"code":"rate_limited","requestId":"r","retryAfterMs":3000}}"#;
        assert_eq!(
            error_from_response(429, body),
            BotsError {
                code: ErrorCode::RateLimited,
                retry_after_ms: Some(3000)
            }
        );
        let body = br#"{"error":{"code":"unauthenticated","requestId":"r","retryAfterMs":9}}"#;
        assert_eq!(
            error_from_response(401, body),
            BotsError::new(ErrorCode::Unauthenticated)
        );
        assert_eq!(
            error_from_response(502, b"<html>gateway</html>").code,
            ErrorCode::Unavailable
        );
        assert_eq!(
            error_from_response(403, br#"{"error":{"code":"weird"}}"#).code,
            ErrorCode::Forbidden
        );
        assert_eq!(error_from_response(302, b"").code, ErrorCode::Protocol);
        let json = serde_json::to_string(&error_from_response(410, b"")).unwrap();
        assert_eq!(json, r#"{"code":"expired"}"#);
    }
}
