# M3 · Ponte e rotinas

Cada linha aponta para uma spec. As issues de uma linha seguem a ordem das seções de implementação. Cada issue corresponde a uma PR pequena. Contratos compartilhados: [bots-rpc](../../contracts/bots-rpc.md) e [ade-rpc](../../contracts/ade-rpc.md).

| Épico | Spec | Issues | Migrações Postgres |
|---|---|---|---|
| #71 | [Proxy de git dos bots](01-proxy-git.md) | #234, #235, #236 | 0011 |
| #72 | [Passar caso ADE → bot](02-passar-caso.md) | #237, #238, #239 | 0012 |
| #73 | [Abrir na ADE e revisar PRs dos bots](03-revisar-prs.md) | #240, #241, #242 | 0013 |
| #74 | [Projetos de bots](04-projetos.md) | #243, #244, #245 | 0014 |
| #75 | [Rotinas](05-rotinas.md) | #246, #247, #248 | 0015 |
| #76 | [Quadro de tarefas](06-quadro.md) | #249, #250 | 0016 |
| #77 | [Decisões](07-decisoes.md) | #251, #252 | 0017 |
| #78 | [⌘K e modo simples/Avançado](08-busca-modo.md) | #253, #254, #255 | — |

## Ordem e dependências

- **Começar por E3.1 ([3.1.1])**, porque a migração `0011` introduz `project_repo` e `bot_git_permission`, usados por E3.2 (ordenação/aviso de repositório), E3.3 (validação de `ade.suggest_open`), E3.4 (projetos), E3.5 (gatilho GitHub) e E3.6 (ligação a issue).
- **Em paralelo na ponta da ADE:** [3.2.1] (preparação de handoff) e [3.3.2] (RPCs de revisão/merge de PR no `ade-server`) dependem apenas do M1 e podem andar em paralelo com E3.1.
- **Projetos (E3.4)** vem logo após [3.1.1] para consolidar o isolamento por `project_id` e a memória compartilhada (`project_memory`) antes de E3.5 (Rotinas), E3.6 (Quadro) e E3.7 (Decisões).
- **Rotinas (E3.5)** e **Quadro (E3.6)** podem avançar em paralelo após [3.4.1]; **Decisões (E3.7)** agrega aprovações, chaves, propostas de instrução, propostas de rotina, propostas de memória e rascunhos, fechando depois de [3.5.1].
- **⌘K e modo simples/Avançado (E3.8)** entra por último na integração de UI para cobrir projetos, rotinas, tarefas, Decisões e o hub de Ferramentas em tiles sem retrabalho.
- Serializar alterações em `bun.lock`, registro de migrações, `packages/i18n/{pt-BR,en}.json`, roteador (`apps/web/src/App.tsx` e `apps/bots-server/src/app.ts`) e `THIRD_PARTY_NOTICES.md`. As reservas numéricas acima (`0011` a `0017`) valem apenas para Postgres; todas as migrações são estritamente aditivas e compatíveis com rollback para a imagem anterior.
- Ao portar módulos de `agentes.chat` ou `T3 Code`, registrar origem, versão e caminho em `THIRD_PARTY_NOTICES.md`, consultando apenas as referências aprovadas em `docs/08-mapa-reaproveitamento.md`.

## Decisões reversíveis

- **Gatilho de e-mail em Rotinas (E3.5):** como o conector real de e-mail (IMAP/SMTP) é do M4 (E4.2), o tipo `email` fica reservado no schema mas desligado no servidor e marcado como indisponível na UI no M3. Assim não se cria acoplamento prematuro nem botão quebrado.
- **Tabela `project_memory` separada em E3.4:** em vez de relaxar `bot_memory.bot_id NOT NULL` (o que quebraria rollback para a imagem do M2), a memória compartilhada do projeto nasce em `project_memory` (0014) e é combinada na busca híbrida RRF.
- **Permissões de merge e deploy (E3.1 e E3.5):** todo bot começa com `allowMerge = false` e `allowDeploy = false`. Quando o dono habilita, continuam pedindo aprovação no chat normal e só rodam sem pedir dentro de uma rotina com pré-aprovação explícita e alvo exato (`owner/repo`), nunca a partir de conteúdo externo não confiável.
- **Limite de push e de trechos de handoff:** teto inicial de 50 MB por push no proxy de git, 10 arquivos / 32 KB por arquivo / 128 KB no total em trechos de handoff, e intervalo mínimo de 5 minutos para rotinas `cron`. Todos configuráveis no servidor.
- **Modo simples como padrão (E3.8):** `uiMode` inicia em `"simple"`, armazenado localmente nos ajustes da ADE/dispositivo, controlando apenas densidade visual e nunca permissões de segurança.
- **Qualidade de UI:** toda tela nova ou atualizada segue ADR 0009 — SolidJS (sem desestruturar props, com `<Show>`/`<For>`/`<Switch>`), apenas tokens de `packages/tokens`, ícones Tabler outline, navegação completa por teclado, contraste WCAG AA, temas claro e escuro e traduções `pt-BR` e `en`.

## Fechamento

Pendências avaliadas no fim do marco e a decisão de cada uma: [pendencias.md](pendencias.md).
