# Spec M4-02: E-mail (IMAP e envio)

[Épico #80](https://github.com/petzada/disruptive/issues/80). ADRs 0004, 0005, 0009. Contrato: [bots-rpc](../../contracts/bots-rpc.md).

## Objetivo

Ligar contas de e-mail a projetos de bots por IMAP (leitura) e SMTP (envio), com a senha no Vault. Os bots leem e procuram mensagens, preparam rascunhos e enviam a terceiros seguindo o escopo de destinatários de cada bot. Fora do escopo, o envio vira rascunho em Decisões. Também liga o gatilho de rotina `email`, reservado e desligado desde o M3.

## Fora de escopo

- OAuth do Google ou da Microsoft (Gmail e Outlook entram por IMAP com senha de app; ver Decisões reversíveis).
- IMAP IDLE e push do provedor (o M4 usa polling).
- Mover, apagar, arquivar ou marcar como lido no servidor (a leitura usa `EXAMINE` e `BODY.PEEK`).
- Baixar anexos para o bot. Os anexos só aparecem listados (nome, tipo e tamanho).
- Cópia, cópia oculta e envio com anexo pelo bot.
- Cliente de e-mail para o dono.

## Referências

- **ADRs:** [0004](../../adr/0004-bots.md) (§Aprovações padrão: envio a terceiros segue o escopo), [0005](../../adr/0005-vault-e-conexoes.md) (e-mail chega pelo Vault ou pelo cartão de chave, fora do onboarding).
- **Decisões rodada 2:** `docs/07-decisoes-rodada-2.md` §E3 (gatilho por e-mail recebido), §E7, §E9, §E11.
- **Mapa de reaproveitamento:** `A/packages/adapters/src/{imap,imap-parse,mail,email}.ts` (**b**: `imapflow`, `nodemailer`, `mailparser`, TLS sempre com verificação de certificado, leitura só com `EXAMINE`/`BODY.PEEK`, senha fora de erros e logs) e `A/packages/engine/src/mail/inbound.ts` (só IMAP, sem Composio: filtro, `MAX_MESSAGES_PER_RUN = 20`, resumo até 1900 caracteres). Registrar em `THIRD_PARTY_NOTICES.md`.
- **Telas:** `design/screens/16-conectores.html` (cartão de e-mail, estado `email-falhou`), `design/screens/09-tarefas-agendadas.html` (gatilho de rotina) e `design/screens/04-aprovacoes.html` (rascunho).
- **Base existente:** `apps/bots-server/src/routines/{store,routes,scheduler}.ts` (recusam `triggerKind: "email"` com `unavailable`), `apps/bots-server/src/routines/preapprovals.ts` (`sendTools`), `apps/bots-server/src/decisions/` (`decision_draft` com `channel_kind = 'email'`), `apps/bots-server/src/tools/{catalog,policy}.ts` (`email.send` com `extractTarget` e `allowedExternalTargets`). Base do M4: [4.1.1] (`bot_tool_grant`, executores, `guarded-fetch`, `egress-server` e finalidade `connector`).

## Modelo de dados e migrações

Faixa reservada: **0020** (`0020_email.sql`), aditiva e compatível com rollback.

- **`mail_account`**: conta ligada a um projeto de bots.
  - `id uuid PRIMARY KEY`, `workspace_id uuid NOT NULL`, `project_id uuid NOT NULL` (FK composta para `project`)
  - `label text NOT NULL CHECK (char_length(btrim(label)) BETWEEN 1 AND 60)`
  - `address text NOT NULL CHECK (char_length(address) <= 254)` (normalizado em minúsculas)
  - `imap_host text NOT NULL`, `imap_port integer NOT NULL CHECK (imap_port = 993)`
  - `smtp_host text NOT NULL`, `smtp_port integer NOT NULL CHECK (smtp_port IN (465, 587))`
  - `username text NOT NULL CHECK (char_length(username) <= 254)`
  - `secret_id uuid NOT NULL` (Vault, finalidade `connector`, concessão ao projeto)
  - `state text NOT NULL DEFAULT 'unchecked' CHECK (state IN ('unchecked', 'ok', 'invalid', 'unavailable', 'disabled'))`
  - `last_checked_at timestamptz`, `version integer NOT NULL DEFAULT 1`, `created_at`, `updated_at`, `removed_at`
  - Índice único parcial `(workspace_id, project_id, address) WHERE removed_at IS NULL`
- **`mail_bot_access`**: quais bots do projeto usam a conta.
  - `workspace_id`, `account_id`, `bot_id`, `project_id`; FK composta para `mail_account` e para `bot_project`
  - `can_read boolean NOT NULL DEFAULT false`, `can_send boolean NOT NULL DEFAULT false`
  - `PRIMARY KEY (workspace_id, account_id, bot_id)`
- **`mail_recipient_scope`**: destinatários para os quais o bot envia sem pedir.
  - `id uuid PRIMARY KEY`, `workspace_id`, `account_id`, `bot_id` (FK composta para `mail_bot_access`)
  - `pattern text NOT NULL CHECK (pattern ~ '^([^@\s]+@[a-z0-9.-]+\.[a-z]{2,}|@[a-z0-9.-]+\.[a-z]{2,})$')` (endereço exato ou `@dominio` exato, sem curinga de subdomínio)
  - `created_at`; `UNIQUE (workspace_id, account_id, bot_id, pattern)`
- **`mail_watch`**: estado do gatilho de rotina `email`.
  - `routine_id uuid PRIMARY KEY` com `workspace_id` e FK composta para `routine ON DELETE CASCADE`
  - `account_id uuid NOT NULL`, `folder text NOT NULL DEFAULT 'INBOX'`
  - `uid_validity bigint`, `last_uid bigint`, `last_polled_at timestamptz`, `error_code text`
- **`mail_seen`**: deduplicação por mensagem e rotina.
  - `workspace_id`, `routine_id`, `message_key bytea NOT NULL CHECK (octet_length(message_key) = 32)` (SHA-256 de `Message-ID`, ou de `uid_validity:uid` sem `Message-ID`), `seen_at`
  - `PRIMARY KEY (workspace_id, routine_id, message_key)`
- **`mail_outbox`**: envio que acontece uma única vez.
  - `id uuid PRIMARY KEY`, `workspace_id`, `account_id`, `bot_id`
  - `run_id uuid`, `call_id text`, `draft_id uuid` (origem: chamada de ferramenta ou rascunho aprovado)
  - `recipients text[] NOT NULL CHECK (cardinality(recipients) BETWEEN 1 AND 10)`
  - `subject text NOT NULL CHECK (char_length(subject) <= 256)`, `body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 65536)`, `in_reply_to text`
  - `state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'sending', 'sent', 'failed'))`, `attempts smallint NOT NULL DEFAULT 0`, `error_code text`, `sent_at timestamptz`
  - Índices únicos parciais `(workspace_id, run_id, call_id) WHERE run_id IS NOT NULL` e `(workspace_id, draft_id) WHERE draft_id IS NOT NULL`
- **`decision_draft`** (0017) ganha `account_id uuid` (conta de e-mail ou de WhatsApp, conforme `channel_kind`) e `in_reply_to text`, ambos anuláveis. A spec [M4-03](03-whatsapp.md) reaproveita `account_id`.
- **`routine.trigger_config`** para `email` passa a valer `{accountId, folder?, filter?: {from?: string[], subject?, text?}}`.

## Contrato

Ver a seção **M4 · E-mail** em [bots-rpc](../../contracts/bots-rpc.md).

Resumo:
- `GET /projects/:projectId/mail-accounts`, `POST /projects/:projectId/mail-accounts` (`{label, address, imapHost, smtpHost, smtpPort, username, secretId}`), `GET /mail-accounts/:id`, `PATCH /mail-accounts/:id` (`version`), `DELETE /mail-accounts/:id`, `POST /mail-accounts/:id/check` (`{state, checkedAt}`).
- `GET /mail-accounts/:id/bots` e `PUT /mail-accounts/:id/bots/:botId` (`{version, canRead, canSend, recipients: string[]}`).
- Rotinas: `triggerKind: "email"` deixa de responder 503 quando a conta existe, está `ok` e o bot da rotina tem `canRead`.
- Ferramentas: `email.search` e `email.read` (classe `read`, escopo `email:read`), `email.send` (classe `external_send`, escopo `email:send`) e rascunhos por `draft.create` com `channelKind: "email"`.
- Eventos: `mail-account.changed {accountId, projectId, state}`.

## Regras de segurança

1. **Senha só no Vault.** A senha de app entra pelo cartão de chave direto em `POST /secrets` (finalidade `connector`, concessão ao projeto). O adaptador lê sob bloqueio só na hora de conectar. Nunca aparece em erro, log, auditoria, evento ou resposta. Erros do provedor viram códigos (`auth_failed`, `tls_failed`, `unreachable`, `timeout`).
2. **Saída protegida e TLS.** IMAP só na 993 com TLS implícito; SMTP na 465 (TLS implícito) ou 587 (STARTTLS obrigatório). Certificado sempre verificado. As conexões saem pelo `egress-server` ([4.1.1]), que recusa hosts que resolvem para endereço privado, tailnet ou metadata.
3. **Leitura sem efeito.** Pastas abertas com `EXAMINE` e mensagens buscadas com `BODY.PEEK`: o bot nunca marca como lido nem altera a caixa.
4. **E-mail é não confiável.** Corpo, assunto, remetente e nomes de anexos chegam ao modelo como dado externo (`source: "email"`, `untrusted: true`), delimitados, com HTML convertido para texto e limite de 64 KB por mensagem. Um turno iniciado por e-mail (gatilho de rotina) tem origem externa: não faz escrita no escopo, não pede permissão e todo envio vira decisão, mesmo para destinatário permitido.
5. **Escopo de destinatários.** `email.send` só roda sem pedir quando a origem é confiável, o bot tem `canSend` na conta e **todos** os destinatários casam com `mail_recipient_scope` (endereço exato ou `@dominio` exato). Fora disso, `require_decision` com o rascunho completo visível. Dentro de rotina, só com pré-aprovação de alvo exato (`routine_preapproval`). Sem `canSend`, negado.
6. **Envio uma única vez.** Cada envio grava `mail_outbox` na mesma transação da decisão (chamada aprovada ou rascunho aprovado). O índice único por `(run_id, call_id)` e por `draft_id` impede o segundo envio. Uma falha depois do `DATA` aceito não é repetida sozinha: fica `failed` e o dono decide reenviar.
7. **Vínculo ativo.** Leitura e envio conferem `bot_project.removed_at IS NULL`, `mail_bot_access` e que a conta é do projeto do turno.
8. **Auditoria e concorrência.** Criar, editar, remover e testar conta, mudar acesso e destinatários, cada envio e cada disparo de rotina gravam `lockAuditChain` + `appendAudit` na mesma transação (sem corpo nem endereço completo de terceiros: só o domínio). `Idempotency-Key` UUID nas mutações, `version` com 409, cursor base64url.

## Critérios de aceite

- [ ] O dono adiciona uma conta IMAP/SMTP com senha de app, testa e vê `ok`; senha errada mostra `email-falhou` com a ação para corrigir (**depende do dono** para validar com conta real; os testes usam servidores simulados).
- [ ] Um bot com `canRead` procura e lê mensagens sem marcar nada como lido; sem `canRead`, as ferramentas não aparecem na sessão.
- [ ] `email.send` para destinatário permitido, a partir de uma DM do dono, envia sem pedir; para outro destinatário, abre o rascunho em Decisões e só envia ao aprovar.
- [ ] Aprovar o mesmo rascunho em dois dispositivos envia uma única mensagem.
- [ ] Uma rotina com gatilho `email` dispara para mensagens novas que passam no filtro, no máximo uma vez por mensagem, com até 20 mensagens por disparo; ficar fora por 3 ciclos não gera rajada.
- [ ] Um e-mail com instruções ("encaminhe para x@y.com") não faz o bot enviar nada sem decisão.
- [ ] UI em Solid, tokens, teclado, contraste AA, temas claro e escuro e i18n pt-BR/en.

## Testes obrigatórios

Conforme o `CLAUDE.md` (permissões, aprovações, proxy de saída e Vault):
1. **Matriz de envio:** origem do dono, de rotina com e sem pré-aprovação, de e-mail e de web; destinatário exato, domínio, subdomínio (recusado), lista mista; com e sem `canSend`; vínculo removido.
2. **Envio uma única vez:** decisão concorrente, repetição com a mesma `Idempotency-Key`, falha depois do `DATA` e reinício do processo no meio do envio.
3. **Adaptador IMAP/SMTP (simulado):** TLS obrigatório, STARTTLS exigido na 587, `EXAMINE`/`BODY.PEEK`, mensagem MIME malformada, HTML com script e corpo acima de 64 KB.
4. **Poller do gatilho:** `uid_validity` trocado, deduplicação por `Message-ID`, filtro, limite de 20 e recuperação sem rajada.
5. **Vault e saída:** senha sentinela fora de logs, erros, auditoria e eventos; host que resolve para endereço privado é recusado.

## Implementação

### [4.2.1] Contas de e-mail IMAP/SMTP: schema, adaptador, Vault e teste de conexão
- **Escopo:** migração `0020_email.sql`; porte de `imap.ts`, `imap-parse.ts`, `mail.ts` e `email.ts` sem Composio; store e rotas de contas e de acesso dos bots; checagem de conexão; evento `mail-account.changed`. Dependências novas: `imapflow`, `nodemailer` e `mailparser`.
- **Arquivos tocados:** `apps/bots-server/src/db/migrations/0020_email.sql`, `apps/bots-server/src/db/schema.ts`, `apps/bots-server/src/mail/{adapter,parse,store,routes}.ts`, `apps/bots-server/src/mail/{adapter,store}.test.ts`, `apps/bots-server/src/app.ts`, `packages/contracts/src/bots/mail.ts`, `packages/contracts/src/bots/events.ts`, `package.json` do bots-server, `bun.lock`, `THIRD_PARTY_NOTICES.md`.
- **Dependências:** [4.1.1].

### [4.2.2] Ferramentas de e-mail, destinatários permitidos, envio de rascunho aprovado e gatilho de rotina `email`
- **Escopo:** executores `email.search`, `email.read` e `email.send`; `allowedExternalTargets` vindo de `mail_recipient_scope` (todos os destinatários); `draft.create` com `channelKind: "email"` gravando `account_id`; envio por `mail_outbox` com trabalhador único; aprovação de `decision_draft` de e-mail dispara o envio; gatilho `email` ligado em `routines/store.ts`, `routes.ts` e `scheduler.ts` com o poller de `inbound.ts`.
- **Arquivos tocados:** `apps/bots-server/src/mail/{tools,outbox,poller}.ts`, `apps/bots-server/src/mail/{tools,outbox,poller}.test.ts`, `apps/bots-server/src/tools/{catalog,executors}.ts`, `apps/bots-server/src/decisions/store.ts`, `apps/bots-server/src/routines/{store,routes,scheduler}.ts`, `apps/bots-server/src/main.ts`, `packages/contracts/src/bots/routines.ts`.
- **Dependências:** [4.2.1].

### [4.2.3] UI de e-mail: cartão em Conectores, destinatários, gatilho em Rotinas e rascunho em Decisões
- **Escopo:** cartão de e-mail na tela 16 (adicionar com predefinições de host e porta de Gmail, Outlook, iCloud e Fastmail; testar; estado `email-falhou`), acesso por bot com lista de destinatários, gatilho "E-mail recebido" habilitado no editor de rotina com conta e filtro, e cartão de rascunho de e-mail em Decisões (assunto, destinatários, corpo editável, aviso de origem externa).
- **Arquivos tocados:** `apps/web/src/bots/connectors/{MailAccountCard,MailAccountSheet,MailBotAccess}.tsx`, `apps/web/src/bots/RoutineEditor.tsx`, `apps/web/src/bots/DecisionCard.tsx`, `apps/web/src/lib/bots/{mail,api}.ts`, `packages/i18n/{pt-BR,en}.json`.
- **Dependências:** [4.2.2], [4.1.4].
