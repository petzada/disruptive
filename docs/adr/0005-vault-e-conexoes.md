# ADR 0005: Vault e conexões master

- **Status:** aceito em 2026-12-11. O Vault entra no M2. A ADE usa, no M1, só o `gh` e as variáveis de ambiente.
- **Origem:** `docs/07` seção G.

## Decisão

### Vault central na VPS
- Segredos ficam criptografados no Postgres, com AES-256-GCM, dado associado ao id do segredo e uma chave derivada por propósito (`crypto.ts` e `vault/seal.ts` do agentes.chat).
- **A chave mestra** fica em `/etc/disruptive/master.key` (modo 600), fora dos containers. O backup dela é separado do backup do banco.
- Cada segredo tem:
  - `nome`;
  - `tipo`: `github_token`, `api_key`, `oauth`, `env_bundle` ou `custom`;
  - `valor`;
  - **lista de acesso:** bots, projetos de bots e a flag `ade`.
- **Uso:**
  - entra como variável de ambiente no container ou no processo da ADE;
  - ou é usado pelo próprio servidor (proxy de git, MCP OAuth);
  - **nunca** vai para o contexto do modelo, para logs ou para o Sentry.
- **Cada leitura ou injeção** gera um evento de auditoria (quem, qual segredo, para quê).
- **ADE:**
  - busca o segredo na VPS pela tailnet, quando precisa;
  - guarda só em memória;
  - mantém um cache criptografado no cofre do Windows (plugin keyring do Tauri), usado quando a VPS está fora;
  - o cache expira em 7 dias sem renovação.

### Cartão de chave
Quando uma sessão ou um bot precisa de uma chave, abre um cartão:
- colar uma chave nova ou escolher uma salva;
- escolher o escopo: este bot, este projeto, todos, a ADE.

### Token master do GitHub
- Substitui o GitHub App no MVP. Ele é usado:
  - pela ADE (antes do `gh`);
  - pelo proxy de git dos bots, que aplica a política por bot e a lista de repositórios.

### Conexões master (onboarding)
Formato: checklist vivo **"Deixe tudo pronto"**, que não bloqueia o uso.
- A primeira abertura conecta só a VPS (pareamento) e o Claude.
- O checklist mostra o que falta, com o ganho de cada item:

| Conexão | O que destrava | Tutorial (3 passos) |
|---|---|---|
| GitHub (token master) | PRs na ADE, os bots clonam e abrem PR | Link para a criação do token (classic, com escopos `repo`, `workflow`, `read:org`), colar e testar |
| Claude (assinatura PC e VPS) + Anthropic API | Agentes e modelos de serviço (Haiku) | Login no PC (detectado), login no container por código de dispositivo, chave da API |
| Cloudflare (token master) | Bots fazem deploy, DNS, Workers, R2 | Link para o token de conta com permissões amplas, colar e testar (`/user/tokens/verify`) |
| Tailscale | Instalação e deploy pela Action | Auth key reutilizável e marcada com tag, mais um OAuth client para a Action |

- WhatsMiau, AbacatePay, OpenAI/Codex/Gemini/Grok e e-mail **não** entram no onboarding. Eles chegam pelo Vault ou pelo cartão de chave quando um bot precisar.
- Os bots também sugerem uma conexão master quando falta alguma.

## Consequências
- Um segredo vale para tudo que a lista de acesso permitir, então a tela do Vault mostra claramente quem usa cada um.
- Perder a chave mestra significa perder o Vault. Por isso o instalador obriga você a salvar o backup dela.
