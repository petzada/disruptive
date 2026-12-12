# ADR 0001: stack do Reinvent (codinome)

> **Substituído** pelo ADR `adr/0001-stack.md` (2026-12-11). Fica só como histórico.

**Status:** proposto em 2026-12-03, a partir de `02-decisoes.md` e da revisão adversarial `03-revisao-adversarial.md`.

## Decisão

| Camada | Escolha | De onde vem |
|---|---|---|
| Licença | AGPL-3.0-only | Compatível com MIT (T3), Apache (OpenBot v0.1.11) e AGPL-only (agentes.chat) |
| Shell desktop | Tauri 2, com Rust fino: janela, bandeja, updater, deep links, notificações e gerência dos sidecars | Modelo do agentes.chat (ADR 0036/0066 dele) |
| UI | SolidJS + Tailwind 4 + Kobalte. A mesma UI serve o desktop e a web | Linhagem do OpenBot v0.1.11, telas da ADE redesenhadas a partir do T3 |
| Servidor | Bun compilado (`bun build --compile`) como sidecar, com HTTP e RPC via WebSocket | agentes.chat; contratos inspirados no T3 |
| Dados | SQLite (`bun:sqlite`) com tabela de eventos só de inserção (também é a auditoria) e outbox | Padrão do T3, simplificado |
| Agentes | Claude Agent SDK, cliente do Codex app-server e ACP (o Gemini entra por aqui) | T3 e OpenBot v0.1.11 |
| Bots | Fila, mensagens entre bots, canais e memória | OpenBot v0.1.11 (código) e v0.82 (só ideias) |
| ADE | Worktrees, diff, commit, PR e GitHub | Pacotes do T3 portados (`source-control-github`, worktrees, diff) |
| Terminal | ghostty (WASM) na UI e PTY no servidor | T3 |
| Browser por bot | `agent-browser` (Vercel, Apache-2.0) em processo à parte, transmitido para a UI em canvas; Playwright MCP opcional | Modelo do agentes.chat |
| Computer use e desktop remoto (faixa "Depois") | Desktop Linux do agente em WSL2/Docker com VNC e noVNC; o desktop do próprio usuário via `agent-desktop` | agentes.chat |
| Segredos | Cofre do sistema operacional | — |
| Remoto | Tailscale e pareamento por token; nuvem opcional com login por e-mail e senha | Decisão C6 |
| Repositório | Workspaces do Bun, Biome, testes nas partes críticas, GitHub Actions | — |

## Consequências

- Nenhuma das três bases entra como host. O Reinvent nasce novo e traz módulos portados, cada um registrado no THIRD_PARTY_NOTICES.
- O Effect entra só onde vier junto com um módulo portado do T3 (clientes ACP e Codex).
- O Windows é a prioridade, mas o desktop Linux do agente exige WSL2 ou Docker. Por isso o computer use completo fica na faixa "Depois".
- Uma webview não pode ser desenhada sobre outra no WebView2. Por isso o browser por bot é sempre transmitido em canvas, nunca uma webview nativa embutida.

## A verificar antes de codar

- PTY no Bun: `node-pty` funciona no Bun compilado, ou há alternativa nativa?
- Cofre do SO: plugin do Tauri ou API do Bun?
- Versões atuais do Tauri 2 e do `agent-browser`, e as licenças do noVNC (MPL-2.0) e do Kobalte.
