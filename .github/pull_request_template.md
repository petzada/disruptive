<!-- Uma issue = uma PR pequena. Título no formato `tipo(escopo): resumo em pt-BR`. -->

Closes #

## Spec

<!-- Link da spec (e da seção) que esta PR implementa. Ex.: docs/specs/m0/fundacao.md, E0.1 › 0.1.3 -->

## O que muda

<!-- Resumo curto do que foi feito e por quê. -->

## Critérios de aceite

<!-- Copie os critérios da issue e marque os que foram atendidos. -->

- [ ] 

## O que foi portado

<!-- Para o THIRD_PARTY_NOTICES.md: repositório, tag e caminho de cada módulo trazido das referências. Escreva "Nada" se não houver. -->

- 

## Checklist do CLAUDE.md

- [ ] Solid: nenhuma prop desestruturada; `<Show>`, `<For>`, `<Switch>` e `<Index>` no lugar de `.map` ou ternário com JSX.
- [ ] Estilo só com tokens de `packages/tokens` (nenhuma cor, raio ou espaço solto); ícones só Tabler outline.
- [ ] Toda string de interface em `packages/i18n` (pt-BR e en).
- [ ] Nenhum componente React copiado; só lógica sem UI, com a UI reescrita em Solid.
- [ ] Sem telemetria, serviços nem nomes e logos das referências (T3, agentes.chat, DougBot, OpenBot).
- [ ] Origem registrada no `THIRD_PARTY_NOTICES.md` quando algo foi portado.
- [ ] Testes incluídos quando a área exige (aprovações e permissões, fila de mensagens, adaptadores de agentes, proxy de git, escopos do WhatsApp, proxy de saída e Vault).
- [ ] Nenhum segredo, `.env`, chave ou dado local no diff.
- [ ] `bun run check` verde.
