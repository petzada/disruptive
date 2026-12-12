# ADR 0008: repositório, CI, deploy, backup, observabilidade e distribuição

- **Status:** aceito em 2026-12-11.
- **Origem:** `docs/07` J e C4.

## Decisão

### Repositório e fluxo
- Repositório `petzada/disruptive`, privado. Fica público só depois do rebrand completo e com o `THIRD_PARTY_NOTICES` em dia.
- `main` protegida: só recebe PR com CI verde, sem push direto.
- Backlog no GitHub: um milestone por marco, issues-épico (rótulo `epic`) por feature e issues filhas de 1 PR cada, com o link da spec e os critérios de aceite.
- Rótulos: `epic`, `m0` a `m5`, `ade`, `bots`, `ui`, `infra`, `docs`, `security`, `port` (traz código de referência), `verify` (verificação técnica).

### CI (GitHub Actions)
- Em cada PR: `bun install --frozen-lockfile`, typecheck, Biome, `bun test` e o build da web e do ade-server.
- Em tag `v*`:
  - build do instalador Windows do Tauri (`.msi`/`.exe`, sem assinatura) e da extensão (zip), publicados em GitHub Releases com o manifesto do updater;
  - a partir do M2, também a imagem do bots-server e a do runner no GHCR, mais o deploy.
- O CI não roda mais na VPS. Os runners self-hosted da Contabo serão removidos no reset.

### Deploy da VPS (M2)
- **Primeira vez:** `install.sh` de um comando, que:
  - instala Docker e Tailscale;
  - cria `/etc/disruptive` (com `master.key`);
  - sobe o compose (bots-server, Postgres + pgvector, Firecrawl e a imagem base do runner);
  - configura o Tailscale Serve (app) e o Funnel (`/webhooks/*`);
  - cria a conta do dono.
- **Atualização:** uma GitHub Action a cada tag `v*` entra na tailnet (OAuth client do Tailscale com tag `tag:ci`) e chama o atualizador da VPS. O atualizador:
  1. espera os bots ficarem ociosos (até 15 min);
  2. faz `pg_dump`;
  3. troca as imagens;
  4. confere o healthcheck;
  5. volta para a versão anterior se a nova não ficar saudável em 2 min.
- **Reset da Contabo `agentes`:** só com a sua confirmação explícita, no começo do M2.

### Backup
- `pg_dump` diário às 04h (horário de Brasília). Ficam 7 cópias locais e uma cópia criptografada (age) no Cloudflare R2.
- A `master.key` tem o seu próprio backup: você guarda uma cópia offline na instalação.
- Os repositórios dos bots e os perfis de browser não entram no backup.

### Observabilidade
- Sentry: um projeto para o desktop e a web e outro para os servidores. Sem conteúdo de conversa, sem segredos, sem caminhos com o nome do usuário.
- Logs estruturados (JSON) em arquivo:
  - PC: `%LOCALAPPDATA%\disruptive\logs`;
  - VPS: volume `logs`.
  - Rotação diária e 14 dias guardados.
- A tela de Auditoria mostra as ações dos bots (M2).

### Distribuição
- Desktop só para Windows no MVP, com instalador sem assinatura. O SmartScreen avisa uma vez.
- Auto-update pelo updater do Tauri, a partir dos GitHub Releases. Como o repositório é privado, o endpoint do updater usa um token de leitura guardado no app.
  - Desenho (#139): o token é um fine-grained PAT só com **Contents: read** neste repositório, embutido no binário Rust no build do release (`option_env!`, nunca no JS nem em log). O Rust acha o `latest.json` por `GET /repos/{repo}/releases/latest` e o lê pela API do asset (`Accept: application/octet-stream`); o `latest.json` aponta cada instalador também para a API do asset. O redirect da API para o armazenamento dos assets é entre hosts, e o `reqwest` tira o `Authorization` nele. Quem tem o instalador pode extrair o token: por isso só leitura e só este repositório. Sem token, vale o endpoint público.
- A extensão é carregada sem pacote (modo desenvolvedor). O app avisa quando há versão nova e reabre a pasta da extensão atualizada.
