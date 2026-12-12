//! Links `disruptive://`. No Windows, um link clicado abre uma segunda instância;
//! o plugin de instância única entrega os argumentos ao plugin de deep link da
//! instância aberta, e este módulo repassa os links à web pelo evento
//! [`EVENT`]. O link que abriu o app (primeira instância) a web lê com
//! `getCurrent()` de `@tauri-apps/plugin-deep-link`.
//!
//! Os links podem trazer códigos de login: nunca vão para o log.

use serde::Serialize;
use tauri::{AppHandle, Emitter, Runtime, Url};
use tauri_plugin_deep_link::DeepLinkExt;

use crate::main_window;

pub const SCHEME: &str = "disruptive";
/// Evento emitido à janela principal com os links recebidos.
pub const EVENT: &str = "deep-link";
/// Um link nosso é curto; acima disso, não é nosso.
const MAX_LINK: usize = 2048;

#[derive(Clone, Serialize)]
struct DeepLinkPayload {
    urls: Vec<String>,
}

/// É do nosso esquema e de um tamanho que um link nosso pode ter.
fn accept(url: &Url) -> bool {
    url.scheme() == SCHEME && url.as_str().len() <= MAX_LINK
}

pub fn setup<R: Runtime>(app: &AppHandle<R>, register: bool) {
    // O instalador registra o esquema no Windows. Em dev (sem instalador),
    // registramos em HKCU apontando para o binário de dev.
    #[cfg(all(debug_assertions, windows))]
    if register {
        if let Err(err) = app.deep_link().register_all() {
            eprintln!("deep link: não foi possível registrar o esquema: {err}");
        }
    }
    #[cfg(not(all(debug_assertions, windows)))]
    let _ = register;

    let handle = app.clone();
    app.deep_link().on_open_url(move |event| {
        let urls: Vec<String> = event
            .urls()
            .iter()
            .filter(|url| accept(url))
            .map(Url::to_string)
            .collect();
        if urls.is_empty() {
            return;
        }
        main_window::show(&handle);
        if let Err(err) = handle.emit_to(main_window::LABEL, EVENT, DeepLinkPayload { urls }) {
            eprintln!("deep link: não foi possível avisar a janela: {err}");
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_our_scheme() {
        assert!(accept(
            &Url::parse("disruptive://open/thread?id=1").unwrap()
        ));
        assert!(!accept(&Url::parse("https://example.com").unwrap()));
        assert!(!accept(&Url::parse("other://x").unwrap()));
    }

    #[test]
    fn rejects_long_links() {
        let long = format!("disruptive://x/{}", "a".repeat(MAX_LINK));
        assert!(!accept(&Url::parse(&long).unwrap()));
    }
}
