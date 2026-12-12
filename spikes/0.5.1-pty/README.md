# Spike 0.5.1: PTY no Bun compilado (ConPTY, Windows)

Verifica se a API de terminal do próprio Bun (`Bun.Terminal` + `Bun.spawn({ terminal })`) funciona no Windows, a partir de um binário gerado com `bun build --compile`. Issue #19, spec `docs/specs/m0/fundacao.md` (E0.5), ADR `docs/adr/0001-stack.md`.

O resultado e a decisão estão em [`RESULTADO.md`](./RESULTADO.md).

## Como rodar

Requer Bun 1.4.5 no Windows x64. Sem dependências de runtime.

```powershell
cd spikes/0.5.1-pty
bun install          # só @types/bun, para o typecheck
bun run build        # gera dist/pty-spike.exe (bun build --compile --target=bun-windows-x64)
bun run start        # roda o binário compilado
```

Para comparar com o Bun sem compilar: `bun run dev`.

O processo sai com código 0 se todos os passos obrigatórios passarem, e 1 se algum falhar.

## O que o script faz

Abre `pwsh` (ou `powershell.exe`, se `pwsh` não existir; o shell usado aparece no cabeçalho) num pseudo-terminal 80x24 e mede:

1. **spawn** e tempo até o primeiro prompt (`PS ...>`).
2. **input → output**: 20 rodadas de `echo` com um marcador aleatório; o marcador é montado por concatenação, então só casa com a linha de output, não com o eco do que foi digitado. Mostra p50, p95 e máximo.
3. **UTF-8** (informativo): `ação✓` de ida e volta.
4. **resize** de 80x24 para 132x40, conferido com `$Host.UI.RawUI.WindowSize` e com `mode con`.
5. **kill**: `proc.kill()` com um `ping -t` rodando dentro do shell; confere se o filho sobrevive, se morre com `terminal.close()`, e se o callback `exit` do PTY dispara. Depois, o kill da árvore inteira com `taskkill /T /F`.
6. **saída natural**: `exit 7` numa sessão nova e confere o exit code.
7. **5 sessões em paralelo**: todas chegam ao prompt e saem com 0.

No fim imprime um resumo em JSON (linha `JSON:`).
