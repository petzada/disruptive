# Disruptive: decisões da rodada 2 (2026-12-11)

Esta rodada substitui o que conflitar com `02-decisoes.md` e com o ADR 0001 (`04-stack.md`). A análise que a motivou está em `06-dougbot-e-arquitetura-vps.md`.

## A. Visão que guia tudo
Uma ferramenta só para o dia a dia, com duas partes:
- **No PC:** o app aberto o dia inteiro, onde você programa com a ADE (Claude Code e companhia em forma de chat).
- **Na VPS:** um time de bots sempre ligado. Dentro do app você vê os bots e passa casos para eles, mas eles nunca trabalham no seu PC. O PC é só a ponte de comunicação.

## B. Arquitetura (fechado)
- **B1. Onde os bots trabalham: só na VPS.** Lá ficam o modelo, as CLIs, o browser, o computador e os repositórios.
  - Exceção: **internet emprestada**. O bot pode abrir sites pela internet do seu PC, mas só quando pede num cartão de aprovação e você aprova, por tarefa. Com o PC desligado, o cartão diz que não dá. Referência: ADR 0237 do agentes.chat e doug-0073.
- **B2. ADE: no PC, local.** As sessões rodam nos seus repositórios do PC.
- **B3. Plano de bots: do zero, com peças.** Portamos módulos do agentes.chat, do DougBot, do OpenBot v0.1.11 e do T3, sem usar nenhum como host. A decisão C2 continua de pé para os bots.
- **B4. ADE: portada do T3 Code.** A lógica do servidor local do T3 entra (threads, worktrees, diff, git, provedores). A UI é reescrita em Solid.
- **B5. UI: SolidJS (mantido).** Das referências em React portamos só a lógica (TypeScript sem UI). Os componentes são reescritos a partir do nosso design. Regras obrigatórias:
  - `eslint-plugin-solid` ou o equivalente no Biome;
  - regras de Solid no `CLAUDE.md`: nada de desestruturar props, usar `<For>` e `<Show>`, stores em vez de estado espalhado.
- **B6. Visual: o nosso design com padrões do DougBot.** O `DESIGN.md` e as 20 telas continuam valendo. Do Doug entram padrões de estrutura, a decidir peça por peça na rodada de features.
- **B7. Shell: Tauri 2.** O servidor local da ADE roda como sidecar.
- **B8. Dados:** Postgres na VPS (bots) e SQLite no PC (ADE, com eventos só de inserção e outbox).
- **B9. Usuários:** só você no MVP, mas o banco já nasce com workspace e membro, para abrir a um time depois sem reescrever.
- **B10. Conexão:** a UI liga direto nos dois servidores, o local (ADE) e o da VPS (bots). Se um cai, o outro segue.
- **B11. Exposição da VPS:** só pela tailnet (Tailscale Serve com HTTPS). Só a rota `/webhooks/*` fica pública, via Tailscale Funnel, com assinatura verificada por provedor (HMAC). O que não tiver webhook usa polling. O OAuth volta para o endereço da VPS na tailnet.
- **B12. Bots e código:** o bot clona e faz push na VPS por um **proxy de git** do servidor, como no ADR 0024 do agentes.chat.
  - O token do GitHub fica no servidor.
  - Cada computador recebe uma credencial curta (6 h) que pode ser revogada.
  - Há permissão de ler ou escrever por bot e uma lista de repositórios permitidos.
  - O bot entrega uma branch e uma PR.
  - **Merge e deploy pelo bot existem, mas cada bot começa sem essas permissões.** Elas são concedidas por bot (e por rotina, como pré-aprovação).
- **B13. Passar o caso (ADE → bot):** vão o resumo editável da thread, a branch da worktree enviada (push) e os arquivos e anexos citados. A transcrição inteira não vai por padrão.
- **B14. Bot → ADE:** o bot só sugere, com um cartão "Abrir na ADE" (branch, PR ou tarefa). Você clica e a ADE cria a thread local. Nada roda no PC sem você.
- **B15. Avisos:** notificação no desktop e, **já no MVP, um PWA básico no celular** servido pela VPS, com Web Push, a lista de bots, conversas e cartões de aprovação. A ADE não vai para o celular.

## Decisões anteriores que mudam
- `02` §3 "SQLite com eventos" passa a valer só para o PC. Na VPS o banco é Postgres.
- `02` §7 "Uso local e via Tailscale sem login": na VPS há uma conta (a sua), e o PC e o celular são pareados.
- `02` §7 "Notificações: só no desktop, sem push": agora há PWA com Web Push no MVP.
- `02` §9, faixas: browser por bot e merge pelo bot com permissão sobem de faixa. As faixas finais ficam na rodada de escopo.
- `04` (ADR 0001): os dados passam a ser Postgres na VPS e SQLite no PC. A ADE passa a ser o servidor do T3 portado.

## C. Arquitetura, parte 2 (fechado)
- **C1. Servidor local da ADE:** Bun com Effect, portado do T3 e compilado como sidecar. PTY pela API de terminal do Bun, com `node-pty` como plano B (verificar no ADR).
- **C2. Servidor dos bots (VPS):** Bun, Hono, Drizzle e Postgres com pgvector, a stack do agentes.chat, para portar as peças com pouca adaptação.
- **C3. Isolamento:** um container Docker por bot, com limite de 2,5 GB de RAM e 2 vCPU. O browser abre só sob demanda, fecha após 10 min parado, e no máximo 4 Chromes ficam abertos ao mesmo tempo. O excesso espera na fila com aviso.
- **C4. Máquina:** a Contabo `agentes` (100.120.111.115, 8 vCPU, 24 GB, nos EUA, ~133 ms do PC) será zerada e dedicada aos bots. O reset só acontece na implementação, com a sua confirmação.
  - O CI sai dela e passa a rodar no GitHub Actions e localmente.
  - A `agentes-oracle` e a `agentes-sp` são a mesma VM Oracle em São Paulo, com o agentes.chat atual. Não se mexe nela.
- **C5. Cérebros dos bots no MVP:**
  - Claude Code na sua assinatura;
  - API com chave (qualquer modelo, com orçamento por bot);
  - Gemini e outras CLIs via ACP.
  - O Codex não entra nos bots do MVP.
- **C6. Bot como sessão de CLI (doug-0068)** é o padrão, **com os juízes do agentes.chat** (follow-through, pergunta, redação) conferindo as respostas.

## D. ADE (fechado)
- **D1. Sidebar:** uma seção recolhível por projeto, como no Claude Code. A thread mais recente fica no topo, aparecem 5 antes do "ver mais", projetos fixados ficam em cima e um projeto parado há 7 dias recolhe sozinho.
- **D2. Bots e canais da VPS** ficam abaixo dos projetos na mesma sidebar, com um ponto de status da conexão com a VPS. Isso mantém o DESIGN.md.
- **D3. Thread = sempre uma worktree nova.**
  - Na criação: `git fetch` e base em `origin/<branch padrão>` (main ou master, detectado). A branch se chama `dsr/<slug-da-thread>`.
  - Repositório sem remoto: parte da branch padrão local.
  - Depois do merge (detectado pelo GitHub ou pelo git): apaga a worktree e a branch local só se não houver mudança sem commit. Se houver, avisa e pergunta. A conversa fica guardada.
  - No menu da thread há a opção escondida "trabalhar na pasta atual" (projeto que não é git ou caso rápido).
- **D4. Painel direito:** só as abas Contexto e uso, e Arquivos com editor. O painel continua abrindo em Contexto.
  - **O diff abre como tela própria**, no padrão da tela 11.
  - **O terminal fica num painel inferior recolhível, com terminais globais** (abas), sem vínculo com a thread.
- **D5. Provedores no MVP:** Claude Code (Agent SDK), Codex (app-server), Gemini via ACP, Grok Build e API direta com chave.
- **D6. Permissão:** o padrão é o modo **automático**. A outra opção é **bypass** (pular permissões). Não há o seletor de 4 modos.
- **D7. Composer:**
  - seletor de agente, modelo e esforço;
  - `@arquivo` e `@bot` (bots da VPS com o contexto da sessão);
  - anexos e colar imagem;
  - slash commands e skills.
- **D8. Mensagem enviada durante a execução:** vai para a fila da thread, com o botão "enviar agora" (steer) quando o agente suporta.
- **D9. Git e GitHub no MVP:**
  - commit, push e abrir PR num clique, com mensagem gerada e editável;
  - Revisar PR (tela 11): as suas e as dos bots, com diff, comentário, aprovação e merge;
  - CI e reviews voltam ao agente com o botão "corrigir";
  - issue vira thread.
- **D10. Compactação nossa**, a mesma em todos os provedores, para permitir a troca de agente no meio da thread.
  - Automática a 85% do contexto do modelo atual, com botão "compactar agora".
  - Trocar de agente compacta antes de trocar.
  - O resumo traz objetivo, decisões, arquivos e próximos passos.
- **D11. Browser:**
  - **Extensão Disruptive** (MV3; Brave, Chrome e Edge) no seu perfil principal, com os logins de verdade.
    - O agente da ADE dirige abas reais num grupo de abas "Disruptive" (permissão `debugger`, modelo de doug-0078 e doug-0079).
    - Painel lateral com a thread.
    - Você pode assumir e devolver.
    - Cada site novo pede permissão uma vez, e ações sensíveis (salvar, publicar, pagar) pedem confirmação.
  - **Preview embutido no app**, só para localhost e HTML/MCP Apps, com seletor de elemento que manda para o composer, gravação de fluxo e leitura da aba.
  - Também há o botão "abrir localhost no navegador do sistema".
  - **Os bots da VPS não usam o seu navegador.** Usam só o browser deles na VPS, com a internet emprestada quando aprovada.

## E. Bots (fechado)
- **E1. No MVP:**
  - DM com cada bot e canais simples (você e alguns bots, sem líder obrigatório), com threads a partir de mensagens.
  - **Roteador:** uma mensagem num canal sem @ vai a um modelo pequeno ou a regras, que escolhe até N bots para responder. Ele nunca concede permissão.
  - **Trabalho paralelo** (doug-0038).
  - **Quadro de tarefas** em que a tarefa dada a um bot anda sozinha.
- **E2. Memória:**
  - por bot e por canal, com pgvector;
  - aprende com correção e com recusa, propondo mudar as próprias instruções para você aceitar;
  - **skills** (`SKILL.md` por zip, link do GitHub ou editor, com versões).
- **E3. Gatilhos de rotina:** cron, eventos do GitHub, webhook genérico assinado (uma URL por rotina) e e-mail recebido. Os gatilhos externos chegam por `/webhooks/*` via Funnel.
- **E4. Criar rotina:** você pede na conversa e aprova um cartão (gatilho, o que faz, onde entrega, pré-aprovações). Depois os campos podem ser editados na tela do bot.
- **E5. Browser do bot na VPS** (`agent-browser` no container):
  - card ao vivo na conversa e na página do bot;
  - assumir e devolver com nota;
  - perfil persistente por bot.
- **E6. Computer use** (desktop gráfico com VNC): fica para **Depois**.
- **E7. Conectores no MVP:**
  - MCP por URL com OAuth e escopo por bot;
  - GitHub App;
  - e-mail (IMAP/SMTP e Gmail);
  - Firecrawl, para ler sites sem browser;
  - Executor.sh, só como mais um MCP por URL, sem tratamento especial.
  - Composio, Postgres e importação de outros apps ficam fora.
- **E8. WhatsApp:**
  - **WhatsMiau** (SaaS) atrás de um adaptador `WhatsAppGateway` (desenho do doug-0001), para trocar por Evolution Go depois sem mexer no motor. As conversas ficam no nosso Postgres e os eventos chegam por webhook no Funnel.
  - **Número: o seu pessoal.**
  - **Falar com os bots:** na "conversa comigo mesmo" e em grupos só seus com o nome do bot. Avisos e aprovações chegam ali.
  - **Permitido:**
    - ler uma conversa quando você pede;
    - ler tudo em segundo plano (memória e resumos);
    - responder terceiros com aprovação;
    - responder terceiros sozinho nas conversas liberadas.
  - **Escopo:** 3 níveis por conversa ou grupo, por bot: Bloqueado (padrão), Ler e rascunhar (enviar pede aprovação) e Responder sozinho. Uma chave "padrão geral" define o nível das conversas novas. Tudo se muda numa tela e pelo cartão.
  - Risco aceito: número pessoal em API não oficial (risco de ban).
- **E9. Aprovações padrão:**
  - Merge, deploy e rollback (só para o bot com a permissão, e cada bot começa sem ela): **rodam sem pedir dentro de rotinas e pedem no chat normal**.
  - Envio a terceiros (WhatsApp, e-mail) segue o escopo de cada conversa ou contato. Fora do escopo, pede.
  - Gastar dinheiro e ações pagas ou sensíveis sempre pedem.
  - A internet do PC é pedida por tarefa (B1).
- **E10. Orçamento:** só mostrar o uso e o custo por bot, sem teto.
- **E11. Segurança no MVP:**
  - proxy de saída que bloqueia rede privada, metadata da nuvem e a tailnet;
  - conteúdo externo (site, e-mail, WhatsApp) marcado como não confiável;
  - segredos fora do contexto do modelo.
  - Lista de domínios por bot fica fora.

## F. Projetos de bots (fechado)
- **F1.** Os projetos de bots são separados dos projetos da ADE (repositórios). **Um bot pode estar em vários projetos.**
- **F2. Técnica global + contexto por projeto.**
  - Globais do bot: identidade, instruções, skills e a memória de "como trabalho".
  - Do projeto: a memória de fatos, os conectores, os segredos, os repositórios e os escopos de WhatsApp.
  - Um pedido no projeto X nunca enxerga dados do projeto Y.
  - Um bot sem projeto fica em **Pessoal**.
- **F3. Um projeto reúne:**
  - bots e canais;
  - contexto (instruções do projeto) e memória compartilhada;
  - quadro de tarefas e rotinas;
  - conectores e segredos.
- **F4. Repositórios:** um projeto liga de 0 a N repositórios do GitHub.
  - Os bots do projeto leem esses repositórios pelo proxy de git. Escrita só se você der.
  - A ADE, ao abrir um repositório ligado, mostra os bots daquele projeto primeiro no `@` e no handoff.
- **F5. Sidebar:** abaixo das threads da ADE fica uma seção recolhível por projeto de bots (bots com presença, depois canais). "Pessoal" vem por último. Um bot em 2 projetos aparece nos 2.

## G. Vault e conexões master (fechado)
- **G1. Vault central na VPS**, criptografado no Postgres (AES-GCM), com a chave mestra num arquivo do host fora do container e um backup separado.
  - Cada segredo tem nome, tipo (token GitHub, API key, OAuth, .env) e lista de acesso: bots, projetos e ADE.
  - O segredo entra só como variável de ambiente ou no proxy, nunca no contexto do modelo.
  - Cada uso fica na auditoria.
  - A ADE busca o segredo pela tailnet, guarda só em memória e tem um cache criptografado no cofre do Windows para quando a VPS estiver fora.
- **G2. O token master do GitHub substitui o GitHub App no MVP.**
  - É usado pela ADE e pelo proxy de git dos bots, com escopo por bot e lista de repositórios no proxy.
  - O token nunca entra no container do bot.
  - Na ADE, o padrão é o token master do Vault. Se ele não estiver configurado, a ADE usa o `gh` já logado.
- **G3. O onboarding induz às conexões master.**
  - Formato: checklist vivo "Deixe tudo pronto", sem bloquear. A primeira abertura conecta só a VPS e o Claude.
  - Cada conexão tem um tutorial de 3 passos, link direto para a página de criação do token com os escopos certos e a explicação do ganho.
  - Os bots também sugerem a conexão quando precisam (cartão de chave).
  - **No checklist do MVP:** GitHub (token master), Claude (assinatura no PC e na VPS) com a Anthropic API, Cloudflare (token master) e Tailscale (auth key da VPS e do deploy).
  - **Ficam fora do onboarding**, sendo adicionadas pelo Vault ou pelo cartão de chave: WhatsMiau, AbacatePay, OpenAI/Codex/Gemini/Grok e e-mail.

## H. Modelos de serviço (fechado: pagar pouco e ter qualidade)
- **Roteador:** Jev (TypeSafe, chave no Vault), com Haiku 5.5 por API de reserva e depois regras (só `@` e nome).
- **Juízes, resumos de compactação e resumo do handoff:** Claude Haiku 5.5 por API, com a sua chave Anthropic no Vault.
- **Título da thread e mensagem de commit na ADE:** um modelo pequeno do próprio provedor da thread, como no T3.
- **Embeddings da memória:** bge-m3 por API (Together ou OpenRouter, chave no Vault), mais a busca por texto do Postgres. Rodar localmente fica como opção em Ajustes.
- Tudo configurável em Ajustes › Modelos de serviço.

## I. Design (fechado)
- **I1. Padrões do Doug que entram:**
  - ⌘K "Procurar ou pedir";
  - caixa **Decisões** (aprovações, perguntas, propostas de rotina e memória, rascunhos de WhatsApp), com contagem na sidebar;
  - **modo simples e Avançado** nas telas de bot e nos ajustes;
  - **Ferramentas em tiles**: Tarefas, Rotinas, Skills, Conectores, Memória, Uso, WhatsApp, Vault e Auditoria.
- **I2. Sem vidro:** as superfícies continuam sólidas e quentes. Do Doug entra só a estrutura.
- **I3. Telas novas ou refeitas**, desenhadas com parada a cada 3–4 telas para a sua aprovação:
  - sidebar (seções da ADE, projetos de bots, status da VPS);
  - diff em tela própria;
  - terminal inferior;
  - Decisões;
  - ⌘K;
  - quadro de tarefas;
  - WhatsApp (tile com conversas, níveis e rascunhos);
  - painel lateral da extensão;
  - preview embutido;
  - PWA do celular;
  - primeira abertura (parear a VPS) e o checklist "Deixe tudo pronto";
  - Vault;
  - passar o caso (handoff);
  - projetos de bots.
- **I4. Idiomas:** pt-BR (padrão) e en desde o MVP, com WCAG AA e uso completo por teclado.
- **I5. Nome:** **disruptive**, sempre em minúsculas, inclusive no começo de frase. O comando é `disruptive` e o domínio `disruptive.sh`.

## J. Repositório, operação e processo (fechado)
- **J1. Monorepo privado `petzada/disruptive`** com workspaces do Bun.
  - Apps: `apps/desktop` (Tauri), `apps/web` (UI Solid; desktop e PWA), `apps/ade-server` (sidecar local), `apps/bots-server` (VPS), `apps/runner` (container do bot) e `apps/extension`.
  - Pacotes: `packages/contracts`, `packages/ui`, `packages/i18n` e `packages/tokens`.
- **J2. Deploy:** instalador de 1 comando na primeira vez (Docker, Tailscale, compose, Serve e Funnel).
  - Depois, a GitHub Action atualiza a VPS **a cada tag de release**, pela tailnet e sem SSH público.
  - Antes de trocar a versão, ela espera os bots ociosos (até 15 min) e faz backup do banco. Se a nova versão não subir saudável, volta para a anterior.
- **J3. Backup:** `pg_dump` diário, com 7 dias guardados localmente e uma cópia criptografada no Cloudflare R2. A chave mestra do Vault tem um backup separado. Os repositórios dos bots não entram.
- **J4. Testes:** C11 como está. Testes obrigatórios em aprovações, permissões, fila e adaptadores de agentes, mais proxy de git, escopos do WhatsApp, proxy de saída e Vault, que são do mesmo tipo. CI no GitHub Actions: typecheck, lint, testes e build.
- **J5. Atribuição:** o mínimo legal. O `THIRD_PARTY_NOTICES` fica na raiz e no instalador, e Ajustes › Sobre traz a linha "Based on agentes.chat by AGENTESCHAT, LLC". Não há cabeçalho por arquivo nem nada na interface do dia a dia.
- **J6. Observabilidade:** um projeto Sentry seu recebe os erros (sem conteúdo de conversa). Os logs estruturados ficam em arquivo no PC e na VPS, com rotação. A tela de Auditoria mostra as ações dos bots.
- **J7. Distribuição:** o instalador do Windows sai sem assinatura, com auto-update pelos GitHub Releases. A extensão é carregada no modo desenvolvedor e atualizada pelo app. Desktop só para Windows no MVP.
- **J8. Backlog:** `docs/` guarda a verdade (visão, arquitetura, ADRs, specs com critérios de aceite). No GitHub há um milestone por marco, uma issue-épico por feature e issues filhas de 1 PR cada, linkando a spec.
- **J9. Specs:** escrevo tudo do M0 e do M1 agora (CLAUDE.md, AGENTS.md, ADRs, specs, contratos, issues). Do M2 ao M5 ficam épicos com escopo fechado, detalhados quando o marco anterior fechar.
- **J10. Marcos, com auto-construção:**
  - **M0. Fundação:** repositório, CI, Tauri vazio, UI base com tokens, i18n.
  - **M1. ADE mínima de dogfood:**
    - sidebar por projeto (abrir, clonar, detectar);
    - thread com worktree;
    - Claude Code (SDK) em modo auto ou bypass;
    - composer: `@arquivo`, imagem, slash e skills, fila e "enviar agora";
    - tela de diff, terminal inferior;
    - commit, push e PR num clique, e issue vira thread.
    - A partir do M1, as issues são feitas **dentro do disruptive**.
  - **M2. VPS e bots:** instalador, servidor, container por bot, DM, memória, aprovações, Vault, PWA com push.
  - **M3. Ponte e rotinas:** handoff ADE↔bot, proxy de git, rotinas, quadro, Decisões, ⌘K, projetos de bots.
  - **M4. Integrações:** MCP/OAuth, e-mail, WhatsApp, Firecrawl, browser do bot, roteador, canais.
  - **M5. Navegador e provedores restantes:** extensão, preview, Codex, Gemini, Grok, API.

## K. Outros fechados
- **Quadro:** próprio do disruptive, por projeto de bots. Uma tarefa pode ser ligada a uma issue do GitHub, que importa o título e fecha junto com a PR.
- **Firecrawl:** self-host na VPS.
- **WhatsApp na UI:** tile em Ferramentas com conversas, o nível de cada bot por conversa e os rascunhos. Não é um cliente completo.
- **Adicionar projeto na ADE:** abrir pasta, clonar do GitHub (petzada e marct-tecnologia, em `C:\dev` por padrão) e detectar automaticamente (varre pastas configuradas).
- **Extensão:** quem controla é o agente da thread, por ferramentas MCP expostas pelo servidor local da ADE. Funciona em qualquer thread, inclusive sem repositório.
