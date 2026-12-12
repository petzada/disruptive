//! Cofre do sistema (Credential Manager no Windows) via `keyring-core` e
//! `windows-native-keyring-store`. Decisão e medidas: verificação #22
//! (`spikes/0.5.4-keyring/RESULTADO.md`) e ADR 0001.
//!
//! - O serviço é fixo ([`SERVICE`]): a web escolhe só a conta, e nunca lê
//!   credenciais de outros apps.
//! - Persistência `Local`: o segredo fica nesta máquina.
//! - Erros nunca carregam o valor, e nada aqui vai para o log.
//! - O segredo não volta ao webview (ADR 0001): [`get`] existe para o Rust
//!   (o sidecar, a partir da 0.3.2), e a web só pergunta se existe ([`has`]).

use std::collections::HashMap;
use std::sync::Once;

use keyring_core::{Entry, Error};

/// Serviço de todas as credenciais do app. No Windows, o alvo fica `<conta>.disruptive`.
pub const SERVICE: &str = "disruptive";

/// O Credential Manager guarda até 2560 bytes; a senha vai em UTF-16.
pub const MAX_VALUE_UTF16: usize = 1280;
const MAX_ACCOUNT: usize = 128;

static INIT: Once = Once::new();

/// Registra o Credential Manager como store padrão (uma vez por processo).
/// Fora do Windows não há store ainda: as chamadas devolvem erro.
pub fn init() {
    INIT.call_once(|| {
        #[cfg(windows)]
        match windows_native_keyring_store::Store::new() {
            Ok(store) => keyring_core::set_default_store(store),
            Err(err) => eprintln!("cofre: Credential Manager indisponível: {}", describe(err)),
        }
    });
}

/// Conta válida: 1 a 128 caracteres em `[A-Za-z0-9_:-]`. Sem `.`, que é o
/// separador do alvo no Windows; assim `<conta>.disruptive` nunca é ambíguo.
pub fn valid_account(account: &str) -> bool {
    !account.is_empty()
        && account.len() <= MAX_ACCOUNT
        && account
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b':'))
}

fn entry(account: &str) -> Result<Entry, String> {
    if !valid_account(account) {
        return Err("conta inválida".to_string());
    }
    init();
    Entry::new_with_modifiers(SERVICE, account, &HashMap::from([("persistence", "Local")]))
        .map_err(describe)
}

pub fn set(account: &str, value: &str) -> Result<(), String> {
    if value.encode_utf16().count() > MAX_VALUE_UTF16 {
        return Err(format!(
            "valor grande demais (máximo de {MAX_VALUE_UTF16} caracteres UTF-16)"
        ));
    }
    entry(account)?.set_password(value).map_err(describe)
}

/// `Ok(None)` quando a credencial não existe. Só para o Rust: não vira comando.
pub fn get(account: &str) -> Result<Option<String>, String> {
    match entry(account)?.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(Error::NoEntry) => Ok(None),
        Err(err) => Err(describe(err)),
    }
}

/// Se a credencial existe, sem ler o valor para fora do Rust.
pub fn has(account: &str) -> Result<bool, String> {
    get(account).map(|value| value.is_some())
}

/// `Ok(false)` quando não havia nada para apagar.
pub fn delete(account: &str) -> Result<bool, String> {
    match entry(account)?.delete_credential() {
        Ok(()) => Ok(true),
        Err(Error::NoEntry) => Ok(false),
        Err(err) => Err(describe(err)),
    }
}

/// Descreve o erro sem ecoar o valor (alguns erros do keyring carregam os bytes lidos).
fn describe(err: Error) -> String {
    match err {
        Error::BadEncoding(_) => "BadEncoding (valor omitido)".to_string(),
        Error::BadDataFormat(_, _) => "BadDataFormat (valor omitido)".to_string(),
        Error::TooLong(attr, max) => format!("TooLong: {attr} passa de {max}"),
        Error::NoEntry => "NoEntry".to_string(),
        Error::NoStorageAccess(_) => "NoStorageAccess".to_string(),
        Error::PlatformFailure(_) => "PlatformFailure".to_string(),
        Error::Invalid(attr, reason) => format!("Invalid: {attr}: {reason}"),
        Error::Ambiguous(_) => "Ambiguous".to_string(),
        Error::NoDefaultStore => "NoDefaultStore".to_string(),
        Error::NotSupportedByStore(what) => format!("NotSupportedByStore: {what}"),
        _ => "erro do cofre".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_accounts() {
        assert!(valid_account("anthropic:api-key"));
        assert!(valid_account("vault_key"));
        assert!(!valid_account(""));
        assert!(!valid_account("a.b"));
        assert!(!valid_account("a b"));
        assert!(!valid_account("conta-ç"));
        assert!(!valid_account(&"a".repeat(MAX_ACCOUNT + 1)));
    }

    #[test]
    fn rejects_values_over_the_limit_without_touching_the_store() {
        let big = "x".repeat(MAX_VALUE_UTF16 + 1);
        let err = set("disruptive-test-too-long", &big).unwrap_err();
        assert!(err.starts_with("valor grande demais"));
        assert!(!err.contains("xxxx"));
    }

    #[test]
    fn rejects_invalid_account_without_touching_the_store() {
        assert_eq!(set("a.b", "v").unwrap_err(), "conta inválida");
        assert_eq!(has("").unwrap_err(), "conta inválida");
        assert_eq!(delete("a b").unwrap_err(), "conta inválida");
    }

    /// Ciclo real no Credential Manager. Só no Windows.
    #[cfg(windows)]
    #[test]
    fn set_has_get_delete_roundtrip() {
        let account = "disruptive-cargo-test";
        let value = "ação ñ ü 漢字 🚀 \"x\" \\";
        let _ = delete(account);
        assert!(!has(account).unwrap());
        set(account, value).unwrap();
        assert!(has(account).unwrap());
        assert_eq!(get(account).unwrap().as_deref(), Some(value));
        assert!(delete(account).unwrap());
        assert!(!delete(account).unwrap());
        assert_eq!(get(account).unwrap(), None);
    }
}
