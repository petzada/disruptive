# ADR 0002: dois planos, PC (ADE) e VPS (bots)

- **Status:** aceito em 2026-12-11.
- **Origem:** `docs/07` seções A, B, C e G; análise em `docs/06`.

## Contexto
Uma ferramenta só para o dia a dia:
- programar o dia todo numa ADE local;
- ter um time de bots sempre ligado, que **nunca trabalha no PC**.

## Decisão

### Planos
```
PC (Windows)                                   VPS Contabo "agentes" (Linux)
┌──────────────────────────────────┐           ┌──────────────────────────────────────┐
│ apps/desktop (Tauri)              │           │ bots-server (Bun+Hono+Postgres)       │
│  └ apps/web (UI Solid)            │──WS/HTTPS─│  ├ Vault, aprovações, memória, rotinas│
│      ├─ WS local → ade-server     │ tailnet   │  ├ proxy de git, proxy de saída       │
│      └─ WS/HTTPS → bots-server    │           │  └ um container por bot (runner)      │
│ ade-server (sidecar Bun+Effect)   │           │ firecrawl, postgres, (whatsmiau: SaaS)│
│  └ Claude Code/Codex/ACP nos repos│           │ Tailscale Serve (app) + Funnel (/webhooks)
└──────────────────────────────────┘           └──────────────────────────────────────┘
```

- **A UI liga direto nos dois servidores.** Se um cai, o outro segue. A sidebar mostra o estado da conexão com a VPS (conectado, reconectando, fora).
- **O ade-server só escuta em `127.0.0.1`,** numa porta aleatória que o Tauri passa à UI, com um token de sessão gerado a cada abertura do app.
- **O bots-server só aceita conexões da tailnet,** pelo Tailscale Serve com HTTPS. Só `/webhooks/*` fica público, pelo Tailscale Funnel.
  - Cada webhook confere a assinatura do provedor (HMAC).
  - Quem não assina, como o WhatsMiau, usa um token secreto no próprio caminho: `/webhooks/whatsapp/<token>`.

### Identidade e pareamento
- O instalador da VPS cria a conta do dono (e-mail e senha; passkey opcional depois).
- O schema já nasce com `workspace` e `member` (B9), mas o MVP tem um só workspace e um só membro.
- O desktop e o PWA pareiam por QR ou por um código de 8 dígitos mostrado no app web da VPS. Cada dispositivo recebe um token próprio, revogável em Ajustes › Dispositivos, e guardado no cofre do Windows (desktop) ou no IndexedDB (PWA).

### Bots e o PC
- **Os bots nunca executam nada no PC.** Há duas exceções, ambas pedidas por tarefa e aprovadas num cartão:
  - **internet emprestada** (ADR 0006);
  - abrir algo na ADE: o cartão "Abrir na ADE", que **você** clica.
- **Passar o caso (ADE → bot):**
  - a ADE gera um resumo editável da thread (objetivo, feito, falta, arquivos);
  - faz push da branch da worktree;
  - anexa os arquivos citados;
  - envia ao bot (DM, ou o projeto de bots ligado ao repositório).
  - A transcrição inteira não vai.
- **O bot entrega código só por branch e PR**, pelo proxy de git (ADR 0004).

### Avisos
- Desktop: notificações do sistema enquanto o app está aberto.
- PWA da VPS (M2): Web Push, lista de bots, conversas e cartões de aprovação. A ADE não vai para o celular.

## Consequências
- Há dois bancos: SQLite no PC (ADE) e Postgres na VPS (bots).
- A ADE funciona sem a VPS. Os recursos de bot somem ou ficam desabilitados com aviso.
- A latência PC ↔ VPS (~130 ms, Contabo nos EUA) só afeta a conversa com os bots, não a ADE.
