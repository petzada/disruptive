//! Persistência em disco do cache cifrado e da fila de usos offline.
//! Escrita atômica via arquivo temporário na mesma pasta.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::crypto::SealedEntry;
use super::{CacheError, OfflineUse};

pub const CACHE_FORMAT_VERSION: u32 = 1;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DiskCache {
    pub v: u32,
    pub device_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub github_secret_id: Option<String>,
    #[serde(default)]
    pub entries: BTreeMap<String, SealedEntry>,
    #[serde(default)]
    pub pending_uses: Vec<OfflineUse>,
}

impl DiskCache {
    pub fn empty(device_id: String) -> Self {
        Self {
            v: CACHE_FORMAT_VERSION,
            device_id,
            github_secret_id: None,
            entries: BTreeMap::new(),
            pending_uses: Vec::new(),
        }
    }
}

/// Caminho padrão do arquivo cifrado: `%LOCALAPPDATA%\disruptive\ade-vault-cache.enc.json`.
pub fn default_cache_path() -> PathBuf {
    #[cfg(windows)]
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    #[cfg(not(windows))]
    let base = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share")))
        .unwrap_or_else(std::env::temp_dir);
    base.join("disruptive").join("ade-vault-cache.enc.json")
}

pub fn load_disk(path: &Path) -> Result<Option<DiskCache>, CacheError> {
    let bytes = match fs::read(path) {
        Ok(b) => b,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(CacheError::Io),
    };
    let parsed: DiskCache = serde_json::from_slice(&bytes).map_err(|_| CacheError::Corrupted)?;
    if parsed.v != CACHE_FORMAT_VERSION {
        return Err(CacheError::Corrupted);
    }
    Ok(Some(parsed))
}

pub fn save_disk(path: &Path, data: &DiskCache) -> Result<(), CacheError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|_| CacheError::Io)?;
    }
    let bytes = serde_json::to_vec(data).map_err(|_| CacheError::Io)?;
    let tmp = tmp_path(path);
    fs::write(&tmp, &bytes).map_err(|_| CacheError::Io)?;
    // Uma falha de substitui??o deve preservar a fila que j? estava em disco.
    fs::rename(&tmp, path).map_err(|_| {
        let _ = fs::remove_file(&tmp);
        CacheError::Io
    })?;
    Ok(())
}

pub fn remove_disk(path: &Path) -> Result<(), CacheError> {
    let tmp = tmp_path(path);
    let _ = fs::remove_file(&tmp);
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(CacheError::Io),
    }
}

fn tmp_path(path: &Path) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push(".tmp");
    PathBuf::from(os)
}
