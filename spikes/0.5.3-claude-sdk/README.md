# Spike 0.5.3: Claude Agent SDK no Bun

Verifica se o `@anthropic-ai/claude-agent-sdk` roda no Bun e no Bun compilado (`bun build --compile`, Windows x64), usando o login que já existe em `~/.claude` (sem chave de API). Issue #21, spec `docs/specs/m0/fundacao.md` (E0.5). Resultado em [`RESULTADO.md`](RESULTADO.md).

## O que o script faz
1. Abre uma sessão em modo de entrada por streaming (uma `query` viva, alimentada por uma fila, como a ADE fará por thread).
2. Manda "diga oi" e mede o primeiro token (primeiro `text_delta`) e o total.
3. Pede uma contagem longa e chama `query.interrupt()` depois dos primeiros ~80 caracteres.
4. Manda outra mensagem na mesma `query`, para confirmar que ela continua usável depois do interrupt.
5. Fecha a `query` e abre outra com `resume: <session_id>` (como ao reabrir o app), perguntando qual foi a primeira mensagem.

Para gastar o mínimo, usa `claude-haiku-5-5`, sem ferramentas, sem thinking, com `effort: "low"`, sem arquivos de configuração (`settingSources: []`), sem MCP (`strictMcpConfig`) e sem os conectores do claude.ai (`ENABLE_CLAUDEAI_MCP_SERVERS=false`). Cada execução custa cerca de US$ 0,0005 (estimativa do SDK; no login de assinatura isso sai da cota do plano). O `cwd` é uma pasta vazia em `%TEMP%`.

O script tira do ambiente do processo filho as variáveis `ANTHROPIC_*` e `CLAUDE*` herdadas (por exemplo, se você rodar de dentro de outra sessão do Claude Code), para testar de fato o login de `~/.claude`. Não lê nem imprime credenciais. Caminhos do usuário aparecem como `~`.

## Como rodar
```sh
cd spikes/0.5.3-claude-sdk
bun install
bun run typecheck

# 1) Bun, com o binário nativo que o SDK traz (pacote opcional por plataforma)
bun run spike.ts

# 2) Bun compilado
bun run compile                       # gera dist/spike.exe
dist/spike.exe                        # falha: o SDK não acha o binário nativo dentro do $bunfs
dist/spike.exe --exe=installed        # usa o Claude Code instalado (PATH ou ~/.local/bin)

# 3) Bun compilado com o claude.exe do SDK ao lado (como um segundo sidecar)
cp node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe dist/
dist/spike.exe --exe=sibling
```

Opções: `--exe=sdk|installed|sibling|<caminho>` e `--model=<id>`.
