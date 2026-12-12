# Revisão adversarial das decisões (rodada 1)

> **Histórico.** Os conflitos daqui foram resolvidos em `02-decisoes.md` e revistos em `07-decisoes-rodada-2.md`.

Cada item abaixo é um conflito, uma ambiguidade ou uma promessa que se contradiz. A gravidade indica o custo de deixar como está.

## C1. MIT + dependências copyleft permitidas (incoerente, gravidade alta)
Se o app distribuído incluir uma dependência GPL ou AGPL, o binário inteiro passa a seguir as regras dela. Na prática o Reinvent deixa de ser MIT para quem recebe o app, e a nuvem paga opcional (T1.8) fica presa às obrigações da AGPL.
**Proposta:** MIT e só dependências permissivas (MIT, Apache, BSD, ISC, MPL só como biblioteca). Copyleft apenas em ferramenta de desenvolvimento que não é distribuída.

## C2. "Protótipo de cada base antes de decidir" × UI Solid + Tauri + Bun (já decidido, sem dizer)
- Solid descarta a UI do T3 (React, cerca de 367 mil linhas).
- Tauri descarta o shell dos dois projetos, que são Electron.
- Bun descarta o toolchain do T3 (Node e pnpm).

Nenhuma das duas bases sobrevive como host, então não sobra o que prototipar. As escolhas apontam para a mesma direção: o OpenBot v0.1.11 (Electron, Solid, Bun, Apache) como semente, mais bibliotecas de servidor portadas do T3 (provedores, ACP, cliente do Codex app-server, GitHub, worktrees, diff).
**Proposta:** cancelar os protótipos e assumir "base nova = OpenBot v0.1.11 + módulos do T3 portados".

## C3. Tauri × browser embutido por bot, Playwright, computer use, desktop remoto e preview (gravidade alta)
- Tudo isso depende de controlar várias páginas web por meio do Chromium (CDP). O Electron faz isso nativamente, com `WebContentsView`.
- No Tauri, a webview do Windows é o WebView2. Ter várias webviews na mesma janela ainda é recurso instável, e automatizar cada uma por CDP exige trabalho próprio.
- O núcleo do Tauri é Rust, o que contradiz "só o ghostty de nativo" (T3.8).
- Com servidor separado (T3.7), o Tauri ainda carregaria o Bun como sidecar, perdendo boa parte da vantagem de app leve.
- Todo o código reaproveitável dos dois projetos é Electron.

**Proposta:** Electron. Em troca, um app maior em disco (~150 MB).

## C4. "SQLite simples" × troca de agente no meio, compactação, fila resistente a crash, frota e auditoria
Essas funções são justamente o que o event store do T3 resolve. Com SQLite simples, é preciso reescrever recuperação de falhas e auditoria.
**Proposta:** SQLite simples (via `bun:sqlite` ou `node:sqlite`) com dois padrões copiados do T3: uma tabela de eventos só de inserção (que também serve de log de auditoria, T6.7) e uma outbox para efeitos colaterais. Sem os 150 arquivos de migração do T3.

## C5. "Cortar forte" × quase tudo marcado (o MVP é enorme)
O MVP inclui: frota multi-máquina, ciclo completo do PR com auto-merge, espelho de celular, computer use, desktop remoto, fluxos em grafo, skills que se aprendem sozinhas, VMs na nuvem, ditado por voz e 1Password. Isso é maior que o T3 e o OpenBot juntos na época do lançamento. "Sem prazo" esconde o problema, mas o primeiro marco escolhido ("um bot persistente") mostra que a intenção é começar pequeno.
**Proposta:** três faixas.
- MVP: bot persistente, ADE básica, aprovações.
- v1: ciclo do PR, rotinas, browser por bot.
- Depois: frota, computer use, desktop remoto, celular, fluxos em grafo, skills aprendidas, voz.

**Ambiguidade de segurança no mesmo item:**
- "Perguntar antes de agir" (T6.1) não combina com auto-merge, rotinas agendadas, webhooks e VMs always-on, porque ninguém está lá para responder.
- Falta definir o modo "desacompanhado". Proposta: o bot executa só o que as regras da rotina permitem previamente. O resto fica numa fila de aprovação e o usuário recebe notificação.

## C6. Login OAuth × backend opcional e 100% auto-hospedado × push no celular sem app
- **OAuth exige um provedor de identidade.** Se ele for obrigatório, o app deixa de funcionar sem nuvem.
- **Push no celular sem app mobile (que fica para depois do MVP) e sem pontes de mensagem:** não há canal de entrega.

**Proposta:**
- Local e Tailscale sem login, com pareamento por token. OAuth (GitHub) só para a nuvem opcional e para o cliente web exposto.
- No MVP, push pelo ntfy (open-source, auto-hospedável) ou só notificação no desktop. Push nativo vem junto com o app mobile.

## C7. Clean-room informal × agentes de IA lendo `reference/openbot-v0.82.0`
Com sessões paralelas de agentes (T9.7) e código PolyForm na mesma pasta, há risco real de um agente copiar trechos sem perceber. Isso contaminaria um repositório MIT público.
**Proposta (barata e suficiente):**
- Mover a v0.82 para fora da pasta do projeto, ou proibir o acesso em `.claude/settings.json`.
- Eu escrevo specs de comportamento a partir dela, e os agentes trabalham só com as specs.

## C8. Memória por canal sem canais
Canais com bot líder ficaram de fora, mas memória por canal ficou.
**Proposta:** incluir canais simples (grupo de bots e você, sem líder obrigatório) ou trocar por "memória por projeto ou thread".

## C9. Nuvem paga com o nome "Reinvent" sem verificar marca
"re:Invent" é marca da AWS, no mesmo setor (nuvem, devtools). Para uso pessoal o risco é baixo. Para cobrar por uma nuvem com esse nome, o risco é maior.
**Proposta:** manter Reinvent como codinome e verificar antes de lançar a nuvem paga. O comando `rv` não muda.

## C10. GitHub público desde o dia 1 × código do T3 ainda com a marca
A marca "T3 Code" não pode aparecer em nada público (TRADEMARK.md).
**Proposta:** o primeiro push público só acontece depois que o rebrand estiver feito e o THIRD_PARTY_NOTICES escrito. Até lá, desenvolvimento local.

## C11. Testes mínimos × agentes em paralelo + motor de permissões + auto-merge
Sem testes, agentes em paralelo quebram o trabalho uns dos outros sem ninguém perceber. Aprovações e sandbox são código de segurança.
**Proposta:** "mínimo" significa testes obrigatórios no motor de permissões e aprovações, na fila e nos adaptadores de provedor. O resto fica opcional.

## Ajustes menores (aplico sem perguntar)
- O Gemini entra via ACP, então a camada ACP vem junto.
- Apache v0.1.11: arquivos modificados precisam de um aviso de alteração. Fica no THIRD_PARTY_NOTICES mais um cabeçalho curto no arquivo.
- Bun como runtime do servidor exige trocar o `node-pty` por uma alternativa compatível com Bun, ou rodar o servidor no Node embutido do Electron. A decisão fica no ADR de stack.
