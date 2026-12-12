# Resultado do spike 0.5.3: Claude Agent SDK no Bun

Issue #21 · spec `docs/specs/m0/fundacao.md` (E0.5) · ADRs 0001 e 0003 · data: 2026-12-12.

## Resumo
- **No Bun (sem compilar): funciona.** Login de `~/.claude` (OAuth, `apiKeySource=none`, sem chave de API), streaming com deltas parciais, interrupt e resume pelo id.
- **No Bun compilado: funciona, desde que se passe `pathToClaudeCodeExecutable`.** Sem ele, o SDK não acha o CLI e falha na hora (`Native CLI binary for win32-x64 not found`). Apontando para o Claude Code instalado, ou para o `claude.exe` do SDK copiado ao lado do executável, tudo passa.
- **Decisão:** o caminho principal do ADR 0003 continua (SDK dentro do sidecar compilado). O sidecar sempre passa `pathToClaudeCodeExecutable`, apontando para o **Claude Code instalado no PC**. Detalhes em [Decisão](#decisão).

## Ambiente
| Item | Versão |
|---|---|
| SO | Windows 11 Pro 10.0.26300, x64 |
| Bun | 1.4.5 (`bun build --compile --target=bun-windows-x64`) |
| `@anthropic-ai/claude-agent-sdk` | 0.3.346 (traz o CLI 2.1.346 no pacote opcional `@anthropic-ai/claude-agent-sdk-win32-x64`) |
| Claude Code instalado | 2.1.345, em `~\.local\bin\claude.exe` (instalador nativo) |
| Modelo | `claude-haiku-5-5`, sem thinking, `effort: "low"`, sem ferramentas |

## Como o SDK acha o CLI
- O SDK não fala com a API sozinho: ele **lança o CLI do Claude Code como processo filho** e conversa com ele por stdin/stdout (stream-json).
- Sem `pathToClaudeCodeExecutable`, ele faz `createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe")`. Esse pacote opcional traz um `claude.exe` nativo de **309 MB**.
- No binário compilado, `import.meta.url` é `file:///B:/~BUN/root/spike.exe` (o `$bunfs` virtual). Não existe `node_modules` ali, então a resolução falha. O `bun build --compile` também não embute o `claude.exe`, porque ele não é importado.
- O SDK tem a exportação `@anthropic-ai/claude-agent-sdk/extract` (`extractFromBunfs`), feita para embutir o CLI no `$bunfs` e extraí-lo para `%TEMP%\claude-agent-sdk` antes de lançar. Funciona, mas põe +309 MB dentro do sidecar e grava um executável no `%TEMP%` a cada versão. Descartado.
- No Windows o SDK não usa shell nem `PATHEXT`: o caminho tem que ser um `.exe` real. Um `claude.cmd` (instalação via npm ou pnpm) não serve, e é preciso achar o `.exe` por trás dele. O T3 já resolve isso em `apps/server/src/provider/Drivers/ClaudeExecutable.ts`, que deve ser portado no M1.

## Medições
Uma execução de cada modo, depois de isolar o ambiente (ver [Achados](#achados)). Tempos medidos no script, do envio da mensagem até o evento.

| Modo | CLI | 1º token "diga oi" | Total "diga oi" | Interrupt → `result` | Turno após o interrupt | 1º token do resume | Total do resume | Custo estimado |
|---|---|---|---|---|---|---|---|---|
| Bun, binário do SDK | 2.1.346 | 3910 ms | 4056 ms | 42 ms | ok ("Tchau!") | 1697 ms | 1804 ms | US$ 0,00025 |
| Compilado, sem `pathToClaudeCodeExecutable` | – | falha em 2 ms | – | – | – | – | – | – |
| Compilado, CLI instalado | 2.1.345 | 2002 ms | 2272 ms | 8 ms | ok ("Tchau") | 2245 ms | 2258 ms | US$ 0,00024 |
| Compilado, `claude.exe` do SDK ao lado | 2.1.346 | 2670 ms | 2841 ms | 100 ms | ok ("Tchau!") | 1966 ms | 2097 ms | US$ 0,00021 |

Em outras execuções iguais, o primeiro token do primeiro turno variou de 1,1 s a 3,9 s, e o `system/init` chegou entre 0,3 s e 2,9 s depois de criar a `query`. O primeiro token inclui subir o processo do CLI, e a variação é dominada pela rede e pela API, não pelo modo. O binário compilado (`spike.exe`) tem 117 MB.

Comportamentos confirmados:
- **Sessão:** o `session_id` chega no `system/init` (repetido a cada turno no modo streaming) e no `result`.
- **Streaming:** com `includePartialMessages: true` chegam eventos `stream_event` com `content_block_delta`/`text_delta` (4 a 11 deltas por resposta curta).
- **Interrupt:** `query.interrupt()` encerra o turno em 6 a 100 ms. O turno termina com `result` `subtype=error_during_execution`, e o recibo é `{"still_queued":[]}`. A transcrição grava `[Request interrupted by user]`. A mesma `query` aceita a próxima mensagem da fila normalmente.
- **Resume:** uma `query` nova com `resume: <id>` mantém o mesmo `session_id` e lembra a conversa (responde que a primeira mensagem foi "diga oi"). Não testei retomar com uma versão do CLI diferente da que criou a sessão.
- **Login:** `apiKeySource=none` em todos os modos, sem `ANTHROPIC_API_KEY`: o CLI usou o login OAuth de `~/.claude`.
- **Custo:** `total_cost_usd` é cumulativo na sessão, e o processo retomado restaura o valor anterior.

## Achados
1. **Ambiente herdado.** O processo filho herda o ambiente do pai. Rodando de dentro de outra sessão do Claude Code, havia 35 variáveis `ANTHROPIC_*`/`CLAUDE*` (entre elas `ANTHROPIC_BASE_URL`, `CLAUDECODE`, `CLAUDE_EFFORT` e `CLAUDE_CODE_*`). Elas desviavam o CLI para o host em vez do login de `~/.claude`. O adaptador do M1 deve montar o `env` do filho sem essas variáveis (menos `CLAUDE_CONFIG_DIR`, que diz onde está o login).
2. **Conectores do claude.ai.** Com o login da assinatura, o CLI carrega em segundo plano os conectores do claude.ai da conta, mesmo com `tools: []` e `settingSources: []`. Nesta conta, a partir do 2º turno, isso adicionou cerca de **667 mil tokens** de instruções e ferramentas MCP (`mcp_instructions_delta` e `deferred_tools_delta`). O pedido chegou a 1,8 MB, o primeiro token passou de 1 s para 12 a 25 s, e o turno custou cerca de US$ 0,67 só no Haiku. `ENABLE_CLAUDEAI_MCP_SERVERS=false` no `env` do filho (ou a configuração `disableClaudeAiConnectors`) desliga isso. É uma decisão de produto para o M1 (ver abaixo).
3. **Versão mínima do CLI.** O SDK 0.3.346 manda os servidores MCP pelo stdin (`mcpServersDelivery: 'initialize'`), o que exige o Claude Code **2.1.326 ou mais novo**. Com um CLI mais velho a sessão falha ao iniciar, a menos que se use `mcpServersDelivery: 'argv'`.
4. **Gasto do spike.** As três primeiras execuções rodaram antes de isolar o ambiente e os conectores, e custaram cerca de US$ 2,6 no total (estimativa do SDK pelo preço de tabela; no login de assinatura isso sai da cota do plano). Cada execução isolada custa cerca de US$ 0,0003.

## Decisão
- **O caminho principal funciona no Bun? Sim.** **E no compilado? Sim, com `pathToClaudeCodeExecutable`.** Não há mudança de stack: o SDK roda dentro do `ade-server` compilado.
- **O CLI é o Claude Code instalado no PC**, não um embutido. O M1 já parte do login em `~/.claude`, que só existe se o Claude Code estiver instalado. Assim o instalador não ganha +309 MB e o CLI se atualiza sozinho.
  - **Resolução** (porta do `ClaudeExecutable.ts` do T3): configuração manual em Ajustes → `claude.exe` no `PATH` → `~\.local\bin\claude.exe` → `.exe` real por trás de shims `.cmd` (npm, pnpm, WinGet).
  - Na partida, roda `claude --version`. Abaixo de 2.1.326 (o mínimo do SDK fixado), mostra um aviso para atualizar.
  - **Sem CLI encontrado:** um cartão "Instale o Claude Code", ao lado do cartão "Entre no Claude Code" da spec M1-03.
- **Plano B** (se a versão instalada divergir demais do SDK, ou se for preciso rodar sem o Claude Code instalado): embarcar o `claude.exe` do pacote `@anthropic-ai/claude-agent-sdk-win32-x64` como recurso do Tauri, ao lado do `ade-server.exe`, e apontar o `pathToClaudeCodeExecutable` para ele. Testado aqui (modo `sibling`): funciona e usa o mesmo login. O custo é +309 MB no instalador. O `extractFromBunfs` (CLI dentro do `$bunfs`) fica descartado.
- **Para o adaptador do M1:**
  - `env` do filho sem `ANTHROPIC_*`/`CLAUDE*` herdadas;
  - uma `query` em modo streaming por thread;
  - Parar = `query.interrupt()`, e a fila segue na mesma `query`;
  - reabrir = `resume` com o `providerSessionId`.
- **Em aberto para o M1 (spec M1-03):** os conectores do claude.ai. A spec diz que MCP e skills do usuário continuam funcionando, mas os conectores da nuvem podem custar centenas de milhares de tokens por turno. Proposta: carregar as configurações do usuário e do projeto (`settingSources`), mas desligar os conectores do claude.ai por padrão (`ENABLE_CLAUDEAI_MCP_SERVERS=false`), com uma chave em Ajustes para religar.

## Arquivos
- `spike.ts`: o script (modos `--exe=sdk|installed|sibling|<caminho>`).
- `README.md`: como rodar.
