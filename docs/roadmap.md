# Roadmap

Marcos com auto-construção: assim que o M1 fecha, o próprio disruptive passa a ser usado para construir o resto. No GitHub há um milestone por marco, uma issue-épico por feature (rótulo `epic`) e issues filhas de 1 PR cada.

| Marco | Objetivo | Pronto quando | Specs |
|---|---|---|---|
| **M0. Fundação** | Monorepo, CI, app Tauri abrindo a UI Solid com tokens e i18n, sidecar da ADE respondendo, verificações técnicas feitas | O instalador gerado no CI abre o app, a UI mostra a casca vazia nos dois temas e nos dois idiomas, e a UI fala com o ade-server | `specs/m0/` |
| **M1. ADE mínima de dogfood** | Programar o próprio disruptive dentro dele | Uma issue do repositório vira thread, o Claude Code implementa numa worktree, você revisa o diff, faz commit, push e PR, acompanha o CI e a worktree some depois do merge. Tudo sem sair do app | `specs/m1/` |
| **M2. VPS e bots** | Ter bots vivos na VPS | Instalador de um comando na Contabo zerada; o desktop pareia; você conversa por DM com um bot que roda no próprio container, com memória e aprovações; o Vault guarda o token master; o PWA recebe push | [specs/m2](specs/m2/README.md) |
| **M3. Ponte e rotinas** | Ligar a ADE aos bots | Você passa um caso da ADE para um bot, ele abre uma PR pelo proxy de git e você revisa na ADE; rotinas, quadro, Decisões, ⌘K e projetos de bots funcionam | [specs/m3](specs/m3/README.md) |
| **M4. Integrações** | Bots úteis no dia a dia | MCP com OAuth, e-mail, WhatsApp com os 3 níveis, Firecrawl, browser do bot com o card ao vivo, internet emprestada, roteador Jev e canais | [specs/m4](specs/m4/README.md) |
| **M5. Navegador e provedores** | O resto do MVP | Extensão no Brave dirigida pelo agente da thread, preview com seletor de elemento, Codex, Gemini e Grok (ACP) e API direta na ADE | épico |

## Épicos por marco

### M0
- E0.1 Monorepo e CI
- E0.2 Tokens, i18n e base de UI
- E0.3 Shell Tauri e sidecar
- E0.4 ade-server: esqueleto, SQLite e RPC
- E0.5 Verificações técnicas

### M1
- E1.1 Projetos e sidebar (`specs/m1/01`)
- E1.2 Threads e worktrees (`specs/m1/02`)
- E1.3 Agente Claude Code e timeline (`specs/m1/03`)
- E1.4 Composer, fila e compactação (`specs/m1/04`)
- E1.5 Tela de diff (`specs/m1/05`)
- E1.6 Terminal e arquivos (`specs/m1/06`)
- E1.7 Git e GitHub (`specs/m1/07`)
- E1.8 Primeira abertura, ajustes e Sobre (`specs/m1/08`)

### M2: VPS e bots
- E2.1 Instalador da VPS e compose (Tailscale Serve/Funnel, Postgres, `master.key`)
- E2.2 bots-server: conta do dono, pareamento de dispositivos, schema base (workspace, member, bot, project)
- E2.3 Runner e um container por bot (protocolo reduzido, `sandbox-launcher`, proxy de saída)
- E2.4 Bot como sessão de CLI com os juízes ligados, e trabalho paralelo
- E2.5 DM com bot na UI (sidebar de bots, conversa, criar bot)
- E2.6 Memória (pgvector, bge-m3) e aprendizado com correções
- E2.7 Aprovações e gateway de ferramentas
- E2.8 Vault (cripto, lista de acesso, auditoria, cartão de chave, cache na ADE)
- E2.9 Onboarding "Deixe tudo pronto" (GitHub, Claude, Cloudflare, Tailscale)
- E2.10 PWA com Web Push
- E2.11 Deploy por tag (Action na tailnet), backup diário e R2
- E2.12 Uso e custo por bot e auditoria (tela)

### M3: Ponte e rotinas
- E3.1 Proxy de git (credencial HMAC, lista de repositórios, permissões de merge e deploy)
- E3.2 Passar caso ADE → bot (resumo, push, arquivos)
- E3.3 Cartão "Abrir na ADE" e revisão das PRs dos bots
- E3.4 Projetos de bots (técnica global e contexto por projeto)
- E3.5 Rotinas (cron, GitHub, webhook, e-mail) com pré-aprovações
- E3.6 Quadro de tarefas com ligação a issue
- E3.7 Decisões (caixa única de aprovações e propostas)
- E3.8 ⌘K "Procurar ou pedir" e modo simples ou Avançado

### M4: Integrações
- E4.1 MCP por URL com OAuth e Executor.sh como MCP genérico
- E4.2 E-mail (IMAP e envio)
- E4.3 WhatsApp (gateway WhatsMiau, 3 níveis, tile)
- E4.4 Firecrawl self-host
- E4.5 Browser do bot (card ao vivo, assumir, perfil persistente)
- E4.6 Internet emprestada
- E4.7 Roteador Jev e canais com vários bots
- E4.8 Skills (`SKILL.md`, versões, importação)

### M5: Navegador e provedores
- E5.1 Extensão MV3 (tab group, side panel, assumir) e MCP local
- E5.2 Preview embutido (localhost, seletor, gravação)
- E5.3 Codex
- E5.4 Gemini e Grok via ACP
- E5.5 API direta como agente

## Fora do MVP
Computer use, multiusuário, macOS e Linux, loja de extensões, assinatura de código, app nativo de celular, teto de gasto.
