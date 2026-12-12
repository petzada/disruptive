# Spike 0.5.2: `@ff-labs/fff-node` no Bun compilado

Issue #20 (épico #18). Spec: `docs/specs/m0/fundacao.md`, E0.5. Resultado e decisão: [`RESULTADO.md`](./RESULTADO.md).

Mede a indexação e a busca fuzzy de arquivos de uma pasta (por padrão, a raiz do repositório) com três engines:

| Engine | O que é |
|---|---|
| `fff-static` | `@ff-labs/fff-node` com import estático: o `bun build --compile` embute o JS e o addon do `ffi-rs`, mas não a DLL |
| `fff-sidecar` | O mesmo pacote, fora do .exe: carregado de `node_modules/` ao lado do executável (o jeito recomendado para o sidecar) |
| `rg` | Plano B do ADR 0001: `rg --files` + filtro fuzzy por subsequência em TypeScript |

## Como rodar

Tudo de dentro desta pasta (ela fica fora dos workspaces da raiz):

```sh
cd spikes/0.5.2-fff
bun install

# Uma execução com `bun run` (todas as engines, na raiz do repositório)
bun run src/bench.ts
bun run src/bench.ts --engine fff-sidecar --root C:/caminho/de/outro/repo

# Compila dist/bench.exe (Windows x64) e monta dist/node_modules com o runtime do fff
bun scripts/build.ts
./dist/bench.exe --engine fff-sidecar

# Tabela com 5 execuções a frio por linha, em `bun run` e no compilado
bun scripts/measure.ts --runs 5
bun scripts/measure.ts --runs 5 --root C:/caminho/de/um/repo/grande
```

A engine `rg` precisa de um `rg.exe`: ou no `PATH`, ou em `RG_PATH` (por exemplo, o que vem junto do Cursor ou do VS Code).

Para simular uma máquina limpa, copie `dist/` para uma pasta fora do repositório, renomeie `spikes/0.5.2-fff/node_modules` temporariamente e rode o `bench.exe` copiado. `fff-static` falha (procura a DLL no caminho da máquina de build) e `fff-sidecar` funciona.

## Arquivos

- `src/bench.ts`: o bench (`--engine`, `--root`, `--json`).
- `src/fff.ts`, `src/fff-static.ts`, `src/fff-sidecar.ts`: as duas variantes do fff.
- `src/rg.ts`: o plano B.
- `scripts/build.ts`: compila e monta `dist/` como seria a pasta do sidecar.
- `scripts/measure.ts`: roda N vezes cada combinação e imprime as tabelas do `RESULTADO.md`.
