# Reinvent: análise das referências (2026-12-03)

> **Histórico** (versões de 2026-12-03). O mapa atual do que copiar está em `08-mapa-reaproveitamento.md`.

Os snapshots estão em `reference/` (veja `reference/PROVENANCE.md`).

## Resumo frio

| | T3 Code v0.1.13 | OpenBot v0.82.0 | OpenBot v0.1.11 |
|---|---|---|---|
| Licença | MIT (marca protegida) | PolyForm Noncommercial (não OSI) | Apache-2.0 |
| Pode entrar no Reinvent open-source? | Sim, com aviso de copyright | **Não**: só ideias, reimplementadas (clean-room) | Sim, com LICENSE e NOTICE |
| Linguagem | TypeScript + Rust/Swift/C opcionais | TypeScript | TypeScript |
| UI | React 19, TanStack Router, Tailwind 4, base-ui/shadcn, zustand | SolidJS 2, Kobalte, Tailwind 4 | SolidJS 1.9, Tailwind 4 |
| Shell | Electron 44 (o servidor roda como processo filho) | Electron 45 | Electron 43 |
| Runtime e pacotes | Node 26, pnpm 12, vite-plus | Bun, Biome, Vite 8 | Bun |
| Núcleo | Effect v4 em tudo, RPC via WebSocket | Effect v4, IPC tipado | Sem Effect, zod |
| Persistência | SQLite (event store, projeções, outbox) | SQLite | Arquivos JSON |
| Agentes | Claude Agent SDK, Codex app-server, ACP e mais 7 SDKs | Claude SDK, Codex app-server, ACP (mais de 12 CLIs) | Claude SDK, Codex app-server |
| Tamanho | ~1,1 mi de linhas de código (fora testes), 2.409 arquivos de teste | ~1,1 mi de linhas, ~175 arquivos de teste | ~18,5 mil linhas, 14 arquivos de teste |
| Dependência de nuvem dos autores | T3 Connect (Cloudflare e Clerk), telemetria em ingest.t3.codes | api/signal/analytics.openbot.run, Stripe, boat.dev, R2, APNs | Nenhuma |

## O diferencial (moat) de cada um

- **T3 Code:**
  - Orquestrador neutro de provedor e à prova de falhas (event-sourced).
  - Worktree por thread, diff, commit e PR em 9 forges.
  - Um único servidor atende desktop, web e mobile, inclusive remotamente.
  - Troca de provedor no meio da thread, sem perder o contexto.
- **OpenBot:**
  - Agentes persistentes, com identidade, memória e rotinas.
  - Fila FIFO à prova de falhas.
  - Mensagens entre agentes, canais com um agente líder e delegação.
  - Browser embutido por agente.
  - Failover de modelo.
  - Pontes para Slack, Discord, Telegram e WhatsApp.

## Oportunidades que nenhum dos dois resolve bem

- Autonomia segura: os dois começam com acesso total. Faltam regras de aprovação por ação e defesa contra prompt injection.
- Fechar o ciclo do PR: criar agente a partir de issue, corrigir CI sozinho, levar comentários de review de volta ao agente, auto-merge.
- Visão de frota em várias máquinas.
- Agente que continua trabalhando com o notebook desligado, sem depender de nuvem de terceiros.
- Memória plugável e que pode ser levada para outro lugar.
- Paridade com Windows e WSL.
- Limpeza de worktrees, que enchem o disco.
- Modelos locais tratados como cidadãos de primeira classe.

## Leitura técnica inicial (a confirmar com as enquetes)

- O host mais forte é o T3 Code: MIT, maduro, com separação entre servidor e clientes. A camada de "Teammates" entraria como um novo domínio no servidor.
- React e SolidJS não convivem bem no mesmo renderer. Juntar as duas UIs significa reescrever uma delas.
- Riscos:
  - Effect v4 é novo e está em todo o código.
  - O tamanho do T3 Code (é preciso cortar muito).
  - O toolchain é de ponta: Node 26, pnpm 12, vite-plus.
  - O rebrand é grande: cerca de 5.000 arquivos citam "t3".
