// Minimal Tauri 2 shell: loads the benchmark page in WebView2, receives the
// result through the `report` command, writes it to disk and stdout, and exits.
#![cfg_attr(not(debug_assertions), windows_subsystem = "console")]

use std::{fs, path::PathBuf, thread, time::Duration};

fn output_path() -> PathBuf {
    std::env::var_os("BENCH_OUT")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("bench-result.json"))
}

#[tauri::command]
fn progress(message: String) {
    eprintln!("[bench] {message}");
}

#[tauri::command]
fn report(app: tauri::AppHandle, json: String) {
    let path = output_path();
    if let Err(error) = fs::write(&path, &json) {
        eprintln!("failed to write {}: {error}", path.display());
    }
    println!("{json}");
    app.exit(0);
}

fn main() {
    let timeout_secs: u64 = std::env::var("BENCH_TIMEOUT_SECS")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(300);
    thread::spawn(move || {
        thread::sleep(Duration::from_secs(timeout_secs));
        eprintln!("benchmark timed out after {timeout_secs}s");
        std::process::exit(2);
    });
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![progress, report])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
