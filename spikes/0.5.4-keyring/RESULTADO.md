# Resultado: spike 0.5.4, keyring no Tauri 2 (Credential Manager do Windows)

**Decisão: caminho principal, com um ajuste de crate.** Gravar, ler e apagar no Credential Manager do Windows funciona a partir de um app Tauri 2, com três comandos próprios sobre **`keyring-core` 1.1 + `windows-native-keyring-store` 1.1** (a família do crate `keyring`, hoje na v4). Nenhum plugin Tauri de keyring é usado.

## Ambiente

| Item | Valor |
|---|---|
| SO | Windows 11 Pro, build 26300, x64 (em pt-BR) |
| Rust | 1.100.1 (cargo 1.100.1) |
| Tauri | `tauri` 2.13.0, `tauri-build` 2.8.0, `wry` 0.58.2, `webview2-com` 0.39.1 |
| WebView2 | Edge 156 (do próprio Windows) |
| Cofre | `keyring-core` 1.1.0 + `windows-native-keyring-store` 1.1.0 |
| Binário | `cargo build --release`, ~11 MB |
| Data | 2026-12-12 |

## Escolha do crate

| Opção | Situação em dez/2026 | Veredito |
|---|---|---|
| `tauri-plugin-keyring` 0.1.0 | Uma versão só (dez/2024), sem repositório no crates.io | Não usar |
| `tauri-plugin-keyring-store` 0.3.2 | Um mantenedor, poucos downloads, traz cripto própria (`iota-crypto`) e uma API "estilo Stronghold" que não pedimos | Não usar |
| `keyring` 3.6.3 (`windows-native`) | Linha antiga, substituída pela v4 | Não usar em código novo |
| `keyring` 4.2.0 | Agora é só um "tudo em um" para CLI e exemplos. A própria documentação diz que apps devem usar `keyring-core` e o store da plataforma | Não usar direto |
| **`keyring-core` 1.1 + `windows-native-keyring-store` 1.1** | Mesma organização (open-source-cooperative), ativos, MIT/Apache-2.0, milhões de downloads | **Usar** |

Três comandos próprios (cerca de 100 linhas de Rust) cobrem o que precisamos e deixam o controle de quem pode ler o quê com o app, e não com um plugin de terceiro.

## O que foi medido

Três provas, todas sem interação humana:

1. **`--self-test`** (sem janela; chama as mesmas funções dos comandos Tauri e confere por fora com `cmdkey /list:<alvo>`). 5 execuções, todas **PASSOU**.
2. **`--ipc-test=set` e depois `--ipc-test=verify`** (o app de verdade, com WebView2, chamando os comandos pela IPC; o app fecha sozinho no fim de cada fase). **PASSOU** nas duas fases.
3. **`cargo test --release`**: ciclo set/get/delete + `cmdkey`. **PASSOU**.

| Verificação | Resultado |
|---|---|
| `cmdkey` antes do set | Ausente (`* NENHUM *`) |
| `vault_set` | OK. 15 a 40 ms em geral; um caso isolado de ~1 s |
| `cmdkey` depois do set | Presente: `Destino: spike-selftest.disruptive-spike-keyring`, `Tipo: Genérico`, `Persistência de máquina local` |
| Atributos | `persistence = Local`, `username = <conta>` |
| `vault_get` devolve o mesmo valor | OK, bytes iguais. Valor com acentos, `ñ`, `ü`, CJK, emoji (fora do BMP), aspas e barra invertida (69 caracteres, 87 bytes UTF-8) |
| Sobrevive ao fim do processo | OK: um processo novo (`--probe-get`) lê o mesmo valor |
| Sobrevive a fechar e reabrir o app | OK: a fase `set` grava pela UI e fecha; a fase `verify`, num app reaberto, lê o mesmo valor pela IPC |
| Sobrescrever | OK |
| Valor vazio | Aceito; volta `""` |
| `vault_delete` | OK, devolve `true`; `cmdkey` mostra ausente; `vault_get` devolve `None` |
| Apagar o que não existe | Devolve `false`, sem erro |
| Limpeza | Nada do serviço de teste sobrou no Credential Manager |

**Latência** (50 ciclos set/get/delete por execução, 5 execuções):

| Operação | p50 | p95 | Máximo |
|---|---|---|---|
| set | 24 a 45 ms | 49 a 253 ms | 0,17 a 0,77 s |
| get | 7 a 11 ms | 14 a 200 ms | 0,2 a 1,1 s |
| delete | 0,5 a 0,8 ms | 0,9 a 8 ms | até 56 ms |

Pela IPC, a primeira chamada (`vault_set`, ainda na carga da página) levou ~650 ms; as seguintes, 4 a 50 ms. A máquina estava com outras compilações rodando, então os picos são ruído, mas mostram que a chamada pode demorar.

## Achados que a 0.3.1 precisa tratar

1. **Limite de tamanho: 2560 bytes por credencial.** O `set_password` grava em UTF-16, então a senha tem no máximo **1280 unidades UTF-16** (1280 caracteres ASCII, 640 emojis). Acima disso dá `TooLong`. Com `set_secret` (bytes crus), o limite é 2560 bytes. Tokens grandes (JWT, OAuth com refresh, `env_bundle`) podem passar disso. Para o cache do Vault (ADR 0005), **guardar no Credential Manager só uma chave de 32 bytes** e deixar o cache cifrado (AES-256-GCM) num arquivo do app.
2. **Comandos assíncronos.** Comando Tauri síncrono roda na thread principal, e uma chamada ao cofre pode levar até ~1 s. Na 0.3.1, os comandos devem ser `async` (ou usar `spawn_blocking`) para não travar a janela.
3. **Persistência `Local`.** O store usa `Enterprise` por padrão (a credencial acompanha perfil móvel de domínio). Usar o modificador `persistence = Local`, como no spike: o segredo fica só nesta máquina.
4. **Serviço fixo no Rust.** A UI escolhe só a conta, nunca o serviço, para o webview não conseguir ler credenciais de outros apps. O alvo fica `<conta>.<serviço>`; na 0.3.1, usar o serviço `disruptive` e considerar `service_no_divider` para evitar colisão de nomes com `.`.
5. **Segredo não volta para o webview em produção.** O `vault_get` do spike devolve o valor à UI para provar o ciclo. No app, o segredo deve ficar no Rust ou ir direto ao sidecar (ADR 0005: nunca em logs nem no contexto do modelo). A UI só precisa saber se existe.
6. **Erros sem o valor.** Alguns erros do `keyring-core` (`BadEncoding`, `BadDataFormat`) carregam os bytes lidos. O spike converte os erros sem ecoar esses bytes; a 0.3.1 deve fazer o mesmo antes de logar ou mandar ao Sentry.
7. **Registrar o store uma vez.** `keyring_core::set_default_store(windows_native_keyring_store::Store::new()?)` no início do app (num `Once`), antes de qualquer `Entry`.
8. **Ruído do WebView2 no console.** Ao fechar, o WebView2 imprime `Failed to unregister class Chrome_WidgetWin_0. Error = 1412`. É inofensivo e não afeta o resultado.

## Decisão

Seguir com o **caminho principal** do ADR 0001 (cofre do Windows = Credential Manager), trocando "plugin `keyring`" por **comandos Tauri próprios sobre `keyring-core` + `windows-native-keyring-store`**. Sem `stronghold` e sem plugin de terceiro. O ADR 0001 foi atualizado com a verificação.

## Fora do escopo

- macOS e Linux (os stores `apple-native-keyring-store` e de Secret Service existem na mesma família, mas não foram testados).
- Comandos `async` e o caminho "segredo direto para o sidecar" (ficam para a 0.3.1).
- Comportamento com perfil móvel de domínio ou com o Credential Guard ligado.
- O cache cifrado do Vault em si (M2).
