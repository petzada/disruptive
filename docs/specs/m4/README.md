# M4 · Integrações

Cada linha aponta para uma spec. As issues de uma linha seguem a ordem das seções de implementação. Cada issue corresponde a uma PR pequena. Cada issue aparece com o número no GitHub e o código `[4.x.y]` da spec. Contratos compartilhados: [bots-rpc](../../contracts/bots-rpc.md) e [ade-rpc](../../contracts/ade-rpc.md).

| Épico | Spec | Issues | Migrações Postgres |
|---|---|---|---|
| #79 | [MCP por URL com OAuth (e Executor.sh)](01-mcp-oauth.md) | #282, #283, #284, #285 | 0018, 0019 |
| #80 | [E-mail (IMAP e envio)](02-email.md) | #286, #287, #288 | 0020 |
| #81 | [WhatsApp](03-whatsapp.md) | #289, #290, #291, #292 | 0021 |
| #82 | [Firecrawl self-host](04-firecrawl.md) | #293, #294 | — |
| #83 | [Browser do bot](05-browser-bot.md) | #295, #296, #297 | 0022 |
| #84 | [Internet emprestada](06-internet-emprestada.md) | #298, #299, #300 | 0023 |
| #85 | [Roteador Jev e canais](07-roteador-canais.md) | #301, #302, #303 | 0024 |
| #86 | [Skills](08-skills.md) | #304, #305, #306 | 0025 |

## Issues propostas

| Issue | Título | Dependências |
|---|---|---|
| #282 [4.1.1] | Base de ferramentas: ponte do runner, concessões por bot e projeto, executores e saída protegida do servidor | M3 fechado |
| #283 [4.1.2] | Conectores MCP: schema, OAuth (descoberta, CIMD, DCR, PKCE) e tokens no Vault | [4.1.1] |
| #284 [4.1.3] | Cliente MCP, ferramentas `mcp.*` fixadas por hash e executor no gateway | [4.1.2] |
| #285 [4.1.4] | UI de Conectores (tela 16) e regras por ferramenta (tela 17) | [4.1.2], [4.1.3] |
| #286 [4.2.1] | Contas de e-mail IMAP/SMTP: schema, adaptador, Vault e teste de conexão | [4.1.1] |
| #287 [4.2.2] | Ferramentas de e-mail, destinatários permitidos, envio de rascunho aprovado e gatilho de rotina `email` | [4.2.1] |
| #288 [4.2.3] | UI de e-mail: cartão em Conectores, destinatários, gatilho em Rotinas e rascunho em Decisões | [4.2.2], [4.1.4] |
| #289 [4.3.1] | WhatsApp: schema e resolução de nível (bot × conversa × padrão) | [4.1.1] |
| #290 [4.3.2] | `WhatsAppGateway`, implementação WhatsMiau com simulador, pareamento e webhook | [4.3.1] |
| #291 [4.3.3] | Motor do WhatsApp: falar com bots, leitura em segundo plano, ferramentas, fila de envio e aprovação por texto | [4.3.2] |
| #292 [4.3.4] | Tile WhatsApp em Ferramentas | [4.3.1], [4.3.2] |
| #293 [4.4.1] | Firecrawl atrás do proxy de saída e cliente no servidor | [4.1.1] |
| #294 [4.4.2] | Ferramentas `web.read` e `web.crawl` com conteúdo não confiável | [4.4.1] |
| #295 [4.5.1] | Browser do bot no servidor: sessões, fila de 4 Chromes, quadros e visão ao vivo | [4.1.1] |
| #296 [4.5.2] | Browser do bot no runner: agent-browser, perfil persistente e ferramentas `browser.*` | [4.5.1] |
| #297 [4.5.3] | UI do browser: card ao vivo, assumir e devolver com nota | [4.5.1] |
| #298 [4.6.1] | Internet emprestada no servidor: empréstimos, cartão por tarefa, relay e canal do emprestador | [4.5.2] |
| #299 [4.6.2] | Internet emprestada no ade-server: emprestador com guarda de rede local | [4.6.1] |
| #300 [4.6.3] | UI da internet emprestada: cartão, indicador e Ajustes | [4.6.1], [4.6.2] |
| #301 [4.7.1] | Canais com vários bots: schema, mensagens, turnos por membro e freio de trocas | M3 fechado |
| #302 [4.7.2] | Roteador: Jev, Haiku 5.5 de reserva e regras | [4.7.1], [4.1.1] |
| #303 [4.7.3] | UI de canais (tela 07) e seção de canais na sidebar | [4.7.1] |
| #304 [4.8.1] | Skills: schema, versões, validação de `SKILL.md` e editor no servidor | M3 fechado |
| #305 [4.8.2] | Importação de skills (zip e GitHub) e entrega ao bot | [4.8.1], [4.1.1] |
| #306 [4.8.3] | Tile Skills: lista, editor, versões, importação e atribuição | [4.8.1] |

## Ordem e dependências

- **Pendências do M3** (#309 a #316, ver [m3/pendencias.md](../m3/pendencias.md)) também estão no milestone M4. São pequenas e entram entre as trilhas, respeitando os arquivos serializados abaixo.

- **Começar por [4.1.1].** Hoje nenhum cérebro recebe ferramentas: o runner sobe o Claude Code com `--tools ""` e `--strict-mcp-config` sem servidor, a API não recebe definições e o ACP abre sessão com `mcpServers: []`. As ferramentas do M3 existem só no gateway. A [4.1.1] cria a ponte do runner (`session.start.tools`), o registro de executores do servidor (`tools/executors.ts`), a tabela de concessões por bot e projeto (`bot_tool_grant`, migração 0018), a finalidade `connector` do Vault e a saída protegida do servidor (`net/guarded-fetch.ts`). Todas as integrações dependem dela.
- **Depois de [4.1.1], quatro trilhas em paralelo:** MCP ([4.1.2] → [4.1.3] → [4.1.4]), e-mail ([4.2.1] → [4.2.2] → [4.2.3]), WhatsApp ([4.3.1] → [4.3.2] → [4.3.3], com [4.3.4] após [4.3.2]) e Firecrawl ([4.4.1] → [4.4.2]).
- **Browser e internet emprestada em sequência:** [4.5.1] → [4.5.2] → [4.6.1] → [4.6.2] → [4.6.3]. A internet emprestada só serve ao browser do bot, então precisa dele pronto. A [4.5.3] pode andar em paralelo com a [4.5.2].
- **Canais e skills não dependem das integrações:** [4.7.1] e [4.8.1] podem começar logo, em paralelo com [4.1.1]. A [4.7.2] usa a saída protegida da [4.1.1] para chamar o Jev; a [4.8.2] usa a ponte da [4.1.1] para a ferramenta `skill.read`.
- **Rascunhos e Decisões:** o envio real de rascunhos aprovados (`decision_draft` com `channel_kind` `email` ou `whatsapp`, migração 0017) entra em [4.2.2] e [4.3.3]. A tela Decisões do M3 só ganha os cartões específicos.
- **Serializar** (uma PR por vez nesses arquivos, rebase antes do merge):
  - `apps/bots-server/src/db/migrations/` (numeração fixa abaixo) e `apps/bots-server/src/db/schema.ts`;
  - `apps/bots-server/src/tools/{catalog,policy,scopes,gateway,executors}.ts` e `apps/bots-server/src/main.ts`;
  - `apps/bots-server/src/app.ts` (rotas) e `apps/bots-server/src/routines/webhooks.ts` (listener público: WhatsApp e documento CIMD do OAuth);
  - `packages/contracts/src/machine/protocol.ts` (quadros do runner) e `packages/contracts/src/bots/events.ts`;
  - `apps/runner/src/sessions.ts`, `apps/runner/src/claude/launch.ts` e `apps/runner/Dockerfile`;
  - `deploy/compose.yaml` e `deploy/egress/`;
  - `packages/i18n/{pt-BR,en}.json`, `apps/web/src/App.tsx`, `apps/web/src/bots/Conversation.tsx` e `apps/web/src/shell/sidebar/Sidebar.tsx`;
  - `bun.lock` e `THIRD_PARTY_NOTICES.md`.
- **Migrações reservadas:** 0018 ([4.1.1]), 0019 ([4.1.2]), 0020 ([4.2.1]), 0021 ([4.3.1]), 0022 ([4.5.1]), 0023 ([4.6.1]), 0024 ([4.7.1]) e 0025 ([4.8.1]). Os números valem só para Postgres. Se uma trilha atrasar, o número fica reservado: a migração seguinte não o reaproveita. Todas são aditivas e compatíveis com rollback para a imagem anterior (só criam tabelas, colunas com padrão ou anuláveis, e alargam `CHECK`).
- **Ao portar** de `agentes.chat`, DougBot, T3 Code ou OpenBot v0.1.11, registrar repositório, tag e caminho em `THIRD_PARTY_NOTICES.md`, consultando só as referências aprovadas em `docs/08-mapa-reaproveitamento.md`. O OpenBot v0.82 ou posterior nunca é aberto nem citado.

## Depende do dono

Os testes automatizados usam simuladores e nunca gastam dinheiro nem dependem de conta real. A validação manual com conta de verdade fica marcada nas specs como **depende do dono**:

| Item | O que o dono providencia | Spec |
|---|---|---|
| Servidor MCP real com OAuth (ex.: Executor.sh) | Conta no serviço e autorização no navegador | [01](01-mcp-oauth.md) |
| Conta de e-mail | Servidor IMAP/SMTP e senha de app | [02](02-email.md) |
| WhatsApp | Conta WhatsMiau (chave no Vault), número pessoal e o celular para ler o QR | [03](03-whatsapp.md) |
| Roteador | Chave TypeSafe (Jev, paga) e `ANTHROPIC_API_KEY` (Haiku 5.5, paga) | [07](07-roteador-canais.md) |
| Internet emprestada | O PC ligado com o app aberto na tailnet | [06](06-internet-emprestada.md) |
| Sites logados no browser do bot | Login feito pelo dono ao assumir o browser | [05](05-browser-bot.md) |

O Firecrawl é self-host e não precisa de conta.

## Decisões reversíveis

Padrões conservadores escolhidos onde a documentação não decidia. Cada um pode mudar sem migração destrutiva.

- **Ponte de ferramentas ([4.1.1]):** o runner expõe ao Claude Code um servidor MCP local por stdio (`disruptive-tools`), único na `--mcp-config` com `--strict-mcp-config`. A API recebe as definições nativas e o ACP recebe o mesmo servidor em `mcpServers`. Cada chamada vira `tool.request` e passa pelo gateway. As ferramentas próprias das CLIs continuam desligadas.
- **Finalidade `connector` no Vault ([4.1.1]):** segredos de integração (tokens OAuth de MCP, senha de e-mail, chave do WhatsMiau, chave do Jev) são usados só pelo servidor e nunca injetados no container. Alarga o `CHECK` de `vault_secret.purpose` e `vault_grant.purpose`.
- **Concessões por bot e projeto ([4.1.1]):** `bot_tool_grant` guarda as regras de `scopes.ts` (`<escopo>`, `tool:<nome>`, `deny:<nome>`, `deny_scope:<escopo>`, `deny_class:<classe>`) por `(bot, projeto)`. Sem linha, nada é concedido.
- **Ferramenta MCP nova pede decisão ([4.1.3]):** toda ferramenta descoberta num servidor MCP começa em "perguntar". As dicas do servidor (`readOnlyHint` e outras) só aparecem como sugestão. Se a descrição ou o esquema mudarem (hash diferente), a ferramenta volta a "perguntar".
- **MCP só por URL e só no servidor ([4.1.3]):** transporte Streamable HTTP, com SSE legado como reserva. A aba "Comando" da tela 16 (stdio) fica desabilitada para bots no M4.
- **Gmail por IMAP ([4.2.1]):** Gmail entra com senha de app pelo IMAP. O OAuth do Google fica fora do M4 porque exige um app do dono no Google Cloud.
- **IMAP por polling ([4.2.2]):** a cada 2 min no mínimo, sem IDLE. No máximo 20 mensagens por disparo de rotina.
- **Aprovação pelo WhatsApp ([4.3.3]):** só na conversa comigo mesmo, com `aprovar <código>` ou `negar <código>` de 6 dígitos, e com a mensagem confirmada no gateway. Gastos e pedidos de chave nunca se aprovam por WhatsApp.
- **Escopo do WhatsApp por projeto ([4.3.1]):** o nível vale por `(projeto, bot, conversa)`, como pede a F2 de `docs/07`. O padrão para conversas novas é gravado na conversa quando ela chega; mudar o padrão depois não muda as conversas já existentes.
- **Firecrawl ([4.4.1]):** ficam as imagens oficiais já no compose desde o M2-01. Do `firecrawl-local` do DougBot vêm só a supervisão e a checagem de saúde. A saída do Firecrawl passa pelo proxy de saída.
- **`web.search` continua negado ([4.4.2]):** pertence à classe `internet`. A leitura de páginas entra como `web.read` e `web.crawl`.
- **Browser ([4.5.1]):** um perfil por bot, como diz o ADR 0006 (os logins valem para todos os projetos do bot). No máximo 4 Chromes na VPS, fechamento após 10 min parado. Enviar formulário, publicar ou pagar usa `browser.submit`, que sempre pede decisão.
- **Internet emprestada ([4.6.1]):** só o browser do bot, só `CONNECT` na porta 443, só o domínio aprovado e os subdomínios dele, no máximo 2 h. O padrão no PC é "perguntar"; "desligado" recusa sem abrir cartão.
- **Canais ([4.7.1]):** a conversa de canal é `conversation.kind = 'channel'`, com `bot_id` nulo e `channel_id` preenchido. O roteador escolhe até 4 bots ou nenhum. Depois de 6 trocas seguidas entre bots sem o dono, o canal pausa (tela 07).
- **Skills ([4.8.2]):** o bot recebe um índice (nome e descrição) no prefixo das instruções e lê o conteúdo com `skill.read`. A ferramenta `Skill` nativa do Claude Code continua desligada. Scripts de uma skill ficam guardados e nunca são executados. Limites: 200 arquivos e 5 MB por versão.
- **Qualidade de UI:** toda tela nova segue o ADR 0009 (SolidJS sem desestruturar props, `<Show>`/`<For>`/`<Switch>`, só tokens, ícones Tabler outline, teclado, WCAG AA, temas claro e escuro, pt-BR e en). Peças sem desenho em `design/` (tile WhatsApp, tile Skills, cartão de internet emprestada) são desenhadas na própria issue a partir de `design/guide-*.html` e registradas no `DESIGN.md`.
