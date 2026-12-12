// Sem `windows_subsystem = "windows"` de propósito: o spike imprime o resultado
// no console (self-test e teste pelo webview).

use keyring_spike_lib::{run, selftest};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let code = match args.first().map(String::as_str) {
        Some("--self-test") => selftest::run(),
        Some("--probe-get") => selftest::probe_get(args.get(1).map(String::as_str).unwrap_or("")),
        Some(flag) if flag.starts_with("--ipc-test=") => run(flag.trim_start_matches("--ipc-test=").to_string()),
        _ => run("interactive".to_string()),
    };
    std::process::exit(code);
}
