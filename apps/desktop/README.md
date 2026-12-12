# @disruptive/desktop

Casca desktop do **disruptive** em Tauri 2. O Rust (`src-tauri`) fica fino: janela sem moldura, bandeja, deep link `disruptive://`, notificações, cofre do Windows e o sidecar do ade-server. A interface inteira é o `apps/web`.

Spec: [`docs/specs/m0/fundacao.md`](../../docs/specs/m0/fundacao.md), E0.3 › 0.3.1, 0.3.2 e 0.3.3.

## Comandos

| Comando | O que faz |
|---|---|
| `bun run dev` (na raiz ou aqui) | `tauri dev`: sobe o dev da web (`beforeDevCommand`) e abre o app nativo apontando para ele |
| `bun run tauri:build` | `tauri build`: builda o ade-server e a web e gera `.msi` e `.exe` (NSIS) em `src-tauri/target/release/bundle/`. Fica fora do CI de PR; na tag `v*`, quem roda é o `release.yml` |
| `bun run tauri build --debug --no-bundle` | Binário de debug com a web embutida, sem instalador |
| `bun run tauri:icon` | Regera os ícones a partir de `design/brand/app-icon.svg` (apague depois o que for de Android, iOS, macOS e Store) |
| `cargo test` (em `src-tauri`) | Testes do Rust, inclusive um ciclo real no Credential Manager e um ciclo real do sidecar (matar e voltar) |

`cargo build`, `cargo clippy` e `cargo test` exigem o binário do ade-server já compilado (o `tauri-build` copia o `externalBin` para `target/<perfil>/` e falha se ele não existir). O `tauri dev` e o `tauri build` compilam antes, sozinhos. Para o `cargo` direto, rode antes `bun run --filter @disruptive/ade-server build`.

O `build` do workspace **não** roda o `tauri build`: o CI de PR builda só a web e o ade-server (e o Linux do CI nem tem as bibliotecas do WebKit).

## Combinado com a web

- Em dev, a web roda em **`http://localhost:5173`** (`devUrl`). O Tauri sobe a web com `bun run --filter @disruptive/web dev` e espera essa porta responder.
- No build, a web gera **`apps/web/dist`** (`frontendDist = ../../web/dist`), com `bun run --filter @disruptive/web build`.
- `withGlobalTauri` está desligado: a web usa `@tauri-apps/api` e os pacotes JS dos plugins.

## O que a casca entrega à web

- **Janela `main`, sem moldura**, título "disruptive". Tamanho, posição e maximizado ficam lembrados (`tauri-plugin-window-state`). A barra de título e os botões de janela são da web: as permissões `minimize`, `maximize`, `unmaximize`, `toggle-maximize`, `is-maximized`, `close` e `start-dragging` estão liberadas (e `data-tauri-drag-region` funciona).
- **Fechar a janela esconde na bandeja.** O app, o sidecar e os turnos seguem rodando; "Sair" na bandeja encerra de verdade. Na primeira vez (por instalação), uma notificação avisa que o app continua na bandeja.
- **Bandeja** com "Abrir" e "Sair" (clique esquerdo também abre). Os rótulos e o texto do aviso nascem em pt-BR; a web manda os traduzidos com `invoke("tray_set_labels", { open, quit, hidden })`.
- **Deep link `disruptive://`**. Com o app aberto, uma segunda abertura passa o link à instância aberta (`tauri-plugin-single-instance`), que vem para a frente e emite o evento `deep-link` com `{ urls: string[] }`. O link que abriu o app a web lê com `getCurrent()` de `@tauri-apps/plugin-deep-link`. Em dev, o esquema é registrado em `HKCU` apontando para o binário de dev; no app instalado, quem registra é o instalador.
- **Notificações:** `@tauri-apps/plugin-notification` (permissão `notification:default`).
- **Cofre** (Credential Manager, serviço fixo `disruptive`, persistência local): `vault_set`, `vault_has` e `vault_delete`, todos assíncronos. O valor **não volta** ao webview (ADR 0001); quem lê é o Rust (`vault::get`), para entregar ao sidecar a partir da 0.3.2. Limite de 1280 caracteres UTF-16 por valor.

Os nomes dos eventos e dos comandos estão em `src/index.ts`.

## Sidecar do ade-server

O `apps/ade-server` é compilado com `bun build --compile` para `apps/ade-server/dist/disruptive-ade-x86_64-pc-windows-msvc.exe` (fora do git) e declarado em `bundle.externalBin` como `../../ade-server/dist/disruptive-ade` (caminho base, sem o triple). O `beforeDevCommand` e o `beforeBuildCommand` rodam o build do ade-server antes da web. O Tauri copia o binário para o lado do executável do app como `disruptive-ade.exe`, em dev (`target/debug/`) e no instalador.

**Como sobe.** Ao abrir, o Rust (`src/sidecar.rs`):

1. escolhe uma porta livre (bind em `127.0.0.1:0` e solta);
2. gera um token de 32 bytes aleatórios do sistema, em hex;
3. inicia `disruptive-ade.exe --port <p>` com o token só no ambiente do filho (`DISRUPTIVE_ADE_TOKEN`, nunca na linha de comando; o servidor apaga a variável logo depois de ler) e `NODE_ENV=production` (o servidor exige o token e não imprime a URL de conexão), sem janela de console, stdout descartado e stderr repassado ao stderr do app com o token trocado por `<oculto>`;
4. faz polling de `GET /health` a cada 100 ms, por até 15 s;
5. guarda `{ port, token }` e emite `ade-ready` com eles.

Usamos `std::process::Command` com o caminho ao lado do executável, e não o `tauri-plugin-shell`: precisamos do handle do processo para pô-lo num Job Object, e o plugin de shell não traz nada além disso (e abriria uma permissão de shell que o webview não precisa).

**O que a web recebe.**

- Comando `ade_connection` → `{ port, token }`. Se a UI chamar cedo, ou durante um reinício, ele espera o sidecar ficar pronto (até 75 s). Se o sidecar desistiu, rejeita com o motivo.
- Evento `ade-ready` com `{ port, token }`, a cada vez que o sidecar fica pronto, na abertura e depois de cada reinício. **A porta e o token mudam a cada reinício**: o cliente RPC (0.4.3) reconecta com os dados do evento.
- Evento `ade-failed` com `{ reason }`, quando o sidecar desistiu. A tela de erro é da 0.2.4.

**Quedas e reinício.** Se o processo sai, o supervisor reinicia com porta e token novos, com backoff de 500 ms, 1 s e 2 s. Depois de 3 reinícios seguidos sem sucesso, desiste e emite `ade-failed`. Uma partida que não responde o `/health` em 15 s, ou que sai antes, também conta como falha. **O contador zera** quando o sidecar fica pronto e de pé por 60 s: uma queda depois disso conta como a primeira de novo.

**Ao sair** ("Sair" na bandeja). No `RunEvent::Exit`, o app encerra o sidecar. Cada partida do sidecar fica num Job Object do Windows com `KILL_ON_JOB_CLOSE`: quando o handle fecha (ao encerrar, quando o processo cai, ou quando o próprio app morre de repente), o Windows mata a árvore inteira. Nada fica órfão.

**Dados.** Sem `--data-dir`, o servidor usa `%LOCALAPPDATA%\disruptive`.

**Logs.** As linhas `sidecar: ...` no stderr do app têm pid, porta e motivo, nunca o token. O `Debug` de `Connection` esconde o token.

## Teste de fumaça

`disruptive --smoke` abre a janela, espera o webview terminar de carregar a página e sai com código 0 (`SMOKE: PASSOU`). Se nada carregar em 60 s, sai com 1. No modo de fumaça, a instância única e o registro do deep link ficam desligados.

```sh
# com algo servindo http://localhost:5173
cd apps/desktop/src-tauri
cargo build
./target/debug/disruptive.exe --smoke
```

### Fumaça do sidecar

`disruptive --smoke-sidecar` sobe o app, espera o `/health` do sidecar, mata o processo dele com `taskkill /F`, confirma que ele volta com `/health` ok, token novo e o evento `ade-ready` com os dados novos, e sai com 0 (`SMOKE-SIDECAR: PASSOU`). Qualquer falha sai com 1. Usa uma pasta de dados temporária, apagada no fim. Não precisa da web servindo.

```sh
bun run --filter @disruptive/ade-server build
cd apps/desktop/src-tauri
cargo build
./target/debug/disruptive.exe --smoke-sidecar
```

## Release

Uma tag `vX.Y.Z` roda o `.github/workflows/release.yml`, que grava a versão da tag no `tauri.conf.json` e no `package.json` (`scripts/release-version.ts`), gera o `.msi` e o `-setup.exe` e os publica num GitHub Release. A versão no repositório fica em `0.0.1`; quem manda é a tag. Passo a passo, chave do updater e como testar: [`.github/README.md`](../../.github/README.md#release).

O bundle não liga `createUpdaterArtifacts` no `tauri.conf.json`: o CI liga por `--config`, junto com `plugins.updater` (o bundler exige a `pubkey` quando gera os artefatos do updater), só quando a chave existe (secret `TAURI_SIGNING_PRIVATE_KEY` e variável `TAURI_UPDATER_PUBKEY`). O `tauri build` local continua funcionando sem chave.

Com o repositório privado, o updater usa um token de leitura embutido em tempo de compilação (`DISRUPTIVE_UPDATER_TOKEN`, secret `UPDATER_GITHUB_TOKEN` no release; `src/updater_private.rs`). Com ele, a web chama `updater_private`, `updater_check`, `updater_download`, `updater_install` e `updater_close` em vez do `check()` do plugin; o token nunca sai do Rust. Sem ele, vale o endpoint público da configuração.

## Ainda não

- **Updater no app:** o `release.yml` já gera as assinaturas e o `latest.json` quando a chave existe, mas o `tauri-plugin-updater` só é registrado na 1.8.3, com a chave pública e o endpoint (ele exige a `pubkey` na configuração, e a chave ainda não foi criada). Ver [`.github/README.md`](../../.github/README.md#release).
- **Recursos ao lado do sidecar:** o fff-node (`spikes/0.5.2-fff/RESULTADO.md`) vai precisar de um `node_modules/` ao lado do `disruptive-ade.exe` como `bundle.resources`, com o caminho passado ao sidecar por variável de ambiente. Entra quando o ade-server passar a usar o fff (M1). O mesmo vale para o `pathToClaudeCodeExecutable` do Claude Agent SDK (`spikes/0.5.3-claude-sdk/RESULTADO.md`): o sidecar já pode receber variáveis de ambiente do Rust.
