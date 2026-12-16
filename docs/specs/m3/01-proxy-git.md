# Spec M3-01: Proxy de git dos bots

[Épico #71](https://github.com/petzada/disruptive/issues/71). ADRs 0002, 0004, 0005. Contratos: [bots-rpc](../../contracts/bots-rpc.md).

## Objetivo

Permitir que bots clonem, façam fetch, commit, push de branches e abram pull requests em repositórios do GitHub pelo servidor (`bots-server`), sem que o token master do GitHub jamais entre no container do bot. Cada container recebe apenas uma credencial HMAC de 6 horas, revogável, e o servidor impõe a lista de repositórios do projeto ativo e as permissões por bot (`read`, `write`, `merge` e `deploy`, estas duas sempre desligadas por padrão).

## Fora de escopo

- GitHub App e instalações OAuth por organização (o MVP usa o token master no Vault; ADR 0005).
- Outras forges (GitLab, Bitbucket, Gitea).
- Push direto para a branch padrão (`main`/`master`) ou force-push por bot.
- Acesso SSH do container ao GitHub (somente HTTP(S) interno via proxy do `bots-server`).
- UI completa de projetos de bots (fica em [M3-04](04-projetos.md); aqui entra apenas a gestão mínima de repositórios do projeto e das permissões de git/merge/deploy por bot).

## Referências

- **ADRs:** [0002](../../adr/0002-arquitetura-pc-vps.md) (§Bots e o PC), [0004](../../adr/0004-bots.md) (§Código, §Segurança), [0005](../../adr/0005-vault-e-conexoes.md) (§Vault central na VPS, §Token master do GitHub).
- **Mapa de reaproveitamento:** [`docs/08-mapa-reaproveitamento.md`](../../08-mapa-reaproveitamento.md) — `A/packages/engine/src/git/{proxy,credential,signature,pack,inflate,repos}.ts`, `A/apps/server/runner/{git,git-guard}.ts` e `A/apps/server/src/routes/git.ts`. Registrar origem em `THIRD_PARTY_NOTICES.md` ao portar.
- **Telas:** `design/screens/14-configuracoes-bots.html` e `design/screens/17-permissoes.html` (permissões por bot: leitura, escrita, merge e deploy).
- **Base existente (M2):** `apps/bots-server/src/vault/resolve.ts` (`resolveForProxy` com finalidade `github_master`), `apps/bots-server/src/machine/credentials.ts` (`CredentialStore`, 6 h), `apps/bots-server/src/tools/{catalog,policy,gateway}.ts` (`git.branch_push`, `git.open_pr`, `git.merge_pr`, `deploy.trigger`) e `apps/bots-server/src/audit/chain.ts`.

## Modelo de dados e migrações

Migração Postgres reservada: **0011** (`0011_proxy_git.sql`), aditiva e compatível com rollback.

- **`project_repo`**: lista de repositórios do GitHub vinculados a um projeto de bots.
  - `id uuid PRIMARY KEY DEFAULT gen_random_uuid()`
  - `workspace_id uuid NOT NULL`
  - `project_id uuid NOT NULL` — FK composta `(workspace_id, project_id)` para `project (workspace_id, id) ON DELETE CASCADE`
  - `repo text NOT NULL` — normalizado em `owner/name` minúsculo (`^[a-z0-9_.-]+/[a-z0-9_.-]+$`), sem `.git`, sem URL
  - `default_branch text` — cache opcional da branch padrão (`main`/`master`), máx. 120 caracteres
  - `created_at timestamptz NOT NULL DEFAULT now()`
  - `UNIQUE (workspace_id, project_id, repo)` e `UNIQUE (workspace_id, id)`
- **`bot_git_permission`**: política explícita de git, merge e deploy por bot no workspace.
  - `workspace_id uuid NOT NULL`
  - `bot_id uuid NOT NULL` — FK composta `(workspace_id, bot_id)` para `bot (workspace_id, id) ON DELETE CASCADE`
  - `git_read boolean NOT NULL DEFAULT false`
  - `git_write boolean NOT NULL DEFAULT false`
  - `allow_merge boolean NOT NULL DEFAULT false`
  - `allow_deploy boolean NOT NULL DEFAULT false`
  - `updated_at timestamptz NOT NULL DEFAULT now()`
  - `PRIMARY KEY (workspace_id, bot_id)`
  - Ausência de linha equivale a todas as flags `false` (falha fechada).

### Credencial HMAC do proxy de git (em memória + derivação no servidor)

- Derivada via HMAC-SHA-256 sobre `(instanceId, botId, projectId, issuedAt, expiresAt)` com chave efêmera de processo (ou chave derivada por propósito `git_proxy` fora do banco), validade máxima de **6 horas** (alinhada a `CREDENTIAL_TTL_MS`), revogável imediatamente ao encerrar/substituir container, revogar instância ou trocar permissões do bot.
- O runner recebe apenas a URL interna do proxy (na rede isolada dos containers, inacessível por Serve/Funnel) e o token HMAC como credencial HTTP Basic (`x-disruptive:<hmac-token>`), via `GIT_ASKPASS` / helper em memória do runner — nunca gravado em `.git/config` em texto claro nem no histórico do modelo.

## Contrato

Ver seção **M3 · Proxy de git** em [docs/contracts/bots-rpc.md](../../contracts/bots-rpc.md).

Resumo das rotas e quadros:
- **Dispositivo (API `/api/v1`):**
  - `GET /projects/:projectId/repos`, `POST /projects/:projectId/repos`, `DELETE /projects/:projectId/repos/:repoId`
  - `GET /bots/:id/permissions`, `PATCH /bots/:id/permissions` (edita `gitRead`, `gitWrite`, `allowMerge`, `allowDeploy`; sempre auditado)
- **Proxy interno (rede isolada dos containers, fora de Serve e Funnel):**
  - `GET /git/:owner/:repo/info/refs?service=git-upload-pack|git-receive-pack`
  - `POST /git/:owner/:repo/git-upload-pack`
  - `POST /git/:owner/:repo/git-receive-pack`
- **Ferramentas no gateway (`DEFAULT_TOOL_CATALOG`):**
  - `git.branch_push` (`scoped_write`, `git:write`): valida escopo e branch não protegida.
  - `git.open_pr` (`scoped_write`, `git:write`): cria/atualiza PR no GitHub pelo servidor usando `resolveForProxy(..., "github_master")`, nunca expondo o token ao runner.
  - `git.merge_pr` (`merge`, `git:merge`) e `deploy.trigger` (`deploy`, `deploy:execute`): continuam negados quando `allow_merge` / `allow_deploy` é `false` (padrão). Quando habilitados no bot:
    - dentro de uma rotina com pré-aprovação explícita ([M3-05](05-rotinas.md)) e origem confiável → `allow`;
    - no chat normal (DM/canal) → `require_decision` (cria aprovação em `tool_approval`).

## Regras de segurança

1. **Token master só no servidor:** o proxy obtém o token do GitHub exclusivamente via `vaultResolver.resolveForProxy(caller, secretId, "github_master")` sob bloqueio no Vault. O token nunca entra em variáveis de ambiente do container, respostas HTTP, stderr retornado ao runner ou logs.
2. **Isolamento de rede:** o listener do proxy de git escuta apenas na interface interna da rede de containers (mesmo listener/política do canal de máquina), nunca no Tailscale Serve nem no Funnel.
3. **Verificação de credencial em tempo constante:** validar assinatura HMAC, expiração (≤ 6 h), vínculo `(instanceId, botId, projectId)` e revogação na `CredentialStore`. Credencial expirada, adulterada, de outra instância ou revogada retorna `401` uniforme sem detalhes internos.
4. **Lista fechada de repositórios do projeto:** o proxy normaliza `owner/repo`, rejeita path traversal (`..`, barras extras, caracteres fora do padrão) e confere que `(workspaceId, projectId, repo)` existe em `project_repo` e que o bot pertence ao projeto (`bot_project`). Qualquer outro repositório retorna `403`.
5. **Inspeção do packfile (`git-receive-pack`):**
   - exigir `git_write = true` no bot (além de `git_read`);
   - inspecionar os comandos de referência do packfile antes de encaminhar ao GitHub (`pack.ts`/`inflate.ts`): bloquear `delete` de branch padrão, push direto para `refs/heads/main`, `refs/heads/master` ou `default_branch` do repositório, push em `refs/tags/*` e qualquer atualização não fast-forward (force-push), salvo branch `dsr/*` ou `bot/*` criada pelo próprio bot em fast-forward;
   - limitar tamanho máximo do corpo do push (padrão 50 MB, configurável) para evitar esgotamento de memória na VPS.
6. **Guard no runner (`git-guard.ts`):** o runner configura `url.<proxy>.insteadOf` e bloqueia remotes apontando diretamente para `github.com` ou qualquer host fora do proxy, além de sanitizar stderr antes de devolver ao modelo (defesa em profundidade; a barreira real está no servidor e no proxy de saída).
7. **Merge e deploy desligados por padrão:** todo bot nasce com `allow_merge = false` e `allow_deploy = false`. Mesmo com `allow_merge = true` ou `allow_deploy = true`, conteúdo externo (`untrusted`) nunca pode autorizar merge ou deploy sem decisão do dono.
8. **Auditoria obrigatória:** cada clone/fetch (`git.read`), push (`git.push`), abertura de PR (`git.open_pr`), recusa do proxy (`git.denied`), alteração de permissões (`bot.permissions.updated`) e alteração de `project_repo` grava registro na cadeia de auditoria (`appendAudit`). Se a auditoria falhar, o proxy falha fechado (`503`) antes de contatar o GitHub.

## Critérios de aceite

- [ ] Container sem token GitHub consegue clonar e fazer push de uma branch `bot/...` em repositório listado no projeto ativo quando o bot tem `gitRead` e `gitWrite`.
- [ ] Tentativa de clonar ou fazer push em repositório fora de `project_repo` do projeto ativo retorna `403` e gera auditoria `git.denied`.
- [ ] Bot com apenas `gitRead = true` consegue `git-upload-pack`, mas `git-receive-pack` retorna `403`.
- [ ] Push direto para `main`/`master` ou force-push é bloqueado pelo servidor mesmo se o runner tentar burlar o guard local.
- [ ] Credencial HMAC expira em 6 h e é revogada imediatamente ao parar/substituir o container ou revogar a instância.
- [ ] Token master do GitHub nunca aparece em `env`, arquivos do container, respostas HTTP, erros ou logs (teste com segredo sentinela).
- [ ] `git.merge_pr` e `deploy.trigger` falham fechados por padrão; quando habilitados no bot, exigem aprovação no chat normal e só rodam sem pedir dentro de rotina pré-aprovada com origem confiável.
- [ ] `git.open_pr` cria PR no GitHub pelo servidor e devolve `{number, url, headBranch, baseBranch}` sem vazar o token.

## Testes obrigatórios

Conforme `CLAUDE.md` ("Testes obrigatórios em: ... proxy de git ..."):
1. **Credencial HMAC:** emissão, verificação, adulteração de payload/assinatura, troca de `instanceId`/`botId`/`projectId`, expiração exata em 6 h e revogação imediata.
2. **Matriz de autorização do proxy:** bot sem permissão, só leitura, leitura+escrita, repositório fora do projeto, bot fora do projeto, projeto Pessoal vs projeto nomeado.
3. **Inspeção de packfile (`git-receive-pack`):** bloqueio de push na branch padrão (`main`/`master`/`default_branch`), bloqueio de `refs/tags/*`, bloqueio de deleção de branch padrão, bloqueio de payload acima do limite e permissão de fast-forward em branch de trabalho.
4. **Segredo sentinela:** verificar que o token master resolvido do Vault não aparece em nenhum cabeçalho de resposta, corpo de erro, evento ou log do servidor/runner.
5. **Gateway para merge e deploy:** matriz cobrindo bot padrão (negado), bot com `allow_merge`/`allow_deploy` em chat normal (`require_decision`), em rotina sem pré-aprovação (`require_decision`), em rotina com pré-aprovação (`allow`) e com origem `untrusted` (sempre bloqueado/retido).

## Implementação

### [3.1.1] Schema e permissões de git por bot e projeto
- **Escopo:** migração `0011_proxy_git.sql` (`project_repo`, `bot_git_permission`), store e rotas `/api/v1/projects/:projectId/repos` e `/api/v1/bots/:id/permissions` com auditoria encadeada; atualizar `evaluateToolPolicy` para ler `allow_merge` e `allow_deploy` do bot (mantendo desligados por padrão e exigindo aprovação no chat).
- **Arquivos tocados:** `apps/bots-server/src/db/migrations/0011_proxy_git.sql`, `apps/bots-server/src/git/repos-store.ts`, `apps/bots-server/src/git/permissions-store.ts`, `apps/bots-server/src/git/routes.ts`, `apps/bots-server/src/tools/policy.ts`, `apps/bots-server/src/tools/gateway.ts`, `apps/bots-server/src/app.ts`, `packages/contracts/src/bots/git.ts`.
- **Dependências:** nenhuma (base do M3).

### [3.1.2] Proxy HTTP de git com credencial HMAC e inspeção de packfile
- **Escopo:** portar e adaptar `credential.ts`, `signature.ts`, `pack.ts`, `inflate.ts` e `proxy.ts` do `agentes.chat`; integrar com `vaultResolver.resolveForProxy(..., "github_master")`, `CredentialStore` e `appendAudit`; expor listener apenas na rede interna dos containers; implementar executor servidor de `git.open_pr`. Registrar porte em `THIRD_PARTY_NOTICES.md`.
- **Arquivos tocados:** `apps/bots-server/src/git/{credential,signature,pack,inflate,proxy,pr-tool}.ts`, `apps/bots-server/src/git/proxy.test.ts`, `apps/bots-server/src/machine/main.ts`, `THIRD_PARTY_NOTICES.md`.
- **Dependências:** [3.1.1].

### [3.1.3] Guard de git no runner e UI de permissões de git/merge/deploy
- **Escopo:** portar `git.ts` e `git-guard.ts` no `apps/runner` para injetar credencial HMAC efêmera via helper em memória e bloquear acesso direto ao GitHub; adicionar controles de `gitRead`, `gitWrite`, `allowMerge` e `allowDeploy` na edição/ajustes do bot (`BotForm.tsx` / tela 14 e 17), com avisos claros, i18n pt-BR/en e teclado.
- **Arquivos tocados:** `apps/runner/src/git/{client,guard}.ts`, `apps/runner/src/git/guard.test.ts`, `apps/runner/src/sessions.ts`, `apps/web/src/bots/BotForm.tsx`, `apps/web/src/lib/bots/api.ts`, `packages/i18n/{pt-BR,en}.json`.
- **Dependências:** [3.1.2].
