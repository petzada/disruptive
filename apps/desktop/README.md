# @disruptive/desktop

Casca desktop do **disruptive** em Tauri 2. O Rust (`src-tauri`) fica fino: janela sem moldura, bandeja, deep link `disruptive://`, notificações e cofre do Windows. A interface inteira é o `apps/web`.

Spec: [`docs/specs/m0/fundacao.md`](../../docs/specs/m0/fundacao.md), E0.3 › 0.3.1.

## Comandos

| Comando | O que faz |
|---|---|
| `bun run dev` (na raiz ou aqui) | `tauri dev`: sobe o dev da web (`beforeDevCommand`) e abre o app nativo apontando para ele |
| `bun run tauri:build` | `tauri build`: builda a web e gera `.msi` e `.exe` (NSIS). Fica fora do CI de PR |
| `bun run tauri build --debug --no-bundle` | Binário de debug com a web embutida, sem instalador |
| `bun run tauri:icon` | Regera os ícones a partir de `design/brand/app-icon.svg` (apague depois o que for de Android, iOS, macOS e Store) |
| `cargo test` (em `src-tauri`) | Testes do Rust, inclusive um ciclo real no Credential Manager |

O `build` do workspace **não** roda o `tauri build`: o CI de PR builda só a web e o ade-server (e o Linux do CI nem tem as bibliotecas do WebKit).

## Combinado com a web

- Em dev, a web roda em **`http://localhost:5173`** (`devUrl`). O Tauri sobe a web com `bun run --filter @disruptive/web dev` e espera essa porta responder.
- No build, a web gera **`apps/web/dist`** (`frontendDist = ../../web/dist`), com `bun run --filter @disruptive/web build`.
- `withGlobalTauri` está desligado: a web usa `@tauri-apps/api` e os pacotes JS dos plugins.

## O que a casca entrega à web

- **Janela `main`, sem moldura**, título "disruptive". Tamanho, posição e maximizado ficam lembrados (`tauri-plugin-window-state`). A barra de título e os botões de janela são da web: as permissões `minimize`, `maximize`, `unmaximize`, `toggle-maximize`, `is-maximized`, `close` e `start-dragging` estão liberadas (e `data-tauri-drag-region` funciona).
- **Fechar a janela encerra o app.** O ícone da bandeja não segura o app aberto.
- **Bandeja** com "Abrir" e "Sair" (clique esquerdo também abre). Os rótulos nascem em pt-BR; a web manda os traduzidos com `invoke("tray_set_labels", { open, quit })`.
- **Deep link `disruptive://`**. Com o app aberto, uma segunda abertura passa o link à instância aberta (`tauri-plugin-single-instance`), que vem para a frente e emite o evento `deep-link` com `{ urls: string[] }`. O link que abriu o app a web lê com `getCurrent()` de `@tauri-apps/plugin-deep-link`. Em dev, o esquema é registrado em `HKCU` apontando para o binário de dev; no app instalado, quem registra é o instalador.
- **Notificações:** `@tauri-apps/plugin-notification` (permissão `notification:default`).
- **Cofre** (Credential Manager, serviço fixo `disruptive`, persistência local): `vault_set`, `vault_has` e `vault_delete`, todos assíncronos. O valor **não volta** ao webview (ADR 0001); quem lê é o Rust (`vault::get`), para entregar ao sidecar a partir da 0.3.2. Limite de 1280 caracteres UTF-16 por valor.

Os nomes do evento e dos comandos estão em `src/index.ts`.

## Teste de fumaça

`disruptive --smoke` abre a janela, espera o webview terminar de carregar a página e sai com código 0 (`SMOKE: PASSOU`). Se nada carregar em 60 s, sai com 1. No modo de fumaça, a instância única e o registro do deep link ficam desligados.

```sh
# com algo servindo http://localhost:5173
cd apps/desktop/src-tauri
cargo build
./target/debug/disruptive.exe --smoke
```

## Ainda não

- **Updater:** a chave pública e o endpoint vêm na 0.3.3, junto com o `release.yml`. Até lá o plugin não é registrado (ele exige a chave na configuração).
- **Sidecar do ade-server** (`externalBin`): 0.3.2.
