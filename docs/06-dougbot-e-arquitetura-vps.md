# DougBot e a arquitetura PC + VPS (análise, 2026-12-11)

Snapshot: `reference/dougbot-desktop-v0.8.38/` (github.com/DougBotAPP/DougBot, tag `dougbot-desktop-v0.8.38`, 2026-12-11, AGPL-3.0).

## O que é o DougBot
- **É um fork do agentes.chat.** Uma Action diária puxa o `main` do agentes.chat e só avança quando os testes passam (`SYNC-DOUG.md`). Mantém a atribuição "Based on agentes.chat by AGENTESCHAT, LLC".
- **Mesma stack do agentes.chat:**
  - servidor Bun com Postgres (drizzle);
  - web em React, Vite e TanStack Router;
  - desktop em Tauri 2 (a janela mostra a web);
  - celular em Expo;
  - "runner", o computador do agente: um processo que roda Claude Code, Codex e CLIs ACP e liga as ferramentas do servidor por uma ponte MCP.
- **O que o Doug acrescenta** (cerca de 75 ADRs `doug-*`):
  - **UI em vidro:** 5 lugares (Conversas, Portal, Decisões, Revisão, Ferramentas), sidebar em vidro, ⌘K "Procurar ou pedir", modo simples por padrão e "Modo Dev" (doug-0045, 0055, 0060).
  - **Agente como sessão de CLI:** a CLI comanda o loop e o servidor só entrega mensagens e guarda as regras, com sessão estável e cache quente (doug-0068).
  - **Trabalho paralelo:** o agente atende um pedido novo numa sessão ao lado da tarefa longa (doug-0038).
  - **Browser no servidor** com proxy que bloqueia rede privada (doug-0062). Conectores antes do browser (doug-0074).
  - **Comunicação:** WhatsApp (ponte, grupos, arquivos), voz ao vivo e ligações, revisão de vídeo, geração de mídia.
  - **Organização:** quadros, wiki, propostas e portal de aprovação para clientes.
  - **Instalação:** em um comando (`curl … | sh`), atualização pelo app e aviso de servidor desatualizado.
  - **Customização por empresa:** pasta `clients/` e forks por empresa.
- **Tamanho:** cerca de 100 MB de TypeScript e mais de 400 ADRs. É um produto multi-tenant para empresas, e não um app de uma pessoa só.

## Encaixa no que você quer?
Sim, e muda a direção. O modelo do agentes.chat e do Doug já é o que você descreveu:

```
VPS (sempre ligada)                         Seu PC (Tailscale)
┌───────────────────────────────┐           ┌──────────────────────────────────────┐
│ Servidor de bots (Bun+Postgres)│◄──WS/HTTP─│ App desktop (Tauri)                  │
│ runner: Claude Code, Codex...  │           │  ├─ Área Bots  → cliente da VPS       │
│ browser e computador dos bots  │           │  └─ Área ADE   → servidor local (PC)  │
│ repos clonados, PRs            │           │       Claude Code/Codex nos seus repos│
└───────────────────────────────┘           └──────────────────────────────────────┘
```

- **Plano de bots (VPS).** Os bots vivem e trabalham na VPS, com browser, computador e repositórios clonados lá. O ADR 0066 do agentes.chat já cobre "um app desktop: o seu próprio servidor" e uma lista de servidores. O PC só vê e conversa.
- **Plano de código (PC).** A ADE roda onde estão os seus repositórios, como o Claude Code CLI, mas em forma de chat. Essa é a parte do T3 Code, que também tem modo remoto (`docs/internals/05_remote.md`).
- **A ponte.** Você "passa o caso" da ADE para um bot. O bot recebe o contexto: resumo, arquivos e a branch enviada (push). Ele trabalha na VPS e devolve uma PR, uma mensagem ou um cartão de aprovação.

## Efeito nas decisões já tomadas (`docs/02`, `docs/04`)

| Decisão atual | Com o caminho PC + VPS | Proposta |
|---|---|---|
| Projeto do zero (C2) | O agentes.chat/Doug já é o plano de bots inteiro, com licença compatível | Fork como base do plano de bots |
| UI em SolidJS | As duas UIs que você quer reaproveitar (Doug e T3) são React | Trocar para React |
| SQLite com eventos e outbox (C4) | O servidor de bots usa Postgres; a ADE do T3 usa SQLite | Postgres na VPS e SQLite no PC |
| Tauri 2 com sidecar Bun | É o mesmo modelo do agentes.chat | Mantém |
| Uso local sem login (C6) | O servidor da VPS tem contas | Uma conta sua na VPS, pareamento do PC por Tailscale |
| Browser e computador por bot na faixa v1/Depois | O agentes.chat já entrega isso | Sobe para o MVP, porque vem pronto |
| Pontes de mensagem: nenhuma no MVP | O Doug já tem WhatsApp | A decidir |
| Design system próprio (DESIGN.md) | O Doug tem a UI em vidro que você gostou | A decidir: base Doug com os nossos tokens, ou o nosso design com padrões do Doug |
| OpenBot v0.1.11 (Solid) como semente | Perde o papel se a UI for React | Fica só como referência |

## Riscos
- **Tamanho.** Herdar cerca de 100 MB de código multi-tenant traz muita coisa que você não usa: billing, portal de clientes, lojas de app. Cortar ou esconder custa trabalho.
- **Duas cadeias de upstream.** Doug segue o agentes.chat. Se seguirmos o Doug, herdamos as mudanças dele e as do agentes.chat.
- **Atribuição em cadeia.** Continua obrigatória "Based on agentes.chat by AGENTESCHAT, LLC" na tela Sobre. Os nomes e logos de agentes.chat e DougBot não podem aparecer.
- **Repositório do Doug.** O `SYNC-DOUG.md` diz que o repositório oficial é privado por convite, mas o GitHub o mostra como público e AGPL. Vale confirmar que a tag que baixamos continua acessível.
