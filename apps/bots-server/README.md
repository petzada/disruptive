# bots-server

Servidor dos bots na VPS: Bun, Hono, Drizzle e Postgres 17. Spec: [M2-02](../../docs/specs/m2/02-servidor.md). Contrato: [bots-rpc](../../docs/contracts/bots-rpc.md).

## Configuração

Só por ambiente, nunca por argumento:

| Variável | Uso |
|---|---|
| `DATABASE_URL` | URL `postgres://` do banco. |
| `DATABASE_URL_FILE` | Alternativa: caminho de um arquivo com a URL (segredo do compose). Não use as duas. |
| `PORT` | Porta HTTP. Padrão `3000`. |
| `HOST` | Interface. Padrão `0.0.0.0` (dentro do container). |
| `BOTS_WEB_ORIGIN` | Origem HTTPS exata da web do dono, por exemplo `https://<máquina>.<tailnet>.ts.net`. Só `https://host[:porta]`, sem caminho. Sem ela, login e logout respondem 403. |

## Ciclo de vida

1. O processo escuta logo ao subir, mas `GET /healthz` responde `503 {ready:false}`.
2. Aplica as migrações pendentes de `src/db/migrations` numa transação única, sob advisory lock. Repetir é seguro. Tenta de novo só em erro de conexão (até 30 vezes, a cada 2 s).
3. Depois disso, `/healthz` responde `200 {ready:true}` enquanto o banco responder, for Postgres 17+ e tiver a última migração desta versão.

Uma migração já aplicada nunca muda (o checksum é conferido). Migrações são aditivas: uma imagem anterior tolera migrações mais novas, para o rollback.

## Schema 0001

`workspace`, `member` (um dono por workspace), `project` (um Pessoal por workspace), `bot`, `bot_project` e `device` (só o resumo SHA-256 do token). Nomes são únicos por workspace, e chaves estrangeiras compostas `(workspace_id, id)` impedem vínculos entre workspaces. O workspace único do MVP, o dono e o Pessoal nascem no bootstrap da conta (#158). No `bot`, o nome tem até 40 caracteres, `face` exige `color` e `accessory`, e `brain` (e `fallback`, quando houver) exige `kind` (`claude`, `acp` ou `api`) e `model`: strings não vazias. Campo ausente, JSON null ou de outro tipo é recusado. `src/db/schema.ts` espelha a migração para o Drizzle, e um teste confere as colunas.

## Schema 0001_sessoes_dono

Migração aditiva da #158, entre a `0001_schema_inicial` e a reserva 0002 do M2-04. `member_credential` guarda só o hash Argon2id (formato PHC `$argon2id$`) da senha do dono. `web_session` guarda só o resumo SHA-256 do token da sessão web, com vencimento e revogação.

## Criar o dono

Não existe cadastro pela web. O dono nasce de um comando local dentro da imagem, que lê e-mail e senha do stdin, nunca de argumento nem de variável de ambiente:

```sh
docker compose exec bots-server bun bootstrap-owner.js
```

- Num terminal, o comando desliga o eco e pede e-mail e senha duas vezes. A senha tem de 12 a 256 caracteres.
- Sem terminal (`docker compose exec -T`), lê duas linhas do stdin: e-mail e senha, sem confirmação. Serve para o instalador, que deve passar os valores por pipe, nunca na linha de comando.
- Aplica as migrações pendentes antes. Numa transação só, sob advisory lock, cria o workspace (se ainda não houver um), o dono, a credencial Argon2id (64 MiB, 3 passagens) e o projeto Pessoal. Recusa um banco com mais de um workspace.
- Idempotente: com um dono já criado, sai antes de ler a entrada e não altera nada, nem com outro e-mail ou outra senha. O banco também impede um segundo dono.
- Códigos de saída: `0` dono criado, `3` já existia (o instalador trata como sucesso), `2` entrada inválida ou cancelada, `1` falha de banco ou configuração. Nos casos 1 a 3, nada foi alterado. As mensagens vão para o stderr e nunca trazem e-mail, senha ou URL.

## Redefinir a senha do dono

Não existe recuperação por e-mail nem pela web (#351). Quem tem root na VPS troca a senha pelo mesmo comando, com `--reset`:

```sh
docker compose -p disruptive --project-directory /opt/disruptive \
  --env-file /etc/disruptive/compose.env --env-file /etc/disruptive/secrets/firecrawl.env \
  -f /opt/disruptive/compose.yaml -f /opt/disruptive/compose/gate.yaml \
  exec bots-server bun bootstrap-owner.js --reset
```

- Num terminal, desliga o eco e pede a nova senha duas vezes (12 a 256 caracteres). Sem terminal (`exec -T`), lê uma linha do stdin. A senha nunca vai em argumento nem em variável de ambiente; qualquer argumento além de `--reset` é recusado sem ser repetido na tela.
- Numa transação só, sob o advisory lock do bootstrap: troca o hash Argon2id, encerra todas as sessões web do dono (e com elas os códigos de pareamento ainda não usados) e grava `owner.password_reset` na auditoria (ator `system:bootstrap-owner`, alvo `member:<id>`), sem a senha.
- Os aparelhos pareados (desktop e PWA) continuam: o token deles não depende da senha. Para tirar o acesso de um aparelho, use "Tirar acesso" na web da VPS depois de entrar com a senha nova.
- Códigos de saída: `0` senha trocada, `4` ainda não há dono (rode sem `--reset`), `2` entrada inválida, curta ou cancelada, `1` falha de banco ou configuração. Nos casos 1, 2 e 4, nada foi alterado.
- Sem `--reset`, o comando continua igual: o instalador não muda.

## Sessão web do dono

Rotas de [M2-02 no contrato](../../docs/contracts/bots-rpc.md), sob `/api/v1`:

- `POST /session` com `{email, password}` responde 201 `{memberId}` e o cookie `__Host-dsr_session` (HttpOnly, Secure, SameSite=Strict, Path=/, 12 h). O token é aleatório, de 256 bits, e só o resumo vai para o banco.
- `DELETE /session` revoga a sessão do cookie, apaga o cookie e responde 204, mesmo sem sessão ativa.
- Toda operação web exige `Origin` igual a `BOTS_WEB_ORIGIN` e, se o navegador mandar, `Sec-Fetch-Site: same-origin`. `Host` e `X-Forwarded-*` nunca são usados. Sem CORS.
- Conta inexistente e senha errada dão a mesma resposta 401, com o mesmo custo de Argon2id. Entrada fora do formato dá 400 sem efeito.
- Limite em memória, em janela de 15 min: 5 tentativas por conta (exista ou não) e 20 por endereço da conexão, que vem do Bun e nunca de cabeçalho. Atrás do Tailscale Serve todos chegam pelo mesmo endereço, então o limite por endereço vale para o conjunto. Passou do limite, 429 com `retryAfterMs` e `Retry-After`. Login certo zera as falhas da conta.
- `requireOwnerSession` (em `src/auth/routes.ts`) protege a emissão de pareamento da #159.
- Logs registram só o resultado (`origin`, `rate_limited`, `credentials`), nunca e-mail, senha, token ou endereço.

## Schema 0001_tokens_dispositivos

Migração aditiva da #159, depois da `0001_sessoes_dono` e antes da reserva 0002. `pairing_challenge` guarda só o HMAC-SHA256 do código, com chave aleatória que vive na memória do processo (reiniciar invalida os desafios pendentes). `event_ticket` guarda só o resumo SHA-256 do ticket. `workspace_event_seq` e `workspace_event` são o log de eventos v1, com `seq` crescente por workspace e os 10 000 últimos eventos guardados. O token do dispositivo continua em `device.token_hash` (SHA-256).

## Schema 0002_sessoes_bots

Migração aditiva da #164 (spec [M2-04](../../docs/specs/m2/04-sessoes.md)). `bot_session` guarda uma referência de sessão de CLI por bot, projeto, conversa e `slot` (o `slot` separa sessões irmãs do trabalho paralelo da #167; aqui só existe o 0). A chave estrangeira composta para `bot_project` recusa um bot fora do projeto e apaga as sessões quando o vínculo some. `resume_id` é o id de sessão da CLI no container (não é segredo), gravado pelo `done` do runner de forma idempotente por `resume_run_id`. Trocar o cérebro da sessão descarta o `resume_id`. `conversation_id` ganha a chave estrangeira na 0004 (#168). Uma imagem anterior ignora a tabela, então o rollback não precisa de migração de volta.

## Sessões dos bots (M2-04)

- `src/sessions/store.ts`: `resolveSession` (cria ou devolve a sessão do escopo), `recordDone` e `clearResume`.
- `src/sessions/prefix.ts`: `buildInstructionPrefix` monta o prefixo fixo das instruções só com dados do bot e do projeto, sem data nem ids, com finais de linha normalizados. Mesmas configurações, mesmos bytes, cache quente.
- `src/sessions/coordinator.ts` e `queue.ts` (#167). Instancie um único `SessionCoordinator` por servidor depois de migrar o banco. Ao iniciar, ele marca como `lost` os turnos cuja entrega é incerta e retoma a fila na conexão do runner. `startTurn` deduplica por execução e mensagem e retorna o `runId` original e `queued`. A sessão é reservada na entrada da fila. Um pedido independente pode usar outra sessão após mais de 60 s e uma solicitação de ferramenta, mesmo negada. `maxSessions` aceita de 1 a 8 e tem padrão 2. Passe `replyToRunId` para direcionar correções e respostas. `interrupt(runId)` também cancela pedidos na fila. Aguarde `settled()` para confirmar a persistência. Eventos incluem workspace, mensagem, execução e sessão.
- `src/machine/channel.ts`: o lado do servidor do canal de máquina. Só os quatro comandos do contrato, validados antes de entrar na outbox; `seq` por instância, reenvio a partir do `lastAck` do `hello`, ack cumulativo e deduplicação por `runId`, `messageId` e `callId`. Uma instância nova do bot nunca recebe os quadros da anterior: os runs dela viram `lost`. Todo `tool.request` é negado até a política do M2-07.

O canal já está ligado ao socket da entrada de máquina (`src/machine/main.ts`). O coordenador precisa do Postgres e é ligado ao processo da API junto com as rotas de DM (#168).

## Pareamento e dispositivos

Rotas de [M2-02 no contrato](../../docs/contracts/bots-rpc.md), sob `/api/v1`. Tipos em `packages/contracts/src/bots/devices.ts`.

- `POST /pairings` (sessão do dono, origem configurada): 201 `{code, expiresAt}`. Código de oito dígitos, string, por 5 min. Um desafio novo substitui o anterior da mesma sessão; a emissão trava a linha da sessão antes, então emissões simultâneas deixam um só desafio ativo. O QR é desenhado na página a partir de `{version:1, origin, code}` (`encodePairingQr`).
- `POST /devices` com `{code, label, kind}`: 201 `{deviceId, token}`, o token uma única vez. O desafio é consumido por `UPDATE` condicional (uso único mesmo em corrida). Código errado conta como erro em todos os desafios ativos; com 5 erros o desafio morre. Errado, vencido, repetido, esgotado ou de sessão encerrada dão o mesmo 401. Limite de 20 tentativas por endereço da conexão em 15 min (429 com `retryAfterMs`).
- Dispositivos usam `Authorization: Bearer <token>`. Pedido de navegador (com `Origin`) só da origem configurada; sem `Origin` (transporte nativo do desktop) passa. `lastSeenAt` é atualizado no máximo uma vez por minuto.
- `GET /devices` (dono ou dispositivo): `{items:[{id, label, kind, lastSeenAt?}], nextCursor}`, por criação e id, `?after=&limit=` (1–100, padrão 50). Só dispositivos ativos.
- `DELETE /devices/:id` (dono ou dispositivo): 204, idempotente. Na mesma transação revoga o token, invalida tickets pendentes e grava `device.revoked`; depois do commit fecha com 4401 os WebSockets abertos do dispositivo. Outro workspace ou id desconhecido: 404.

## Eventos

Tipos em `packages/contracts/src/bots/events.ts`.

- `POST /events/tickets` (só dispositivo): 201 `{ticket, expiresAt}`, uso único, 30 s, até 5 pendentes por dispositivo.
- `WSS /api/v1/events`: o primeiro quadro, em até 5 s, é `{type:"auth", ticket, afterSeq?}`. Nada sai antes. Ticket inválido, vencido, repetido ou de dispositivo revogado fecha com 4401. Upgrade com `Origin` diferente da configurada dá 403; sem `Origin` (nativo) passa.
- Envelope `{v:1, eventId, seq, type, at, data}` em ordem de `seq`. Sem `afterSeq`, com cursor à frente do servidor ou anterior aos eventos guardados, o servidor manda `{v:1, type:"resync.required", data:{throughSeq}}` e segue a partir dali. Com cursor válido, repete o que faltou e continua ao vivo.
- Eventos duráveis vão para o banco na transação da alteração (`appendEvent`, com `data` enviado como texto e convertido em `jsonb` pelo Postgres, igual no postgres.js e no PGlite); o hub em memória só avisa os canais, que buscam no banco a partir do próprio cursor. Canal que não lê é fechado (1013) e reconecta pelo cursor. Cliente reconecta com novo ticket e espera de 1 a 30 s (`reconnectDelayMs`).
- Logs registram só o resultado (`ticket`, `revoked`, `origin`, `timeout`), nunca código, token, ticket, nome do dispositivo ou endereço.

## Desenvolvimento

- `bun test apps/bots-server` roda os testes contra Postgres real em WASM (PGlite), sem Docker.
- `bun run build` gera `dist/main.js`, `dist/bootstrap-owner.js` e `dist/migrations`.
- Imagem: `docker build -f apps/bots-server/Dockerfile .` a partir da raiz. Roda como `bun`, com `/var/log/disruptive` já criado e de `bun:bun` para o volume de logs.
