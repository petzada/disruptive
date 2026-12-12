# Reinvent: decisões de produto (rodada 1, 2026-12-03)

> **Histórico.** A rodada 2 (`07-decisoes-rodada-2.md`) substitui o que conflitar com este arquivo. Para implementar, leia os ADRs em `adr/` e as specs em `specs/`.

Respostas às 72 enquetes. Os conflitos encontrados estão em `03-revisao-adversarial.md`. Uma decisão marcada ⚠️ está em conflito com outra e ainda não vale até ser resolvida.

## 1. Visão e escopo
- Foco: ADE com um time de bots.
- Público: eu primeiro, depois devs indie.
- Bots: código e trabalho geral.
- Plataformas: desktop e web. Windows primeiro.
- Prazo: sem prazo.
- Quem desenvolve: eu, com agentes de IA.
- Sustento: nuvem paga opcional.

## 2. Licença e procedência
- ✅ C1 resolvido. Licença: **AGPL-3.0** no Reinvent inteiro. Dependências GPL/AGPL e código MIT/Apache são compatíveis. Efeito colateral: o código do agentes.chat (AGPL) passa a poder ser reaproveitado.
- OpenBot v0.82: só inspiração, reimplementado do zero.
- ✅ C7 resolvido: a v0.82 foi movida para fora do projeto, em `Documents/Reinvent-referencia-nao-comercial/`.
- agentes.chat (AGPL): terceira fonte de peças, portando o runner, o broker de streams, o browser e o computer use. É preciso manter a atribuição exigida no NOTICE dele.
- OpenBot v0.1.11 (Apache): reaproveitar backend e UI.
- Avisos: um THIRD_PARTY_NOTICES central.
- Contribuições externas: não aceitar por enquanto.
- Dependências copyleft: permitidas (coerente com AGPL).
- `reference/`: só local, fora do git.

## 3. Arquitetura e stack
- Base: ✅ C2 resolvido. Projeto do zero (Tauri 2, SolidJS e Bun), trazendo peças dos dois.
- ✅ C4 resolvido. Dados: SQLite com uma tabela de eventos só de inserção (que também é o log de auditoria) e uma outbox.
- UI: SolidJS.
- ✅ C3 resolvido. Shell: **Tauri 2**, no modelo do agentes.chat. O Rust fica fino (bandeja, janela, updater, deep links, notificações). O servidor Bun roda como sidecar. Browser por bot e computer use rodam em processos ou máquinas à parte e aparecem na UI como transmissão.
- Runtime: Bun.
- Effect: manter onde já existe; no código novo, livre.
- Servidor separado dos clientes.
- Partes nativas: só o terminal ghostty.

## 4. ADE
- Agentes: Claude Code, Codex e Gemini (o Gemini entra via ACP, então a camada ACP também entra).
- Threads: worktree por thread, troca de agente no meio da thread, compactação automática.
- Código:
  - Diff com comentários por linha.
  - Navegador de arquivos e editor.
  - Commit, push e PR em um clique.
  - Revisão e merge de PRs.
  - Terminal persistente.
- Forge: só GitHub.
- Ciclo do PR completo: issue vira tarefa de agente, agente corrige CI que falhou, comentários de review voltam ao agente, auto-merge (faixa v1; o auto-merge exige pré-aprovação).
- Preview: browser, automação com Playwright, espelho de celular e simulador, render de HTML e MCP Apps.
- Automação: tarefas agendadas, webhooks, servidor MCP para agentes externos.
- Extras: painel de uso e custo, ditado por voz, 1Password, limpeza automática de worktrees.

## 5. Bots
- Identidade: nome, avatar e persona; instruções próprias; modelo e provedor próprios; pasta de trabalho própria; templates prontos.
- Fila completa: pausar, cancelar, redirecionar.
- Equipe:
  - Mensagens entre bots.
  - Delegar e reatribuir tarefas.
  - Transferir arquivos entre bots.
  - Bot cria thread de código na ADE.
  - ✅ C8 resolvido: canais simples (você e alguns bots, sem líder obrigatório), cada um com memória própria.
- Memória: por bot, por canal, biblioteca de skills, bot aprende skills sozinho.
- 2026-12-03: **bot e sessão se falam nos dois sentidos.**
  - Na sessão, "@bot" chama o bot com o contexto da sessão. Ele responde ali e propõe rotina e permissões em cartões.
  - Rotinas criadas assim entram já no desenho.
- Rotinas: agendamento, gatilho por webhook, fluxos visuais em grafo, scripts sem chamar o modelo.
- Ação: browser embutido por bot, computer use, desktop remoto.
- Conectores: MCP com OAuth, e-mail (IMAP/SMTP), GitHub App.
- Pontes de mensagem (Telegram, WhatsApp etc.): nenhuma no MVP.

## 6. Segurança
- Acesso padrão: perguntar antes de agir (com o modo desacompanhado do C5).
- Aprovações: regras por ferramenta e por ação, editáveis.
- Isolamento: sandbox do próprio agente, com container opcional.
- Prompt injection: confirmar ações externas, marcar conteúdo da web como não confiável, lista de domínios permitidos, limite de gasto por bot.
- Segredos: cofre do sistema operacional.
  - 2026-12-03: **cofre do app com cartão de chave.**
    - Quando uma sessão ou um bot precisa de uma chave (API, MCP, implementação), abre um cartão para colar ou escolher uma chave salva.
    - A chave fica guardada por projeto (ou em todos os projetos) e é oferecida de novo nas próximas conexões MCP e nos pedidos da mesma chave.
    - O valor nunca vai para o contexto do modelo: entra como variável de ambiente ou na configuração do MCP.
- Telemetria: opcional, desligada por padrão.
- Log de auditoria consultável.
- Failover para um modelo reserva, avisando no chat.

## 7. Remoto e nuvem
- Acesso remoto: Tailscale.
- Backend: opcional, cada um hospeda o seu.
- ✅ C6 resolvido. Uso local e via Tailscale sem login, com pareamento por token. Login por e-mail e senha só na nuvem opcional e no cliente web exposto.
- Mobile: depois do MVP.
- Always-on: VMs em nuvem de terceiros.
- Frota de várias máquinas: fica para a faixa "Depois" (C5).
- Notificações: só no desktop no MVP. Sem push.
- Atualizações automáticas via GitHub Releases.

## 8. Identidade e rebrand
- Repositório novo, primeiro commit limpo.
- Trocar tudo: pacotes, CLI e variáveis de ambiente, logos, textos, docs.
- Remover todos os serviços do T3: telemetria, T3 Connect e Clerk, T3 Chat, manifesto remoto de modelos, updates e scripts em t3.codes.
- Visual criado do zero, com design system próprio.
- Comando de terminal: `rv`.
- ✅ C9: **trocar o nome agora**. Reinvent vira codinome até a escolha do nome. O comando `rv` será revisto junto com o nome.
  - 2026-12-03: nome escolhido, **Disruptive**. Falta verificar a marca antes da nuvem paga e definir comando, logo e domínio.
- Crédito: só o exigido (THIRD_PARTY_NOTICES).
- Divergir livremente do original.

## 9. Construção
- Primeiro marco: um bot persistente funcionando.
- ✅ C10: o repositório fica público só depois do rebrand e do THIRD_PARTY_NOTICES.
- Cortar forte do T3.
- ✅ C5 resolvido. Três faixas:
  - MVP: bot persistente, ADE básica, aprovações.
  - v1: ciclo do PR, rotinas, browser por bot.
  - Depois: frota, computer use, desktop remoto, celular, fluxos em grafo, skills aprendidas, voz.
- ✅ Modo desacompanhado: cada rotina tem pré-aprovações. O que estiver fora delas vai para uma fila de aprovação.
- ✅ C11: testes obrigatórios em aprovações e permissões, fila e adaptadores de agentes. No resto, opcionais.
- CI com GitHub Actions desde o início.
- ADRs curtos em `docs/`.
- Sessões de agentes em paralelo, uma por módulo.
- DESIGN.md e telas-chave antes de codar.
