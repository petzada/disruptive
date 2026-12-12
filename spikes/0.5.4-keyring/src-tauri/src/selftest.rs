//! `--self-test`: roda os mesmos comandos Tauri (`vault_set`, `vault_get`,
//! `vault_delete`) sem abrir janela e confere o resultado por fora com `cmdkey`.
//!
//! Só grava valores de teste no serviço `disruptive-spike-keyring` e apaga tudo
//! no fim. Nunca imprime o valor gravado.

use std::process::Command;
use std::time::Instant;

use serde_json::{json, Value};

use crate::commands::{vault_delete, vault_get, vault_set};
use crate::vault;

/// Valor de teste com acentos, CJK, emoji (fora do BMP), aspas e barra.
pub const UNICODE_VALUE: &str = "valor-de-teste: ação, coração, pão, ñ, ü, 日本語, 🔑, ✓, \"aspas\" e \\barra";
const SECOND_VALUE: &str = "segundo valor de teste ✓";

const ACC_MAIN: &str = "spike-selftest";
const ACC_LIMIT: &str = "spike-selftest-limit";
const ACC_EMPTY: &str = "spike-selftest-empty";
const ACC_BENCH: &str = "spike-selftest-bench";
const ALL_ACCOUNTS: [&str; 4] = [ACC_MAIN, ACC_LIMIT, ACC_EMPTY, ACC_BENCH];

/// `cmdkey /list:<alvo>` mostra uma linha `Target: <alvo>` (localizada, ex.
/// `Destino: <alvo>`) só se a credencial existe. O cabeçalho repete o alvo, mas
/// termina em `:`, e sem credencial a saída é `* NONE *` / `* NENHUM *`.
pub fn cmdkey_has(target: &str) -> bool {
    let out = Command::new("cmdkey").arg(format!("/list:{target}")).output();
    match out {
        Ok(o) => String::from_utf8_lossy(&o.stdout)
            .lines()
            .map(str::trim_end)
            .any(|l| l.ends_with(&format!(" {target}")) || l.ends_with(&format!("={target}"))),
        Err(_) => false,
    }
}

struct Run {
    steps: Vec<Value>,
    ok: bool,
}

impl Run {
    fn check(&mut self, name: &str, pass: bool, detail: Value, ms: f64) {
        let tag = if pass { "OK  " } else { "FAIL" };
        println!("[{tag}] {name:<55} {ms:>8.2} ms  {detail}");
        self.steps.push(json!({ "step": name, "ok": pass, "ms": round2(ms), "detail": detail }));
        self.ok &= pass;
    }
    fn info(&mut self, name: &str, detail: Value, ms: f64) {
        println!("[info] {name:<55} {ms:>8.2} ms  {detail}");
        self.steps.push(json!({ "step": name, "info": true, "ms": round2(ms), "detail": detail }));
    }
}

fn round2(x: f64) -> f64 {
    (x * 100.0).round() / 100.0
}

fn timed<T>(f: impl FnOnce() -> T) -> (T, f64) {
    let t = Instant::now();
    let r = f();
    (r, t.elapsed().as_secs_f64() * 1000.0)
}

fn percentile(sorted: &[f64], p: f64) -> f64 {
    let idx = ((sorted.len() as f64 - 1.0) * p).round() as usize;
    round2(sorted[idx])
}

pub fn run() -> i32 {
    vault::init();
    let mut r = Run { steps: vec![], ok: true };
    let target = vault::target_name(ACC_MAIN);
    println!("serviço: {}  alvo no Credential Manager: {target}", vault::SERVICE);

    // 0. Estado limpo.
    for acc in ALL_ACCOUNTS {
        let _ = vault::delete(acc);
    }
    let (present, ms) = timed(|| cmdkey_has(&target));
    r.check("cmdkey antes do set: ausente", !present, json!({ "present": present }), ms);

    // 1. set com unicode.
    let (res, ms) = timed(|| vault_set(ACC_MAIN.into(), UNICODE_VALUE.into()));
    r.check("vault_set (unicode)", res.is_ok(), json!({ "err": res.err() }), ms);

    let (present, ms) = timed(|| cmdkey_has(&target));
    r.check("cmdkey depois do set: presente", present, json!({ "present": present }), ms);

    let attrs = vault::attributes(ACC_MAIN).unwrap_or_default();
    let persistence = attrs.get("persistence").cloned().unwrap_or_default();
    let username = attrs.get("username").cloned().unwrap_or_default();
    r.check(
        "atributos: persistence=Local, username=conta",
        persistence == "Local" && username == ACC_MAIN,
        json!({ "persistence": persistence, "username": username, "target_name": attrs.get("target_name") }),
        0.0,
    );

    // 2. get devolve exatamente o mesmo valor.
    let (res, ms) = timed(|| vault_get(ACC_MAIN.into()));
    let same = matches!(&res, Ok(Some(v)) if v == UNICODE_VALUE);
    r.check(
        "vault_get == valor gravado (bytes iguais)",
        same,
        json!({ "chars": UNICODE_VALUE.chars().count(), "utf8_bytes": UNICODE_VALUE.len() }),
        ms,
    );

    // 3. Sobrevive ao fim do processo: um processo novo lê o valor.
    let (probe, ms) = timed(probe_in_child);
    let survived = probe.get("matches").and_then(Value::as_bool).unwrap_or(false);
    r.check("processo novo (--probe-get) lê o mesmo valor", survived, probe, ms);

    // 4. Sobrescrever.
    let (res, ms) = timed(|| vault_set(ACC_MAIN.into(), SECOND_VALUE.into()));
    let again = vault_get(ACC_MAIN.into());
    r.check(
        "sobrescrever e ler de novo",
        res.is_ok() && matches!(&again, Ok(Some(v)) if v == SECOND_VALUE),
        json!({}),
        ms,
    );

    // 5. Limites do Credential Manager (blob de 2560 bytes; senha vira UTF-16).
    limits(&mut r);

    // 6. Valor vazio.
    let res = vault_set(ACC_EMPTY.into(), String::new());
    let back = vault_get(ACC_EMPTY.into());
    r.info(
        "valor vazio",
        json!({ "set_ok": res.is_ok(), "set_err": res.err(), "get": format!("{back:?}") }),
        0.0,
    );
    let _ = vault::delete(ACC_EMPTY);

    // 7. delete.
    let (res, ms) = timed(|| vault_delete(ACC_MAIN.into()));
    r.check("vault_delete apaga (true)", res == Ok(true), json!({ "res": format!("{res:?}") }), ms);

    let (present, ms) = timed(|| cmdkey_has(&target));
    r.check("cmdkey depois do delete: ausente", !present, json!({ "present": present }), ms);

    let res = vault_get(ACC_MAIN.into());
    r.check("vault_get depois do delete: None", res == Ok(None), json!({ "res": format!("{res:?}") }), 0.0);

    let res = vault_delete(ACC_MAIN.into());
    r.check("vault_delete de novo: false (sem erro)", res == Ok(false), json!({ "res": format!("{res:?}") }), 0.0);

    // 8. Latência.
    bench(&mut r);

    // Limpeza final, conferida com cmdkey.
    for acc in ALL_ACCOUNTS {
        let _ = vault::delete(acc);
    }
    let leftovers: Vec<&str> = ALL_ACCOUNTS
        .iter()
        .copied()
        .filter(|a| cmdkey_has(&vault::target_name(a)))
        .collect();
    r.check("limpeza: nada sobrou no Credential Manager", leftovers.is_empty(), json!({ "leftovers": leftovers }), 0.0);

    let summary = json!({ "ok": r.ok, "service": vault::SERVICE, "steps": r.steps });
    println!("JSON: {summary}");
    println!("{}", if r.ok { "RESULTADO: PASSOU" } else { "RESULTADO: FALHOU" });
    if r.ok {
        0
    } else {
        1
    }
}

fn probe_in_child() -> Value {
    let exe = match std::env::current_exe() {
        Ok(p) => p,
        Err(e) => return json!({ "error": e.to_string() }),
    };
    let out = Command::new(exe).args(["--probe-get", ACC_MAIN]).output();
    let out = match out {
        Ok(o) => o,
        Err(e) => return json!({ "error": e.to_string() }),
    };
    let text = String::from_utf8_lossy(&out.stdout);
    text.lines()
        .find_map(|l| l.strip_prefix("PROBE: "))
        .and_then(|j| serde_json::from_str(j).ok())
        .unwrap_or_else(|| json!({ "error": "sem linha PROBE", "status": out.status.code() }))
}

/// Chamado num processo separado: lê a conta e compara com o valor de teste,
/// sem imprimir o valor.
pub fn probe_get(account: &str) -> i32 {
    vault::init();
    let res = vault_get(account.to_string());
    let found = matches!(res, Ok(Some(_)));
    let matches = matches!(&res, Ok(Some(v)) if v == UNICODE_VALUE);
    println!("PROBE: {}", json!({ "pid": std::process::id(), "found": found, "matches": matches }));
    if matches {
        0
    } else {
        1
    }
}

fn limits(r: &mut Run) {
    // set_password converte para UTF-16: 2560 bytes = 1280 unidades UTF-16.
    let ok_ascii = "a".repeat(1280);
    let res = vault_set(ACC_LIMIT.into(), ok_ascii.clone());
    let back = vault_get(ACC_LIMIT.into());
    r.check(
        "senha de 1280 caracteres ASCII (2560 bytes em UTF-16)",
        res.is_ok() && back == Ok(Some(ok_ascii)),
        json!({ "err": res.err() }),
        0.0,
    );

    let res = vault_set(ACC_LIMIT.into(), "a".repeat(1281));
    r.check(
        "senha de 1281 caracteres: recusada com TooLong",
        matches!(&res, Err(e) if e.starts_with("TooLong")),
        json!({ "err": res.err() }),
        0.0,
    );

    // Emoji fora do BMP ocupa 2 unidades UTF-16: 640 emojis = 1280 unidades.
    let emoji = "🔑".repeat(640);
    let res = vault_set(ACC_LIMIT.into(), emoji.clone());
    let back = vault_get(ACC_LIMIT.into());
    r.check(
        "640 emojis (1280 unidades UTF-16) voltam iguais",
        res.is_ok() && back == Ok(Some(emoji)),
        json!({ "err": res.err() }),
        0.0,
    );

    // set_secret (bytes crus) aceita até 2560 bytes.
    let raw: Vec<u8> = (0..2560u32).map(|i| (i % 251) as u8).collect();
    let res = vault::set_secret(ACC_LIMIT, &raw);
    r.check("set_secret com 2560 bytes crus", res.is_ok(), json!({ "err": res.err() }), 0.0);
    let res = vault::set_secret(ACC_LIMIT, &[0u8; 2561]);
    r.check(
        "set_secret com 2561 bytes: recusado com TooLong",
        matches!(&res, Err(e) if e.starts_with("TooLong")),
        json!({ "err": res.err() }),
        0.0,
    );
    let _ = vault::delete(ACC_LIMIT);
}

fn bench(r: &mut Run) {
    const N: usize = 50;
    let (mut set, mut get, mut del) = (vec![], vec![], vec![]);
    for i in 0..N {
        let v = format!("bench {i} ✓");
        let (a, ms) = timed(|| vault_set(ACC_BENCH.into(), v.clone()));
        set.push(ms);
        let (b, ms2) = timed(|| vault_get(ACC_BENCH.into()));
        get.push(ms2);
        let (c, ms3) = timed(|| vault_delete(ACC_BENCH.into()));
        del.push(ms3);
        if a.is_err() || b != Ok(Some(v)) || c != Ok(true) {
            r.check("bench: ciclo set/get/delete", false, json!({ "i": i }), 0.0);
            return;
        }
    }
    for v in [&mut set, &mut get, &mut del] {
        v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    }
    let stats = |v: &Vec<f64>| json!({ "p50": percentile(v, 0.5), "p95": percentile(v, 0.95), "max": percentile(v, 1.0) });
    r.check(
        &format!("bench: {N} ciclos set/get/delete"),
        true,
        json!({ "set_ms": stats(&set), "get_ms": stats(&get), "delete_ms": stats(&del) }),
        0.0,
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `cargo test`: o mesmo ciclo pelos comandos Tauri, numa conta própria.
    #[test]
    fn set_get_delete_roundtrip() {
        let acc = "spike-cargo-test";
        let target = vault::target_name(acc);
        let _ = vault_delete(acc.into());

        vault_set(acc.into(), UNICODE_VALUE.into()).expect("set");
        assert!(cmdkey_has(&target), "cmdkey deveria listar {target}");
        assert_eq!(vault_get(acc.into()), Ok(Some(UNICODE_VALUE.to_string())));

        assert_eq!(vault_delete(acc.into()), Ok(true));
        assert!(!cmdkey_has(&target), "cmdkey não deveria listar {target}");
        assert_eq!(vault_get(acc.into()), Ok(None));
        assert_eq!(vault_delete(acc.into()), Ok(false));
    }
}
