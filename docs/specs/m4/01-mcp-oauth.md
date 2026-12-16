# Spec M4-01: MCP por URL com OAuth (e Executor.sh)

[Épico #79](https://github.com/petzada/disruptive/issues/79). ADRs 0002, 0004, 0005, 0009. Contrato: [bots-rpc](../../contracts/bots-rpc.md).

## Objetivo

Dar aos bots ferramentas de servidores MCP remotos, adicionados por URL, com OAuth quando o servidor pede, e com escopo por bot e por projeto. Os tokens ficam no Vault e só o `bots-server` fala com o servidor MCP: nada de credencial no container. O Executor.sh entra como mais um MCP por URL, sem tratamento especial.

Como hoje nenhum cérebro recebe ferramentas, este épico também entrega a **base de ferramentas** que todo o M4 usa:
- a ponte do runner, que oferece aos cérebros as ferramentas autorizadas pelo servidor;
- as concessões persistidas por bot e projeto;
- o registro de executores do servidor;
- a saída protegida do servidor para a internet.

## Fora de escopo

- MCP por comando (stdio) rodando na VPS. A aba "Comando" da tela 16 fica desabilitada para bots com o aviso "disponível só na ADE".
- O próprio disruptive como servidor MCP para agentes de fora (tela 16 menciona; fica para depois do MVP).
- Composio, catálogos pagos de conectores e importação de outros apps (`docs/07` E7).
- MCP na ADE (o agente da thread já usa o MCP do próprio provedor no PC).
- Recursos e prompts MCP (`resources/*`, `prompts/*`) e amostragem (`sampling/*`). Só `tools/list` e `tools/call`.

## Referências

- **ADRs:** [0004](../../adr/0004-bots.md) (§Segurança), [0005](../../adr/0005-vault-e-conexoes.md) (§Uso: "usado pelo próprio servidor (proxy de git, MCP OAuth)"), [0002](../../adr/0002-arquitetura-pc-vps.md) (só `/webhooks/*` é público).
- **Decisões rodada 2:** `docs/07-decisoes-rodada-2.md` §B11 (OAuth volta para o endereço da VPS na tailnet), §E7, §E11, §F2 (conectores e segredos são do projeto).
- **Mapa de reaproveitamento:** `A/packages/engine/src/connectors/oauth-mcp.ts` (**a**: descoberta pelo `401` e por `/.well-known/oauth-protected-resource`, RFC 8414, DCR RFC 7591, PKCE S256 e `resource` RFC 8707), `A/packages/engine/src/connectors/mcp.ts` (**b**, sem Composio) e o passo `cimdClientId` de `D/packages/engine/src/connectors/oauth-mcp.ts`. Para a ponte do runner, o modelo de ferramentas de `A/apps/server/runner/mcp.ts`. Registrar em `THIRD_PARTY_NOTICES.md`.
- **Telas:** `design/screens/16-conectores.html` (estados adicionar, oauth, expirou, ferramentas, mcp-ligado, removido, vazio) e `design/screens/17-permissoes.html` (regras por ferramenta).
- **Base existente:** `apps/bots-server/src/tools/{catalog,scopes,policy,gateway}.ts` (o `resolvePolicy` em `main.ts` hoje só deriva concessões das permissões de git), `apps/bots-server/src/vault/{resolve,client}.ts` (finalidades `github_master`, `cloudflare_master`, `environment`, `oauth`), `apps/bots-server/src/push/egress.ts` (checagem de destino já duplicada da do proxy), `apps/egress-proxy/src/{address,target,proxy}.ts`, `apps/runner/src/{policy,sessions}.ts`, `apps/runner/src/claude/launch.ts` (`--tools ""` e `--strict-mcp-config`).

## Modelo de dados e migrações

Faixa reservada: **0018** ([4.1.1]) e **0019** ([4.1.2]). Aditivas e compatíveis com rollback.

### 0018_base_ferramentas.sql

- Alarga `vault_secret.purpose` e `vault_grant.purpose` para aceitar `'connector'`: segredo usado só pelo servidor, nunca injetado no container nem entregue à ADE.
- **`bot_tool_grant_set`**: versão do conjunto de regras de um bot num projeto.
  - `workspace_id uuid NOT NULL`, `bot_id uuid NOT NULL`, `project_id uuid NOT NULL`
  - FK composta `(workspace_id, bot_id, project_id)` para `bot_project ON DELETE CASCADE`
  - `version integer NOT NULL DEFAULT 1 CHECK (version >= 1)`, `updated_at timestamptz NOT NULL DEFAULT now()`
  - `PRIMARY KEY (workspace_id, bot_id, project_id)`
- **`bot_tool_grant`**: uma regra de `scopes.ts` por linha.
  - `workspace_id`, `bot_id`, `project_id` com FK composta para `bot_tool_grant_set ON DELETE CASCADE`
  - `rule text NOT NULL CHECK (rule ~ '^(\*|(tool|deny):[a-z][a-z0-9_.-]{0,63}|deny_scope:[a-z][a-z0-9_.:-]{0,79}|deny_class:(read|scoped_write|spend|external_send|sensitive|merge|deploy|internet)|[a-z][a-z0-9_-]{0,31}:[a-z0-9_.-]{1,48})$')`
  - `created_at timestamptz NOT NULL DEFAULT now()`
  - `PRIMARY KEY (workspace_id, bot_id, project_id, rule)`
  - Sem linha, nada é concedido. O curinga `*` continua sem cobrir `NOT_IN_ALL`.

### 0019_conectores_mcp.sql

- **`mcp_connector`**: um servidor MCP ligado a um projeto de bots.
  - `id uuid PRIMARY KEY DEFAULT gen_random_uuid()`, `workspace_id uuid NOT NULL`
  - `project_id uuid NOT NULL` com FK composta para `project (workspace_id, id) ON DELETE CASCADE`
  - `name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 60)`
  - `slug text NOT NULL CHECK (slug ~ '^[a-z][a-z0-9-]{1,23}$')`
  - `url text NOT NULL CHECK (char_length(url) <= 2048 AND url ~ '^https://')`
  - `transport text NOT NULL DEFAULT 'streamable_http' CHECK (transport IN ('streamable_http', 'sse'))`
  - `auth_kind text NOT NULL CHECK (auth_kind IN ('none', 'oauth', 'api_key'))`
  - `secret_id uuid` (Vault, finalidade `connector`; nulo em `none`)
  - `state text NOT NULL DEFAULT 'pending_auth' CHECK (state IN ('pending_auth', 'ok', 'expired', 'error', 'disabled'))`
  - `last_checked_at timestamptz`, `tools_synced_at timestamptz`, `error_code text`
  - `version integer NOT NULL DEFAULT 1`, `created_at`, `updated_at`, `removed_at timestamptz`
  - `UNIQUE (workspace_id, id)` e índice único parcial `(workspace_id, project_id, slug) WHERE removed_at IS NULL`
- **`mcp_oauth_client`**: cliente OAuth obtido por servidor de autorização.
  - `id uuid PRIMARY KEY`, `workspace_id uuid NOT NULL`, `issuer text NOT NULL`, `redirect_uri text NOT NULL`
  - `client_id text NOT NULL CHECK (char_length(client_id) <= 512)`
  - `client_secret_id uuid` (Vault, finalidade `connector`; nulo para cliente público)
  - `registration text NOT NULL CHECK (registration IN ('cimd', 'dcr', 'manual'))`
  - `created_at`; `UNIQUE (workspace_id, issuer, redirect_uri)`
- **`mcp_oauth_flow`**: autorização em andamento, uso único.
  - `id uuid PRIMARY KEY`, `workspace_id`, `connector_id` (FK composta)
  - `state_hash bytea NOT NULL CHECK (octet_length(state_hash) = 32)` (SHA-256 do `state` aleatório de 32 bytes; o `state` em claro nunca é gravado)
  - `verifier_ciphertext text NOT NULL` (verificador PKCE selado pelo Vault)
  - `device_id uuid NOT NULL` (quem iniciou), `expires_at timestamptz NOT NULL` (10 min), `used_at timestamptz`
- **`mcp_tool`**: ferramenta descoberta num conector.
  - `id uuid PRIMARY KEY`, `workspace_id`, `connector_id` (FK composta, `ON DELETE CASCADE`)
  - `remote_name text NOT NULL CHECK (char_length(remote_name) BETWEEN 1 AND 128)`
  - `name text NOT NULL CHECK (name ~ '^mcp\.[a-z][a-z0-9-]{1,23}\.[a-z0-9_-]{1,34}$')` (nome no gateway; colisão após normalizar ganha sufixo de 6 hex do hash)
  - `description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 4000)`
  - `input_schema jsonb NOT NULL CHECK (pg_column_size(input_schema) <= 32768)`
  - `schema_hash bytea NOT NULL CHECK (octet_length(schema_hash) = 32)` (SHA-256 de nome remoto, descrição e esquema canônicos)
  - `hints jsonb NOT NULL DEFAULT '{}'` (dicas do servidor, só exibidas)
  - `decision text NOT NULL DEFAULT 'ask' CHECK (decision IN ('ask', 'allow', 'deny'))`
  - `approved_hash bytea` (hash vigente quando o dono escolheu `allow`)
  - `version integer NOT NULL DEFAULT 1`, `updated_at`, `removed_at`
  - `UNIQUE (workspace_id, connector_id, remote_name)`

## Contrato

Ver a seção **M4 · Base de ferramentas e conectores MCP** em [bots-rpc](../../contracts/bots-rpc.md).

Resumo:
- **Concessões:** `GET /bots/:id/projects/:projectId/grants` e `PUT /bots/:id/projects/:projectId/grants` (`{version, rules}` substitui o conjunto inteiro; 409 em versão divergente).
- **Conectores:** `GET /projects/:projectId/connectors`, `POST /projects/:projectId/connectors` (`{name, url}`; o servidor sonda e devolve `{connector, next: "ready" | "authorize" | "api_key"}`), `GET /connectors/:id`, `PATCH /connectors/:id`, `DELETE /connectors/:id`, `POST /connectors/:id/authorize` (`{authorizeUrl, expiresAt}`), `POST /connectors/:id/api-key` (`{secretId, version}`), `POST /connectors/:id/sync`, `GET /connectors/:id/tools`, `PATCH /connectors/:id/tools/:toolId` (`{version, decision}`).
- **Retorno do OAuth (tailnet, navegador do dono):** `GET /api/v1/connectors/oauth/callback?code=&state=`. Autenticado pelo `state` de uso único, não por cookie. Responde uma página curta "pode fechar esta aba" sem dados.
- **Documento CIMD (público, Funnel):** `GET /webhooks/oauth/client-metadata.json`, com `client_id` igual à própria URL e `redirect_uris` com o retorno na tailnet.
- **Eventos:** `connector.changed {connectorId, projectId, state}` e `connector-tools.changed {connectorId, projectId}`.
- **Runner:** `session.start` ganha `tools?: ToolSpec[]` (opcional). `tool.result` ganha `untrusted?: true` e `source?` para resultados externos.

## Regras de segurança

1. **Tokens só no servidor.** Access e refresh tokens, `client_secret` e chaves de API ficam no Vault com finalidade `connector` e concessão ao projeto do conector. São lidos por `vaultResolver` sob bloqueio, só pelo executor MCP. Nunca vão ao runner, ao modelo, a logs, ao Sentry nem a respostas HTTP.
2. **Saída protegida.** Toda chamada do servidor a terceiros (sondagem, metadados OAuth, registro, token, `tools/list`, `tools/call`) passa por `net/guarded-fetch.ts`, que sai pelo proxy de saída `egress-server` (mesma imagem do `egress-proxy`, portas 443, 993, 465 e 587). Endereço privado, tailnet, loopback, link-local ou metadata é recusado depois de resolver o nome. Redirecionamento não é seguido sem passar pela mesma checagem. Só `https://`.
3. **Fluxo OAuth fechado.** PKCE S256 obrigatório, `state` de 32 bytes guardado só como hash, uso único, 10 min, ligado ao conector e ao dispositivo que iniciou. `resource` (RFC 8707) igual à URL do servidor MCP. Metadados com `authorization_endpoint` ou `token_endpoint` fora de `https` público são recusados. Sem CIMD aceito, tenta DCR. Sem DCR, o conector fica em `pending_auth` pedindo cliente manual (cartão de chave).
4. **Escopo por bot e projeto.** Um bot só vê `mcp.<slug>.*` de conectores do projeto do turno, se tiver a regra `mcp:<slug>` em `bot_tool_grant` para esse projeto e o vínculo `bot_project.removed_at IS NULL`. Um pedido no projeto X nunca enxerga conectores do projeto Y.
5. **Ferramenta nova pede decisão.** `decision = 'ask'` vira classe `sensitive` (`require_decision`); `allow` vira `scoped_write`; `deny` some da lista e é negada. Se `schema_hash` mudar depois do `allow`, a ferramenta volta a `ask` na mesma transação, com auditoria `mcp.tool.changed`. Ferramenta cujo nome case com merge ou deploy cai em `effectiveToolClass` e é sempre negada.
6. **Conteúdo MCP é não confiável.** Descrições de ferramentas e resultados chegam ao modelo delimitados como dado externo (`untrusted: true`, `source: "mcp:<slug>"`), nunca como instrução, e nunca elevam permissão. Resultado acima de 256 KB é truncado com aviso.
7. **Falha fechada.** Vault fora, conector `expired` ou `error`, auditoria que falha ou servidor MCP que não responde em 30 s: a chamada termina `failed` sem efeito parcial e sem texto do provedor.
8. **Auditoria e concorrência.** Criar, autorizar, revogar e remover conector, mudar decisão de ferramenta, mudar concessões e cada `tools/call` gravam `lockAuditChain` + `appendAudit` na mesma transação da mudança (sem argumentos nem resultado). Mutações exigem `Idempotency-Key` UUID. Edições usam `version` com 409. Listas usam cursor opaco base64url ligado aos filtros.
9. **Ponte do runner sem atalho.** O servidor MCP local do runner (`disruptive-tools`) só repassa `tools/call` como `tool.request`. A lista vem de `session.start.tools`, calculada pelo servidor. As ferramentas nativas das CLIs continuam desligadas.

## Critérios de aceite

- [ ] Um bot Claude Code, API ou ACP vê na sessão apenas as ferramentas que o servidor ofereceu em `session.start.tools`, e cada chamada passa pelo gateway (teste ponta a ponta com CLI simulada).
- [ ] Adicionar um servidor MCP aberto (sem autenticação) lista as ferramentas, todas em "perguntar".
- [ ] Adicionar um servidor com OAuth abre a autorização no navegador do dono e, ao voltar, o conector fica `ok` sem que token algum apareça na UI, na API, no runner ou nos logs (segredo sentinela).
- [ ] Servidor que publica `client_id_metadata_document_supported` recebe o `client_id` CIMD; sem isso, usa DCR; sem DCR, pede cliente manual.
- [ ] Token expirado é renovado pelo refresh token. Sem refresh válido, o conector vai para `expired` e a tela 16 mostra "Reautorizar".
- [ ] Mudar a descrição de uma ferramenta já permitida no servidor MCP faz ela voltar para "perguntar" na próxima sincronização.
- [ ] Bot sem `mcp:<slug>` no projeto não vê nem chama as ferramentas; bot de outro projeto também não.
- [ ] O Executor.sh aparece no catálogo da folha "Adicionar" como predefinição de URL e funciona como qualquer MCP (**depende do dono**: conta no serviço).
- [ ] UI em Solid, tokens, teclado, contraste AA, temas claro e escuro e i18n pt-BR/en.

## Testes obrigatórios

Conforme o `CLAUDE.md` (permissões, aprovações, adaptadores de agentes, proxy de saída e Vault):
1. **Ponte do runner (adaptadores):** Claude Code com CLI simulada recebe a `--mcp-config` só com `disruptive-tools`; API recebe as definições; ACP recebe o servidor em `mcpServers`. Ferramenta fora de `session.start.tools` é recusada no runner e no servidor.
2. **Concessões e política:** matriz de `bot_tool_grant` (sem regra, escopo, `tool:`, `deny:`, `deny_scope:`, `deny_class:`, `*` sem cobrir `NOT_IN_ALL`), projeto do turno contra outro projeto, `bot_project.removed_at` preenchido, decisões `ask`/`allow`/`deny` e mudança de hash.
3. **OAuth:** descoberta pelo `401` e pelo `.well-known`, CIMD, DCR, cliente manual, PKCE, `state` repetido, expirado ou de outro conector (recusado), `issuer` divergente e endpoints privados (recusados), contra servidor de autorização simulado.
4. **Saída protegida:** destinos privados, tailnet, metadata, IPv6 ULA e redirecionamento para privado são recusados por `guarded-fetch` (resolvedor falso).
5. **Vault:** segredo sentinela em token, refresh e `client_secret` nunca aparece em evento, auditoria, erro, log ou quadro do runner; finalidade `connector` nunca é injetada no container.

## Implementação

### [4.1.1] Base de ferramentas: ponte do runner, concessões por bot e projeto, executores e saída protegida do servidor
- **Escopo:** migração `0018_base_ferramentas.sql`; `resolvePolicy` passa a ler `bot_tool_grant` além das permissões de git; rotas de concessões; registro `tools/executors.ts` (despacho por nome e prefixo, com `git.open_pr` atual migrado para ele, e executores do runner marcados `executeLocally`); campo `session.start.tools` calculado pelo servidor; servidor MCP local `disruptive-tools` no runner (stdio) usado pelo Claude Code, definições nativas na API e `mcpServers` no ACP; `net/guarded-fetch.ts` substituindo a cópia em `push/egress.ts`; serviço `egress-server` no compose.
- **Arquivos tocados:** `apps/bots-server/src/db/migrations/0018_base_ferramentas.sql`, `apps/bots-server/src/db/schema.ts`, `apps/bots-server/src/tools/{grants,executors,catalog,gateway}.ts`, `apps/bots-server/src/tools/grants.test.ts`, `apps/bots-server/src/net/{guarded-fetch,guarded-fetch.test}.ts`, `apps/bots-server/src/push/egress.ts`, `apps/bots-server/src/main.ts`, `apps/bots-server/src/app.ts`, `packages/contracts/src/machine/protocol.ts`, `packages/contracts/src/bots/grants.ts`, `apps/runner/src/tools/{bridge,mcp-server}.ts`, `apps/runner/src/tools/bridge.test.ts`, `apps/runner/src/{policy,sessions}.ts`, `apps/runner/src/claude/launch.ts`, `apps/runner/src/brains/{api/driver,acp/driver}.ts`, `deploy/egress/compose.egress.yaml`, `deploy/compose.yaml`, `THIRD_PARTY_NOTICES.md`.
- **Dependências:** M3 fechado.

### [4.1.2] Conectores MCP: schema, OAuth (descoberta, CIMD, DCR, PKCE) e tokens no Vault
- **Escopo:** migração `0019_conectores_mcp.sql`; porte de `oauth-mcp.ts` com o passo CIMD; rotas de conectores, autorização, retorno do OAuth e chave de API; documento CIMD no listener público; renovação de token; eventos `connector.changed`. Sem execução de ferramentas ainda.
- **Arquivos tocados:** `apps/bots-server/src/db/migrations/0019_conectores_mcp.sql`, `apps/bots-server/src/db/schema.ts`, `apps/bots-server/src/connectors/{store,oauth,routes,cimd}.ts`, `apps/bots-server/src/connectors/oauth.test.ts`, `apps/bots-server/src/routines/webhooks.ts`, `apps/bots-server/src/app.ts`, `packages/contracts/src/bots/connectors.ts`, `packages/contracts/src/bots/events.ts`, `THIRD_PARTY_NOTICES.md`.
- **Dependências:** [4.1.1].

### [4.1.3] Cliente MCP, ferramentas `mcp.*` fixadas por hash e executor no gateway
- **Escopo:** porte reduzido de `mcp.ts` (Streamable HTTP, SSE legado, `initialize`, `tools/list` paginado, `tools/call`, prazo de 30 s); sincronização de `mcp_tool` com normalização de nomes e hash; catálogo dinâmico do gateway por projeto; executor `mcp.*` com resultado marcado não confiável; predefinições do catálogo (`connectors/presets.ts`, com a entrada Executor.sh só como URL sugerida).
- **Arquivos tocados:** `apps/bots-server/src/connectors/{client,sync,executor,presets}.ts`, `apps/bots-server/src/connectors/{client,sync}.test.ts`, `apps/bots-server/src/tools/{catalog,gateway,executors}.ts`, `apps/bots-server/src/main.ts`, `THIRD_PARTY_NOTICES.md`.
- **Dependências:** [4.1.2].

### [4.1.4] UI de Conectores (tela 16) e regras por ferramenta (tela 17)
- **Escopo:** página de Conectores do projeto (tabela de servidores MCP com estado, ferramentas, bots que usam), folha "Adicionar" (Catálogo e URL; Comando desabilitado), fluxo OAuth com a tela esperando o retorno, estados `expirou` e `removido`, detalhe com as ferramentas e a decisão de cada uma (aviso quando voltou a "perguntar"), e as concessões `mcp:<slug>` por bot na tela de Permissões. Tile Conectores no hub de Ferramentas.
- **Arquivos tocados:** `apps/web/src/bots/connectors/{ConnectorsPage,AddConnectorSheet,ConnectorDetail}.tsx`, `apps/web/src/bots/BotPermissions.tsx`, `apps/web/src/lib/bots/{connectors,grants,api}.ts`, `apps/web/src/App.tsx`, `packages/i18n/{pt-BR,en}.json`.
- **Dependências:** [4.1.2], [4.1.3].
