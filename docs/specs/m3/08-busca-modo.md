# Spec M3-08: ⌘K "Procurar ou pedir" e modo simples/Avançado

[Épico #78](https://github.com/petzada/disruptive/issues/78). ADRs 0001, 0003, 0004, 0009. Contratos: [ade-rpc](../../contracts/ade-rpc.md), [bots-rpc](../../contracts/bots-rpc.md).

## Objetivo

Entregar dois padrões estruturais do design system (ADR 0009):
1. **Command palette global `Ctrl+K` / `⌘K` ("Procurar ou pedir")**, baseado na tela `10-busca.html`, que busca em sessões da ADE, projetos, bots, rotinas, tarefas, mensagens e arquivos — e também executa ações rápidas (`>` só ações, criar thread, abrir Decisões, ir para Ajustes, pedir algo a um bot ou iniciar nova sessão com o texto digitado).
2. **Alternância entre modo simples e modo Avançado** (nas telas de bot, nos ajustes e no cabeçalho/palette), controlando a densidade e a visibilidade de controles técnicos (ex.: parâmetros de modelo/esforço, reserva, versão de instruções, IDs/detalhes de webhook, permissões avançadas e auditoria) sem nunca alterar permissões ou segurança no servidor.

## Fora de escopo

- Busca em e-mails, WhatsApp ou canais com múltiplos bots (entram no M4; os chips de filtro da tela `10-busca.html` exibem apenas as categorias existentes no M3).
- Busca semântica vetorial livre no `⌘K` pelo cliente (a busca do cliente é textual/prefixo com filtros e escopo, nunca expõe busca semântica sem escopo — regra mantida de `bots-rpc.md`).
- Preferência de modo simples/Avançado sincronizada na nuvem entre dispositivos (fica nos ajustes locais do app/dispositivo; reversível).

## Referências

- **ADRs:** [0009](../../adr/0009-design-e-i18n.md) (§Padrões do Doug — ⌘K "Procurar ou pedir", modo simples e Avançado, acessibilidade, teclado, pt-BR e en).
- **Decisões rodada 2:** `docs/07-decisoes-rodada-2.md` §I1 ("⌘K Procurar ou pedir", "modo simples e Avançado nas telas de bot e nos ajustes", "Ferramentas em tiles").
- **Telas:** `design/screens/10-busca.html`, `10-busca-estados.js`, `12-configuracoes-geral.html` e `14-configuracoes-bots.html`.
- **Base existente (M1/M2):** `apps/web/src/lib/prefs/` (`storage.ts`, `theme.ts`, `locale.ts`, `layout.ts`), `apps/ade-server/src/workspace/` (`workspace.searchFiles`), `apps/web/src/settings/` (`GeneralSection.tsx`, `SettingsPage.tsx`), `apps/web/src/shell/Shell.tsx`.

## Modelo de dados e migrações

- **Postgres (`bots-server`):** nenhuma migração obrigatória (`—`). A rota `GET /api/v1/search` usa consultas parametrizadas com `ILIKE` / `tsvector` sobre tabelas já existentes (`bot`, `project`, `routine`, `board_task`, `message` filtradas por `workspace_id`).
- **SQLite (`ade-server`):** nenhuma migração obrigatória. A RPC `search.query` consulta `projects`, `threads` e `messages` locais (ou `workspace.searchFiles` para arquivos do projeto ativo).
- **Preferência de modo (`uiMode: "simple" | "advanced"`):**
  - Padrão: `"simple"` (conservador, interface limpa).
  - Persistido em `apps/web/src/lib/prefs/` (`localStorage` + `Settings` do `ade-server` em `settings.get`/`settings.update` com chave `uiMode: "simple" | "advanced"`), aplicado reativamente por contexto Solid.

## Contrato

Ver adições **M3 · Busca global e modo simples/Avançado** em [docs/contracts/bots-rpc.md](../../contracts/bots-rpc.md) e [docs/contracts/ade-rpc.md](../../contracts/ade-rpc.md).

### `bots-server`
- `GET /api/v1/search?q=<texto>&kinds=bots,projects,routines,tasks,messages&limit=20`:
  - `q` mínimo 1 caractere, máximo 120 caracteres; retorna `{ items: SearchHit[] }` agrupáveis por tipo, cada item com `{ kind, id, title, subtitle?, snippet?, botId?, projectId?, conversationId?, updatedAt? }`.
  - Nunca retorna valores de segredos, tokens, `ciphertext` ou entradas de auditoria com dados sensíveis.
  - Limite rígido de resultados (máx. 50 no total, 10 por categoria) e timeout de consulta para não impactar a VPS.

### `ade-server`
- `search.query`: `{ query: string, kinds?: ("projects"|"threads"|"messages"|"files")[], activeProjectId?, limit? }` → `{ items: AdeSearchHit[] }`.
  - Para `files`, delega ao índice existente (`workspace.searchFiles`) do `activeProjectId`.
- `settings.get` / `settings.update`: adiciona chave aditiva `uiMode?: "simple" | "advanced"` (padrão `"simple"`).

### Ações rápidas do `⌘K` (local na UI)
- Digitar `>` no início alterna para modo **só ações** (padrão da tela `10-busca.html`):
  - Nova sessão ADE, Novo bot, Novo projeto de bots, Abrir Decisões, Abrir Rotinas, Abrir Tarefas, Abrir Cofre, Abrir Uso e custo, Abrir Auditoria, Abrir Ajustes, Alternar tema (claro/escuro), Alternar modo simples/Avançado.
- Com texto livre (sem `>`), além dos resultados encontrados, a última seção **Ações** oferece:
  - `Nova sessão sobre "<texto>"` (no projeto ADE ativo);
  - `Pedir a <bot> sobre "<texto>"` (quando houver bot conectado).

## Regras de segurança

1. **Busca sempre autenticada e no escopo do workspace:** `GET /api/v1/search` exige dispositivo autenticado, filtra `workspace_id` no servidor e nunca consulta `vault_secret` (exceto, se incluído futuramente, apenas nome público — no M3 o Vault fica fora da busca textual por conservação).
2. **Sem injeção HTML nos destaques (`<mark>`):** os trechos (`snippet`) retornados pelos servidores são texto puro; o realce do termo buscado é feito em Solid por divisão de strings, nunca por `innerHTML`.
3. **Modo simples é puramente visual:** ocultar controles avançados na UI nunca relaxa políticas, aprovações ou validações no servidor. Qualquer ação sensível continua passando pelo gateway e por Decisões.
4. **Resiliência com VPS offline:** se o `bots-server` estiver fora, o `⌘K` continua respondendo normalmente com resultados locais da ADE (sessões, projetos, arquivos e ações locais) e exibe um aviso discreto no rodapé ("VPS fora · mostrando resultados locais").

## Critérios de aceite

- [ ] `Ctrl+K` (e `⌘K` em macOS, além do botão "Buscar" na sidebar) abre a palette global de qualquer tela; `Esc` fecha e restaura o foco anterior.
- [ ] Os chips de filtro (**Tudo**, **Sessões**, **Bots**, **Projetos**, **Rotinas**, **Tarefas**, **Mensagens**, **Arquivos**) funcionam por clique e por `Tab`, e `>` filtra apenas ações.
- [ ] `↑`/`↓` navegam pelos resultados com `aria-activedescendant`, `Enter` abre o item selecionado (ou executa a ação) e o termo buscado aparece destacado sem `innerHTML`.
- [ ] A busca une resultados do `ade-server` e do `bots-server` com debounce (150 ms) e cancelamento de requisições antigas (`AbortController`); com VPS offline, resultados da ADE continuam funcionando.
- [ ] Alternar **modo simples / Avançado** (em Ajustes › Geral, no topo da tela de bot e pelo `⌘K`) persiste entre reinícios e alterna claramente a visibilidade dos detalhes avançados nas telas de bots, rotinas e ajustes (ex.: modelo de reserva, configuração de webhook/headers, permissões avançadas de git/merge/deploy, IDs técnicos).
- [ ] Grade de **Ferramentas em tiles** (Tarefas, Rotinas, Memória, Uso, Vault, Auditoria — conforme `docs/07` §I1) acessível na navegação e pelo `⌘K`.
- [ ] UI em Solid, tokens, 100% teclado, contraste AA, temas claro/escuro e i18n pt-BR/en.

## Testes obrigatórios

1. **Busca no `bots-server` (`GET /api/v1/search`):** valida isolamento por `workspace_id`, limite de resultados, recusa de `q` vazio/muito longo (`400`) e ausência total de segredos do Vault nos resultados.
2. **Busca no `ade-server` (`search.query`):** busca em projetos, threads, mensagens e arquivos sem vazar caminhos fora do projeto.
3. **UI do `⌘K` e modo simples/Avançado:** atalho `Ctrl+K`, navegação `↑`/`↓`/`Tab`/`Enter`/`Esc`, filtro `>`, fallback com VPS offline, realce seguro de texto (XSS com `<script>`/`<img>` renderizado como texto) e persistência de `uiMode`.

## Implementação

### [3.8.1] Endpoints de busca (`GET /api/v1/search` e `search.query`) e ajuste `uiMode`
- **Escopo:** implementar `GET /api/v1/search` no `bots-server` e `search.query` + preferência `uiMode` em `settings` no `ade-server`; atualizar schemas em `packages/contracts`.
- **Arquivos tocados:** `apps/bots-server/src/search/{store,routes}.ts`, `apps/bots-server/src/search/search.test.ts`, `apps/bots-server/src/app.ts`, `apps/ade-server/src/search/service.ts`, `apps/ade-server/src/settings/`, `packages/contracts/src/groups/{search,settings}.ts`, `packages/contracts/src/bots/search.ts`.
- **Dependências:** [3.4.1], [3.5.1], [3.6.1].

### [3.8.2] Command palette `⌘K` ("Procurar ou pedir", tela 10)
- **Escopo:** implementar diálogo acessível `CommandPalette.tsx` seguindo `10-busca.html`, integrado ao `Shell.tsx` (`Ctrl+K`/`⌘K`), unindo busca da ADE, busca da VPS e catálogo de ações rápidas (`>`), com debounce, cancelamento e fallback offline.
- **Arquivos tocados:** `apps/web/src/shell/palette/{CommandPalette,actions,useGlobalSearch}.tsx`, `apps/web/src/shell/palette/palette.css`, `apps/web/src/shell/Shell.tsx`, `apps/web/src/shell/sidebar/Sidebar.tsx`, `packages/i18n/{pt-BR,en}.json`.
- **Dependências:** [3.8.1].

### [3.8.3] Modo simples / Avançado e hub de Ferramentas em tiles
- **Escopo:** criar contexto/preferência `uiMode` em `apps/web/src/lib/prefs/uiMode.ts`, adicionar controle em `GeneralSection.tsx` e nas telas de bots/rotinas/projetos, e montar a visão de Ferramentas em tiles (Tarefas, Rotinas, Memória, Uso, Vault, Auditoria) respeitando modo simples/Avançado.
- **Arquivos tocados:** `apps/web/src/lib/prefs/uiMode.ts`, `apps/web/src/settings/GeneralSection.tsx`, `apps/web/src/bots/{ToolsHubPage,BotForm,RoutinesPage,ProjectPage}.tsx`, `apps/web/src/App.tsx`, `packages/i18n/{pt-BR,en}.json`.
- **Dependências:** [3.8.1], [3.4.3], [3.5.3], [3.6.2], [3.7.2].
