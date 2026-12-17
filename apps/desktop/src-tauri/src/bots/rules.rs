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
/// Limite de corpo enviado à API de bots (alinha com `MAX_BOT_BODY_BYTES` no servidor).
pub const MAX_API_REQUEST_BYTES: usize = 256 * 1024;
/// Resposta maior que isso não é do contrato (listas têm até 100 itens).
pub const MAX_API_RESPONSE_BYTES: usize = 256 * 1024;
/// `POST /skills`: um `SKILL.md` de até 1 MB com o escape do JSON (`MAX_CREATE_BODY_BYTES` no servidor).
pub const MAX_SKILL_CREATE_BYTES: usize = 3 * 1024 * 1024;
/// `POST /skills/:id/versions`: até 5 MB de arquivos com o escape do JSON (`MAX_VERSION_BODY_BYTES`).
pub const MAX_SKILL_VERSION_BYTES: usize = 12 * 1024 * 1024;
/// `POST /skills/import/zip`: o zip, binário, até 10 MB (`SKILL_IMPORT_LIMITS.zipBytes`).
pub const MAX_SKILL_ZIP_BYTES: usize = 10 * 1024 * 1024;
/// `GET /skill-versions/:id`: o `SKILL.md` e os arquivos de texto da versão (até 5 MB), com o escape do JSON.
pub const MAX_SKILL_DETAIL_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
/// `GET /connectors/:id/tools`: até 25 ferramentas por página, cada uma com até 32 KB de esquema e 4000 caracteres de
/// descrição, com o escape do JSON.
pub const MAX_CONNECTOR_TOOLS_RESPONSE_BYTES: usize = 4 * 1024 * 1024;

/// Métodos aceitos pelo transporte estreito `bots_api`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ApiMethod {
    Get,
    Post,
    Put,
    Patch,
    Delete,
}

/// Corpo que uma rota aceita: JSON até o limite dado ou, só na importação de skills, o zip binário.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BodyKind {
    Json(usize),
    Zip,
}

/// Pedido já validado contra a lista fechada de rotas de bots sob `/api/v1`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ValidatedApiRequest {
    pub method: ApiMethod,
    pub path: String,
    pub query: Vec<(String, String)>,
    pub idempotency_key: Option<String>,
    /// O corpo que a rota aceita (JSON por padrão, até [`MAX_API_REQUEST_BYTES`]).
    pub body: BodyKind,
    /// O maior corpo de resposta aceito.
    pub max_response_bytes: usize,
}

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
    /// Motivo de recusa de um pacote de skill (`SkillRejectReason`): só o código, nunca o valor recusado.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

impl BotsError {
    pub fn new(code: ErrorCode) -> Self {
        Self {
            code,
            retry_after_ms: None,
            reason: None,
        }
    }
}

/// `skill.<motivo>` em minúsculas e `_`, como a lista fechada `SkillRejectReason` do contrato.
pub fn valid_skill_reason(value: &str) -> bool {
    value.len() <= 48
        && value.strip_prefix("skill.").is_some_and(|rest| {
            !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
        })
}

/// Base64 padrão (com `=`), estrito: sem espaço, sem alfabeto URL e até `max` bytes decodificados.
pub fn decode_base64(value: &str, max: usize) -> Option<Vec<u8>> {
    let bytes = value.as_bytes();
    if bytes.len() % 4 != 0 || bytes.len() / 4 * 3 > max + 2 {
        return None;
    }
    let sextet = |b: u8| -> Option<u32> {
        Some(match b {
            b'A'..=b'Z' => u32::from(b - b'A'),
            b'a'..=b'z' => u32::from(b - b'a') + 26,
            b'0'..=b'9' => u32::from(b - b'0') + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        })
    };
    let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
    let chunks = bytes.len() / 4;
    for (index, chunk) in bytes.chunks(4).enumerate() {
        let last = index + 1 == chunks;
        let pad = chunk.iter().rev().take_while(|b| **b == b'=').count();
        if pad > 2 || (pad > 0 && !last) {
            return None;
        }
        let mut word = 0u32;
        for (i, b) in chunk.iter().enumerate() {
            let value = if i >= 4 - pad { 0 } else { sextet(*b)? };
            word = (word << 6) | value;
        }
        let decoded = [(word >> 16) as u8, (word >> 8) as u8, word as u8];
        // Bits que sobram antes do `=` precisam ser zero (forma canônica).
        if (pad == 1 && decoded[2] != 0) || (pad == 2 && decoded[1] != 0) {
            return None;
        }
        out.extend_from_slice(&decoded[..3 - pad]);
    }
    (out.len() <= max).then_some(out)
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

/// Constrói a URL final de um pedido validado, sempre na origem do pareamento.
pub fn build_api_url(origin: &Url, req: &ValidatedApiRequest) -> Url {
    let mut url = api_url(origin, &req.path);
    if !req.query.is_empty() {
        let mut pairs = url.query_pairs_mut();
        for (key, value) in &req.query {
            pairs.append_pair(key, value);
        }
    }
    url
}

/// Valida método, caminho sob `/api/v1`, query permitida e `Idempotency-Key` opcional contra a
/// lista fechada de operações de bots/DMs/execuções. Recusa `..`, host, percent-encoding, query
/// arbitrária ou qualquer rota fora do contrato.
pub fn validate_api_request(
    method: &str,
    raw_path: &str,
    idempotency_key: Option<&str>,
) -> Option<ValidatedApiRequest> {
    let method = match method {
        "GET" => ApiMethod::Get,
        "POST" => ApiMethod::Post,
        "PUT" => ApiMethod::Put,
        "PATCH" => ApiMethod::Patch,
        "DELETE" => ApiMethod::Delete,
        _ => return None,
    };

    if raw_path.is_empty()
        || raw_path.len() > 1536
        || !raw_path.starts_with('/')
        || raw_path.starts_with("//")
        || raw_path.contains("..")
        || raw_path.contains('\\')
        || raw_path.contains('#')
        || raw_path.contains('%')
        || raw_path
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return None;
    }

    let (path_part, query_part) = match raw_path.split_once('?') {
        Some((p, q)) => {
            if q.is_empty() || q.contains('?') {
                return None;
            }
            (p, Some(q))
        }
        None => (raw_path, None),
    };

    // Rejeita segmentos vazios (barra dupla ou barra final).
    let segments: Vec<&str> = path_part[1..].split('/').collect();
    if segments.iter().any(|segment| segment.is_empty()) {
        return None;
    }

    let mut body = BodyKind::Json(MAX_API_REQUEST_BYTES);
    let mut max_response_bytes = MAX_API_RESPONSE_BYTES;
    let (normalized_path, allowed_query): (String, QueryKind) = match (method, segments.as_slice())
    {
        (ApiMethod::Get, ["usage"]) => ("/usage".to_string(), QueryKind::Usage),
        (ApiMethod::Get, ["audit"]) => ("/audit".to_string(), QueryKind::Audit),
        (ApiMethod::Get, ["audit", "integrity"]) => ("/audit/integrity".to_string(), QueryKind::None),
        (ApiMethod::Get, ["routines"]) => ("/routines".into(), QueryKind::BotsList),
        (ApiMethod::Get, ["routine-proposals"]) => ("/routine-proposals".into(), QueryKind::Proposals),
        (ApiMethod::Get, ["routines", id, "runs"]) if valid_uuid(id) =>
            (format!("/routines/{}/runs", id.to_ascii_lowercase()), QueryKind::BotsList),
        (ApiMethod::Post, ["routines"]) if idempotency_key.is_some() =>
            ("/routines".into(), QueryKind::None),
        (ApiMethod::Patch | ApiMethod::Delete, ["routines", id])
            if valid_uuid(id) && idempotency_key.is_some() =>
            (format!("/routines/{}", id.to_ascii_lowercase()), QueryKind::None),
        (ApiMethod::Post, ["routines", id, op @ ("run" | "rotate-webhook-secret")])
            if valid_uuid(id) && idempotency_key.is_some() =>
            (format!("/routines/{}/{op}", id.to_ascii_lowercase()), QueryKind::None),
        (ApiMethod::Post, ["routine-proposals", id, "decision"])
            if valid_uuid(id) && idempotency_key.is_some() =>
            (format!("/routine-proposals/{}/decision", id.to_ascii_lowercase()), QueryKind::None),
        (ApiMethod::Get, ["projects"]) => ("/projects".to_string(), QueryKind::Projects),
        (ApiMethod::Post, ["projects"]) if idempotency_key.is_some() =>
            ("/projects".to_string(), QueryKind::None),
        (ApiMethod::Get, ["projects", id]) if valid_uuid(id) =>
            (format!("/projects/{}", id.to_ascii_lowercase()), QueryKind::None),
        (ApiMethod::Patch, ["projects", id]) if valid_uuid(id) && idempotency_key.is_some() =>
            (format!("/projects/{}", id.to_ascii_lowercase()), QueryKind::None),
        (ApiMethod::Post, ["projects", id, op @ ("archive" | "unarchive" | "bots" | "memory" | "repos")])
            if valid_uuid(id) && idempotency_key.is_some() =>
            (format!("/projects/{}/{op}", id.to_ascii_lowercase()), QueryKind::None),
        (ApiMethod::Get, ["projects", id, "memory"]) if valid_uuid(id) =>
            (format!("/projects/{}/memory", id.to_ascii_lowercase()), QueryKind::BotsList),
        (ApiMethod::Delete, ["projects", id, kind @ ("bots" | "memory" | "repos"), item])
            if valid_uuid(id) && valid_uuid(item) && idempotency_key.is_some() => (
            format!(
                "/projects/{}/{kind}/{}",
                id.to_ascii_lowercase(),
                item.to_ascii_lowercase()
            ),
            QueryKind::None,
        ),
        // Quadro de tarefas (#250): leitura paginada, colunas e tarefas sempre com Idempotency-Key, e o
        // seletor de issues do GitHub com `repo`, `query` e `page` validados.
        (ApiMethod::Get, ["projects", id, "board"]) if valid_uuid(id) =>
            (format!("/projects/{}/board", id.to_ascii_lowercase()), QueryKind::Board),
        (ApiMethod::Post, ["projects", id, "board", "columns"]) if valid_uuid(id) && idempotency_key.is_some() =>
            (format!("/projects/{}/board/columns", id.to_ascii_lowercase()), QueryKind::None),
        (ApiMethod::Patch | ApiMethod::Delete, ["projects", id, "board", "columns", column])
            if valid_uuid(id) && valid_uuid(column) && idempotency_key.is_some() => (
            format!(
                "/projects/{}/board/columns/{}",
                id.to_ascii_lowercase(),
                column.to_ascii_lowercase()
            ),
            QueryKind::None,
        ),
        (ApiMethod::Post, ["projects", id, "tasks"]) if valid_uuid(id) && idempotency_key.is_some() =>
            (format!("/projects/{}/tasks", id.to_ascii_lowercase()), QueryKind::None),
        (ApiMethod::Patch | ApiMethod::Delete, ["projects", id, "tasks", task])
            if valid_uuid(id) && valid_uuid(task) && idempotency_key.is_some() => (
            format!("/projects/{}/tasks/{}", id.to_ascii_lowercase(), task.to_ascii_lowercase()),
            QueryKind::None,
        ),
        (ApiMethod::Get, ["projects", id, "github-issues"]) if valid_uuid(id) =>
            (format!("/projects/{}/github-issues", id.to_ascii_lowercase()), QueryKind::GithubIssues),
        (ApiMethod::Get, ["conversations", id, "suggestions"]) if valid_uuid(id) => (
            format!("/conversations/{}/suggestions", id.to_ascii_lowercase()),
            QueryKind::BotsList,
        ),
        (ApiMethod::Post, ["ade-suggestions", id, "opened"])
            if valid_uuid(id) && idempotency_key.is_some() => (
            format!("/ade-suggestions/{}/opened", id.to_ascii_lowercase()),
            QueryKind::None,
        ),
        (ApiMethod::Post, ["handoffs"]) if idempotency_key.is_some() =>
            ("/handoffs".to_string(), QueryKind::None),
        (ApiMethod::Get, ["handoffs", id]) if valid_uuid(id) => (
            format!("/handoffs/{}", id.to_ascii_lowercase()),
            QueryKind::None,
        ),
        (ApiMethod::Get, ["bots"]) => ("/bots".to_string(), QueryKind::BotsList),
        (ApiMethod::Post, ["bots"]) => ("/bots".to_string(), QueryKind::None),
        (ApiMethod::Get, ["bots", id, "permissions"]) if valid_uuid(id) => (
            format!("/bots/{}/permissions", id.to_ascii_lowercase()),
            QueryKind::None,
        ),
        (ApiMethod::Patch, ["bots", id, "permissions"])
            if valid_uuid(id) && idempotency_key.is_some() =>
        {
            (
                format!("/bots/{}/permissions", id.to_ascii_lowercase()),
                QueryKind::None,
            )
        }
        (ApiMethod::Get | ApiMethod::Patch, ["bots", id]) if valid_uuid(id) => (
            format!("/bots/{}", id.to_ascii_lowercase()),
            QueryKind::None,
        ),
        (ApiMethod::Post, ["bots", id, action @ ("start" | "stop" | "dm" | "login")]) if valid_uuid(id) => (
            format!("/bots/{}/{action}", id.to_ascii_lowercase()),
            QueryKind::None,
        ),
        // Login do Claude do bot (#350): o código colado pelo dono vai só para o container do bot.
        (ApiMethod::Post, ["bots", id, "login", "code"]) if valid_uuid(id) => (
            format!("/bots/{}/login/code", id.to_ascii_lowercase()),
            QueryKind::None,
        ),
        (ApiMethod::Get, ["conversations", id, "messages"]) if valid_uuid(id) => (
            format!("/conversations/{}/messages", id.to_ascii_lowercase()),
            QueryKind::MessagesList,
        ),
        (ApiMethod::Post, ["conversations", id, "messages"]) if valid_uuid(id) => (
            format!("/conversations/{}/messages", id.to_ascii_lowercase()),
            QueryKind::None,
        ),
        (ApiMethod::Get, ["runs", id]) if valid_uuid(id) => (
            format!("/runs/{}", id.to_ascii_lowercase()),
            QueryKind::None,
        ),
        (ApiMethod::Post, ["runs", id, "interrupt"]) if valid_uuid(id) => (
            format!("/runs/{}/interrupt", id.to_ascii_lowercase()),
            QueryKind::None,
        ),
        (ApiMethod::Get, ["connections"]) => ("/connections".to_string(), QueryKind::None),
        (ApiMethod::Post, ["connections", provider @ ("github" | "cloudflare" | "anthropic" | "claude"), "check"]) =>
            (format!("/connections/{provider}/check"), QueryKind::None),
        (ApiMethod::Get, ["secrets"]) => ("/secrets".to_string(), QueryKind::BotsList),
        (ApiMethod::Post, ["secrets"]) if idempotency_key.is_some() =>
            ("/secrets".to_string(), QueryKind::None),
        (ApiMethod::Patch | ApiMethod::Delete, ["secrets", id])
            if valid_uuid(id) && idempotency_key.is_some() =>
            (format!("/secrets/{}", id.to_ascii_lowercase()), QueryKind::None),
        (ApiMethod::Post, ["key-requests", id, "resolve"])
            if valid_uuid(id) && idempotency_key.is_some() =>
            (format!("/key-requests/{}/resolve", id.to_ascii_lowercase()), QueryKind::None),
        // Decisões (#252): feed unificado e as rotas de decisão que a tela usa. Toda decisão leva
        // Idempotency-Key; os ids vão normalizados em minúsculas.
        (ApiMethod::Get, ["decisions"]) => ("/decisions".to_string(), QueryKind::Decisions),
        // Busca global da palette ⌘K (#254): só leitura, com `q`, `kinds` e `limit` validados.
        (ApiMethod::Get, ["search"]) => ("/search".to_string(), QueryKind::Search),
        (ApiMethod::Post, [kind @ ("proposals" | "memory-proposals" | "drafts"), id, "decision"])
            if valid_uuid(id) && idempotency_key.is_some() =>
            (format!("/{kind}/{}/decision", id.to_ascii_lowercase()), QueryKind::None),
        // Skills (#306): lista com busca, versões, editor, importação (zip binário ou link do GitHub) e a ligação
        // aos bots. Toda mutação leva Idempotency-Key; os ids vão normalizados em minúsculas.
        (ApiMethod::Get, ["skills"]) => ("/skills".to_string(), QueryKind::Skills),
        (ApiMethod::Post, ["skills"]) if idempotency_key.is_some() => {
            body = BodyKind::Json(MAX_SKILL_CREATE_BYTES);
            ("/skills".to_string(), QueryKind::None)
        }
        (ApiMethod::Post, ["skills", "import", kind @ ("zip" | "github")]) if idempotency_key.is_some() => {
            if *kind == "zip" {
                body = BodyKind::Zip;
            }
            (format!("/skills/import/{kind}"), QueryKind::None)
        }
        (ApiMethod::Get, ["skills", id]) if valid_uuid(id) =>
            (format!("/skills/{}", id.to_ascii_lowercase()), QueryKind::None),
        (ApiMethod::Patch, ["skills", id]) if valid_uuid(id) && idempotency_key.is_some() =>
            (format!("/skills/{}", id.to_ascii_lowercase()), QueryKind::None),
        (ApiMethod::Get, ["skills", id, "versions"]) if valid_uuid(id) =>
            (format!("/skills/{}/versions", id.to_ascii_lowercase()), QueryKind::Pages),
        (ApiMethod::Post, ["skills", id, "versions"]) if valid_uuid(id) && idempotency_key.is_some() => {
            body = BodyKind::Json(MAX_SKILL_VERSION_BYTES);
            (format!("/skills/{}/versions", id.to_ascii_lowercase()), QueryKind::None)
        }
        (ApiMethod::Post, ["skills", id, "current"]) if valid_uuid(id) && idempotency_key.is_some() =>
            (format!("/skills/{}/current", id.to_ascii_lowercase()), QueryKind::None),
        (ApiMethod::Get, ["skill-versions", id]) if valid_uuid(id) => {
            max_response_bytes = MAX_SKILL_DETAIL_RESPONSE_BYTES;
            (format!("/skill-versions/{}", id.to_ascii_lowercase()), QueryKind::None)
        }
        (ApiMethod::Post, ["skill-versions", id, op @ ("publish" | "discard")])
            if valid_uuid(id) && idempotency_key.is_some() =>
            (format!("/skill-versions/{}/{op}", id.to_ascii_lowercase()), QueryKind::None),
        (ApiMethod::Get, ["bots", id, "skills"]) if valid_uuid(id) =>
            (format!("/bots/{}/skills", id.to_ascii_lowercase()), QueryKind::Pages),
        (ApiMethod::Put | ApiMethod::Delete, ["bots", id, "skills", skill])
            if valid_uuid(id) && valid_uuid(skill) && idempotency_key.is_some() => (
            format!("/bots/{}/skills/{}", id.to_ascii_lowercase(), skill.to_ascii_lowercase()),
            QueryKind::None,
        ),
        // Conectores MCP e concessões por ferramenta (#285): listas paginadas, OAuth, chave de API, sincronização,
        // decisão por ferramenta e o conjunto de regras do bot no projeto. Toda mutação leva Idempotency-Key.
        (ApiMethod::Get, ["connector-presets"]) => ("/connector-presets".to_string(), QueryKind::None),
        (ApiMethod::Get, ["projects", id, "connectors"]) if valid_uuid(id) =>
            (format!("/projects/{}/connectors", id.to_ascii_lowercase()), QueryKind::Pages),
        (ApiMethod::Post, ["projects", id, "connectors"]) if valid_uuid(id) && idempotency_key.is_some() =>
            (format!("/projects/{}/connectors", id.to_ascii_lowercase()), QueryKind::None),
        (ApiMethod::Get, ["connectors", id]) if valid_uuid(id) =>
            (format!("/connectors/{}", id.to_ascii_lowercase()), QueryKind::None),
        (ApiMethod::Patch | ApiMethod::Delete, ["connectors", id])
            if valid_uuid(id) && idempotency_key.is_some() =>
            (format!("/connectors/{}", id.to_ascii_lowercase()), QueryKind::None),
        (ApiMethod::Post, ["connectors", id, op @ ("authorize" | "api-key" | "sync")])
            if valid_uuid(id) && idempotency_key.is_some() =>
            (format!("/connectors/{}/{op}", id.to_ascii_lowercase()), QueryKind::None),
        (ApiMethod::Get, ["connectors", id, "tools"]) if valid_uuid(id) => {
            max_response_bytes = MAX_CONNECTOR_TOOLS_RESPONSE_BYTES;
            (format!("/connectors/{}/tools", id.to_ascii_lowercase()), QueryKind::Pages)
        }
        (ApiMethod::Patch, ["connectors", id, "tools", tool])
            if valid_uuid(id) && valid_uuid(tool) && idempotency_key.is_some() => (
            format!("/connectors/{}/tools/{}", id.to_ascii_lowercase(), tool.to_ascii_lowercase()),
            QueryKind::None,
        ),
        (ApiMethod::Get, ["bots", id, "projects", project, "grants"]) if valid_uuid(id) && valid_uuid(project) => (
            format!("/bots/{}/projects/{}/grants", id.to_ascii_lowercase(), project.to_ascii_lowercase()),
            QueryKind::None,
        ),
        (ApiMethod::Put, ["bots", id, "projects", project, "grants"])
            if valid_uuid(id) && valid_uuid(project) && idempotency_key.is_some() => (
            format!("/bots/{}/projects/{}/grants", id.to_ascii_lowercase(), project.to_ascii_lowercase()),
            QueryKind::None,
        ),
        // WhatsApp (#292): conta e pareamento, conversas e mensagens (só leitura), níveis por bot e conversa, padrões
        // por bot e ligações do dono. Toda mutação leva Idempotency-Key; os ids vão normalizados em minúsculas.
        (ApiMethod::Get, ["whatsapp", "account"]) => ("/whatsapp/account".to_string(), QueryKind::None),
        (ApiMethod::Post | ApiMethod::Delete, ["whatsapp", "account"]) if idempotency_key.is_some() =>
            ("/whatsapp/account".to_string(), QueryKind::None),
        (ApiMethod::Post, ["whatsapp", "account", op @ ("pairing-code" | "rotate-webhook")])
            if idempotency_key.is_some() =>
            (format!("/whatsapp/account/{op}"), QueryKind::None),
        (ApiMethod::Get, ["whatsapp", "chats"]) => ("/whatsapp/chats".to_string(), QueryKind::WhatsAppChats),
        (ApiMethod::Get, ["whatsapp", "chats", id, "messages"]) if valid_uuid(id) =>
            (format!("/whatsapp/chats/{}/messages", id.to_ascii_lowercase()), QueryKind::Pages),
        (ApiMethod::Get, ["whatsapp", "chats", id, "scopes"]) if valid_uuid(id) =>
            (format!("/whatsapp/chats/{}/scopes", id.to_ascii_lowercase()), QueryKind::None),
        (ApiMethod::Put, ["whatsapp", "chats", id, "scopes", bot])
            if valid_uuid(id) && valid_uuid(bot) && idempotency_key.is_some() => (
            format!("/whatsapp/chats/{}/scopes/{}", id.to_ascii_lowercase(), bot.to_ascii_lowercase()),
            QueryKind::None,
        ),
        (ApiMethod::Get, ["bots", id, "whatsapp-defaults"]) if valid_uuid(id) =>
            (format!("/bots/{}/whatsapp-defaults", id.to_ascii_lowercase()), QueryKind::None),
        (ApiMethod::Put, ["bots", id, "whatsapp-defaults", project])
            if valid_uuid(id) && valid_uuid(project) && idempotency_key.is_some() => (
            format!("/bots/{}/whatsapp-defaults/{}", id.to_ascii_lowercase(), project.to_ascii_lowercase()),
            QueryKind::None,
        ),
        (ApiMethod::Get, ["whatsapp", "links"]) => ("/whatsapp/links".to_string(), QueryKind::None),
        (ApiMethod::Put | ApiMethod::Delete, ["whatsapp", "links", chat, bot])
            if valid_uuid(chat) && valid_uuid(bot) && idempotency_key.is_some() => (
            format!("/whatsapp/links/{}/{}", chat.to_ascii_lowercase(), bot.to_ascii_lowercase()),
            QueryKind::None,
        ),
        (ApiMethod::Get, ["approvals"]) => ("/approvals".to_string(), QueryKind::ApprovalsList),
        (ApiMethod::Get, ["approvals", id]) if valid_uuid(id) => (
            format!("/approvals/{}", id.to_ascii_lowercase()),
            QueryKind::None,
        ),
        (ApiMethod::Post, ["approvals", id, "decision"]) if valid_uuid(id) => (
            format!("/approvals/{}/decision", id.to_ascii_lowercase()),
            QueryKind::None,
        ),
        _ => return None,
    };

    if raw_path.len() > 512
        && !matches!(
            allowed_query,
            QueryKind::Usage | QueryKind::Audit | QueryKind::Search | QueryKind::Skills | QueryKind::WhatsAppChats
        )
    {
        return None;
    }
    let query = parse_allowed_query(query_part, allowed_query)?;

    let idempotency_key = match idempotency_key {
        Some(key) => {
            if method == ApiMethod::Get || !valid_uuid(key) {
                return None;
            }
            Some(key.to_ascii_lowercase())
        }
        None => None,
    };

    Some(ValidatedApiRequest {
        method,
        path: normalized_path,
        query,
        idempotency_key,
        body,
        max_response_bytes,
    })
}

#[derive(Clone, Copy)]
enum QueryKind {
    None,
    Usage,
    Audit,
    BotsList,
    /// `GET /projects`: paginação e `includeArchived=true|false`.
    Projects,
    Proposals,
    MessagesList,
    ApprovalsList,
    /// `GET /decisions`: `state`, `kind`, `botId`, `projectId`, `after` e `limit`.
    Decisions,
    /// `GET /projects/:id/board`: `limit` (1 a 100) e `after` (cursor opaco).
    Board,
    /// `GET /projects/:id/github-issues`: `repo` obrigatório, `query` e `page` opcionais.
    GithubIssues,
    /// `GET /search`: `q` obrigatório, `kinds` e `limit` opcionais.
    Search,
    /// `GET /skills`: `query`, `includeArchived`, `after` e `limit`, todos opcionais.
    Skills,
    /// `GET /skills/:id/versions` e `GET /bots/:id/skills`: `after` (cursor opaco) e `limit`.
    Pages,
    /// `GET /whatsapp/chats`: `query` (alfabeto seguro da busca), `after` e `limit` (1 a 50), todos opcionais.
    WhatsAppChats,
}

/// `owner/name` como o servidor aceita em `project_repo`, devolvido em minúsculas.
fn normalize_repo(value: &str) -> Option<String> {
    let (owner, name) = value.split_once('/')?;
    let part_ok = |part: &str| {
        !part.is_empty()
            && part.len() <= 100
            && part
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
    };
    let lower = value.to_ascii_lowercase();
    if !part_ok(owner)
        || !part_ok(name)
        || value.contains("..")
        || owner == "."
        || name == "."
        || lower.ends_with(".git")
    {
        return None;
    }
    Some(lower)
}

/// Texto curto da busca de issues: letras, dígitos, `_`, `.`, `-` e `+` (espaço), até 60 caracteres. O `+`
/// volta a ser espaço aqui; a URL final codifica de novo.
fn issue_search_text(value: &str) -> Option<String> {
    let size = value.chars().count();
    if size == 0
        || size > 60
        || !value
            .chars()
            .all(|ch| ch.is_alphanumeric() || matches!(ch, '_' | '.' | '-' | '+'))
        || value.trim_matches('+').is_empty()
    {
        return None;
    }
    Some(value.replace('+', " "))
}

/// Query de `GET github-issues`: `repo` obrigatório; `query` e `page` opcionais; nada repetido.
fn issues_query(raw: &str) -> Option<Vec<(String, String)>> {
    let mut pairs: Vec<(String, String)> = Vec::new();
    for part in raw.split('&') {
        let (key, value) = part.split_once('=')?;
        if pairs.iter().any(|(k, _)| k == key) {
            return None;
        }
        let value = match key {
            "repo" => normalize_repo(value)?,
            "query" => issue_search_text(value)?,
            "page"
                if (1..=6).contains(&value.len())
                    && value.bytes().all(|b| b.is_ascii_digit())
                    && !value.starts_with('0') =>
            {
                value.to_string()
            }
            _ => return None,
        };
        pairs.push((key.to_string(), value));
    }
    pairs.iter().any(|(k, _)| k == "repo").then_some(pairs)
}

/// Categorias de `GET /search` (`botSearchKinds` em `packages/contracts`).
const SEARCH_KINDS: [&str; 5] = ["bots", "projects", "routines", "tasks", "messages"];
/// `q` de `GET /search`: até 120 caracteres (`BOT_SEARCH_QUERY_MAX_LENGTH`).
const SEARCH_QUERY_MAX: usize = 120;

/// Texto da busca global (#254). O proxy recusa `%` e espaços no caminho, então a web manda um alfabeto
/// seguro: letras e dígitos de qualquer idioma, `_`, `.`, `-`, `@`, `:`, `,` e `+` (espaço). O `+` volta a ser
/// espaço aqui; a URL final codifica de novo (o servidor lê `+` e `%XX`). `..` já é recusado no caminho.
fn search_text(value: &str) -> Option<String> {
    let size = value.chars().count();
    if size == 0
        || size > SEARCH_QUERY_MAX
        || !value
            .chars()
            .all(|ch| ch.is_alphanumeric() || matches!(ch, '_' | '.' | '-' | '@' | ':' | ',' | '+'))
        || value.trim_matches('+').is_empty()
    {
        return None;
    }
    Some(value.replace('+', " "))
}

/// `kinds` de `GET /search`: lista separada por vírgula, só da lista fechada, sem repetição nem item vazio.
fn search_kinds(value: &str) -> Option<String> {
    let mut seen: Vec<&str> = Vec::new();
    for kind in value.split(',') {
        if !SEARCH_KINDS.contains(&kind) || seen.contains(&kind) {
            return None;
        }
        seen.push(kind);
    }
    Some(value.to_string())
}

/// Query de `GET /search`: `q` obrigatório; `kinds` e `limit` (1 a 50) opcionais; nada repetido.
fn search_query(raw: &str) -> Option<Vec<(String, String)>> {
    let mut pairs: Vec<(String, String)> = Vec::new();
    for part in raw.split('&') {
        let (key, value) = part.split_once('=')?;
        if pairs.iter().any(|(k, _)| k == key) {
            return None;
        }
        let value = match key {
            "q" => search_text(value)?,
            "kinds" => search_kinds(value)?,
            "limit"
                if (1..=2).contains(&value.len())
                    && value.bytes().all(|b| b.is_ascii_digit())
                    && !value.starts_with('0')
                    && matches!(value.parse::<u8>(), Ok(1..=50)) =>
            {
                value.to_string()
            }
            _ => return None,
        };
        pairs.push((key.to_string(), value));
    }
    pairs.iter().any(|(k, _)| k == "q").then_some(pairs)
}

/// Query de `GET /skills` (#306): `query` no alfabeto seguro da busca (até 120 caracteres, como
/// `SKILL_LIMITS.queryChars`), `includeArchived`, `after` e `limit`; tudo opcional e nada repetido.
fn skills_query(raw: &str) -> Option<Vec<(String, String)>> {
    let mut pairs: Vec<(String, String)> = Vec::new();
    for part in raw.split('&') {
        let (key, value) = part.split_once('=')?;
        if pairs.iter().any(|(k, _)| k == key) {
            return None;
        }
        let value = match key {
            "query" => search_text(value)?,
            "includeArchived" if matches!(value, "true" | "false") => value.to_string(),
            "after" if valid_opaque(value, 1, 256) => value.to_string(),
            "limit" if valid_limit(value) => value.to_string(),
            _ => return None,
        };
        pairs.push((key.to_string(), value));
    }
    Some(pairs)
}

/// Query de `GET /whatsapp/chats` (#292): `query` no alfabeto seguro da busca (até 120 caracteres), `after` e `limit`
/// de 1 a 50 (`limit` do servidor); tudo opcional e nada repetido.
fn whatsapp_chats_query(raw: &str) -> Option<Vec<(String, String)>> {
    let mut pairs: Vec<(String, String)> = Vec::new();
    for part in raw.split('&') {
        let (key, value) = part.split_once('=')?;
        if pairs.iter().any(|(k, _)| k == key) {
            return None;
        }
        let value = match key {
            "query" => search_text(value)?,
            "after" if valid_opaque(value, 1, 256) => value.to_string(),
            "limit" if valid_limit(value) && matches!(value.parse::<u8>(), Ok(1..=50)) => value.to_string(),
            _ => return None,
        };
        pairs.push((key.to_string(), value));
    }
    Some(pairs)
}

/// Query das listas paginadas de skills (versões e skills de um bot): `after` e `limit`, sem repetição.
fn pages_query(raw: &str) -> Option<Vec<(String, String)>> {
    let mut pairs: Vec<(String, String)> = Vec::new();
    for part in raw.split('&') {
        let (key, value) = part.split_once('=')?;
        let ok = match key {
            "after" => valid_opaque(value, 1, 256),
            "limit" => valid_limit(value),
            _ => false,
        };
        if !ok || pairs.iter().any(|(k, _)| k == key) {
            return None;
        }
        pairs.push((key.to_string(), value.to_string()));
    }
    Some(pairs)
}

fn valid_decision_kind(value: &str) -> bool {
    matches!(
        value,
        "approval" | "key_request" | "instruction_proposal" | "routine_proposal" | "memory_proposal" | "draft"
    )
}

fn valid_approval_state(value: &str) -> bool {
    matches!(
        value,
        "pending" | "approved" | "denied" | "expired" | "cancelled"
    )
}

fn valid_limit(value: &str) -> bool {
    if value.is_empty() || value.len() > 3 || !value.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    matches!(value.parse::<u16>(), Ok(1..=100))
}

fn history_query(raw: &str, audit: bool) -> Option<Vec<(String, String)>> {
    use time::{format_description::well_known::Rfc3339, OffsetDateTime};
    let mut pairs = Vec::new();
    let (mut from, mut to) = (None, None);
    for part in raw.split('&') {
        let (key, value) = part.split_once('=')?;
        if pairs.iter().any(|(k, _)| k == key) {
            return None;
        }
        match key {
            "from" | "to" => {
                // RFC 3339 também aceita t/z minúsculos e frações mais longas que o servidor.
                if value.as_bytes().get(10) != Some(&b'T')
                    || value.ends_with('z')
                    || value.split_once('.').is_some_and(|(_, tail)| {
                        tail.bytes().take_while(u8::is_ascii_digit).count() > 9
                    })
                {
                    return None;
                }
                let date = OffsetDateTime::parse(value, &Rfc3339).ok()?;
                if key == "from" {
                    from = Some(date);
                } else {
                    to = Some(date);
                }
            }
            "botId" if valid_uuid(value) => {}
            "limit" if valid_limit(value) => {}
            "after" if valid_opaque(value, 1, 1024) => {}
            "actorId"
                if audit
                    && (1..=128).contains(&value.len())
                    && value
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b)) => {}
            "action"
                if audit
                    && value.len() <= 64
                    && value.contains('.')
                    && value.split('.').all(|s| {
                        s.starts_with(|c: char| c.is_ascii_lowercase())
                            && s.bytes().all(|b| {
                                b.is_ascii_lowercase() || b.is_ascii_digit() || b"_-".contains(&b)
                            })
                    }) => {}
            "result"
                if audit
                    && matches!(
                        value,
                        "allowed" | "denied" | "succeeded" | "failed" | "blocked"
                    ) => {}
            _ => return None,
        }
        pairs.push((key.to_string(), value.to_string()));
    }
    if matches!((from, to), (Some(a), Some(b)) if a > b) {
        return None;
    }
    Some(pairs)
}

fn parse_allowed_query(raw: Option<&str>, kind: QueryKind) -> Option<Vec<(String, String)>> {
    if matches!(kind, QueryKind::GithubIssues) {
        return issues_query(raw?);
    }
    if matches!(kind, QueryKind::Search) {
        return search_query(raw?);
    }
    let Some(raw) = raw else {
        return Some(Vec::new());
    };
    if matches!(kind, QueryKind::Usage | QueryKind::Audit) {
        return history_query(raw, matches!(kind, QueryKind::Audit));
    }
    if matches!(kind, QueryKind::None) {
        return None;
    }
    if matches!(kind, QueryKind::Skills) {
        return skills_query(raw);
    }
    if matches!(kind, QueryKind::Pages) {
        return pages_query(raw);
    }
    if matches!(kind, QueryKind::WhatsAppChats) {
        return whatsapp_chats_query(raw);
    }
    let mut pairs = Vec::new();
    let mut seen_after = false;
    let mut seen_limit = false;
    let mut seen_parent = false;
    let mut seen_state = false;
    let mut seen_bot_id = false;
    let mut seen_project_id = false;
    let mut seen_run_id = false;
    let mut seen_archived = false;
    let mut seen_kind = false;
    for part in raw.split('&') {
        let (key, value) = part.split_once('=')?;
        match (kind, key) {
            (QueryKind::Decisions, "state") if !seen_state && matches!(value, "pending" | "resolved") => {
                seen_state = true;
                pairs.push(("state".into(), value.into()));
            }
            (QueryKind::Decisions, "kind") if !seen_kind && valid_decision_kind(value) => {
                seen_kind = true;
                pairs.push(("kind".into(), value.into()));
            }
            (QueryKind::Decisions, "after") if !seen_after && valid_opaque(value, 1, 160) => {
                seen_after = true;
                pairs.push(("after".into(), value.into()));
            }
            (QueryKind::Proposals, "state") if !seen_state && value == "pending" => {
                seen_state = true;
                pairs.push(("state".into(), value.into()));
            }
            (QueryKind::Projects, "includeArchived")
                if !seen_archived && matches!(value, "true" | "false") =>
            {
                seen_archived = true;
                pairs.push(("includeArchived".into(), value.into()));
            }
            (QueryKind::BotsList | QueryKind::Projects | QueryKind::Proposals | QueryKind::Board, "after")
                if !seen_after && valid_opaque(value, 1, 128) =>
            {
                seen_after = true;
                pairs.push(("after".to_string(), value.to_string()));
            }
            (QueryKind::MessagesList, "after") if !seen_after && valid_opaque(value, 1, 256) => {
                seen_after = true;
                pairs.push(("after".to_string(), value.to_string()));
            }
            (QueryKind::ApprovalsList, "after") if !seen_after && valid_opaque(value, 1, 384) => {
                seen_after = true;
                pairs.push(("after".to_string(), value.to_string()));
            }
            (
                QueryKind::BotsList
                | QueryKind::Projects
                | QueryKind::MessagesList
                | QueryKind::ApprovalsList
                | QueryKind::Decisions
                | QueryKind::Board,
                "limit",
            )
                if !seen_limit && valid_limit(value) =>
            {
                seen_limit = true;
                pairs.push(("limit".to_string(), value.to_string()));
            }
            (QueryKind::MessagesList, "parentId") if !seen_parent && valid_uuid(value) => {
                seen_parent = true;
                pairs.push(("parentId".to_string(), value.to_ascii_lowercase()));
            }
            (QueryKind::ApprovalsList, "state") if !seen_state && valid_approval_state(value) => {
                seen_state = true;
                pairs.push(("state".to_string(), value.to_string()));
            }
            (QueryKind::ApprovalsList | QueryKind::Proposals | QueryKind::Decisions, "botId")
                if !seen_bot_id && valid_uuid(value) =>
            {
                seen_bot_id = true;
                pairs.push(("botId".to_string(), value.to_ascii_lowercase()));
            }
            (QueryKind::ApprovalsList | QueryKind::Decisions, "projectId")
                if !seen_project_id && valid_uuid(value) =>
            {
                seen_project_id = true;
                pairs.push(("projectId".to_string(), value.to_ascii_lowercase()));
            }
            (QueryKind::ApprovalsList, "runId") if !seen_run_id && valid_uuid(value) => {
                seen_run_id = true;
                pairs.push(("runId".to_string(), value.to_ascii_lowercase()));
            }
            _ => return None,
        }
    }
    Some(pairs)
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
    let reason = error
        .and_then(|error| error.get("reason"))
        .and_then(serde_json::Value::as_str)
        .filter(|reason| valid_skill_reason(reason))
        .map(str::to_string);
    BotsError {
        code,
        retry_after_ms: if code == ErrorCode::RateLimited {
            retry_after_ms
        } else {
            None
        },
        reason,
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
                retry_after_ms: Some(3000),
                reason: None,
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

    #[test]
    fn history_is_read_only_and_validates_filters() {
        let get = |path: &str| validate_api_request("GET", path, None);
        for path in ["/usage", "/audit", "/audit/integrity"] {
            assert!(get(path).is_some());
            for method in ["POST", "PATCH", "DELETE"] {
                assert!(validate_api_request(method, path, None).is_none());
            }
        }
        for path in ["/usage", "/audit"] {
            assert!(get(&format!("{path}?from=2026-01-01T00:00:00.000Z&to=2026-01-02T00:00:00Z&botId=0b6f1c1e-6c2b-4d1a-9a7e-2f1d3c4b5a69&limit=100&after={}", "a".repeat(1024))).is_some());
            assert!(get(&format!("{path}?after={}", "a".repeat(1025))).is_none());
            for query in [
                "limit=101",
                "limit=0",
                "after=a!",
                "botId=bad",
                "from=tomorrow",
                "from=2026-01-01t00:00:00z",
                "to=2026-01-01T00:00:00.1234567890Z",
                "from=2026-02-02T00:00:00Z&to=2026-01-01T00:00:00Z",
                "limit=1&limit=2",
                "other=1",
            ] {
                assert!(get(&format!("{path}?{query}")).is_none());
            }
        }
        assert!(get("/audit?actorId=bot:1&action=secret.read&result=blocked").is_some());
        for path in [
            "/usage?actorId=x",
            "/usage?result=allowed",
            "/audit?actorId=x/y",
            "/audit?action=read",
            "/audit?action=a.1",
            "/audit?result=ok",
            "/audit?actorId=x&actorId=y",
            "/audit/integrity?limit=1",
        ] {
            assert!(get(path).is_none());
        }
    }

    #[test]
    fn routine_routes_are_scoped() {
        let id = "22222222-2222-4222-8222-222222222222";
        for (method,path) in [
            ("POST", "/routines".to_string()),
            ("PATCH",format!("/routines/{id}")),
            ("DELETE",format!("/routines/{id}")),
            ("POST",format!("/routines/{id}/run")),
            ("POST",format!("/routines/{id}/rotate-webhook-secret")),
            ("POST",format!("/routine-proposals/{id}/decision")),
        ] {
            assert!(validate_api_request(method,&path,Some(id)).is_some());
            assert!(validate_api_request(method,&path,None).is_none());
            assert!(validate_api_request(method,&path,Some("bad")).is_none());
            assert!(validate_api_request(method,&format!("{path}?limit=2"),Some(id)).is_none());
        }
        assert!(validate_api_request("GET",&format!("/routine-proposals?state=pending&botId={id}&after=abc"),None).is_some());
        assert!(validate_api_request("GET",&format!("/routines/{id}/runs"),None).is_some());
        assert!(validate_api_request("GET","/routines/bad/runs",None).is_none());
        assert!(validate_api_request("POST",&format!("/routines/{id}/decision"),Some(id)).is_none());
        assert!(validate_api_request("POST","/routine-proposals/bad/decision",Some(id)).is_none());
    }

    #[test]
    fn decision_routes_are_scoped() {
        let id = "0b6f1c1e-6c2b-4d1a-9a7e-2f1d3c4b5a69";
        let idem = "1c7a2d2f-7d3c-4e2b-8b8f-3a2e4d5c6b7a";
        let get = |path: &str| validate_api_request("GET", path, None);

        // Feed: só leitura, com a query fechada do contrato.
        assert!(get("/decisions").is_some());
        let req = get(&format!(
            "/decisions?state=resolved&kind=memory_proposal&botId={}&projectId={id}&after=MjAyNi0xMi0xNg&limit=100",
            id.to_ascii_uppercase()
        ))
        .unwrap();
        assert_eq!(req.path, "/decisions");
        assert!(req.query.contains(&("botId".to_string(), id.to_string())));
        for kind in ["approval", "key_request", "instruction_proposal", "routine_proposal", "memory_proposal", "draft"] {
            assert!(get(&format!("/decisions?state=pending&kind={kind}&limit=50")).is_some(), "{kind}");
        }
        for query in [
            "state=all",
            "state=pending&state=resolved",
            "kind=secret",
            "kind=approval&kind=draft",
            "botId=bad",
            "projectId=bad",
            "limit=0",
            "limit=101",
            "after=a!",
            "runId=0b6f1c1e-6c2b-4d1a-9a7e-2f1d3c4b5a69",
            "q=x",
        ] {
            assert!(get(&format!("/decisions?{query}")).is_none(), "{query}");
        }
        assert!(get(&format!("/decisions?after={}", "a".repeat(161))).is_none());
        assert!(validate_api_request("GET", "/decisions", Some(idem)).is_none());
        for method in ["POST", "PATCH", "DELETE"] {
            assert!(validate_api_request(method, "/decisions", Some(idem)).is_none());
        }

        // Decisões: UUID normalizado, Idempotency-Key obrigatória e sem query.
        for kind in ["proposals", "memory-proposals", "drafts"] {
            let path = format!("/{kind}/{}/decision", id.to_ascii_uppercase());
            let req = validate_api_request("POST", &path, Some(idem)).unwrap();
            assert_eq!(req.path, format!("/{kind}/{id}/decision"));
            assert_eq!(req.idempotency_key.as_deref(), Some(idem));
            assert!(validate_api_request("POST", &path, None).is_none(), "{kind} sem chave");
            assert!(validate_api_request("POST", &path, Some("bad")).is_none(), "{kind} chave inválida");
            assert!(validate_api_request("POST", &format!("{path}?state=pending"), Some(idem)).is_none());
            assert!(validate_api_request("POST", &format!("/{kind}/bad/decision"), Some(idem)).is_none());
            assert!(validate_api_request("POST", &format!("/{kind}/../decision"), Some(idem)).is_none());
            assert!(validate_api_request("GET", &format!("/{kind}/{id}/decision"), None).is_none());
            assert!(validate_api_request("PATCH", &format!("/{kind}/{id}/decision"), Some(idem)).is_none());
            assert!(validate_api_request("POST", &format!("/{kind}/{id}"), Some(idem)).is_none());
        }
        assert!(validate_api_request("POST", &format!("/decisions/{id}/decision"), Some(idem)).is_none());
    }

    #[test]
    fn project_routes_are_scoped() {
        let id = "0b6f1c1e-6c2b-4d1a-9a7e-2f1d3c4b5a69";
        let item = "22222222-2222-4222-8222-222222222222";
        let idem = "1c7a2d2f-7d3c-4e2b-8b8f-3a2e4d5c6b7a";
        let upper = id.to_ascii_uppercase();

        // Leituras: sem chave de idempotência; a de projetos aceita includeArchived.
        for path in [
            "/projects".to_string(),
            "/projects?includeArchived=true&after=cursor_1&limit=50".to_string(),
            "/projects?includeArchived=false".to_string(),
            format!("/projects/{id}"),
            format!("/projects/{id}/memory"),
            format!("/projects/{id}/memory?after=abc&limit=100"),
        ] {
            assert!(validate_api_request("GET", &path, None).is_some(), "{path}");
            assert!(validate_api_request("GET", &path, Some(idem)).is_none(), "{path}");
        }

        // Mutações: exigem Idempotency-Key em UUID e não aceitam query.
        for (method, path) in [
            ("POST", "/projects".to_string()),
            ("PATCH", format!("/projects/{id}")),
            ("POST", format!("/projects/{id}/archive")),
            ("POST", format!("/projects/{id}/unarchive")),
            ("POST", format!("/projects/{id}/bots")),
            ("DELETE", format!("/projects/{id}/bots/{item}")),
            ("POST", format!("/projects/{id}/memory")),
            ("DELETE", format!("/projects/{id}/memory/{item}")),
            ("POST", format!("/projects/{id}/repos")),
            ("DELETE", format!("/projects/{id}/repos/{item}")),
        ] {
            assert!(validate_api_request(method, &path, Some(idem)).is_some(), "{method} {path}");
            assert!(validate_api_request(method, &path, None).is_none(), "{method} {path}");
            assert!(validate_api_request(method, &path, Some("bad")).is_none(), "{method} {path}");
            assert!(
                validate_api_request(method, &format!("{path}?limit=1"), Some(idem)).is_none(),
                "{method} {path}"
            );
        }

        // Ids normalizados em minúsculas.
        let req = validate_api_request("DELETE", &format!("/projects/{upper}/bots/{}", item.to_ascii_uppercase()), Some(idem)).unwrap();
        assert_eq!(req.path, format!("/projects/{id}/bots/{item}"));
        assert_eq!(req.method, ApiMethod::Delete);

        // Recusa ids inválidos, métodos errados, rotas fora da lista e query desconhecida.
        for (method, path, key) in [
            ("GET", "/projects/bad".to_string(), None),
            ("PATCH", "/projects/bad".to_string(), Some(idem)),
            ("POST", "/projects/bad/archive".to_string(), Some(idem)),
            ("DELETE", format!("/projects/{id}/bots/bad"), Some(idem)),
            ("DELETE", format!("/projects/bad/memory/{item}"), Some(idem)),
            ("DELETE", format!("/projects/{id}/repos/../{item}"), Some(idem)),
            ("DELETE", format!("/projects/{id}"), Some(idem)),
            ("PUT", format!("/projects/{id}"), Some(idem)),
            ("POST", format!("/projects/{id}"), Some(idem)),
            ("GET", format!("/projects/{id}/archive"), None),
            ("PATCH", format!("/projects/{id}/memory"), Some(idem)),
            ("GET", format!("/projects/{id}/bots"), None),
            ("GET", format!("/projects/{id}/repos"), None),
            ("POST", format!("/projects/{id}/delete"), Some(idem)),
            ("POST", format!("/projects/{id}/bots/{item}"), Some(idem)),
            ("DELETE", format!("/projects/{id}/secrets/{item}"), Some(idem)),
            ("GET", "/projects?includeArchived=yes".to_string(), None),
            ("GET", "/projects?includeArchived=true&includeArchived=false".to_string(), None),
            ("GET", "/projects?personal=true".to_string(), None),
            ("GET", format!("/projects/{id}?includeArchived=true"), None),
            ("GET", format!("/projects/{id}/memory?includeArchived=true"), None),
            ("GET", format!("/projects/{id}/memory?limit=0"), None),
        ] {
            assert!(validate_api_request(method, &path, key).is_none(), "should reject {method} {path}");
        }
    }

    #[test]
    fn board_routes_are_scoped() {
        let id = "0b6f1c1e-6c2b-4d1a-9a7e-2f1d3c4b5a69";
        let item = "22222222-2222-4222-8222-222222222222";
        let idem = "1c7a2d2f-7d3c-4e2b-8b8f-3a2e4d5c6b7a";

        // Leituras: sem chave; o quadro pagina por limit/after e as issues pedem repo.
        for path in [
            format!("/projects/{id}/board"),
            format!("/projects/{id}/board?limit=100"),
            format!("/projects/{id}/board?limit=100&after=YjE6YWJj-_x"),
            format!("/projects/{id}/github-issues?repo=acme/site"),
            format!("/projects/{id}/github-issues?repo=Acme/Site.io&page=2"),
            format!("/projects/{id}/github-issues?repo=acme/site&page=1&query=login+bug"),
            format!("/projects/{id}/github-issues?query=ação&repo=acme/site"),
        ] {
            assert!(validate_api_request("GET", &path, None).is_some(), "{path}");
            assert!(validate_api_request("GET", &path, Some(idem)).is_none(), "{path}");
        }

        // Mutações: exigem Idempotency-Key em UUID e não aceitam query.
        for (method, path) in [
            ("POST", format!("/projects/{id}/board/columns")),
            ("PATCH", format!("/projects/{id}/board/columns/{item}")),
            ("DELETE", format!("/projects/{id}/board/columns/{item}")),
            ("POST", format!("/projects/{id}/tasks")),
            ("PATCH", format!("/projects/{id}/tasks/{item}")),
            ("DELETE", format!("/projects/{id}/tasks/{item}")),
        ] {
            assert!(validate_api_request(method, &path, Some(idem)).is_some(), "{method} {path}");
            assert!(validate_api_request(method, &path, None).is_none(), "{method} {path}");
            assert!(validate_api_request(method, &path, Some("bad")).is_none(), "{method} {path}");
            assert!(
                validate_api_request(method, &format!("{path}?limit=1"), Some(idem)).is_none(),
                "{method} {path}"
            );
        }

        // Ids normalizados em minúsculas; repo em minúsculas; `+` da busca vira espaço.
        let upper = id.to_ascii_uppercase();
        let req = validate_api_request(
            "PATCH",
            &format!("/projects/{upper}/tasks/{}", item.to_ascii_uppercase()),
            Some(idem),
        )
        .unwrap();
        assert_eq!(req.path, format!("/projects/{id}/tasks/{item}"));
        let req = validate_api_request(
            "GET",
            &format!("/projects/{upper}/github-issues?repo=Acme/Site&query=login+bug&page=3"),
            None,
        )
        .unwrap();
        assert_eq!(req.path, format!("/projects/{id}/github-issues"));
        assert_eq!(
            req.query,
            vec![
                ("repo".to_string(), "acme/site".to_string()),
                ("query".to_string(), "login bug".to_string()),
                ("page".to_string(), "3".to_string()),
            ]
        );
        let origin = parse_origin("https://bots.example", Policy::default()).unwrap();
        assert_eq!(
            build_api_url(&origin, &req).as_str(),
            format!("https://bots.example/api/v1/projects/{id}/github-issues?repo=acme%2Fsite&query=login+bug&page=3")
        );

        // Recusa UUID inválido, query desconhecida ou repetida, repo inválido e falta de repo.
        for (method, path, key) in [
            ("GET", "/projects/bad/board".to_string(), None),
            ("GET", "/projects/bad/github-issues?repo=acme/site".to_string(), None),
            ("POST", "/projects/bad/tasks".to_string(), Some(idem)),
            ("PATCH", format!("/projects/{id}/tasks/bad"), Some(idem)),
            ("DELETE", format!("/projects/{id}/board/columns/bad"), Some(idem)),
            ("GET", format!("/projects/{id}/tasks"), None),
            ("GET", format!("/projects/{id}/tasks/{item}"), None),
            ("POST", format!("/projects/{id}/board"), Some(idem)),
            ("PUT", format!("/projects/{id}/tasks/{item}"), Some(idem)),
            ("POST", format!("/projects/{id}/tasks/{item}"), Some(idem)),
            ("GET", format!("/projects/{id}/board?limit=0"), None),
            ("GET", format!("/projects/{id}/board?limit=101"), None),
            ("GET", format!("/projects/{id}/board?after=a&after=b"), None),
            ("GET", format!("/projects/{id}/board?state=open"), None),
            ("GET", format!("/projects/{id}/board?after=a.b"), None),
            ("GET", format!("/projects/{id}/github-issues"), None),
            ("GET", format!("/projects/{id}/github-issues?page=1"), None),
            ("GET", format!("/projects/{id}/github-issues?repo=acme"), None),
            ("GET", format!("/projects/{id}/github-issues?repo=acme/site/x"), None),
            ("GET", format!("/projects/{id}/github-issues?repo=acme/site.git"), None),
            ("GET", format!("/projects/{id}/github-issues?repo=acme/../x"), None),
            ("GET", format!("/projects/{id}/github-issues?repo=https://github.com/acme/site"), None),
            ("GET", format!("/projects/{id}/github-issues?repo=acme/site&repo=acme/other"), None),
            ("GET", format!("/projects/{id}/github-issues?repo=acme/site&state=closed"), None),
            ("GET", format!("/projects/{id}/github-issues?repo=acme/site&page=0"), None),
            ("GET", format!("/projects/{id}/github-issues?repo=acme/site&page=1234567"), None),
            ("GET", format!("/projects/{id}/github-issues?repo=acme/site&page=x"), None),
            ("GET", format!("/projects/{id}/github-issues?repo=acme/site&query="), None),
            ("GET", format!("/projects/{id}/github-issues?repo=acme/site&query=+++"), None),
            ("GET", format!("/projects/{id}/github-issues?repo=acme/site&query=<img>"), None),
            ("GET", format!("/projects/{id}/github-issues?repo=acme/site&query=a%20b"), None),
            ("GET", format!("/projects/{id}/github-issues?repo=acme/site&query={}", "x".repeat(61)), None),
        ] {
            assert!(validate_api_request(method, &path, key).is_none(), "should reject {method} {path}");
        }
    }

    #[test]
    fn search_route_validates_query() {
        let get = |path: &str| validate_api_request("GET", path, None);

        // Aceita o alfabeto seguro, com `+` como espaço, letras acentuadas, `kinds` e `limit`.
        for path in [
            "/search?q=imposto",
            "/search?q=login+bug&kinds=bots,messages&limit=20",
            "/search?limit=50&q=nota",
            "/search?q=a.b-c_d@e:f,g",
            "/search?kinds=tasks&q=a\u{e7}\u{e3}o",
        ] {
            assert!(get(path).is_some(), "{path}");
        }

        let req = get("/search?q=login+bug&kinds=bots,messages&limit=20").unwrap();
        assert_eq!(req.method, ApiMethod::Get);
        assert_eq!(req.path, "/search");
        assert_eq!(req.idempotency_key, None);
        assert_eq!(
            req.query,
            vec![
                ("q".to_string(), "login bug".to_string()),
                ("kinds".to_string(), "bots,messages".to_string()),
                ("limit".to_string(), "20".to_string()),
            ]
        );
        let origin = parse_origin("https://bots.example", Policy::default()).unwrap();
        assert_eq!(
            build_api_url(&origin, &req).as_str(),
            "https://bots.example/api/v1/search?q=login+bug&kinds=bots%2Cmessages&limit=20"
        );
        let accented = get("/search?q=a\u{e7}\u{e3}o+fiscal").unwrap();
        assert_eq!(
            build_api_url(&origin, &accented).as_str(),
            "https://bots.example/api/v1/search?q=a%C3%A7%C3%A3o+fiscal"
        );

        // 120 caracteres passam (mesmo com mais de 512 bytes no caminho); 121 não.
        let long = "\u{e7}".repeat(120);
        assert!(get(&format!("/search?q={long}&kinds=bots,projects,routines,tasks,messages&limit=50")).is_some());
        let wide = "\u{20000}".repeat(120);
        assert!(get(&format!("/search?q={wide}&kinds=bots,projects,routines,tasks,messages&limit=50")).is_some());
        assert!(get(&format!("/search?q={}", "x".repeat(121))).is_none());

        // Recusa: sem q, q vazio ou só espaços, caracteres fora do alfabeto, encoding, kinds fora da lista,
        // repetidos ou vazios, limit fora de 1..50, parâmetros desconhecidos ou repetidos.
        for path in [
            "/search",
            "/search?kinds=bots",
            "/search?q=",
            "/search?q=+++",
            "/search?q=a%20b",
            "/search?q=a b",
            "/search?q=<script>",
            "/search?q=a\"b",
            "/search?q=a#b",
            "/search?q=a/b",
            "/search?q=a..b",
            "/search?q=a&q=b",
            "/search?q=a&kinds=",
            "/search?q=a&kinds=vault",
            "/search?q=a&kinds=bots,bots",
            "/search?q=a&kinds=bots,",
            "/search?q=a&kinds=Bots",
            "/search?q=a&limit=0",
            "/search?q=a&limit=51",
            "/search?q=a&limit=05",
            "/search?q=a&limit=x",
            "/search?q=a&limit=10&limit=20",
            "/search?q=a&after=abc",
            "/search?q=a&workspaceId=x",
            "/search?q=a?b",
            "/search/x?q=a",
        ] {
            assert!(get(path).is_none(), "{path}");
        }
        // Só leitura: sem POST e sem Idempotency-Key.
        assert!(validate_api_request("POST", "/search?q=a", None).is_none());
        let key = "1c7a2d2f-7d3c-4e2b-8b8f-000000000001";
        assert!(validate_api_request("GET", "/search?q=a", Some(key)).is_none());
    }

    #[test]
    fn validates_closed_list_of_bots_api_routes() {
        let id = "0b6f1c1e-6c2b-4d1a-9a7e-2f1d3c4b5a69";
        let idem = "1c7a2d2f-7d3c-4e2b-8b8f-3a2e4d5c6b7a";

        // Rotas aceitas
        assert!(validate_api_request("GET", "/projects?after=cursor_1", None).is_some());
        assert!(validate_api_request("POST", "/handoffs", Some(idem)).is_some());
        assert!(validate_api_request("POST", "/handoffs", None).is_none());
        assert!(validate_api_request("GET", &format!("/handoffs/{id}"), None).is_some());
        let list = format!("/conversations/{id}/suggestions");
        let opened = format!("/ade-suggestions/{id}/opened");
        assert!(validate_api_request("GET", &format!("{list}?after=abc"), None).is_some());
        assert!(validate_api_request("POST", &list, Some(idem)).is_none());
        assert!(validate_api_request("POST", &opened, Some(idem)).is_some());
        assert!(validate_api_request("POST", &opened, None).is_none());
        assert!(validate_api_request("GET", &opened, None).is_none());
        assert!(validate_api_request("POST", "/ade-suggestions/bad/opened", Some(idem)).is_none());
        assert!(validate_api_request("GET", "/handoffs/bad", None).is_none());
        let permissions = format!("/bots/{id}/permissions");
        assert!(validate_api_request("GET", &permissions, None).is_some());
        assert!(validate_api_request("PATCH", &permissions, Some(idem)).is_some());
        assert!(validate_api_request("PATCH", &permissions, None).is_none());
        assert!(validate_api_request("POST", &permissions, Some(idem)).is_none());
        assert!(validate_api_request("GET", "/bots/bad/permissions", None).is_none());
        assert!(validate_api_request("GET", &format!("{permissions}?x=1"), None).is_none());
        assert!(validate_api_request("GET", "/bots", None).is_some());
        assert!(validate_api_request("GET", "/bots?after=cursor_1&limit=50", None).is_some());
        assert!(validate_api_request("POST", "/bots", Some(idem)).is_some());
        assert!(validate_api_request("GET", &format!("/bots/{id}"), None).is_some());
        assert!(validate_api_request("PATCH", &format!("/bots/{id}"), Some(idem)).is_some());
        assert!(validate_api_request("POST", &format!("/bots/{id}/start"), None).is_some());
        assert!(validate_api_request("POST", &format!("/bots/{id}/stop"), None).is_some());
        assert!(validate_api_request("POST", &format!("/bots/{id}/dm"), None).is_some());
        assert!(validate_api_request("POST", &format!("/bots/{id}/login"), None).is_some());
        assert!(validate_api_request("POST", &format!("/bots/{id}/login/code"), None).is_some());
        assert!(validate_api_request("GET", &format!("/bots/{id}/login"), None).is_none());
        assert!(validate_api_request("POST", "/bots/bad/login/code", None).is_none());
        assert!(validate_api_request(
            "GET",
            &format!("/conversations/{id}/messages?limit=25&parentId={idem}"),
            None
        )
        .is_some());
        assert!(validate_api_request(
            "POST",
            &format!("/conversations/{id}/messages"),
            Some(idem)
        )
        .is_some());
        assert!(validate_api_request("GET", &format!("/runs/{id}"), None).is_some());
        assert!(validate_api_request("POST", &format!("/runs/{id}/interrupt"), None).is_some());
        assert!(validate_api_request("GET", "/approvals", None).is_some());
        assert!(validate_api_request("GET", "/approvals?state=pending&limit=50", None).is_some());
        assert!(validate_api_request(
            "GET",
            &format!("/approvals?state=approved&botId={id}&projectId={idem}&runId={id}&after=cur_1&limit=25"),
            None
        )
        .is_some());
        assert!(validate_api_request("GET", &format!("/approvals/{id}"), None).is_some());
        assert!(validate_api_request("POST", &format!("/approvals/{id}/decision"), Some(idem)).is_some());
        assert!(validate_api_request("POST", &format!("/approvals/{id}/decision"), None).is_some());

        // Recusa métodos, caminhos, traversal, host, query arbitrária e ids inválidos
        for (method, path, key) in [
            ("DELETE", &format!("/bots/{id}") as &str, None),
            ("PUT", "/bots", None),
            ("GET", "/devices", None),
            ("GET", "/secrets?value=x", None),
            ("POST", "/secrets", None),
            ("PATCH", "/secrets/bad", Some(idem)),
            ("DELETE", &format!("/secrets/{id}?limit=1"), Some(idem)),
            ("POST", "/key-requests/bad/resolve", Some(idem)),
            ("POST", &format!("/ade/secrets/{id}/lease"), Some(idem)),
            ("GET", "/bots/not-a-uuid", None),
            ("POST", "/bots/not-a-uuid/start", None),
            ("GET", "/bots/../devices", None),
            ("GET", "https://evil.test/api/v1/bots", None),
            ("GET", "//evil.test/bots", None),
            ("GET", "/bots?foo=bar", None),
            ("GET", "/bots?limit=0", None),
            ("GET", "/bots?limit=101", None),
            ("POST", "/bots?after=x", None),
            ("GET", "/bots/%2e%2e/devices", None),
            ("GET", "/bots", Some(idem)),
            ("POST", "/bots", Some("not-a-uuid")),
            (
                "GET",
                &format!("/conversations/{id}/messages?parentId=bad"),
                None,
            ),
            ("GET", "/approvals?state=unknown", None),
            ("GET", "/approvals?state=pending&state=denied", None),
            ("GET", "/approvals?botId=bad", None),
            ("GET", "/approvals?projectId=bad", None),
            ("GET", "/approvals?runId=bad", None),
            ("GET", "/approvals?foo=bar", None),
            ("GET", "/approvals?limit=0", None),
            ("GET", "/approvals?limit=101", None),
            ("GET", "/approvals", Some(idem)),
            ("POST", "/approvals", Some(idem)),
            ("GET", "/approvals/not-a-uuid", None),
            ("GET", &format!("/approvals/{id}?state=pending"), None),
            ("POST", "/approvals/not-a-uuid/decision", Some(idem)),
            ("POST", &format!("/approvals/{id}/decision?state=pending"), Some(idem)),
            ("POST", &format!("/approvals/{id}/decision"), Some("not-a-uuid")),
            ("PATCH", &format!("/approvals/{id}"), Some(idem)),
            ("DELETE", &format!("/approvals/{id}"), None),
            ("GET", "/approvals/../secrets", None),
        ] {
            assert!(
                validate_api_request(method, path, key).is_none(),
                "should reject {method} {path}"
            );
        }

        let origin = parse_origin("https://vps.example.ts.net", STRICT).unwrap();
        let req = validate_api_request("GET", "/bots?after=abc&limit=20", None).unwrap();
        assert_eq!(
            build_api_url(&origin, &req).as_str(),
            "https://vps.example.ts.net/api/v1/bots?after=abc&limit=20"
        );
    }

    #[test]
    fn connector_and_grant_routes_are_scoped() {
        let id = "0B6F1C1E-6C2B-4D1A-9A7E-2F1D3C4B5A69";
        let lower = id.to_ascii_lowercase();
        let other = "22222222-2222-4222-8222-222222222222";
        let idem = "1c7a2d2f-7d3c-4e2b-8b8f-3a2e4d5c6b7a";

        // Leituras: sem Idempotency-Key, ids normalizados; só a lista de ferramentas aceita resposta maior.
        for (path, normalized) in [
            ("/connector-presets".to_string(), "/connector-presets".to_string()),
            (format!("/projects/{id}/connectors"), format!("/projects/{lower}/connectors")),
            (format!("/connectors/{id}"), format!("/connectors/{lower}")),
            (format!("/connectors/{id}/tools"), format!("/connectors/{lower}/tools")),
            (format!("/bots/{id}/projects/{other}/grants"), format!("/bots/{lower}/projects/{other}/grants")),
        ] {
            let req = validate_api_request("GET", &path, None).unwrap_or_else(|| panic!("{path}"));
            assert_eq!(req.path, normalized);
            let tools = normalized.ends_with("/tools");
            assert_eq!(
                req.max_response_bytes,
                if tools { MAX_CONNECTOR_TOOLS_RESPONSE_BYTES } else { MAX_API_RESPONSE_BYTES }
            );
            assert!(validate_api_request("GET", &path, Some(idem)).is_none());
        }
        assert!(validate_api_request("GET", &format!("/projects/{id}/connectors?limit=100&after=azE6eA"), None).is_some());
        assert!(validate_api_request("GET", &format!("/connectors/{id}/tools?limit=25&after=dDE6eA"), None).is_some());
        assert!(validate_api_request("GET", &format!("/connectors/{id}/tools?q=x"), None).is_none());
        assert!(validate_api_request("GET", "/connector-presets?limit=1", None).is_none());
        assert!(validate_api_request("GET", "/connectors/not-a-uuid", None).is_none());

        // Mutações: sempre com Idempotency-Key UUID, sem query.
        for (method, path) in [
            ("POST", format!("/projects/{id}/connectors")),
            ("PATCH", format!("/connectors/{id}")),
            ("DELETE", format!("/connectors/{id}")),
            ("POST", format!("/connectors/{id}/authorize")),
            ("POST", format!("/connectors/{id}/api-key")),
            ("POST", format!("/connectors/{id}/sync")),
            ("PATCH", format!("/connectors/{id}/tools/{other}")),
            ("PUT", format!("/bots/{id}/projects/{other}/grants")),
        ] {
            let req = validate_api_request(method, &path, Some(idem)).unwrap_or_else(|| panic!("{method} {path}"));
            assert_eq!(req.path, path.replace(id, &lower));
            assert_eq!(req.idempotency_key.as_deref(), Some(idem));
            assert!(validate_api_request(method, &path, None).is_none(), "{method} {path}");
            assert!(validate_api_request(method, &format!("{path}?limit=2"), Some(idem)).is_none());
        }
        assert!(validate_api_request("POST", &format!("/connectors/{id}/delete"), Some(idem)).is_none());
        assert!(validate_api_request("PUT", &format!("/connectors/{id}"), Some(idem)).is_none());
    }

    #[test]
    fn whatsapp_routes_are_scoped() {
        let id = "0B6F1C1E-6C2B-4D1A-9A7E-2F1D3C4B5A69";
        let lower = id.to_ascii_lowercase();
        let other = "22222222-2222-4222-8222-222222222222";
        let idem = "1c7a2d2f-7d3c-4e2b-8b8f-3a2e4d5c6b7a";

        // Leituras: sem Idempotency-Key e ids normalizados.
        for (path, normalized) in [
            ("/whatsapp/account".to_string(), "/whatsapp/account".to_string()),
            ("/whatsapp/chats".to_string(), "/whatsapp/chats".to_string()),
            ("/whatsapp/links".to_string(), "/whatsapp/links".to_string()),
            (format!("/whatsapp/chats/{id}/messages"), format!("/whatsapp/chats/{lower}/messages")),
            (format!("/whatsapp/chats/{id}/scopes"), format!("/whatsapp/chats/{lower}/scopes")),
            (format!("/bots/{id}/whatsapp-defaults"), format!("/bots/{lower}/whatsapp-defaults")),
        ] {
            let req = validate_api_request("GET", &path, None).unwrap_or_else(|| panic!("{path}"));
            assert_eq!(req.path, normalized);
            assert!(validate_api_request("GET", &path, Some(idem)).is_none());
        }
        let chats = validate_api_request("GET", "/whatsapp/chats?query=Ana+Paula&after=YWJj&limit=50", None).unwrap();
        assert_eq!(
            chats.query,
            vec![
                ("query".to_string(), "Ana Paula".to_string()),
                ("after".to_string(), "YWJj".to_string()),
                ("limit".to_string(), "50".to_string()),
            ]
        );
        assert!(validate_api_request("GET", "/whatsapp/chats?limit=51", None).is_none());
        assert!(validate_api_request("GET", "/whatsapp/chats?query=a&query=b", None).is_none());
        assert!(validate_api_request("GET", "/whatsapp/chats?query=<b>", None).is_none());
        assert!(validate_api_request("GET", "/whatsapp/chats?q=x", None).is_none());
        assert!(validate_api_request("GET", &format!("/whatsapp/chats/{id}/messages?after=YWJj&limit=50"), None).is_some());
        assert!(validate_api_request("GET", &format!("/whatsapp/chats/{id}/scopes?limit=1"), None).is_none());
        assert!(validate_api_request("GET", "/whatsapp/account?qr=1", None).is_none());
        assert!(validate_api_request("GET", "/whatsapp/chats/not-a-uuid/messages", None).is_none());

        // Mutações: sempre com Idempotency-Key UUID, sem query.
        for (method, path) in [
            ("POST", "/whatsapp/account".to_string()),
            ("DELETE", "/whatsapp/account".to_string()),
            ("POST", "/whatsapp/account/pairing-code".to_string()),
            ("POST", "/whatsapp/account/rotate-webhook".to_string()),
            ("PUT", format!("/whatsapp/chats/{id}/scopes/{other}")),
            ("PUT", format!("/bots/{id}/whatsapp-defaults/{other}")),
            ("PUT", format!("/whatsapp/links/{id}/{other}")),
            ("DELETE", format!("/whatsapp/links/{id}/{other}")),
        ] {
            let req = validate_api_request(method, &path, Some(idem)).unwrap_or_else(|| panic!("{method} {path}"));
            assert_eq!(req.path, path.replace(id, &lower));
            assert_eq!(req.idempotency_key.as_deref(), Some(idem));
            assert!(validate_api_request(method, &path, None).is_none(), "{method} {path}");
            assert!(validate_api_request(method, &format!("{path}?limit=2"), Some(idem)).is_none());
        }
        assert!(validate_api_request("POST", "/whatsapp/account/qr", Some(idem)).is_none());
        assert!(validate_api_request("PUT", "/whatsapp/account", Some(idem)).is_none());
        assert!(validate_api_request("POST", &format!("/whatsapp/chats/{id}/messages"), Some(idem)).is_none());
        assert!(validate_api_request("DELETE", &format!("/whatsapp/chats/{id}/scopes/{other}"), Some(idem)).is_none());
    }

    #[test]
    fn skill_routes_are_scoped() {
        let id = "0B6F1C1E-6C2B-4D1A-9A7E-2F1D3C4B5A69";
        let lower = id.to_ascii_lowercase();
        let other = "22222222-2222-4222-8222-222222222222";
        let idem = "1c7a2d2f-7d3c-4e2b-8b8f-3a2e4d5c6b7a";

        // Leituras: sem Idempotency-Key, ids normalizados e a resposta grande só no detalhe da versão.
        for (path, normalized) in [
            ("/skills".to_string(), "/skills".to_string()),
            (format!("/skills/{id}"), format!("/skills/{lower}")),
            (format!("/skills/{id}/versions"), format!("/skills/{lower}/versions")),
            (format!("/skill-versions/{id}"), format!("/skill-versions/{lower}")),
            (format!("/bots/{id}/skills"), format!("/bots/{lower}/skills")),
        ] {
            let req = validate_api_request("GET", &path, None).unwrap_or_else(|| panic!("{path}"));
            assert_eq!(req.path, normalized);
            assert_eq!(req.body, BodyKind::Json(MAX_API_REQUEST_BYTES));
            let big = normalized.starts_with("/skill-versions/");
            assert_eq!(
                req.max_response_bytes,
                if big { MAX_SKILL_DETAIL_RESPONSE_BYTES } else { MAX_API_RESPONSE_BYTES }
            );
            assert!(validate_api_request("GET", &path, Some(idem)).is_none());
        }

        // Mutações: sempre com Idempotency-Key UUID, sem query.
        for (method, path, body) in [
            ("POST", "/skills".to_string(), BodyKind::Json(MAX_SKILL_CREATE_BYTES)),
            ("PATCH", format!("/skills/{id}"), BodyKind::Json(MAX_API_REQUEST_BYTES)),
            ("POST", format!("/skills/{id}/versions"), BodyKind::Json(MAX_SKILL_VERSION_BYTES)),
            ("POST", format!("/skills/{id}/current"), BodyKind::Json(MAX_API_REQUEST_BYTES)),
            ("POST", "/skills/import/zip".to_string(), BodyKind::Zip),
            ("POST", "/skills/import/github".to_string(), BodyKind::Json(MAX_API_REQUEST_BYTES)),
            ("POST", format!("/skill-versions/{id}/publish"), BodyKind::Json(MAX_API_REQUEST_BYTES)),
            ("POST", format!("/skill-versions/{id}/discard"), BodyKind::Json(MAX_API_REQUEST_BYTES)),
            ("PUT", format!("/bots/{id}/skills/{other}"), BodyKind::Json(MAX_API_REQUEST_BYTES)),
            ("DELETE", format!("/bots/{id}/skills/{other}"), BodyKind::Json(MAX_API_REQUEST_BYTES)),
        ] {
            let req = validate_api_request(method, &path, Some(idem)).unwrap_or_else(|| panic!("{method} {path}"));
            assert_eq!(req.path, path.replace(id, &lower));
            assert_eq!(req.body, body, "{method} {path}");
            assert_eq!(req.idempotency_key.as_deref(), Some(idem));
            assert!(validate_api_request(method, &path, None).is_none(), "{method} {path}");
            assert!(validate_api_request(method, &path, Some("bad")).is_none(), "{method} {path}");
            assert!(validate_api_request(method, &format!("{path}?limit=2"), Some(idem)).is_none());
        }
        assert_eq!(
            validate_api_request("PUT", &format!("/bots/{id}/skills/{other}"), Some(idem))
                .unwrap()
                .method,
            ApiMethod::Put
        );

        // Busca no alfabeto seguro (o `+` vira espaço), cursores opacos e limites.
        let list = validate_api_request(
            "GET",
            &format!("/skills?query=revis\u{e3}o+de+PR&includeArchived=true&after={}&limit=50", "a".repeat(256)),
            None,
        )
        .unwrap();
        assert_eq!(
            list.query,
            vec![
                ("query".to_string(), "revis\u{e3}o de PR".to_string()),
                ("includeArchived".to_string(), "true".to_string()),
                ("after".to_string(), "a".repeat(256)),
                ("limit".to_string(), "50".to_string()),
            ]
        );
        let long = "\u{e7}".repeat(120);
        assert!(validate_api_request("GET", &format!("/skills?query={long}&limit=50"), None).is_some());
        assert!(validate_api_request("GET", &format!("/bots/{id}/skills?after=b1_x&limit=100"), None).is_some());
        assert!(validate_api_request("GET", &format!("/skills/{id}/versions?after=djE6eA"), None).is_some());

        for (method, path, key) in [
            ("GET", format!("/skills?query={}", "x".repeat(121)), None),
            ("GET", "/skills?query=".to_string(), None),
            ("GET", "/skills?query=a%20b".to_string(), None),
            ("GET", "/skills?query=<script>".to_string(), None),
            ("GET", "/skills?query=a&query=b".to_string(), None),
            ("GET", "/skills?includeArchived=yes".to_string(), None),
            ("GET", format!("/skills?after={}", "a".repeat(257)), None),
            ("GET", "/skills?after=a!".to_string(), None),
            ("GET", "/skills?limit=0".to_string(), None),
            ("GET", "/skills?workspaceId=x".to_string(), None),
            ("GET", format!("/skills/{id}?x=1"), None),
            ("GET", format!("/skills/{id}/versions?query=a"), None),
            ("GET", format!("/skills/{id}/versions?limit=1&limit=2"), None),
            ("GET", format!("/bots/{id}/skills?includeArchived=true"), None),
            ("GET", format!("/skill-versions/{id}?x=1"), None),
            ("GET", "/skills/bad".to_string(), None),
            ("GET", "/skill-versions/bad".to_string(), None),
            ("GET", "/bots/bad/skills".to_string(), None),
            ("GET", "/skills/import/zip".to_string(), None),
            ("POST", "/skills/import/tar".to_string(), Some(idem)),
            ("POST", "/skills/import".to_string(), Some(idem)),
            ("POST", format!("/skills/{id}/archive"), Some(idem)),
            ("DELETE", format!("/skills/{id}"), Some(idem)),
            ("PUT", format!("/skills/{id}"), Some(idem)),
            ("POST", format!("/skill-versions/{id}/delete"), Some(idem)),
            ("PATCH", format!("/bots/{id}/skills/{other}"), Some(idem)),
            ("POST", format!("/bots/{id}/skills/{other}"), Some(idem)),
            ("PUT", format!("/bots/{id}/skills/bad"), Some(idem)),
            ("PUT", format!("/bots/{id}/skills"), Some(idem)),
            ("PUT", format!("/bots/{id}"), Some(idem)),
            ("GET", format!("/bots/{id}/skills/{other}"), None),
            ("GET", "/skills/../bots".to_string(), None),
        ] {
            assert!(validate_api_request(method, &path, key).is_none(), "{method} {path}");
        }
    }

    #[test]
    fn decodes_strict_base64_with_a_limit() {
        assert_eq!(decode_base64("", 10), Some(Vec::new()));
        assert_eq!(decode_base64("UEsDBA==", 10), Some(vec![0x50, 0x4b, 0x03, 0x04]));
        assert_eq!(decode_base64("UEsD", 10), Some(vec![0x50, 0x4b, 0x03]));
        assert_eq!(decode_base64("UEsDBAU=", 10), Some(vec![0x50, 0x4b, 0x03, 0x04, 0x05]));
        assert_eq!(decode_base64("+/+/", 10), Some(vec![0xfb, 0xff, 0xbf]));
        for bad in ["UEsDBA=", "UEsD BA==", "UEsDBA-_", "UE=DBA==", "UEsDBA=a", "UEsDB===", "UEsDBB==", "UEsDBAV="] {
            assert_eq!(decode_base64(bad, 10), None, "{bad}");
        }
        assert_eq!(decode_base64("UEsDBA==", 3), None);
        assert_eq!(decode_base64("UEsDBA==", 4).map(|v| v.len()), Some(4));
        assert_eq!(decode_base64(&"A".repeat(4 * 1000), 10), None);
    }

    #[test]
    fn keeps_only_the_skill_reject_reason() {
        let body = br#"{"error":{"code":"invalid_input","requestId":"r","reason":"skill.invalid_name"}}"#;
        let error = error_from_response(400, body);
        assert_eq!(error.code, ErrorCode::InvalidInput);
        assert_eq!(error.reason.as_deref(), Some("skill.invalid_name"));
        assert_eq!(
            serde_json::to_string(&error).unwrap(),
            r#"{"code":"invalid_input","reason":"skill.invalid_name"}"#
        );
        let body = br#"{"error":{"code":"unavailable","requestId":"r","reason":"skill.github_unavailable"}}"#;
        assert_eq!(error_from_response(503, body).reason.as_deref(), Some("skill.github_unavailable"));
        // Qualquer outra coisa no lugar do motivo (texto, valor recusado, outro prefixo) é descartada.
        for reason in [
            r#""Nome inválido: Minha Skill""#,
            r#""skill.""#,
            r#""skill.Invalid""#,
            r#""skill.invalid name""#,
            r#""bot.invalid_name""#,
            r#""skill.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa""#,
            "42",
        ] {
            let body = format!(r#"{{"error":{{"code":"invalid_input","reason":{reason}}}}}"#);
            assert_eq!(error_from_response(400, body.as_bytes()).reason, None, "{reason}");
        }
    }
}
