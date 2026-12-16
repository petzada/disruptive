use std::collections::HashSet;
use std::io::{Read, Write};
use std::net::{Ipv4Addr, TcpListener};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU16, Ordering};
use std::sync::{Arc, Mutex};

use super::bridge::VaultBridge;
use super::crypto::{open, seal, KeyStore, KEY_ACCOUNT};
use super::store::{load_disk, save_disk};
use super::{CacheError, Clock, SecretValue, VaultCache, OFFLINE_TTL_MS};
use crate::bots::rules::BotsError;
use crate::bots::store::{Pairing, PairingStore};

struct MemoryPairingStore(Mutex<Option<Pairing>>);

impl MemoryPairingStore {
    fn paired(origin: String, device_id: &str, token: &str) -> Arc<Self> {
        Arc::new(Self(Mutex::new(Some(Pairing {
            origin,
            device_id: device_id.to_string(),
            token: token.to_string(),
        }))))
    }

    fn set(&self, pairing: Option<Pairing>) {
        *self.0.lock().unwrap() = pairing;
    }
}

impl PairingStore for MemoryPairingStore {
    fn load(&self) -> Result<Option<Pairing>, BotsError> {
        Ok(self.0.lock().unwrap().clone())
    }
    fn save(&self, pairing: &Pairing) -> Result<(), BotsError> {
        *self.0.lock().unwrap() = Some(pairing.clone());
        Ok(())
    }
    fn clear(&self) -> Result<(), BotsError> {
        *self.0.lock().unwrap() = None;
        Ok(())
    }
}

#[derive(Default)]
struct MemoryKeyStore(Mutex<Option<[u8; 32]>>);

impl MemoryKeyStore {
    fn has_key(&self) -> bool {
        self.0.lock().unwrap().is_some()
    }
}

impl KeyStore for MemoryKeyStore {
    fn load(&self) -> Result<Option<[u8; 32]>, CacheError> {
        Ok(*self.0.lock().unwrap())
    }
    fn save(&self, key: &[u8; 32]) -> Result<(), CacheError> {
        *self.0.lock().unwrap() = Some(*key);
        Ok(())
    }
    fn delete(&self) -> Result<(), CacheError> {
        *self.0.lock().unwrap() = None;
        Ok(())
    }
}

struct FakeClock(AtomicI64);

impl FakeClock {
    fn new(ms: i64) -> Arc<Self> {
        Arc::new(Self(AtomicI64::new(ms)))
    }
    fn advance(&self, delta_ms: i64) {
        self.0.fetch_add(delta_ms, Ordering::SeqCst);
    }
}

impl Clock for FakeClock {
    fn now_ms(&self) -> i64 {
        self.0.load(Ordering::SeqCst)
    }
}

struct MockVps {
    origin: String,
    lease_status: Arc<AtomicU16>,

    offline: Arc<AtomicBool>,
    github_secret_id: Arc<Mutex<Option<String>>>,
    seen_uses: Arc<Mutex<HashSet<String>>>,
    stop: Arc<AtomicBool>,
}

impl MockVps {
    fn start(secret_value: &str) -> Self {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        listener.set_nonblocking(true).unwrap();

        let lease_status = Arc::new(AtomicU16::new(200));
        let lease_value = Arc::new(Mutex::new(secret_value.to_string()));
        let offline = Arc::new(AtomicBool::new(false));
        let github_secret_id = Arc::new(Mutex::new(None::<String>));
        let seen_uses = Arc::new(Mutex::new(HashSet::<String>::new()));
        let stop = Arc::new(AtomicBool::new(false));

        let ls = lease_status.clone();
        let lv = lease_value.clone();
        let off = offline.clone();
        let gid = github_secret_id.clone();
        let uses = seen_uses.clone();
        let st = stop.clone();

        std::thread::spawn(move || {
            while !st.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        if off.load(Ordering::SeqCst) {
                            drop(stream);
                            continue;
                        }
                        let _ = stream.set_nonblocking(false);
                        let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(2)));
                        let mut buf = vec![0u8; 64 * 1024];
                        let n = stream.read(&mut buf).unwrap_or(0);
                        let req = String::from_utf8_lossy(&buf[..n]).to_string();
                        let first_line = req.lines().next().unwrap_or("");
                        let mut parts = first_line.split_whitespace();
                        let method = parts.next().unwrap_or("");
                        let path = parts.next().unwrap_or("");

                        if method == "POST"
                            && path.contains("/api/v1/ade/secrets/")
                            && path.ends_with("/lease")
                        {
                            let code = ls.load(Ordering::SeqCst);
                            if code == 200 {
                                let val = lv.lock().unwrap().clone();
                                let body = serde_json::json!({
                                    "value": val,
                                    "version": 1,
                                    "expiresAt": "2026-12-22T12:00:00.000Z"
                                })
                                .to_string();
                                write_http(&mut stream, 200, &body);
                            } else {
                                write_http(
                                    &mut stream,
                                    code,
                                    r#"{"error":{"code":"denied","requestId":"r1"}}"#,
                                );
                            }
                        } else if method == "POST" && path == "/api/v1/ade/uses" {
                            let body_str = req.split("\r\n\r\n").nth(1).unwrap_or("{}");
                            let parsed: serde_json::Value =
                                serde_json::from_str(body_str).unwrap_or_default();
                            let mut accepted = 0usize;
                            let mut deduplicated = 0usize;
                            let mut set = uses.lock().unwrap();
                            if let Some(items) = parsed.get("items").and_then(|v| v.as_array()) {
                                for item in items {
                                    if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
                                        if set.insert(id.to_string()) {
                                            accepted += 1;
                                        } else {
                                            deduplicated += 1;
                                        }
                                    }
                                }
                            }
                            let body = serde_json::json!({
                                "accepted": accepted,
                                "deduplicated": deduplicated
                            })
                            .to_string();
                            write_http(&mut stream, 200, &body);
                        } else if method == "GET" && path == "/api/v1/devices?limit=1" {
                            write_http(&mut stream, ls.load(Ordering::SeqCst), "{}");
                        } else if method == "POST" && path == "/api/v1/connections/github/check" {
                            write_http(&mut stream, 200, r#"{"state":"missing_scope"}"#);
                        } else if method == "GET" && path.starts_with("/api/v1/secrets") {
                            let items = match gid.lock().unwrap().clone() {
                                Some(id) => vec![serde_json::json!({
                                    "id": id,
                                    "name": "GitHub Master",
                                    "type": "github_token",
                                    "version": 1,
                                    "updatedAt": "2026-12-15T00:00:00.000Z",
                                    "access": { "botIds": [], "projectIds": [], "allBots": false, "ade": true }
                                })],
                                None => vec![],
                            };
                            let body = serde_json::json!({ "items": items, "nextCursor": null })
                                .to_string();
                            write_http(&mut stream, 200, &body);
                        } else {
                            write_http(&mut stream, 404, "{}");
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
        });

        Self {
            origin: format!("http://127.0.0.1:{port}"),
            lease_status,

            offline,
            github_secret_id,
            seen_uses,
            stop,
        }
    }
}

impl Drop for MockVps {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

fn write_http(stream: &mut std::net::TcpStream, status: u16, body: &str) {
    let reason = match status {
        200 => "OK",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        503 => "Service Unavailable",
        _ => "Error",
    };
    let resp = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

fn temp_cache_path(name: &str) -> PathBuf {
    let unique = super::crypto::new_uuid_v4().unwrap();
    std::env::temp_dir().join(format!(
        "disruptive-vault-cache-test-{name}-{unique}.enc.json"
    ))
}

const DEVICE_A: &str = "11111111-1111-4111-8111-111111111111";
const DEVICE_B: &str = "22222222-2222-4222-8222-222222222222";
const SECRET_1: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SECRET_2: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

#[test]
fn exact_7_day_expiration_and_offline_use_sync() {
    let vps = MockVps::start("ghp_SENTINELA_7DIAS");
    let pairing =
        MemoryPairingStore::paired(vps.origin.clone(), DEVICE_A, "token-dispositivo-valido");
    let keys = Arc::new(MemoryKeyStore::default());
    let clock = FakeClock::new(1_700_000_000_000);
    let path = temp_cache_path("expiry");
    let cache = VaultCache::with_deps(pairing, keys, clock.clone(), path.clone(), true);

    tauri::async_runtime::block_on(async {
        let online = cache.lease(SECRET_1, "github_master").await.unwrap();
        assert!(!online.from_cache);
        assert_eq!(online.value.as_str(), "ghp_SENTINELA_7DIAS");

        // Simula VPS offline
        vps.offline.store(true, Ordering::SeqCst);

        // 1 ms antes dos 7 dias exatos -> ainda válido e registra uso offline
        clock.advance(OFFLINE_TTL_MS - 1);
        let offline = cache.lease(SECRET_1, "github_master").await.unwrap();
        assert!(offline.from_cache);
        assert_eq!(offline.value.as_str(), "ghp_SENTINELA_7DIAS");
        assert_eq!(cache.status().pending_uses, 1);

        // Exatamente 7 dias (mais 1 ms) -> expirado e removido do cache
        clock.advance(1);
        let err = cache.lease(SECRET_1, "github_master").await.unwrap_err();
        assert_eq!(err, CacheError::Expired);
        assert_eq!(cache.status().cached_count, 0);

        // VPS volta online -> sincroniza usos offline acumulados
        vps.offline.store(false, Ordering::SeqCst);
        let synced = cache.sync_uses().await.unwrap();
        assert_eq!(synced.accepted, 1);
        assert_eq!(synced.deduplicated, 0);
        assert_eq!(synced.remaining, 0);
        assert_eq!(vps.seen_uses.lock().unwrap().len(), 1);
    });
    let _ = std::fs::remove_file(&path);
}

#[test]
fn tampered_file_fails_closed() {
    let vps = MockVps::start("ghp_SENTINELA_ADULTERADO");
    let pairing =
        MemoryPairingStore::paired(vps.origin.clone(), DEVICE_A, "token-dispositivo-valido");
    let keys = Arc::new(MemoryKeyStore::default());
    let clock = FakeClock::new(1_700_000_000_000);
    let path = temp_cache_path("tamper");

    tauri::async_runtime::block_on(async {
        let writer = VaultCache::with_deps(
            pairing.clone(),
            keys.clone(),
            clock.clone(),
            path.clone(),
            true,
        );
        writer.lease(SECRET_1, "github_master").await.unwrap();

        // Adultera um byte do ciphertext no arquivo em disco
        let mut disk = load_disk(&path).unwrap().unwrap();
        let entry = disk.entries.get_mut(SECRET_1).unwrap();
        let flipped = if entry.ciphertext.starts_with('0') {
            format!("f{}", &entry.ciphertext[1..])
        } else {
            format!("0{}", &entry.ciphertext[1..])
        };
        entry.ciphertext = flipped;
        save_disk(&path, &disk).unwrap();

        // Novo processo (sem memória) offline tenta ler o arquivo adulterado
        vps.offline.store(true, Ordering::SeqCst);
        let reader = VaultCache::with_deps(
            pairing.clone(),
            keys.clone(),
            clock.clone(),
            path.clone(),
            true,
        );
        let err = reader.lease(SECRET_1, "github_master").await.unwrap_err();
        assert_eq!(err, CacheError::Corrupted);

        // JSON corrompido também falha fechado
        std::fs::write(&path, b"{corrompido").unwrap();
        let reader2 = VaultCache::with_deps(pairing, keys, clock, path.clone(), true);
        assert_eq!(
            reader2.lease(SECRET_1, "github_master").await.unwrap_err(),
            CacheError::Corrupted
        );
    });
    let _ = std::fs::remove_file(&path);
}

#[test]
fn swapped_aad_rejected() {
    let key = super::crypto::new_key().unwrap();
    let sealed = seal(&key, DEVICE_A, SECRET_1, b"valor-secreto").unwrap();
    assert_eq!(
        open(&key, DEVICE_A, SECRET_1, &sealed).unwrap(),
        b"valor-secreto"
    );
    // Trocar secret_id ou device_id no AAD falha na autenticação AEAD
    assert_eq!(
        open(&key, DEVICE_A, SECRET_2, &sealed).unwrap_err(),
        CacheError::Corrupted
    );
    assert_eq!(
        open(&key, DEVICE_B, SECRET_1, &sealed).unwrap_err(),
        CacheError::Corrupted
    );
}

#[test]
fn large_secret_roundtrips_through_encrypted_file() {
    // 256 KiB (muito acima do limite de 2560 bytes do Credential Manager)
    let large = "S".repeat(256 * 1024);
    let vps = MockVps::start(&large);
    let pairing =
        MemoryPairingStore::paired(vps.origin.clone(), DEVICE_A, "token-dispositivo-valido");
    let keys = Arc::new(MemoryKeyStore::default());
    let clock = FakeClock::new(1_700_000_000_000);
    let path = temp_cache_path("large");

    tauri::async_runtime::block_on(async {
        let writer = VaultCache::with_deps(
            pairing.clone(),
            keys.clone(),
            clock.clone(),
            path.clone(),
            true,
        );
        let leased = writer.lease(SECRET_1, "environment").await.unwrap();
        assert_eq!(leased.value.as_str().len(), 256 * 1024);

        // O arquivo em disco não contém o segredo em claro
        let raw_file = std::fs::read_to_string(&path).unwrap();
        assert!(!raw_file.contains("SSSSSSSS"));

        // Outro leitor offline consegue decifrar o segredo grande intacto
        vps.offline.store(true, Ordering::SeqCst);
        let reader = VaultCache::with_deps(pairing, keys, clock, path.clone(), true);
        let offline = reader.lease(SECRET_1, "environment").await.unwrap();
        assert!(offline.from_cache);
        assert_eq!(offline.value.as_str(), large);
    });
    let _ = std::fs::remove_file(&path);
}

#[test]
fn negative_lease_401_403_404_and_unpair_clear_cache() {
    let vps = MockVps::start("ghp_SENTINELA_LIMPAR");
    let pairing =
        MemoryPairingStore::paired(vps.origin.clone(), DEVICE_A, "token-dispositivo-valido");
    let keys = Arc::new(MemoryKeyStore::default());
    let clock = FakeClock::new(1_700_000_000_000);
    let path = temp_cache_path("clear");
    let cache = VaultCache::with_deps(
        pairing.clone(),
        keys.clone(),
        clock.clone(),
        path.clone(),
        true,
    );

    tauri::async_runtime::block_on(async {
        // 403 remove o segredo negado do cache
        cache.lease(SECRET_1, "github_master").await.unwrap();
        assert_eq!(cache.status().cached_count, 1);
        vps.lease_status.store(403, Ordering::SeqCst);
        assert_eq!(
            cache.lease(SECRET_1, "github_master").await.unwrap_err(),
            CacheError::Denied
        );
        assert_eq!(cache.status().cached_count, 0);

        // 404 também remove o segredo negado
        vps.lease_status.store(200, Ordering::SeqCst);
        cache.lease(SECRET_1, "github_master").await.unwrap();
        vps.lease_status.store(404, Ordering::SeqCst);
        assert_eq!(
            cache.lease(SECRET_1, "github_master").await.unwrap_err(),
            CacheError::Denied
        );
        assert_eq!(cache.status().cached_count, 0);

        // 401 limpa TODO o cache (memória, disco e chave no keyring)
        vps.lease_status.store(200, Ordering::SeqCst);
        cache.lease(SECRET_1, "github_master").await.unwrap();
        cache.lease(SECRET_2, "environment").await.unwrap();
        assert_eq!(cache.status().cached_count, 2);
        assert!(keys.has_key());
        vps.lease_status.store(401, Ordering::SeqCst);
        assert_eq!(
            cache.lease(SECRET_1, "github_master").await.unwrap_err(),
            CacheError::Revoked
        );
        assert_eq!(cache.status().cached_count, 0);
        assert!(!path.exists());
        assert!(!keys.has_key());

        // Desparear (sem pareamento no store) limpa o cache
        vps.lease_status.store(200, Ordering::SeqCst);
        cache.lease(SECRET_1, "github_master").await.unwrap();
        assert!(path.exists());
        pairing.set(None);
        assert_eq!(
            cache.lease(SECRET_1, "github_master").await.unwrap_err(),
            CacheError::NotPaired
        );
        assert!(!path.exists());
        assert!(!keys.has_key());
    });
    let _ = std::fs::remove_file(&path);
}

#[test]
fn no_command_or_debug_returns_secret_value_and_key_account_is_reserved() {
    let sentinel = "ghp_SENTINELA_NUNCA_EXPOE_999999";
    let vps = MockVps::start(sentinel);
    let pairing =
        MemoryPairingStore::paired(vps.origin.clone(), DEVICE_A, "token-dispositivo-valido");
    let keys = Arc::new(MemoryKeyStore::default());
    let clock = FakeClock::new(1_700_000_000_000);
    let path = temp_cache_path("no-leak");
    let cache = VaultCache::with_deps(pairing, keys, clock, path.clone(), true);

    tauri::async_runtime::block_on(async {
        let leased = cache.lease(SECRET_1, "github_master").await.unwrap();
        assert!(!format!("{leased:?}").contains(sentinel));
        assert!(!format!("{:?}", SecretValue::new(sentinel.to_string())).contains(sentinel));

        let status_json = serde_json::to_string(&cache.status()).unwrap();
        assert!(!status_json.contains(sentinel));
        let sync_json = serde_json::to_string(&cache.sync_uses().await.unwrap()).unwrap();
        assert!(!sync_json.contains(sentinel));
    });

    // Conta da chave do cache é reservada contra acesso do webview
    assert!(super::crypto::reserved_account(KEY_ACCOUNT));
    assert!(super::crypto::reserved_account("ADE-VAULT-CACHE-KEY"));
    let _ = std::fs::remove_file(&path);
}

#[test]
fn fresh_connection_status() {
    let vps = MockVps::start("sentinela");
    let pairing = MemoryPairingStore::paired(vps.origin.clone(), DEVICE_A, "token-teste");
    let cache = VaultCache::with_deps(
        pairing.clone(),
        Arc::new(MemoryKeyStore::default()),
        FakeClock::new(1_700_000_000_000),
        temp_cache_path("status"),
        true,
    );
    tauri::async_runtime::block_on(async {
        assert_eq!(cache.connection_status(true).await, "missing_scope");
        for (code, state) in [
            (200, "ok"),
            (403, "missing_scope"),
            (503, "unavailable"),
            (401, "invalid"),
        ] {
            vps.lease_status.store(code, Ordering::SeqCst);
            assert_eq!(cache.connection_status(false).await, state);
        }
        pairing.set(None);
        assert_eq!(cache.connection_status(false).await, "absent");
    });
}

#[test]
fn local_bridge_serves_github_token_only_to_authenticated_sidecar() {
    let sentinel = "ghp_SENTINELA_BRIDGE_TOKEN_12345";
    let vps = MockVps::start(sentinel);
    *vps.github_secret_id.lock().unwrap() = Some(SECRET_1.to_string());
    let pairing =
        MemoryPairingStore::paired(vps.origin.clone(), DEVICE_A, "token-dispositivo-valido");
    let keys = Arc::new(MemoryKeyStore::default());
    let clock = FakeClock::new(1_700_000_000_000);
    let path = temp_cache_path("bridge");
    let cache = VaultCache::with_deps(pairing, keys, clock, path.clone(), true);

    let bridge = VaultBridge::start(cache).unwrap();
    let info = bridge.info();
    assert!(!format!("{info:?}").contains(&info.token));

    tauri::async_runtime::block_on(async {
        let client = reqwest::Client::new();
        // Sem token -> 401
        let unauth = client
            .post(format!("{}/github-token", info.url))
            .send()
            .await
            .unwrap();
        assert_eq!(unauth.status().as_u16(), 401);

        // Com Origin (webview/navegador) -> 403
        let with_origin = client
            .post(format!("{}/github-token", info.url))
            .header("Authorization", format!("Bearer {}", info.token))
            .header("Origin", "http://localhost:1420")
            .send()
            .await
            .unwrap();
        assert_eq!(with_origin.status().as_u16(), 403);

        // Autenticado pelo sidecar -> 200 com o token
        let ok = client
            .post(format!("{}/github-token", info.url))
            .header("Authorization", format!("Bearer {}", info.token))
            .send()
            .await
            .unwrap();
        assert_eq!(ok.status().as_u16(), 200);
        let body: serde_json::Value = ok.json().await.unwrap();
        assert_eq!(body.get("token").and_then(|v| v.as_str()), Some(sentinel));
    });

    bridge.shutdown();
    let _ = std::fs::remove_file(&path);
}

#[test]
fn github_revocation_after_restart_and_shorter_server_expiry() {
    let vps = MockVps::start("sentinel");
    *vps.github_secret_id.lock().unwrap() = Some(SECRET_1.to_owned());
    let pairing = MemoryPairingStore::paired(vps.origin.clone(), DEVICE_A, "device");
    let keys = Arc::new(MemoryKeyStore::default());
    let expiry = time::OffsetDateTime::parse(
        "2026-12-22T12:00:00.000Z",
        &time::format_description::well_known::Rfc3339,
    )
    .unwrap()
    .unix_timestamp()
        * 1000;
    let clock = FakeClock::new(expiry - 1);
    let path = temp_cache_path("revoked-after-restart");
    let reopen = || {
        VaultCache::with_deps(
            pairing.clone(),
            keys.clone(),
            clock.clone(),
            path.clone(),
            true,
        )
    };
    tauri::async_runtime::block_on(async {
        assert!(reopen().resolve_github_token().await.unwrap().is_some());
        vps.offline.store(true, Ordering::SeqCst);
        clock.advance(1);
        assert_eq!(
            reopen().resolve_github_token().await.unwrap_err(),
            CacheError::Expired
        );
        clock.advance(-1000);
        vps.offline.store(false, Ordering::SeqCst);
        assert!(reopen().resolve_github_token().await.unwrap().is_some());
        *vps.github_secret_id.lock().unwrap() = None;
        assert!(reopen().resolve_github_token().await.unwrap().is_none());
        assert_eq!(reopen().status().cached_count, 0);
        vps.offline.store(true, Ordering::SeqCst);
        assert!(reopen().resolve_github_token().await.unwrap().is_none());
        reopen().clear().await.unwrap();
    });
}

#[test]
fn missing_key_does_not_regenerate_or_release_a_secret() {
    let vps = MockVps::start("sentinel");
    let pairing = MemoryPairingStore::paired(vps.origin.clone(), DEVICE_A, "device");
    let keys = Arc::new(MemoryKeyStore::default());
    let path = temp_cache_path("key-loss");
    let cache = VaultCache::with_deps(
        pairing,
        keys.clone(),
        FakeClock::new(1_700_000_000_000),
        path,
        true,
    );
    tauri::async_runtime::block_on(async {
        cache.lease(SECRET_1, "github_master").await.unwrap();
        keys.delete().unwrap();
        for offline in [true, false] {
            vps.offline.store(offline, Ordering::SeqCst);
            assert_eq!(
                cache.lease(SECRET_1, "github_master").await.unwrap_err(),
                CacheError::Corrupted
            );
            assert!(!keys.has_key());
        }
        cache.clear().await.unwrap();
    });
}
