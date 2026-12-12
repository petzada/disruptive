# Spec M0: fundação

ADRs: 0001, 0002, 0008, 0009. Cada seção é um épico, e cada item numerado é uma issue (uma PR).

## E0.1 Monorepo e CI

**0.1.1 Bootstrap do monorepo**
- `package.json` na raiz com `workspaces: ["apps/*", "packages/*"]` e `packageManager: "bun@<versão estável atual>"`.
- Scripts na raiz: `dev`, `build`, `check` (`typecheck` + `lint` + `test`), `typecheck`, `lint`, `format` e `test`.
- `tsconfig.base.json` estrito (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`), herdado por cada pacote.
- `biome.json` com formatação e lint, incluindo a regra que proíbe desestruturar props em arquivos `.tsx` (regra do Biome ou um script `scripts/lint-solid.ts` no `check`).
- Pastas vazias com `package.json` e um `index.ts` mínimo: `apps/{desktop,web,ade-server}` e `packages/{contracts,ui,tokens,i18n,shared}`.
- **Aceite:** `bun install` e `bun run check` passam num clone limpo.

**0.1.2 CI de PR**
- `.github/workflows/ci.yml` em `pull_request` e em `push` na `main`: instala o Bun, `bun install --frozen-lockfile`, `bun run check` e `bun run build` (web e ade-server), em `ubuntu-latest` e `windows-latest`.
- **Aceite:** uma PR com erro de tipo fica vermelha, e a mesma PR corrigida fica verde.

**0.1.3 Proteção e modelos de PR e issue**
- `.github/pull_request_template.md` com: link da spec, critérios de aceite marcados e o que foi portado (para o `THIRD_PARTY_NOTICES`).
- `.github/ISSUE_TEMPLATE/{tarefa,bug}.md`.
- A proteção da `main` é configurada à mão (checklist no README do `.github`).
- **Aceite:** os modelos aparecem ao abrir PR e issue.

## E0.2 Tokens, i18n e base de UI

**0.2.1 `packages/tokens`**
- Copia `design/tokens.css` e exporta `tokens.css`.
- `tokens.ts` com os nomes das variáveis, tipados, gerado por `scripts/gen-tokens.ts`.
- Os temas claro e escuro usam `[data-theme]`, como em `design/`.
- **Aceite:** `apps/web` importa os tokens e troca de tema sem recarregar.

**0.2.2 `packages/i18n`**
- `pt-BR.json` e `en.json`.
- `createI18n()` para Solid: um sinal do idioma e `t(chave, vars)` com interpolação e plural via `Intl.PluralRules`.
- Formatadores de data, hora, número e moeda via `Intl`.
- Teste: todo par de arquivos tem as mesmas chaves.
- **Aceite:** o teste falha se uma chave faltar em `en.json`.

**0.2.3 `packages/ui`: peças base**
- Implementar em Solid, seguindo `design/guide-*.html` e `design/components.css`:
  - Button (variantes e tamanhos do guia);
  - IconButton, Input, Textarea, Select (Kobalte), Checkbox, Switch, Tooltip, Menu (Kobalte), Dialog (Kobalte), Tabs, Badge, Avatar, Kbd, Spinner, Toast;
  - ScrollArea, SplitPane (redimensionável, com o tamanho salvo).
- Ícones: `@tabler/icons-solidjs` (ou SVG equivalente).
- Uma página `apps/web/src/dev/gallery.tsx` (só em dev) mostra todas as peças, nos dois temas.
- **Aceite:** a galeria bate com `design/guide-components.html` (verificação visual) e tudo funciona por teclado.

**0.2.4 `apps/web`: casca**
- Vite + Solid + `@solidjs/router`.
- Layout da tela 01:
  - sidebar esquerda (vazia, com "Novo projeto");
  - área central;
  - painel direito recolhível;
  - painel inferior recolhível (`Ctrl+J`).
- Barra de título própria (a janela do Tauri é sem moldura), com controles de janela no Windows.
- Tema conforme o sistema, com opção manual. Idioma conforme o sistema (pt-BR padrão).
- **Aceite:** `bun run dev` abre a casca no navegador. Os painéis abrem e fecham, e os tamanhos persistem.

## E0.3 Shell Tauri e sidecar

**0.3.1 `apps/desktop`**
- Tauri 2 carregando `apps/web` (dev server em dev e `dist` no build).
- Janela sem moldura, com o tamanho e a posição lembrados. Bandeja com "Abrir" e "Sair".
- **Fechar esconde na bandeja (1.8.5):** fechar a janela principal (o X ou `Alt+F4`) só a esconde; o app, o sidecar e os turnos seguem rodando. "Abrir" e o clique esquerdo no ícone da bandeja trazem a janela de volta e dão foco. "Sair" encerra de verdade (para o sidecar e a árvore dele). Na primeira vez que a janela se esconde (uma vez por instalação, marcada em `%LOCALAPPDATA%\dev.disruptive.app\tray-hint-shown`), uma notificação do sistema avisa "O disruptive continua rodando na bandeja"; o texto vem da web, no idioma da interface, por `tray_set_labels {open, quit, hidden}`. O instalador de uma atualização fecha o app de verdade e para o sidecar antes.
- Deep link `disruptive://`. Notificações. Plugin keyring.
- **Aceite:** `bun run dev` na raiz abre o app nativo com a casca.

**0.3.2 Sidecar do ade-server**
- `apps/ade-server` compilado com `bun build --compile` para `disruptive-ade-x86_64-pc-windows-msvc.exe` e declarado em `externalBin`.
- Ao abrir, o Rust:
  - escolhe uma porta livre e gera um token aleatório de 32 bytes;
  - inicia o sidecar com `--port` e o token na variável de ambiente `DISRUPTIVE_ADE_TOKEN` (ver abaixo);
  - espera `GET /health` responder;
  - entrega `{port, token}` à UI por um comando Tauri.
- Ao fechar, encerra o sidecar. Se o sidecar cair, reinicia até 3 vezes e depois mostra um erro na UI.
- **Aceite:** matar o processo do sidecar faz ele voltar sozinho, e a UI reconecta.
- **Token por ambiente, não por argumento (mudança de segurança, 1.8.5):** a linha de comando de um processo é visível para os outros processos do mesmo usuário; por isso o token não vai mais em `--token`. O Rust o põe só no ambiente do processo filho (`DISRUPTIVE_ADE_TOKEN`). O ade-server lê primeiro essa variável e a apaga do `process.env` logo depois (`takeConfig` em `apps/ade-server/src/config.ts`, antes de qualquer processo filho), para que agentes, terminais e git não a herdem. `--token` e `ADE_TOKEN` ficam só como fallback de desenvolvimento. Como o `Bun.spawn` sem `env` herda o ambiente do início do processo (e não o `process.env` atual), todo `Bun.spawn` do servidor passa `env` explicitamente (um teste confere).

**0.3.3 Release por tag**
- `.github/workflows/release.yml` em tag `v*`: build no `windows-latest`, `tauri build` (`.msi` e `.exe` NSIS), o manifesto do updater (`latest.json`) e a assinatura do updater (chave nos secrets do repositório), publicados num GitHub Release.
- **Aceite:** uma tag `v0.0.1` gera o instalador. Ele instala e abre num Windows limpo, com o aviso do SmartScreen esperado.

## E0.4 ade-server: esqueleto, SQLite e RPC

**0.4.1 Esqueleto Effect no Bun**
- `@effect/platform-bun` com HTTP e WebSocket em `127.0.0.1:<port>`.
- `GET /health` (sem auth). `GET /ws?token=` faz o upgrade para RPC; token errado responde 401.
- Logs em JSON em `%LOCALAPPDATA%\disruptive\logs\ade-<data>.log`, com rotação diária e 14 dias guardados.
- **Aceite:** um teste de integração sobe o servidor, conecta com o token certo e é recusado com o errado.

**0.4.2 SQLite e migrações**
- `SqlClient` sobre `bun:sqlite` (ver `docs/08`, persistência) em `%LOCALAPPDATA%\disruptive\ade.sqlite`, com WAL.
- Migrações numeradas em `apps/ade-server/src/persistence/migrations/`.
- Tabela `events` (só de inserção) e outbox conforme `docs/contracts/ade-rpc.md` §Persistência.
- **Aceite:** abrir duas vezes não reaplica migrações, e as migrações rodam num banco vazio em teste.

**0.4.3 Contrato RPC base**
- `packages/contracts` com `RpcGroup` (effect/rpc) e `server.info` → `{version, dataDir, platform}`.
- A UI cria o cliente RPC com `{port, token}` vindo do Tauri (ou de `VITE_ADE_URL` em dev web) e mostra a versão do servidor em Ajustes › Sobre (provisório).
- Reconexão automática com backoff (até 5 s).
- **Aceite:** a UI mostra a versão. Ao reiniciar o servidor, ela reconecta sozinha.

## E0.5 Verificações técnicas (rótulo `verify`)
Cada issue termina com um comentário: o resultado, o que foi medido e a decisão (o caminho principal ou o plano B do ADR 0001).

- **0.5.1 PTY no Bun compilado** (Windows/ConPTY): abrir `pwsh`, mandar input, receber output, redimensionar e matar, a partir do binário compilado. Se falhar: `node-pty` num processo Node filho.
- **0.5.2 Busca de arquivos:** `@ff-labs/fff-node` funciona no Bun compilado? Indexar o próprio repositório em menos de 1 s. Se falhar: ripgrep embarcado.
- **0.5.3 Claude Agent SDK no Bun:** iniciar uma sessão usando o login do `~/.claude`, mandar "diga oi", receber o streaming, interromper e retomar a sessão pelo id.
- **0.5.4 Keyring no Tauri:** gravar, ler e apagar uma credencial no Credential Manager do Windows.
- **0.5.5 ghostty-web (WASM) no WebView2:** renderizar um terminal com 10 mil linhas de output sem travar (mais de 30 fps no scroll).
