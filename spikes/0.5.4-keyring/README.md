# Spike 0.5.4: keyring no Tauri 2 (Credential Manager do Windows)

Verifica se um app Tauri 2 mínimo consegue gravar, ler e apagar uma credencial no Credential Manager do Windows, com três comandos Tauri próprios (`vault_set`, `vault_get`, `vault_delete`) sobre o crate `keyring-core` + `windows-native-keyring-store`. Issue #22, spec `docs/specs/m0/fundacao.md` (E0.5), ADR `docs/adr/0001-stack.md`.

O resultado e a decisão estão em [`RESULTADO.md`](./RESULTADO.md).

## Como rodar

Requer Windows 10/11 x64, Rust 1.92+ (testado com 1.100.1) e o WebView2 (já vem no Windows 11). Não usa o CLI do Tauri nem Node/Bun: é só `cargo`.

```powershell
cd spikes/0.5.4-keyring/src-tauri
cargo build --release
$exe = ".\target\release\keyring-spike.exe"

# 1. Self-test sem janela: os mesmos comandos, conferidos com cmdkey. Sai com 0 se passar.
& $exe --self-test

# 2. Teste pelo webview (IPC real do WebView2), em duas aberturas do app:
& $exe --ipc-test=set      # a UI grava pela IPC, lê de volta, confere no cmdkey e fecha
cmdkey /list:spike-ipc.disruptive-spike-keyring   # a entrada continua lá
& $exe --ipc-test=verify   # app reaberto: lê o mesmo valor, apaga, confere que sumiu

# 3. cargo test: o mesmo ciclo set/get/delete + cmdkey, numa conta própria
cargo test --release

# 4. Manual: abre a janela com campos de conta e valor
& $exe
```

Tudo usa o serviço de teste `disruptive-spike-keyring`. No Credential Manager, o alvo é `<conta>.disruptive-spike-keyring` (credencial genérica, persistência "máquina local"). O self-test e a fase `verify` apagam o que gravaram. **Não grave segredo real.**

Para conferir à mão: `cmdkey /list:<conta>.disruptive-spike-keyring` (ou o Gerenciador de Credenciais › Credenciais do Windows › Credenciais genéricas).

## O que tem aqui

| Arquivo | O que faz |
|---|---|
| `src-tauri/src/vault.rs` | Acesso ao cofre: registra o store do Windows uma vez, serviço fixo, `set`/`get`/`delete`, erros sem ecoar o valor |
| `src-tauri/src/commands.rs` | Os três comandos Tauri |
| `src-tauri/src/selftest.rs` | `--self-test`, `--probe-get` (leitura num processo novo) e o `cargo test` |
| `src-tauri/src/lib.rs` | Monta o app Tauri e os comandos de apoio do teste pelo webview |
| `ui/` | HTML e JS sem build, com `withGlobalTauri` |

O binário é de subsistema console de propósito, para imprimir o resultado. `target/` e `gen/` não são versionados.
