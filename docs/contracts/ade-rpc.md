# Contrato: UI ↔ ade-server (M1)

Implementado em `packages/contracts` com Effect Schema e `effect/rpc`, sobre um WebSocket local (`/ws?token=`). Nomes no código em inglês. Esta é a fonte para os tipos: mudar o contrato exige atualizar este arquivo na mesma PR.

Base: o contrato do T3 (`T3/packages/contracts/src/{rpc,orchestrationV2}.ts`), podado.

## Transporte (0.4.3)
- **Endpoint:** `ws://127.0.0.1:<port>/ws?token=<token>`. O token é conferido em tempo constante antes do upgrade (401 sem ele) e nunca vai para logs.
- **Serialização:** JSON (`RpcSerialization.layerJson`). O heartbeat do servidor (`{"_tag":"Pong"}` a cada 20 s ocioso) e o ping do cliente já são texto JSON, o socket é só de loopback (o msgpack não economiza nada que importe) e os frames ficam legíveis no devtools.
- **Código:** um arquivo por grupo em `packages/contracts/src/groups/` (hoje `server.ts` e `terminal.ts`), unidos em `AdeRpcGroup` (`src/rpc.ts`). Erros em `src/errors.ts`.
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
| | `project.addFolder` | `{path}` → `Project` (erro: `NotAFolder`) |
| | `project.clone` | `{repo: "owner/name", parentDir?}` → `Project` (progresso via evento `clone.progress`) |
| | `project.detect` | `{roots?: string[]}` → `{path, name, remoteUrl?}[]` (ignora os já adicionados) |
| | `project.update` | `{id, pinned?, collapsed?, name?, permissionModeDefault?}` → `Project` |
| | `project.remove` | `{id}` → `{}` (não apaga nada do disco) |
| github | `github.listRepos` | `{owner?}` → `{fullName, private, updatedAt}[]` |
| | `github.listIssues` | `{projectId, query?}` → `{number, title, url, labels}[]` |
| thread | `thread.list` | `{projectId, includeArchived?}` → `Thread[]` |
| | `thread.create` | `{projectId, text?, parts?, mode?: "worktree"|"folder", issueNumber?}` → `Thread` |
| | `thread.get` | `{id}` → `{thread, messages: Message[], queue: QueuedMessage[], approvals: Approval[]}` |
| | `thread.rename` | `{id, title}` → `Thread` |
| | `thread.archive` | `{id, removeWorktree: boolean}` → `{}` |
| | `thread.setPermissionMode` | `{id, mode}` → `Thread` |
| | `thread.setModel` | `{id, model, effort?}` → `Thread` |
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
| terminal | `terminal.create` | `{cwd?, threadId?, cols?, rows?}` → `Terminal` (erro: `NotAFolder`; padrão 120x30; `threadId` ainda não resolve o `cwd`) |
| | `terminal.write` | `{id, data}` → `{}` (erro: `NotFound`) |
| | `terminal.resize` | `{id, cols, rows}` → `{}` (erro: `NotFound`) |
| | `terminal.close` | `{id}` → `{}` (mata a árvore de processos; erro: `NotFound`) |
| | `terminal.list` | `{}` → `Terminal[]` (os abertos, para a UI reencontrar as abas depois de recarregar) |
| | `terminal.subscribe` | `{}` → stream de `terminal.output` / `terminal.exited` (ao vivo, sem `seq`) |
| settings | `settings.get` / `settings.update` | `Settings` (ver spec m1/08) |
| providers | `providers.status` | `{}` → `{claude: {installed, loggedIn, version?}, git: {...}, gh: {...}}` |

## Eventos (servidor → UI, assinatura `events.subscribe`)

Ainda não implementado (M1): o stream precisa de uma cauda ao vivo sobre o `EventStore`, que hoje só lê por `seq`.

Cada evento tem `{seq, at, type, ...}`. A UI guarda o último `seq` e, ao reconectar, pede `events.subscribe({fromSeq})`.

- `project.updated` `{project}`; `project.removed` `{id}`; `clone.progress` `{repo, percent, phase}`
- `thread.updated` `{thread}`
- `message.added` `{message}`; `message.delta` `{messageId, partIndex, textDelta}`; `message.partUpdated` `{messageId, partIndex, part}`
- `queue.updated` `{threadId, queue}`
- `approval.requested` `{approval}`; `approval.resolved` `{approvalId, status}`
- `turn.started` / `turn.finished` `{threadId, turnId, usage?}`; `turn.error` `{threadId, message, retryable}`
- `terminal.output` `{id, data}`; `terminal.exited` `{id, exitCode}`: chegam pelo stream `terminal.subscribe`, e não pelo `events.subscribe`. Terminais não são persistidos e a saída tem volume alto, então não ganham `seq` nem replay. A saída vem agrupada a cada ~12 ms.
- `git.changed` `{threadId}` (debounce de 500 ms, a partir de um watcher da worktree)
- `pr.updated` `{threadId, pr}` (polling do GitHub a cada 60 s enquanto há PR aberta)
- `notification` `{level, titleKey, bodyKey, vars, threadId?}`: a UI decide se vira notificação do sistema (só com a janela sem foco)

## Erros
Erros tipados com `_tag`: `NotFound`, `NotAFolder`, `GitError {stderr}`, `GitHubAuthMissing`, `GitHubError {status, message}`, `ProviderNotInstalled`, `ProviderNotLoggedIn`, `WorktreeDirty`, `Busy`. Cada um tem uma chave i18n `errors.<tag>`, e os campos são as variáveis da mensagem (`errorMessageKey(error)` devolve `{key, vars}`). Os schemas já existem (0.4.3); cada RPC declara os que pode devolver.

## Persistência (SQLite)
- `events(seq INTEGER PK, at, type, aggregate_id, payload JSON)`: só inserção, base do `events.subscribe`.
- Projeções: `projects`, `threads`, `messages`, `queued_messages`, `approvals` e `settings` (chave e valor JSON).
- `outbox(id, kind, payload, attempts, next_at, done_at)`: efeitos com retentativa (limpeza de worktree, polling de PR).
- Anexos em `%LOCALAPPDATA%\disruptive\attachments\<threadId>\<id>`.
- Terminais não são persistidos.
