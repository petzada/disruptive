// Spike 0.5.4: UI mínima. Chama os comandos Tauri `vault_set`, `vault_get` e
// `vault_delete` pelo IPC do WebView2.
const { invoke } = window.__TAURI__.core;

// Mesmo valor de `selftest::UNICODE_VALUE`, digitado aqui de novo de propósito:
// o teste compara o que a UI mandou com o que volta, depois de reabrir o app.
const UNICODE_VALUE = 'valor-de-teste: ação, coração, pão, ñ, ü, 日本語, 🔑, ✓, "aspas" e \\barra';
const IPC_ACCOUNT = "spike-ipc";

const $ = (id) => document.getElementById(id);
const log = (line) => {
  $("log").textContent += `${line}\n`;
};

async function timed(fn) {
  const t = performance.now();
  try {
    const value = await fn();
    return { ok: true, value, ms: Math.round((performance.now() - t) * 100) / 100 };
  } catch (err) {
    return { ok: false, error: String(err), ms: Math.round((performance.now() - t) * 100) / 100 };
  }
}

// Fase 1: grava pela UI, lê de volta e confere no cmdkey. O app sai com a credencial gravada.
async function ipcSet() {
  const steps = [];
  await invoke("vault_delete", { account: IPC_ACCOUNT }).catch(() => {});
  const set = await timed(() => invoke("vault_set", { account: IPC_ACCOUNT, value: UNICODE_VALUE }));
  steps.push({ step: "vault_set via IPC", ok: set.ok, ms: set.ms, error: set.error });
  const get = await timed(() => invoke("vault_get", { account: IPC_ACCOUNT }));
  steps.push({ step: "vault_get via IPC == valor", ok: get.ok && get.value === UNICODE_VALUE, ms: get.ms });
  const present = await invoke("spike_cmdkey", { account: IPC_ACCOUNT });
  steps.push({ step: "cmdkey: presente", ok: present === true });
  return steps;
}

// Fase 2 (app reaberto): lê o que a fase 1 gravou, apaga e confere.
async function ipcVerify() {
  const steps = [];
  const get = await timed(() => invoke("vault_get", { account: IPC_ACCOUNT }));
  steps.push({ step: "vault_get depois de reabrir == valor", ok: get.ok && get.value === UNICODE_VALUE, ms: get.ms });
  const del = await timed(() => invoke("vault_delete", { account: IPC_ACCOUNT }));
  steps.push({ step: "vault_delete via IPC (true)", ok: del.ok && del.value === true, ms: del.ms });
  const after = await timed(() => invoke("vault_get", { account: IPC_ACCOUNT }));
  steps.push({ step: "vault_get depois do delete (null)", ok: after.ok && after.value === null, ms: after.ms });
  const present = await invoke("spike_cmdkey", { account: IPC_ACCOUNT });
  steps.push({ step: "cmdkey: ausente", ok: present === false });
  return steps;
}

async function main() {
  const info = await invoke("spike_mode");
  $("service").textContent = info.service;

  if (info.mode === "set" || info.mode === "verify") {
    const steps = info.mode === "set" ? await ipcSet() : await ipcVerify();
    for (const s of steps) log(`${s.ok ? "OK  " : "FAIL"} ${s.step}`);
    await invoke("spike_report", {
      report: { phase: info.mode, ok: steps.every((s) => s.ok), steps, userAgent: navigator.userAgent },
    });
    return;
  }

  $("set").addEventListener("click", async () => {
    const r = await timed(() => invoke("vault_set", { account: $("account").value, value: $("value").value }));
    log(r.ok ? `gravado (${r.ms} ms)` : `erro: ${r.error}`);
  });
  $("get").addEventListener("click", async () => {
    const r = await timed(() => invoke("vault_get", { account: $("account").value }));
    if (!r.ok) return log(`erro: ${r.error}`);
    const same = r.value === $("value").value;
    log(r.value === null ? "não existe" : `lido (${r.ms} ms), igual ao campo: ${same}`);
  });
  $("delete").addEventListener("click", async () => {
    const r = await timed(() => invoke("vault_delete", { account: $("account").value }));
    log(r.ok ? `apagado: ${r.value} (${r.ms} ms)` : `erro: ${r.error}`);
  });
}

main().catch((err) => log(`erro: ${err}`));
