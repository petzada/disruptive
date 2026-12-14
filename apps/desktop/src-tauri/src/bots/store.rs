//! Onde o pareamento fica: uma credencial no cofre do Windows (`bots-device.disruptive`), com a
//! origem, o id do dispositivo e o token. Só o Rust lê.

use std::fmt;

use serde::{Deserialize, Serialize};
use tauri::Url;

use super::rules::{BotsError, ErrorCode};
use crate::vault;

/// Conta no cofre. O webview não deve usar esta conta pelos comandos `vault_*`
/// (`commands::vault_*` recusam).
pub const VAULT_ACCOUNT: &str = "bots-device";

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Pairing {
    pub origin: String,
    pub device_id: String,
    pub token: String,
}

impl Pairing {
    pub fn origin_url(&self) -> Result<Url, BotsError> {
        Url::parse(&self.origin).map_err(|_| BotsError::new(ErrorCode::NotPaired))
    }
}

/// Nunca mostra o token, nem em `{:?}`.
impl fmt::Debug for Pairing {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Pairing")
            .field("origin", &self.origin)
            .field("device_id", &self.device_id)
            .field("token", &"<oculto>")
            .finish()
    }
}

pub trait PairingStore: Send + Sync {
    fn load(&self) -> Result<Option<Pairing>, BotsError>;
    fn save(&self, pairing: &Pairing) -> Result<(), BotsError>;
    fn clear(&self) -> Result<(), BotsError>;
}

/// O cofre do sistema.
pub struct VaultStore;

impl PairingStore for VaultStore {
    fn load(&self) -> Result<Option<Pairing>, BotsError> {
        let raw = vault::get(VAULT_ACCOUNT).map_err(|_| BotsError::new(ErrorCode::Vault))?;
        // Conteúdo estragado conta como sem pareamento.
        Ok(raw.and_then(|raw| serde_json::from_str(&raw).ok()))
    }

    fn save(&self, pairing: &Pairing) -> Result<(), BotsError> {
        let raw = serde_json::to_string(pairing).map_err(|_| BotsError::new(ErrorCode::Vault))?;
        vault::set(VAULT_ACCOUNT, &raw).map_err(|_| BotsError::new(ErrorCode::Vault))
    }

    fn clear(&self) -> Result<(), BotsError> {
        vault::delete(VAULT_ACCOUNT)
            .map(|_| ())
            .map_err(|_| BotsError::new(ErrorCode::Vault))
    }
}

/// Contas do cofre que o webview não alcança pelos comandos genéricos.
pub fn reserved_account(account: &str) -> bool {
    account.eq_ignore_ascii_case(VAULT_ACCOUNT)
}
