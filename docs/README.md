# Documentação do disruptive

## O que é
Uma ferramenta só para o dia a dia:
- **ADE no PC:** programar com agentes em forma de chat, uma worktree por thread;
- **time de bots numa VPS:** sempre ligados, com memória, rotinas, browser e conectores.

O PC e a VPS se falam pela Tailscale. Os bots nunca trabalham no PC. Visão e arquitetura: [ADR 0002](adr/0002-arquitetura-pc-vps.md).

## Para implementar (leia nesta ordem)
1. [`../CLAUDE.md`](../CLAUDE.md): regras do repositório.
2. [`roadmap.md`](roadmap.md): marcos M0 a M5 e épicos.
3. [`proximos-passos.md`](proximos-passos.md): o que falta, em ordem, com os passos manuais do dono e os links.
4. `adr/`: decisões de arquitetura (o que vale):

| ADR | Tema |
|---|---|
| [0001](adr/0001-stack.md) | Stack e estrutura do repositório |
| [0002](adr/0002-arquitetura-pc-vps.md) | Dois planos: PC (ADE) e VPS (bots) |
| [0003](adr/0003-ade.md) | ADE: projetos, threads, worktrees, agentes, layout |
| [0004](adr/0004-bots.md) | Bots: containers, cérebros, projetos, memória, rotinas, aprovações |
| [0005](adr/0005-vault-e-conexoes.md) | Vault e conexões master |
| [0006](adr/0006-navegador.md) | Extensão, preview, browser do bot, internet emprestada |
| [0007](adr/0007-whatsapp.md) | WhatsApp |
| [0008](adr/0008-operacao.md) | Repositório, CI, deploy, backup, observabilidade |
| [0009](adr/0009-design-e-i18n.md) | Design system no código e idiomas |

5. `specs/`: o que construir, com critérios de aceite:
   - [M0: fundação](specs/m0/fundacao.md)
   - M1: [projetos e sidebar](specs/m1/01-projetos-sidebar.md), [threads e worktrees](specs/m1/02-threads-worktrees.md), [agente Claude](specs/m1/03-agente-claude.md), [composer](specs/m1/04-composer.md), [diff](specs/m1/05-diff.md), [terminal e arquivos](specs/m1/06-terminal-arquivos.md), [git e GitHub](specs/m1/07-git-github.md), [primeira abertura e ajustes](specs/m1/08-primeira-abertura-ajustes.md)
   - [M2: VPS e bots](specs/m2/README.md)
   - [M3: Ponte e rotinas](specs/m3/README.md)
   - [M4: Integrações](specs/m4/README.md)
6. `contracts/`: [UI ↔ ade-server](contracts/ade-rpc.md) e [UI ↔ bots-server ↔ runner](contracts/bots-rpc.md).
7. [`08-mapa-reaproveitamento.md`](08-mapa-reaproveitamento.md): de onde copiar cada parte (T3, agentes.chat, DougBot).
8. [`../DESIGN.md`](../DESIGN.md) e `../design/`: visual aprovado.

## Histórico das decisões
Ficam como registro. Os ADRs prevalecem.

- `01-analise-referencias.md`: análise das referências (dez/2026)
- `02-decisoes.md`: rodada 1 de decisões
- `03-revisao-adversarial.md`: revisão adversarial
- `04-stack.md`: primeiro ADR de stack (substituído)
- `05-estado-2026-12-11.md`: retrato antes da rodada 2
- `06-dougbot-e-arquitetura-vps.md`: análise do DougBot e do desenho PC + VPS
- `07-decisoes-rodada-2.md`: rodada 2 (todas as decisões fechadas)
