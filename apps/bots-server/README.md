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

## Ciclo de vida

1. O processo escuta logo ao subir, mas `GET /healthz` responde `503 {ready:false}`.
2. Aplica as migrações pendentes de `src/db/migrations` numa transação única, sob advisory lock. Repetir é seguro. Tenta de novo só em erro de conexão (até 30 vezes, a cada 2 s).
3. Depois disso, `/healthz` responde `200 {ready:true}` enquanto o banco responder, for Postgres 17+ e tiver a última migração desta versão.

Uma migração já aplicada nunca muda (o checksum é conferido). Migrações são aditivas: uma imagem anterior tolera migrações mais novas, para o rollback.

## Schema 0001

`workspace`, `member` (um dono por workspace), `project` (um Pessoal por workspace), `bot`, `bot_project` e `device` (só o resumo SHA-256 do token). Nomes são únicos por workspace, e chaves estrangeiras compostas `(workspace_id, id)` impedem vínculos entre workspaces. O workspace único do MVP, o dono e o Pessoal nascem no bootstrap da conta (#158). No `bot`, o nome tem até 40 caracteres, `face` exige `color` e `accessory`, e `brain` (e `fallback`, quando houver) exige `kind` (`claude`, `acp` ou `api`) e `model`: strings não vazias. Campo ausente, JSON null ou de outro tipo é recusado. `src/db/schema.ts` espelha a migração para o Drizzle, e um teste confere as colunas.

## Desenvolvimento

- `bun test apps/bots-server` roda os testes contra Postgres real em WASM (PGlite), sem Docker.
- `bun run build` gera `dist/main.js` e `dist/migrations`.
- Imagem: `docker build -f apps/bots-server/Dockerfile .` a partir da raiz. Roda como `bun`, com `/var/log/disruptive` já criado e de `bun:bun` para o volume de logs.
