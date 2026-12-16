//! Primitivas criptográficas do cache nativo da ADE (spec M2-08):
//! - Chave simétrica de 256 bits guardada no Credential Manager do Windows (via `crate::vault`).
//! - AEAD AES-256-GCM (via `ring`, já usado pelo `rustls`) com nonce aleatório de 96 bits a cada escrita.
//! - AAD vinculando versão, `device_id` e `secret_id`.

use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
use serde::{Deserialize, Serialize};

use super::CacheError;
use crate::vault;

/// Conta no Credential Manager para a chave do cache cifrado. Reservada ao Rust.
pub const KEY_ACCOUNT: &str = "ade-vault-cache-key";

/// Contas do cache que o webview nunca pode ler, gravar ou apagar pelos comandos `vault_*`.
pub fn reserved_account(account: &str) -> bool {
    account.eq_ignore_ascii_case(KEY_ACCOUNT)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SealedEntry {
    pub nonce: String,
    pub ciphertext: String,
}

pub trait KeyStore: Send + Sync {
    fn load(&self) -> Result<Option<[u8; 32]>, CacheError>;
    fn save(&self, key: &[u8; 32]) -> Result<(), CacheError>;
    fn delete(&self) -> Result<(), CacheError>;
}

/// Guarda a chave de 32 bytes (64 hex chars) no Credential Manager do Windows.
pub struct SystemKeyStore;

impl KeyStore for SystemKeyStore {
    fn load(&self) -> Result<Option<[u8; 32]>, CacheError> {
        let Some(raw) = vault::get(KEY_ACCOUNT).map_err(|_| CacheError::Vault)? else {
            return Ok(None);
        };
        let bytes = decode_hex(&raw).ok_or(CacheError::Corrupted)?;
        let key: [u8; 32] = bytes.try_into().map_err(|_| CacheError::Corrupted)?;
        Ok(Some(key))
    }

    fn save(&self, key: &[u8; 32]) -> Result<(), CacheError> {
        let encoded = encode_hex(key);
        vault::set(KEY_ACCOUNT, &encoded).map_err(|_| CacheError::Vault)
    }

    fn delete(&self) -> Result<(), CacheError> {
        vault::delete(KEY_ACCOUNT)
            .map(|_| ())
            .map_err(|_| CacheError::Vault)
    }
}

pub fn new_key() -> Result<[u8; 32], CacheError> {
    let mut key = [0u8; 32];
    getrandom::fill(&mut key).map_err(|_| CacheError::Crypto)?;
    Ok(key)
}

pub fn new_uuid_v4() -> Result<String, CacheError> {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).map_err(|_| CacheError::Crypto)?;
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    Ok(format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]
    ))
}

/// AAD vinculando versão, dispositivo e id do segredo.
pub fn aad_bytes(device_id: &str, secret_id: &str) -> Vec<u8> {
    format!(
        "disruptive:ade-cache:v1:{}:{}",
        device_id.to_ascii_lowercase(),
        secret_id.to_ascii_lowercase()
    )
    .into_bytes()
}

/// Cifra `plaintext` com AES-256-GCM e nonce aleatório novo de 96 bits.
pub fn seal(
    key: &[u8; 32],
    device_id: &str,
    secret_id: &str,
    plaintext: &[u8],
) -> Result<SealedEntry, CacheError> {
    let mut nonce_bytes = [0u8; 12];
    getrandom::fill(&mut nonce_bytes).map_err(|_| CacheError::Crypto)?;
    let unbound = UnboundKey::new(&AES_256_GCM, key).map_err(|_| CacheError::Crypto)?;
    let aead_key = LessSafeKey::new(unbound);
    let nonce = Nonce::assume_unique_for_key(nonce_bytes);
    let aad = aad_bytes(device_id, secret_id);
    let mut in_out = plaintext.to_vec();
    aead_key
        .seal_in_place_append_tag(nonce, Aad::from(&aad), &mut in_out)
        .map_err(|_| CacheError::Crypto)?;
    Ok(SealedEntry {
        nonce: encode_hex(&nonce_bytes),
        ciphertext: encode_hex(&in_out),
    })
}

/// Decifra `entry`, conferindo a tag GCM e o AAD (`device_id` + `secret_id`).
pub fn open(
    key: &[u8; 32],
    device_id: &str,
    secret_id: &str,
    entry: &SealedEntry,
) -> Result<Vec<u8>, CacheError> {
    let nonce_vec = decode_hex(&entry.nonce).ok_or(CacheError::Corrupted)?;
    let nonce_bytes: [u8; 12] = nonce_vec.try_into().map_err(|_| CacheError::Corrupted)?;
    let mut in_out = decode_hex(&entry.ciphertext).ok_or(CacheError::Corrupted)?;
    let unbound = UnboundKey::new(&AES_256_GCM, key).map_err(|_| CacheError::Crypto)?;
    let aead_key = LessSafeKey::new(unbound);
    let nonce = Nonce::assume_unique_for_key(nonce_bytes);
    let aad = aad_bytes(device_id, secret_id);
    let plaintext = aead_key
        .open_in_place(nonce, Aad::from(&aad), &mut in_out)
        .map_err(|_| CacheError::Corrupted)?;
    let len = plaintext.len();
    in_out.truncate(len);
    Ok(in_out)
}

pub fn encode_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn decode_hex(s: &str) -> Option<Vec<u8>> {
    if s.len() % 2 != 0 {
        return None;
    }
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.chunks_exact(2) {
        let hi = hex_nibble(pair[0])?;
        let lo = hex_nibble(pair[1])?;
        out.push((hi << 4) | lo);
    }
    Some(out)
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Comparação em tempo constante para tokens locais.
pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}
