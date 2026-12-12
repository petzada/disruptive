# disruptive

Uma ferramenta só para o dia a dia de quem programa com agentes de IA.

- **No PC:** uma ADE em forma de chat. Você conversa com Claude Code, Codex, Gemini e outros agentes, que trabalham nos seus repositórios, cada thread na sua worktree, com diff, terminal, commit e PR.
- **Na VPS:** um time de bots persistentes, sempre ligados. Eles têm memória, rotinas, browser próprio e conectores. Você passa casos da ADE para eles, e eles devolvem PRs, mensagens e pedidos de aprovação.
- **A ponte:** o PC e a VPS se falam pela Tailscale. Os bots nunca trabalham no seu PC.

Situação: especificação fechada; construção começando pelo marco M0. Veja [docs/README.md](docs/README.md) e o [roadmap](docs/roadmap.md).

## Comandos
Requer [Bun](https://bun.sh) (versão em `package.json#packageManager`).

| Comando | O que faz |
|---|---|
| `bun install` | Instala as dependências de todos os workspaces |
| `bun run check` | `typecheck` + `lint` + `test` (o mesmo que o CI roda) |
| `bun run typecheck` | `tsc` na raiz (`scripts/`) e em cada pacote `@disruptive/*` |
| `bun run lint` | Biome e `scripts/lint-solid.ts` (proíbe desestruturar props em `.tsx`) |
| `bun run format` | Formata e aplica correções seguras do Biome |
| `bun run test` | `bun test` |
| `bun run build` | Build de cada pacote (por enquanto, no-op) |
| `bun run dev` | Dev de cada pacote (por enquanto, placeholder) |

A pasta `spikes/` fica fora dos workspaces e das verificações da raiz (ver `spikes/README.md`).

## Para agentes de código
Leia [CLAUDE.md](CLAUDE.md).

## Licença
AGPL-3.0-only ([LICENSE](LICENSE)). Componentes de terceiros: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
