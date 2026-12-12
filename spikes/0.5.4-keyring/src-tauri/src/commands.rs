//! Os três comandos Tauri do spike. Wrappers finos sobre `vault`.

use crate::vault;

#[tauri::command]
pub fn vault_set(account: String, value: String) -> Result<(), String> {
    vault::set(&account, &value)
}

#[tauri::command]
pub fn vault_get(account: String) -> Result<Option<String>, String> {
    vault::get(&account)
}

#[tauri::command]
pub fn vault_delete(account: String) -> Result<bool, String> {
    vault::delete(&account)
}
