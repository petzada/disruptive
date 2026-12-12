//! Acesso ao cofre do sistema (Credential Manager no Windows) via `keyring-core`.
//!
//! O serviço é fixo: a UI só escolhe a conta. Assim o webview não consegue ler
//! credenciais de outros apps pelo nome do serviço.

use std::collections::HashMap;
use std::sync::Once;

use keyring_core::{Entry, Error};

/// Nome de serviço de teste. Nunca grave segredo real com ele.
pub const SERVICE: &str = "disruptive-spike-keyring";

static INIT: Once = Once::new();

/// Registra o Credential Manager como store padrão (uma vez por processo).
pub fn init() {
    INIT.call_once(|| {
        #[cfg(windows)]
        {
            let store = windows_native_keyring_store::Store::new().expect("Credential Manager indisponível");
            keyring_core::set_default_store(store);
        }
        #[cfg(not(windows))]
        {
            panic!("este spike só cobre o Windows");
        }
    });
}

/// Persistência `Local`: a credencial fica nesta máquina e não acompanha perfil
/// móvel de domínio (o padrão do store é `Enterprise`).
fn entry(account: &str) -> Result<Entry, Error> {
    init();
    Entry::new_with_modifiers(SERVICE, account, &HashMap::from([("persistence", "Local")]))
}

/// `target_name` gerado pelo store padrão: `{conta}.{serviço}`.
pub fn target_name(account: &str) -> String {
    format!("{account}.{SERVICE}")
}

pub fn set(account: &str, value: &str) -> Result<(), String> {
    entry(account).and_then(|e| e.set_password(value)).map_err(describe)
}

/// `Ok(None)` quando a credencial não existe.
pub fn get(account: &str) -> Result<Option<String>, String> {
    match entry(account).and_then(|e| e.get_password()) {
        Ok(v) => Ok(Some(v)),
        Err(Error::NoEntry) => Ok(None),
        Err(e) => Err(describe(e)),
    }
}

/// `Ok(false)` quando não havia nada para apagar.
pub fn delete(account: &str) -> Result<bool, String> {
    match entry(account).and_then(|e| e.delete_credential()) {
        Ok(()) => Ok(true),
        Err(Error::NoEntry) => Ok(false),
        Err(e) => Err(describe(e)),
    }
}

/// Grava bytes crus (sem a conversão para UTF-16 do `set_password`).
pub fn set_secret(account: &str, value: &[u8]) -> Result<(), String> {
    entry(account).and_then(|e| e.set_secret(value)).map_err(describe)
}

pub fn attributes(account: &str) -> Result<HashMap<String, String>, String> {
    entry(account).and_then(|e| e.get_attributes()).map_err(describe)
}

/// Descreve o erro sem ecoar o valor (alguns erros do keyring carregam os bytes).
fn describe(e: Error) -> String {
    match e {
        Error::BadEncoding(_) => "BadEncoding (valor omitido)".to_string(),
        Error::BadDataFormat(_, inner) => format!("BadDataFormat (valor omitido): {inner}"),
        Error::TooLong(attr, max) => format!("TooLong: {attr} passa de {max}"),
        other => format!("{other:?}"),
    }
}
