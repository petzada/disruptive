fn main() {
    // O teste do sidecar real acha o binário do ade-server pelo triple do alvo.
    println!(
        "cargo:rustc-env=TARGET_TRIPLE={}",
        std::env::var("TARGET").expect("TARGET")
    );
    tauri_build::build()
}
