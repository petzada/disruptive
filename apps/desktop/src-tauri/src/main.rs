// Em release, sem janela de console. Em debug, o console fica (o teste de fumaça imprime nele).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    std::process::exit(disruptive_lib::run());
}
