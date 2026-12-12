//! Teste de fumaça: `disruptive --smoke` abre a janela, espera o webview
//! terminar de carregar a página e sai com 0. Se nada carregar em 60 s, sai com 1.

use std::time::Duration;

use tauri::{AppHandle, Manager, Runtime, Url, Webview};

const FLAG: &str = "--smoke";
const TIMEOUT: Duration = Duration::from_secs(60);

pub fn enabled() -> bool {
    std::env::args().skip(1).any(|arg| arg == FLAG)
}

pub fn page_loaded<R: Runtime>(webview: &Webview<R>, url: &Url) {
    // Só origem e caminho: nada de query ou fragmento no console.
    println!(
        "SMOKE: página carregada em {}{}",
        url.origin().ascii_serialization(),
        url.path()
    );
    println!("SMOKE: PASSOU");
    webview.app_handle().exit(0);
}

pub fn start_watchdog<R: Runtime>(app: AppHandle<R>) {
    std::thread::spawn(move || {
        std::thread::sleep(TIMEOUT);
        eprintln!(
            "SMOKE: FALHOU (nenhuma página carregou em {} s)",
            TIMEOUT.as_secs()
        );
        app.exit(1);
    });
}
