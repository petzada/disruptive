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

/// `disruptive --smoke-sidecar`: sobe o app, espera o `/health` do sidecar,
/// mata o processo dele, confirma que ele volta (token novo, `/health` ok e o
/// evento `ade-ready` com os dados novos) e sai com 0. Qualquer falha sai com 1.
pub mod sidecar {
    use std::sync::mpsc;
    use std::time::Duration;

    use tauri::{AppHandle, Listener, Runtime};

    use crate::sidecar::{health_ok, Connection, Sidecar, Status};

    const FLAG: &str = "--smoke-sidecar";
    const READY_TIMEOUT: Duration = Duration::from_secs(60);
    const BACK_TIMEOUT: Duration = Duration::from_secs(45);

    pub fn enabled() -> bool {
        std::env::args().skip(1).any(|arg| arg == FLAG)
    }

    #[derive(serde::Deserialize)]
    struct ReadyPayload {
        port: u16,
        token: String,
    }

    pub fn start<R: Runtime>(app: AppHandle<R>, sidecar: Sidecar) {
        // Ouve o evento que a UI recebe, para provar que ele sai com a porta e o token novos.
        let (tx, rx) = mpsc::channel::<Connection>();
        app.listen(crate::ADE_READY_EVENT, move |event| {
            if let Ok(p) = serde_json::from_str::<ReadyPayload>(event.payload()) {
                let _ = tx.send(Connection {
                    port: p.port,
                    token: p.token,
                });
            }
        });
        std::thread::spawn(move || {
            let code = match run(&sidecar, &rx) {
                Ok(()) => {
                    println!("SMOKE-SIDECAR: PASSOU");
                    0
                }
                Err(reason) => {
                    eprintln!("SMOKE-SIDECAR: FALHOU ({reason})");
                    1
                }
            };
            app.exit(code);
        });
    }

    fn run(sidecar: &Sidecar, events: &mpsc::Receiver<Connection>) -> Result<(), String> {
        let first = sidecar.connection(READY_TIMEOUT)?;
        if !health_ok(first.port) {
            return Err("o primeiro /health não respondeu".into());
        }
        expect_event(events, &first)?;
        let pid = sidecar.pid().ok_or("sem pid do sidecar")?;
        println!(
            "SMOKE-SIDECAR: pronto na porta {} (pid {pid}), /health ok, evento ade-ready recebido",
            first.port
        );

        super::kill_pid(pid)?;
        println!("SMOKE-SIDECAR: matei o sidecar (pid {pid}) com taskkill /F");

        let back = sidecar
            .wait_until(
                BACK_TIMEOUT,
                |s| matches!(s, Status::Ready(c) if c.token != first.token),
            )
            .ok_or("o sidecar não voltou a tempo")?;
        let Status::Ready(second) = back else {
            return Err(format!("estado inesperado: {back:?}"));
        };
        if !health_ok(second.port) {
            return Err("o /health depois do reinício não respondeu".into());
        }
        expect_event(events, &second)?;
        let new_pid = sidecar.pid().ok_or("sem pid depois do reinício")?;
        if new_pid == pid {
            return Err("o pid não mudou".into());
        }
        println!(
            "SMOKE-SIDECAR: voltou na porta {} (pid {new_pid}), token novo, /health ok, evento ade-ready com os dados novos",
            second.port
        );
        Ok(())
    }

    fn expect_event(events: &mpsc::Receiver<Connection>, want: &Connection) -> Result<(), String> {
        loop {
            match events.recv_timeout(Duration::from_secs(5)) {
                Ok(got) if &got == want => return Ok(()),
                Ok(_) => continue,
                Err(_) => return Err("o evento ade-ready não chegou com os dados esperados".into()),
            }
        }
    }
}

/// Mata um processo à força (`taskkill /F` no Windows, `kill -9` fora dele).
pub fn kill_pid(pid: u32) -> Result<(), String> {
    #[cfg(windows)]
    let mut command = {
        use std::os::windows::process::CommandExt;
        let mut c = std::process::Command::new("taskkill");
        c.args(["/F", "/PID", &pid.to_string()])
            .creation_flags(0x0800_0000);
        c
    };
    #[cfg(not(windows))]
    let mut command = {
        let mut c = std::process::Command::new("kill");
        c.args(["-9", &pid.to_string()]);
        c
    };
    let status = command
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map_err(|e| format!("não consegui rodar o kill: {e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("o kill do pid {pid} falhou ({status})"))
    }
}
