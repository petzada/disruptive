# spikes

Verificações técnicas do M0 (itens 0.5.x da spec `docs/specs/m0/fundacao.md`).

- Esta pasta fica **fora dos workspaces** do Bun: cada spike tem o próprio `package.json` e o próprio lockfile, e é instalado e rodado de dentro da sua pasta (`cd spikes/<nome> && bun install`).
- O Biome, o `lint-solid` e o typecheck da raiz **ignoram** `spikes/`. O `bun test` da raiz também.
- Código de spike é descartável. O que for aproveitado vai para `apps/*` ou `packages/*` numa PR própria, já seguindo as regras do `CLAUDE.md`.
- Registre o resultado de cada spike (deu certo ou plano B) na issue correspondente.
