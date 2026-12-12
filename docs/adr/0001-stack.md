# ADR 0001: stack e estrutura do repositório

- **Status:** aceito em 2026-12-11. Substitui `docs/04-stack.md`.
- **Origem:** `docs/07-decisoes-rodada-2.md`, seções B, C e J.

## Decisão

| Camada | Escolha |
|---|---|
| Licença | AGPL-3.0-only |
| Repositório | Monorepo privado `petzada/disruptive`, com workspaces do Bun |
| Runtime | Bun (versão fixada em `package.json#packageManager`) |
| Lint e formatação | Biome, mais as regras de Solid (ver "Regras de Solid") |
| Testes | `bun test`. Playwright só quando um E2E for pedido |
| UI | SolidJS + Vite, com roteador `@solidjs/router` e primitivas acessíveis do Kobalte |
| Estilo | CSS com os tokens de `packages/tokens` (vêm de `design/tokens.css`) e `design/components.css` como base. Sem Tailwind |
| Shell desktop | Tauri 2 com Rust fino: janela, bandeja, updater, deep links, notificações, cofre do Windows e gerência do sidecar |
| Servidor da ADE (PC) | Bun + Effect 4 (`@effect/platform-bun`), compilado com `bun build --compile` e embarcado como sidecar do Tauri |
| Banco da ADE | SQLite via `bun:sqlite` atrás de um `SqlClient` do Effect. Eventos só de inserção, projeções e outbox, no modelo do T3 |
| Contrato UI ↔ ADE | `effect/rpc` sobre WebSocket local (ADR 0003 e `docs/contracts/ade-rpc.md`) |
| Servidor dos bots (VPS, M2) | Bun + Hono + Drizzle + Postgres 17 com pgvector |
| Contrato UI ↔ bots (M2) | HTTP (Hono) + WebSocket de eventos, no modelo do agentes.chat |
| Terminal | ghostty-web (WASM) na UI e PTY no servidor da ADE |
| Diff e árvore de arquivos | `@pierre/diffs` e `@pierre/trees`, só os núcleos sem framework |
| Ícones | Tabler (outline) |
| Fontes | Geist e Geist Mono, empacotadas no app |

## Estrutura

```
apps/
  desktop/        Tauri 2 (src-tauri em Rust; carrega apps/web)
  web/            UI Solid (desktop agora; PWA da VPS no M2)
  ade-server/     servidor local da ADE (sidecar)
  bots-server/    M2
  runner/         M2
  extension/      M5
packages/
  contracts/      schemas e RPC (Effect Schema)
  ui/             componentes Solid do design system
  tokens/         tokens.css e tokens.ts
  i18n/           pt-BR.json, en.json e o helper t()
  shared/         utilitários sem UI (git, paths, ids)
design/           referência visual aprovada (não é código do app)
docs/             decisões, ADRs, specs e roadmap
```

## Regras de Solid
1. Nunca desestruturar props.
2. Listas com `<For>` ou `<Index>`, condicionais com `<Show>` ou `<Switch>`.
3. Estado compartilhado em `createStore` ou contexto.
4. Derivar com `createMemo`. `createEffect` só para efeitos externos.
5. Componentes de `packages/ui` não buscam dados: recebem props e emitem eventos.

## A verificar no M0
Cada item fecha uma issue do M0. Se a verificação falhar, o plano B já está decidido:
- **PTY no Bun compilado:** usar a API de terminal do Bun. **Plano B:** `node-pty` num processo Node mínimo, filho do sidecar.
  - **Verificado (#19, Bun 1.4.5, Windows 11):** funciona pelo ConPTY a partir do binário compilado. Fica o caminho principal. Cuidados no adaptador: `proc.kill()` mata só o shell, então matar a árvore (`taskkill /T /F`) e depois `terminal.close()`; o fim do processo vem de `proc.exited`, não do callback `exit` do terminal; procurar `pwsh` e cair para `powershell.exe`. Detalhes em `spikes/0.5.1-pty/RESULTADO.md`.
- **`@ff-labs/fff-node` no Bun:** **plano B:** busca com ripgrep (`rg`) embarcado.
  - **Verificado (#20, Bun 1.4.5, Windows 11):** funciona no binário compilado e fica o caminho principal. Indexa o repositório em ~62 ms (35 mil arquivos em ~230 ms) e busca em menos de 1 ms. A `fff_c.dll` não vai para dentro do .exe: o fff-node e as peças nativas dele vão em `node_modules/`, ao lado do sidecar (resources do Tauri), e são carregados por caminho absoluto. Detalhes em `spikes/0.5.2-fff/RESULTADO.md`.
- **Effect 4 com `@effect/platform-bun`** e `bun:sqlite`: **plano B:** adaptar o `nodeSqliteClient` do T3 para `bun:sqlite`.
- **Sidecar no Tauri 2 em Windows** (start, stop e restart com o app): obrigatório, sem plano B.
- **Claude Agent SDK no Bun compilado:** o SDK lança o CLI do Claude Code como processo filho. **Plano B:** embarcar o `claude.exe` do SDK ao lado do sidecar.
  - **Verificado (#21, Bun 1.4.5, SDK 0.3.346, Windows 11):** funciona no Bun e no binário compilado (login de `~/.claude`, streaming, interrupt e resume) e fica o caminho principal. No compilado o SDK não acha o CLI sozinho, então o sidecar sempre passa `pathToClaudeCodeExecutable` com o Claude Code instalado (mínimo 2.1.326; ver ADR 0003). Detalhes em `spikes/0.5.3-claude-sdk/RESULTADO.md`.
- **Cofre do Windows pelo Tauri** (plugin `keyring` ou `stronghold`): usar `keyring`, que é o Credential Manager do Windows.
  - **Verificado (#22, Tauri 2.13, Windows 11):** gravar, ler e apagar funciona, com unicode intacto e a credencial sobrevivendo a fechar e reabrir o app. Fica o caminho principal, mas sem plugin: três comandos Tauri próprios sobre `keyring-core` 1.1 + `windows-native-keyring-store` 1.1 (o `keyring` v4 virou só um "tudo em um" para CLI, e os plugins de keyring para Tauri não são confiáveis). Cuidados: limite de 2560 bytes por credencial (a senha vai em UTF-16, então 1280 caracteres), por isso o cache do Vault guarda no cofre só a chave e o conteúdo cifrado num arquivo; comandos `async`, porque uma chamada pode levar até ~1 s; persistência `Local`; serviço fixo no Rust e o segredo não volta para o webview. Detalhes em `spikes/0.5.4-keyring/RESULTADO.md`.
- **ghostty-web (WASM) no WebView2:** 10 mil linhas sem travar, mais de 30 fps no scroll. **Plano B:** xterm.js com o addon WebGL.
  - **Verificado (#23, WebView2 156.0.4314.58, Tauri 2, Windows 11):** passa e fica o caminho principal. Com o `ghostty-vt.wasm` pronto do T3 (756 KB, MIT), as 10 mil linhas são processadas e pintadas em 26 a 42 ms e o scroll fica em ~60 fps (p5 59,5 fps), sem long tasks. O xterm.js 6 + WebGL também passa (60 fps), mas leva 120 a 270 ms na escrita e usa 2 a 3 vezes mais memória. No porte, subir o scrollback do adaptador (10 MB guardam só ~7.800 linhas de tela; 64 MB guardam todas). Detalhes em `spikes/0.5.5-ghostty/RESULTADO.md`.

## Consequências
- Nenhuma referência é host. Tudo o que vier de fora é portado e registrado em `THIRD_PARTY_NOTICES.md`.
- A UI das referências (React) não é reaproveitada, e as telas seguem `design/`.
- O desktop é só para Windows no MVP. macOS e Linux ficam para depois, sem mudança de stack.
