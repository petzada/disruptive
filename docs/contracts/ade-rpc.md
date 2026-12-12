# Contrato: UI ↔ ade-server (M1)

Implementado em `packages/contracts` com Effect Schema e `effect/rpc`, sobre um WebSocket local (`/ws?token=`). Nomes no código em inglês. Esta é a fonte para os tipos: mudar o contrato exige atualizar este arquivo na mesma PR.

Base: o contrato do T3 (`T3/packages/contracts/src/{rpc,orchestrationV2}.ts`), podado.

## Transporte (0.4.3)
- **Endpoint:** `ws://127.0.0.1:<port>/ws?token=<token>`. O token é conferido em tempo constante antes do upgrade (401 sem ele) e nunca vai para logs.
- **Serialização:** JSON (`RpcSerialization.layerJson`). O heartbeat do servidor (`{"_tag":"Pong"}` a cada 20 s ocioso) e o ping do cliente já são texto JSON, o socket é só de loopback (o msgpack não economiza nada que importe) e os frames ficam legíveis no devtools.
- **Código:** um arquivo por grupo em `packages/contracts/src/groups/` (hoje `server.ts`, `project.ts`, `github.ts`, `thread.ts` e `events.ts`), unidos em `AdeRpcGroup` (`src/rpc.ts`). Erros em `src/errors.ts`.
- **Cliente:** `@disruptive/contracts/client`, sem UI e sem framework: `createAdeClient({ endpoint: {url, token} | () => Promise<{url, token}> })` expõe o cliente RPC e o estado da conexão (`connecting | open | reconnecting | closed`) como um observável simples. Reconecta sozinho com backoff exponencial (250 ms, dobrando, teto de 5 s), relendo o endpoint a cada tentativa. A ligação com Solid (`useAde()`) e a origem de `{port, token}` (comando `ade_connection` e evento `ade-restarted` do Tauri, ou `VITE_ADE_URL` em dev web) ficam em `apps/web/src/lib/ade/`.

## Modelo

```ts
Project   { id, name, path, defaultBranch?, remoteUrl?, pinned: boolean, collapsed: boolean,
            permissionModeDefault: "auto" | "bypass", lastActivityAt, createdAt }
Thread    { id, projectId, title, slug, status: "idle"|"running"|"waiting"|"error"|"archived",
            workspace: { kind: "worktree", path, branch, baseRef } | { kind: "folder", path },
            provider: "claude", model, effort?, permissionMode: "auto"|"bypass",
            providerSessionId?, contextUsage?: { usedTokens, windowTokens },
            pr?: { number, url, state, checks: "pending"|"passing"|"failing"|"none" },
            issue?: { number, url, title }, createdAt, updatedAt, archivedAt? }
Message   { id, threadId, role: "user"|"assistant"|"system", parts: Part[], createdAt, turnId? }
Part      = Text { text } | Image { attachmentId, mime } | FileRef { path, range? }
          | ToolCall { callId, name, input, status, output?, durationMs? }
          | Thinking { text } | Approval { approvalId } | Marker { kind: "compacted"|"agent-switched"|"worktree-removed" }
          // No fio, cada parte leva o discriminador `type`: "text" | "image" | "fileRef" | "toolCall"
          // | "thinking" | "approval" | "marker". ToolCall.status: "running" | "done" | "error".
QueuedMessage { id, threadId, parts, createdAt }
Approval  { id, threadId, kind: "tool"|"command"|"file-write"|"other", summary, detail,
            status: "pending"|"approved"|"denied", decidedAt? }
Terminal  { id, title, cwd, cols, rows, status: "running"|"exited", exitCode? }
```

## RPCs (pedido → resposta)

| Grupo | RPC | Entrada → Saída |
|---|---|---|
| server | `server.info` | `{}` → `{version, dataDir, platform}` (`version` do package.json do servidor, `dataDir` já resolvido, `platform` = `process.platform`) |
| project | `project.list` | `{}` → `Project[]` |
| | `project.addFolder` | `{path}` → `Project` (erro: `NotAFolder`). Idempotente: a mesma pasta (no Windows, sem diferenciar maiúsculas nem `/` e `\`) devolve o projeto existente |
| | `project.clone` | `{repo: "owner/name", parentDir?}` → `Project` (progresso via evento `clone.progress`; erros: `GitHubAuthMissing`, `GitError`, `NotAFolder`). Destino `<parentDir ou C:\dev>/<name>`; se já houver um clone lá, só adiciona |
| | `project.detect` | `{roots?: string[]}` → `{path, name, remoteUrl?}[]` (ignora os já adicionados) |
| | `project.update` | `{id, pinned?, collapsed?, name?, permissionModeDefault?}` → `Project` (erro: `NotFound`; nome vazio volta ao nome da pasta) |
| | `project.remove` | `{id}` → `{}` (erro: `NotFound`; não apaga nada do disco) |
| github | `github.listRepos` | `{owner?}` → `{fullName, private, updatedAt}[]`, do mais recente ao mais antigo (erros: `GitHubAuthMissing`, `GitHubError`). Sem `owner`, junta `petzada` e `marct-tecnologia` |
| | `github.listIssues` | `{projectId, query?}` → `{number, title, url, labels}[]` |
| thread | `thread.list` | `{projectId, includeArchived?}` → `Thread[]`, do `updatedAt` mais recente ao mais antigo |
| | `thread.create` | `{projectId, text?, parts?, mode?: "worktree"|"folder", issueNumber?, issueTitle?}` → `Thread` (erros: `NotFound`, `GitError`). Ver [Threads (1.2.1)](#threads-121) |
| | `thread.get` | `{id}` → `{thread, messages: Message[], queue: QueuedMessage[], approvals: Approval[]}` (erro: `NotFound`; até a 1.3.1, `messages`, `queue` e `approvals` vêm vazios) |
| | `thread.rename` | `{id, title}` → `Thread` (erro: `NotFound`; o slug e a branch não mudam; título vazio não muda nada) |
| | `thread.archive` | `{id, removeWorktree: boolean}` → `{}` |
| | `thread.setPermissionMode` | `{id, mode}` → `Thread` (erro: `NotFound`) |
| | `thread.setModel` | `{id, model, effort?}` → `Thread` (erro: `NotFound`; sem `effort`, o esforço é limpo) |
| message | `message.send` | `{threadId, parts, delivery: "auto"|"now"}` → `{messageId, queued: boolean}` |
| | `queue.remove` | `{threadId, queuedId}` → `{}` |
| | `queue.edit` | `{threadId, queuedId, parts}` → `{}` |
| | `turn.interrupt` | `{threadId}` → `{}` |
| | `approval.decide` | `{approvalId, decision: "approve"|"deny", remember?: boolean}` → `{}` |
| | `thread.compact` | `{threadId}` → `{}` |
| composer | `workspace.searchFiles` | `{threadId, query, limit?}` → `{path, kind}[]` |
| | `attachment.upload` | `{threadId, mime, bytesBase64}` → `{attachmentId}` (máx. 10 MB) |
| | `commands.list` | `{threadId}` → `{name, description, source: "builtin"|"skill"|"project"}[]` |
| files | `files.tree` | `{threadId, dir?}` → `{name, path, kind}[]` |
| | `files.read` | `{threadId, path}` → `{content, encoding}` |
| | `files.write` | `{threadId, path, content}` → `{}` |
| diff | `diff.get` | `{threadId, base?: "merge-base"|"head"}` → `{files: {path, status, additions, deletions, patch}[]}` |
| | `diff.discardFile` | `{threadId, path}` → `{}` |
| git | `git.status` | `{threadId}` → `{branch, ahead, behind, dirty, files}` |
| | `git.commit` | `{threadId, message?}` → `{sha, message}` (sem mensagem, ela é gerada) |
| | `git.push` | `{threadId}` → `{}` |
| | `git.createPr` | `{threadId, title?, body?, draft?}` → `{number, url}` (título e corpo gerados se faltarem) |
| | `git.shipIt` | `{threadId}` → `{sha, prUrl}` (commit, push e PR em sequência) |
| | `pr.fixFailures` | `{threadId}` → `{}` (manda falhas do CI e reviews ao agente) |
| terminal | `terminal.create` | `{cwd?, threadId?}` → `Terminal` |
| | `terminal.write` | `{id, data}` → `{}` |
| | `terminal.resize` | `{id, cols, rows}` → `{}` |
| | `terminal.close` | `{id}` → `{}` |
| settings | `settings.get` / `settings.update` | `Settings` (ver spec m1/08) |
| providers | `providers.status` | `{}` → `{claude: {installed, loggedIn, version?}, git: {...}, gh: {...}}` |

## Eventos (servidor → UI, assinatura `events.subscribe`)

`events.subscribe({fromSeq?})` é um stream RPC (`stream: true`, grupo `events`, 1.1.2). Cada item é `AdeEvent {seq: number | null, at, type, payload}`; o `payload` de cada tipo está abaixo (e em `AdeEventPayloads`, no código). No fio o `payload` é aberto (`unknown`), então um tipo novo não quebra clientes antigos: quem não conhece o tipo, ignora.

- **Com `fromSeq`:** primeiro os eventos duráveis do log com `seq > fromSeq`, do mais antigo ao mais novo (lidos em páginas de 500), depois os ao vivo. `fromSeq: 0` repassa o log inteiro.
- **Sem `fromSeq`:** só os ao vivo. A UI usa isso na primeira conexão, junto com o retrato (`project.list` e `thread.list`).
- **Sem buraco nem duplicata na troca:** o servidor assina o canal ao vivo antes de ler o log; um evento ao vivo com `seq` até o último lido é descartado. Efêmeros (`seq: null`) nunca são descartados nem repassados.
- **Falha ao ler o log:** o stream termina com defeito; o cliente assina de novo.
- **Cliente (`apps/web/src/lib/ade/events.ts`, `followEvents`):** guarda o maior `seq` recebido. A cada conexão aberta, assina de novo: com cursor, pede `{fromSeq}` e não recarrega nada; sem cursor, assina só ao vivo, carrega o retrato e entrega depois dele, em ordem, os eventos que chegaram enquanto carregava. Durável com `seq` até o cursor é duplicata e cai fora.

### Publicar um evento (servidor)
O canal é o `ProjectEvents` (`apps/ade-server/src/project/ProjectEvents.ts`), um `PubSub` só. O `events.subscribe` (`apps/ade-server/src/events/EventFeed.ts`) lê dele e do `EventStore`.

- **Durável** (vai para o log e é repassado ao reconectar): `EventStore.append([{type, aggregateId, payload}])` na mesma transação da linha que o evento descreve; depois do commit, `ProjectEvents.publish(stored)` com o que o `append` devolveu (já com `seq`).
- **Efêmero** (só para quem está conectado agora, `seq: null`): `ProjectEvents.publishEphemeral(type, payload)`. O `clone.progress` usa `publishCloneProgress`, que é o mesmo com o tipo fixo.

- `project.added` `{project}`; `project.updated` `{project}`; `project.removed` `{id}`: gravados no `EventStore` (com `seq`) na mesma transação da tabela `projects`
- `clone.progress` `{repo, percent, phase}`: `percent` é o clone inteiro (0 a 100) e `phase` é `starting | counting | receiving | resolving | checkout | done | failed`. Efêmero: não é gravado, vem com `seq: null` e não é reenviado ao reconectar

- `thread.created` `{thread}`; `thread.updated` `{thread}`: gravados no `EventStore` na mesma transação da tabela `threads` e publicados no mesmo `PubSub` dos projetos. `thread.updated` também chega quando o título gerado substitui o provisório
- `message.added` `{message}`; `message.delta` `{messageId, partIndex, textDelta}`; `message.partUpdated` `{messageId, partIndex, part}`
- `queue.updated` `{threadId, queue}`
- `approval.requested` `{approval}`; `approval.resolved` `{approvalId, status}`
- `turn.started` / `turn.finished` `{threadId, turnId, usage?}`; `turn.error` `{threadId, message, retryable}`
- `terminal.output` `{id, data}`; `terminal.exited` `{id, exitCode}`
- `git.changed` `{threadId}` (debounce de 500 ms, a partir de um watcher da worktree)
- `pr.updated` `{threadId, pr}` (polling do GitHub a cada 60 s enquanto há PR aberta)
- `notification` `{level, titleKey, bodyKey, vars, threadId?}`: a UI decide se vira notificação do sistema (só com a janela sem foco)

## Erros
Erros tipados com `_tag`: `NotFound`, `NotAFolder`, `GitError {stderr}`, `GitHubAuthMissing`, `GitHubError {status, message}`, `ProviderNotInstalled`, `ProviderNotLoggedIn`, `WorktreeDirty`, `Busy`. Cada um tem uma chave i18n `errors.<tag>`, e os campos são as variáveis da mensagem (`errorMessageKey(error)` devolve `{key, vars}`). Os schemas já existem (0.4.3); cada RPC declara os que pode devolver.

## Projetos (1.1.1)
- **Git:** `defaultBranch` é `origin/HEAD`, senão `main`, senão `master`, senão a branch atual. `remoteUrl` é o `origin`, sempre sem usuário nem token.
- **Clone:** o token vem de `GH_TOKEN`, `GITHUB_TOKEN` ou `gh auth token` (a 1.7.1 acrescenta o keyring). Vai para o git só pelo ambiente (`GIT_CONFIG_KEY_0=http.https://github.com/.extraHeader`), nunca na URL, nos argumentos, no `.git/config` ou em logs.
- **Detectar:** varre as raízes até a profundidade 3 (a raiz é 0), só lendo diretórios: uma pasta com uma pasta `.git` é um repositório, e a busca não entra nela. Não entra em `node_modules`, `.git` e `reference`, não segue links simbólicos e não sugere worktrees nem submódulos (`.git` como arquivo). O `origin` sai do `.git/config`, sem rodar o git.
- **Ordem do `project.list`:** fixados primeiro, na ordem em que foram fixados (`pinned_at`), depois por `lastActivityAt`. A cada `project.list`, um projeto aberto e sem atividade há 7 dias recolhe sozinho, uma vez (guarda em `auto_collapsed_activity_at` o `lastActivityAt` em que recolheu); se o usuário expandir, só recolhe de novo depois de nova atividade.
- **Remover:** o serviço tem o gancho `beforeRemove`, onde as threads vão pedir confirmação quando houver threads rodando.

## Threads (1.2.1)
- **Título:** o provisório são os primeiros 40 caracteres da mensagem (espaços colapsados). O título gerado (até 6 palavras, no idioma da mensagem; `claude-haiku-5-5` pelo Claude Agent SDK, sem ferramentas e com os conectores do claude.ai desligados) começa junto com o trabalho de git. Sem texto (só anexos) e sem issue, o título é "Nova thread".
- **Ordem:** a worktree precisa do slug, e o slug sai do título. Então o `thread.create` espera o título gerado por até 4 s, contados do início (o `git fetch` roda nesse meio-tempo). Se chegar a tempo, título e slug saem dele. Se atrasar ou falhar, título e slug saem do provisório; quando o gerado chega (até 60 s), ele troca só o título (`thread.updated`), nunca o slug nem a branch, e só se o usuário não renomeou a thread antes.
- **Slug:** kebab-case ASCII (acentos dobrados: `ação` → `acao`), até 40 caracteres de `[a-z0-9-]`; nomes reservados do Windows (`con`, `nul`...) ganham `-thread`; vazio vira `thread`. Com `issueNumber`, a base é `<número>-<issueTitle ou título>`. Em colisão (outra thread do projeto, branch `dsr/<slug>` existente ou pasta já existente em `<worktrees>/<repo>/`), entra `-2`, `-3`..., cortando a base para caber em 40. A escolha do slug, a worktree e a linha acontecem sob um lock, e o índice único `(project_id, slug)` (migração 0003) é a última garantia.
- **Git**, sempre pelo `git` do sistema, com limite de tempo (60 s por comando, 120 s para o `fetch`) e stderr capturado no `GitError`:
  - com `origin`: `git fetch origin --prune`; base `origin/HEAD`, senão `origin/main`, senão `origin/master`. Se o `fetch` falhar mas a branch já tiver sido buscada antes, parte dessa cópia (e registra um aviso no log); sem cópia nenhuma, `GitError`;
  - sem `origin` (ou com um remoto sem branches): a branch local `main`, senão `master`, senão a atual, senão o commit de `HEAD`;
  - `git worktree add --no-track -b dsr/<slug> <worktrees>/<repo>/<slug> <base>`. O `--no-track` evita que a branch nova siga `origin/<padrão>`; o primeiro push define o upstream dela;
  - `<worktrees>` é `<dataDir>/worktrees` (no Windows, `%LOCALAPPDATA%\disruptive\worktrees`); `<repo>` é o nome da pasta do repositório.
- **Sem worktree** (`workspace.kind = "folder"`, na pasta do projeto): pasta sem git, repositório sem nenhum commit, ou `mode: "folder"`.
- **Issue:** `issue = {number, url, title: issueTitle ?? ""}` quando o `origin` é do GitHub (o `url` é montado a partir dele). A busca da issue no GitHub é da 1.7.4.
- **Padrões:** `model = "default"` (o modelo padrão do Claude Code), `permissionMode` = `permissionModeDefault` do projeto, `status = "idle"`. A criação move o `lastActivityAt` do projeto.
- A primeira mensagem ainda não é gravada nem enviada ao agente: isso entra com o adaptador (1.3.1). O setup da worktree é a 1.2.2, e arquivar e limpar, a 1.2.3.

## Persistência (SQLite)
- `events(seq INTEGER PK, at, type, aggregate_id, payload JSON)`: só inserção, base do `events.subscribe`.
- Projeções: `projects`, `threads`, `messages`, `queued_messages`, `approvals` e `settings` (chave e valor JSON).
- `outbox(id, kind, payload, attempts, next_at, done_at)`: efeitos com retentativa (limpeza de worktree, polling de PR).
- Anexos em `%LOCALAPPDATA%\disruptive\attachments\<threadId>\<id>`.
- Terminais não são persistidos.
