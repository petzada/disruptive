//! Sidecar do ade-server (`disruptive-ade`).
//!
//! Ao abrir, o app escolhe uma porta livre, gera um token de 32 bytes, inicia o
//! sidecar com `--port` e o token na variável de ambiente `DISRUPTIVE_ADE_TOKEN`
//! (nunca na linha de comando, que outros processos do usuário enxergam; o
//! servidor apaga a variável logo depois de ler), espera `GET /health` e entrega `{port, token}`
//! à UI. Se o sidecar cair, reinicia (com porta e token novos) até 3 vezes seguidas;
//! depois desiste e avisa a UI. Ao fechar o app, encerra o sidecar e a árvore dele.
//!
//! O token nunca vai para os logs: `Connection` tem um `Debug` que o esconde e o
//! stderr repassado do sidecar passa por `redact`.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::Serialize;

/// Nome do executável ao lado do app (o Tauri tira o triple ao copiar o `externalBin`).
pub const BINARY_NAME: &str = "disruptive-ade";
/// Variável de ambiente que leva o token ao sidecar (lida em `apps/ade-server/src/config.ts`).
pub const TOKEN_ENV: &str = "DISRUPTIVE_ADE_TOKEN";
/// Quanto esperar o `/health` responder a cada partida.
pub const HEALTH_TIMEOUT: Duration = Duration::from_secs(15);
const HEALTH_POLL: Duration = Duration::from_millis(100);
const EXIT_POLL: Duration = Duration::from_millis(200);
/// Reinícios seguidos antes de desistir.
pub const MAX_RESTARTS: u32 = 3;
/// Backoff do reinício `n` (1, 2, 3): 500 ms, 1 s, 2 s.
const BACKOFF_BASE: Duration = Duration::from_millis(500);
/// Depois de ficar pronto e de pé por esse tempo, uma queda conta como a primeira de novo.
pub const STABLE_AFTER: Duration = Duration::from_secs(60);

/// Porta e token do servidor local. Vai para a UI; o token nunca vai para log.
#[derive(Clone, PartialEq, Eq, Serialize)]
pub struct Connection {
    pub port: u16,
    pub token: String,
}

impl std::fmt::Debug for Connection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Connection")
            .field("port", &self.port)
            .field("token", &"<oculto>")
            .finish()
    }
}

#[derive(Clone, Debug)]
pub enum Status {
    Starting,
    Ready(Connection),
    Failed(String),
}

/// O que o supervisor avisa para fora (a casca transforma em eventos da UI).
#[derive(Clone, Debug)]
pub enum SidecarEvent {
    Ready(Connection),
    Failed(String),
}

pub type Notify = Arc<dyn Fn(SidecarEvent) + Send + Sync>;

pub struct Options {
    pub binary: PathBuf,
    /// `--data-dir`. `None` usa o padrão do servidor (`%LOCALAPPDATA%\disruptive`).
    pub data_dir: Option<PathBuf>,
    /// Encurta o tempo de "estável" nos testes.
    pub stable_after: Duration,
    /// Canal local do cache do Vault (#180), passado só pelo ambiente do sidecar.
    pub vault_bridge: Option<crate::vault_cache::bridge::VaultBridgeInfo>,
}

impl Options {
    /// O binário fica ao lado do executável do app, em dev (`target/<perfil>`) e instalado.
    pub fn beside_current_exe() -> Self {
        let dir = std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(|p| p.to_path_buf()))
            .unwrap_or_default();
        Options {
            binary: dir.join(format!("{BINARY_NAME}{}", std::env::consts::EXE_SUFFIX)),
            data_dir: None,
            stable_after: STABLE_AFTER,
            vault_bridge: None,
        }
    }
}

struct Running {
    child: Child,
    #[cfg(windows)]
    job: Option<crate::job::Job>,
}

impl Running {
    fn kill(mut self) {
        #[cfg(windows)]
        if let Some(job) = &self.job {
            job.terminate();
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
        // `Drop` do job fecha o handle: se algo da árvore sobrou, morre aqui.
    }
}

struct Inner {
    status: Mutex<Status>,
    changed: Condvar,
    running: Mutex<Option<Running>>,
    shutdown: AtomicBool,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Alça do supervisor. Clonar é barato.
#[derive(Clone)]
pub struct Sidecar {
    inner: Arc<Inner>,
}

impl Sidecar {
    /// Inicia o supervisor numa thread própria e devolve na hora.
    pub fn start(options: Options, notify: Notify) -> Self {
        let inner = Arc::new(Inner {
            status: Mutex::new(Status::Starting),
            changed: Condvar::new(),
            running: Mutex::new(None),
            shutdown: AtomicBool::new(false),
        });
        let worker = Arc::clone(&inner);
        std::thread::Builder::new()
            .name("ade-sidecar".into())
            .spawn(move || supervise(&worker, &options, &notify))
            .expect("falha ao criar a thread do sidecar");
        Sidecar { inner }
    }

    pub fn status(&self) -> Status {
        lock(&self.inner.status).clone()
    }

    /// Espera até o status satisfazer `done`, por no máximo `timeout`.
    pub fn wait_until(&self, timeout: Duration, done: impl Fn(&Status) -> bool) -> Option<Status> {
        let guard = lock(&self.inner.status);
        let (guard, result) = self
            .inner
            .changed
            .wait_timeout_while(guard, timeout, |s| !done(s))
            .unwrap_or_else(|e| e.into_inner());
        if result.timed_out() && !done(&guard) {
            return None;
        }
        Some(guard.clone())
    }

    /// `{port, token}` quando o sidecar estiver pronto. Se ele estiver (re)iniciando,
    /// espera. Erro se ele desistiu ou se passou de `timeout`.
    pub fn connection(&self, timeout: Duration) -> Result<Connection, String> {
        match self.wait_until(timeout, |s| !matches!(s, Status::Starting)) {
            Some(Status::Ready(c)) => Ok(c),
            Some(Status::Failed(reason)) => Err(reason),
            Some(Status::Starting) | None => {
                Err("o servidor local não ficou pronto a tempo".to_string())
            }
        }
    }

    /// PID do processo do sidecar em execução, se houver.
    pub fn pid(&self) -> Option<u32> {
        lock(&self.inner.running).as_ref().map(|r| r.child.id())
    }

    /// Encerra o sidecar e para o supervisor. Pode ser chamado mais de uma vez.
    pub fn shutdown(&self) {
        if self.inner.shutdown.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Some(running) = lock(&self.inner.running).take() {
            running.kill();
            eprintln!("sidecar: encerrado com o app");
        }
        set_status(&self.inner, Status::Failed("o app está fechando".into()));
    }
}

fn set_status(inner: &Inner, status: Status) {
    *lock(&inner.status) = status;
    inner.changed.notify_all();
}

enum Ended {
    Shutdown,
    Failed { reason: String, stable: bool },
}

fn supervise(inner: &Inner, options: &Options, notify: &Notify) {
    let mut failures: u32 = 0;
    loop {
        if inner.shutdown.load(Ordering::SeqCst) {
            return;
        }
        set_status(inner, Status::Starting);
        let (reason, stable) = match run_once(inner, options, notify) {
            Ended::Shutdown => return,
            Ended::Failed { reason, stable } => (reason, stable),
        };
        if stable {
            failures = 0;
        }
        failures += 1;
        if failures > MAX_RESTARTS {
            let reason = format!(
                "o servidor local parou e não voltou depois de {MAX_RESTARTS} tentativas: {reason}"
            );
            eprintln!("sidecar: desisti. {reason}");
            set_status(inner, Status::Failed(reason.clone()));
            notify(SidecarEvent::Failed(reason));
            return;
        }
        let delay = backoff(failures);
        eprintln!(
            "sidecar: {reason}; reiniciando em {} ms (tentativa {failures} de {MAX_RESTARTS})",
            delay.as_millis()
        );
        if sleep_unless_shutdown(inner, delay) {
            return;
        }
    }
}

/// Backoff do reinício `n` (a partir de 1).
pub fn backoff(n: u32) -> Duration {
    BACKOFF_BASE * 2u32.saturating_pow(n.saturating_sub(1).min(4))
}

/// Dorme em fatias; devolve `true` se o app pediu para encerrar.
fn sleep_unless_shutdown(inner: &Inner, total: Duration) -> bool {
    let until = Instant::now() + total;
    while Instant::now() < until {
        if inner.shutdown.load(Ordering::SeqCst) {
            return true;
        }
        std::thread::sleep(EXIT_POLL.min(until.saturating_duration_since(Instant::now())));
    }
    inner.shutdown.load(Ordering::SeqCst)
}

fn run_once(inner: &Inner, options: &Options, notify: &Notify) -> Ended {
    let failed = |reason: String| Ended::Failed {
        reason,
        stable: false,
    };

    let port = match free_port() {
        Ok(p) => p,
        Err(e) => return failed(format!("sem porta livre ({e})")),
    };
    let token = match new_token() {
        Ok(t) => t,
        Err(e) => return failed(format!("sem token ({e})")),
    };

    let mut command = sidecar_command(options, port, &token);

    let mut child = match command.spawn() {
        Ok(c) => c,
        Err(e) => {
            return failed(format!(
                "não consegui iniciar {} ({e})",
                options.binary.display()
            ))
        }
    };
    let pid = child.id();

    #[cfg(windows)]
    let job = match crate::job::Job::new().and_then(|job| job.assign(&child).map(|()| job)) {
        Ok(job) => Some(job),
        Err(e) => {
            eprintln!("sidecar: sem Job Object ({e}); a árvore pode ficar órfã se o app cair");
            None
        }
    };

    if let Some(stderr) = child.stderr.take() {
        let bridge_token = options.vault_bridge.as_ref().map(|b| b.token.clone());
        forward_stderr(stderr, token.clone(), bridge_token);
    }

    {
        let mut slot = lock(&inner.running);
        if inner.shutdown.load(Ordering::SeqCst) {
            drop(slot);
            Running {
                child,
                #[cfg(windows)]
                job,
            }
            .kill();
            return Ended::Shutdown;
        }
        *slot = Some(Running {
            child,
            #[cfg(windows)]
            job,
        });
    }
    eprintln!("sidecar: iniciado (pid {pid}, porta {port}); esperando /health");

    // Espera o /health, de olho numa saída antecipada.
    let deadline = Instant::now() + HEALTH_TIMEOUT;
    loop {
        if inner.shutdown.load(Ordering::SeqCst) {
            return Ended::Shutdown;
        }
        if let Some(code) = take_if_exited(inner) {
            return failed(format!("saiu durante a partida ({code})"));
        }
        if health_ok(port) {
            break;
        }
        if Instant::now() >= deadline {
            if let Some(running) = lock(&inner.running).take() {
                running.kill();
            }
            return failed(format!(
                "não respondeu /health em {} s",
                HEALTH_TIMEOUT.as_secs()
            ));
        }
        std::thread::sleep(HEALTH_POLL);
    }

    let connection = Connection { port, token };
    let ready_at = Instant::now();
    set_status(inner, Status::Ready(connection.clone()));
    eprintln!("sidecar: pronto (pid {pid}, porta {port})");
    notify(SidecarEvent::Ready(connection));

    // De pé: espera ele sair (ou o app fechar).
    loop {
        std::thread::sleep(EXIT_POLL);
        if inner.shutdown.load(Ordering::SeqCst) {
            return Ended::Shutdown;
        }
        if let Some(code) = take_if_exited(inner) {
            return Ended::Failed {
                reason: format!("o processo saiu ({code})"),
                stable: ready_at.elapsed() >= options.stable_after,
            };
        }
    }
}

/// O comando do sidecar: `--port` e `--data-dir` nos argumentos, o token só no ambiente do filho.
fn sidecar_command(options: &Options, port: u16, token: &str) -> Command {
    let mut command = Command::new(&options.binary);
    command.arg("--port").arg(port.to_string());
    if let Some(dir) = &options.data_dir {
        command.arg("--data-dir").arg(dir);
    }
    // Produção: o servidor exige o token e não imprime a URL de conexão (com o token) no stdout.
    command
        .env(TOKEN_ENV, token)
        .env("NODE_ENV", "production")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    if let Some(bridge) = &options.vault_bridge {
        command
            .env(crate::vault_cache::bridge::BRIDGE_URL_ENV, &bridge.url)
            .env(crate::vault_cache::bridge::BRIDGE_TOKEN_ENV, &bridge.token);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

/// Se o sidecar saiu, tira ele do slot (o `Drop` do job limpa a árvore) e diz como saiu.
fn take_if_exited(inner: &Inner) -> Option<String> {
    let mut slot = lock(&inner.running);
    let running = slot.as_mut()?;
    match running.child.try_wait() {
        Ok(Some(status)) => {
            let text = match status.code() {
                Some(code) => format!("código {code}"),
                None => "sem código".to_string(),
            };
            slot.take();
            Some(text)
        }
        Ok(None) => None,
        Err(e) => {
            if let Some(running) = slot.take() {
                running.kill();
            }
            Some(format!("erro ao consultar o processo: {e}"))
        }
    }
}

/// Repassa o stderr do sidecar para o stderr do app, sem os tokens.
fn forward_stderr(stderr: impl Read + Send + 'static, token: String, bridge_token: Option<String>) {
    let _ = std::thread::Builder::new()
        .name("ade-sidecar-stderr".into())
        .spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                let mut clean = redact(&line, &token);
                if let Some(bt) = &bridge_token {
                    clean = redact(&clean, bt);
                }
                eprintln!("[ade] {clean}");
            }
        });
}

/// Troca o token por `<oculto>` onde ele aparecer.
pub fn redact(text: &str, token: &str) -> String {
    if token.is_empty() {
        return text.to_string();
    }
    text.replace(token, "<oculto>")
}

/// Pede ao sistema uma porta livre em 127.0.0.1 (bind na porta 0) e solta.
/// Se outro processo pegar a porta antes do sidecar, ele falha na partida e o
/// reinício tenta outra.
pub fn free_port() -> std::io::Result<u16> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
    Ok(listener.local_addr()?.port())
}

/// 32 bytes aleatórios do sistema, em hex (64 caracteres).
pub fn new_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// `GET /health` em 127.0.0.1:`port` respondeu 200 com `"ok":true`?
pub fn health_ok(port: u16) -> bool {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(500)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    let request = b"GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n";
    if stream.write_all(request).is_err() {
        return false;
    }
    let mut response = Vec::new();
    let _ = stream.take(64 * 1024).read_to_end(&mut response);
    let text = String::from_utf8_lossy(&response);
    let ok_status = text.starts_with("HTTP/1.1 200") || text.starts_with("HTTP/1.0 200");
    ok_status && text.replace(' ', "").contains("\"ok\":true")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn token_is_64_hex_and_random() {
        let a = new_token().unwrap();
        let b = new_token().unwrap();
        assert_eq!(a.len(), 64);
        assert!(a
            .chars()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
        assert_ne!(a, b);
    }

    #[test]
    fn debug_hides_the_token() {
        let token = new_token().unwrap();
        let c = Connection {
            port: 1234,
            token: token.clone(),
        };
        let text = format!("{c:?} {:?}", Status::Ready(c.clone()));
        assert!(!text.contains(&token));
        assert!(text.contains("1234"));
    }

    #[test]
    fn token_goes_in_the_env_and_never_in_the_args() {
        let token = new_token().unwrap();
        let options = Options {
            binary: PathBuf::from("disruptive-ade"),
            data_dir: Some(PathBuf::from("dados")),
            stable_after: STABLE_AFTER,
            vault_bridge: None,
        };
        let command = sidecar_command(&options, 4321, &token);
        let args: Vec<String> = command
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(args, ["--port", "4321", "--data-dir", "dados"]);
        assert!(!args.iter().any(|a| a.contains(&token)));
        let env: Vec<(String, Option<String>)> = command
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.map(|v| v.to_string_lossy().into_owned()),
                )
            })
            .collect();
        assert!(env.contains(&(TOKEN_ENV.to_string(), Some(token.clone()))));
        assert!(env.contains(&("NODE_ENV".to_string(), Some("production".to_string()))));
        // O token vai só para o filho, não para o ambiente do próprio app.
        assert!(std::env::var(TOKEN_ENV).is_err());
    }

    #[test]
    fn redact_removes_every_occurrence() {
        assert_eq!(redact("a xyz b xyz", "xyz"), "a <oculto> b <oculto>");
        assert_eq!(redact("abc", ""), "abc");
    }

    #[test]
    fn backoff_grows() {
        assert_eq!(backoff(1), Duration::from_millis(500));
        assert_eq!(backoff(2), Duration::from_secs(1));
        assert_eq!(backoff(3), Duration::from_secs(2));
    }

    #[test]
    fn free_port_is_bindable() {
        let port = free_port().unwrap();
        assert_ne!(port, 0);
        TcpListener::bind((Ipv4Addr::LOCALHOST, port)).unwrap();
    }

    fn serve_once(response: &'static str) -> u16 {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            if let Ok((mut s, _)) = listener.accept() {
                let mut buf = [0u8; 1024];
                let _ = s.read(&mut buf);
                let _ = s.write_all(response.as_bytes());
            }
        });
        port
    }

    #[test]
    fn health_accepts_ok_and_rejects_the_rest() {
        let ok = serve_once("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 29\r\n\r\n{\"ok\":true,\"version\":\"0.0.0\"}");
        assert!(health_ok(ok));
        let bad = serve_once("HTTP/1.1 500 Internal\r\ncontent-length: 0\r\n\r\n");
        assert!(!health_ok(bad));
        let closed = free_port().unwrap();
        assert!(!health_ok(closed));
    }

    #[test]
    fn missing_binary_gives_up_after_three_restarts() {
        let (tx, rx) = mpsc::channel();
        let tx = Mutex::new(tx);
        let sidecar = Sidecar::start(
            Options {
                binary: PathBuf::from("Z:/nao/existe/disruptive-ade.exe"),
                data_dir: None,
                stable_after: STABLE_AFTER,
                vault_bridge: None,
            },
            Arc::new(move |e| {
                let _ = lock(&tx).send(e);
            }),
        );
        let err = sidecar.connection(Duration::from_secs(30)).unwrap_err();
        assert!(err.contains("3 tentativas"), "{err}");
        assert!(matches!(
            rx.recv_timeout(Duration::from_secs(1)),
            Ok(SidecarEvent::Failed(_))
        ));
    }

    /// Ciclo real com o binário do ade-server (`bun run --filter @disruptive/ade-server build`).
    /// Sem o binário, o teste só avisa e passa (o CI de PR não builda o Rust).
    #[test]
    fn real_sidecar_comes_back_after_kill() {
        let binary = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(format!(
            "../../ade-server/dist/{BINARY_NAME}-{}{}",
            env!("TARGET_TRIPLE"),
            std::env::consts::EXE_SUFFIX
        ));
        if !binary.exists() {
            eprintln!("pulei: {} não existe", binary.display());
            return;
        }
        let data_dir =
            std::env::temp_dir().join(format!("disruptive-sidecar-test-{}", std::process::id()));
        let (tx, rx) = mpsc::channel();
        let tx = Mutex::new(tx);
        let sidecar = Sidecar::start(
            Options {
                binary,
                data_dir: Some(data_dir.clone()),
                stable_after: STABLE_AFTER,
                vault_bridge: None,
            },
            Arc::new(move |e| {
                let _ = lock(&tx).send(e);
            }),
        );
        let first = sidecar.connection(Duration::from_secs(30)).unwrap();
        assert!(health_ok(first.port));
        assert!(
            matches!(rx.recv_timeout(Duration::from_secs(1)), Ok(SidecarEvent::Ready(c)) if c == first)
        );

        let pid = sidecar.pid().unwrap();
        crate::smoke::kill_pid(pid).unwrap();

        let second = sidecar
            .wait_until(
                Duration::from_secs(30),
                |s| matches!(s, Status::Ready(c) if c.token != first.token),
            )
            .expect("o sidecar não voltou");
        let Status::Ready(second) = second else {
            unreachable!()
        };
        assert!(health_ok(second.port));
        assert_ne!(sidecar.pid(), Some(pid));
        assert!(
            matches!(rx.recv_timeout(Duration::from_secs(1)), Ok(SidecarEvent::Ready(c)) if c == second)
        );

        let last_pid = sidecar.pid().unwrap();
        sidecar.shutdown();
        assert!(!health_ok(second.port));
        assert!(sidecar.pid().is_none(), "pid {last_pid} ainda no slot");
        let _ = std::fs::remove_dir_all(&data_dir);
    }
}
