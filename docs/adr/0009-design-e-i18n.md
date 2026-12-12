# ADR 0009: design system no código e idiomas

- **Status:** aceito em 2026-12-11.
- **Origem:** `DESIGN.md`, `docs/07` seção I.

## Decisão
- **Fonte da verdade visual:** `DESIGN.md` (regras e registro de decisões) e `design/` (fundamentos, peças e telas). Se o código e o design discordarem, o conflito vai para "Questões em aberto" no `DESIGN.md` e vale o código até você decidir.
- **Tokens:**
  - `design/tokens.css` é copiado para `packages/tokens/tokens.css` no M0;
  - mudanças passam a ser feitas no pacote, e `design/` aponta para ele;
  - `packages/tokens/tokens.ts` exporta os nomes para uso em TS.
- **Componentes:** `packages/ui` implementa as peças de `design/guide-*.html` em Solid, uma peça por pasta, com estados e temas claro e escuro.
- **Padrões do Doug** adotados só como estrutura:
  - ⌘K "Procurar ou pedir";
  - Decisões;
  - modo simples e Avançado;
  - Ferramentas em tiles.
  - **Sem vidro.**
- **Temas:** claro e escuro, seguindo o sistema operacional, com opção manual.
- **Movimento:** só nos bots e no streaming. Respeita `prefers-reduced-motion`.
- **Idiomas:**
  - pt-BR (padrão) e en desde o M0;
  - chaves em `packages/i18n/{pt-BR,en}.json`, organizadas por tela;
  - um teste no CI falha se uma chave existir num idioma e faltar no outro.
- **Formatos:** datas, horas e moeda pelo `Intl`, conforme o idioma (pt-BR: 03/12/2026, 14h30, R$).
- **Acessibilidade:** WCAG AA de contraste, foco visível, tudo por teclado e command palette.
- **Nome:** "disruptive", sempre em minúsculas, inclusive no começo de frase e no título da janela.
