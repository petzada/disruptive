# Spec M1-03: agente Claude Code e timeline

ADR 0003 §Agentes e §Permissão. Telas: `01-conversa-padrao.html` e `01-conversa-folha-estados.html` (todos os estados da timeline), `04-aprovacoes.html`. Portar: `T3/.../Adapters/ClaudeAdapterV2.ts`, `provider/Drivers/Claude*`, `packages/provider-core`, `Orchestrator.ts`, `ThreadMessageIntake.ts`, `ProviderTurnControlService.ts` e `ProviderRuntimeRecoveryService.ts`.

## Adaptador
- Usa o Claude Agent SDK com o login do usuário (`~/.claude`). Não pede chave de API.
- Se o login não for detectado: um cartão "Entre no Claude Code" com o botão "Abrir terminal e entrar", que abre o painel inferior e roda `claude login`.
- `cwd` = a pasta da worktree. Sessão do SDK por thread (`providerSessionId`), retomada com resume ao reabrir.
- **Modelos:** a lista vem do SDK. O padrão é o modelo padrão do Claude Code. O esforço (`effort`) é exposto quando o modelo suporta.
- **Permissão:**
  - `auto` → modo `auto` do SDK;
  - `bypass` → `bypassPermissions`.
- **Pedidos de permissão do SDK** (`canUseTool`) viram um `Approval` na timeline, com Aprovar, Negar e "Sempre neste projeto" (grava a regra de permissão do Claude no `.claude/settings.local.json` da worktree).
- **Perguntas do agente** (ferramenta de pergunta ao usuário) viram um cartão de escolha na timeline. A thread fica `waiting`.
- **Ferramentas MCP e skills** do usuário (`~/.claude`) e do projeto continuam funcionando, porque o SDK carrega as configurações do usuário e do projeto.

## Timeline
- **Mensagens do usuário:** texto, imagens e referências a arquivos (chips).
- **Mensagens do assistente:**
  - streaming de texto em markdown (código com realce e botão de copiar);
  - "pensando" recolhido por padrão.
- **Ferramentas:** uma linha compacta com ícone, verbo e alvo (por exemplo, "Editou `src/x.ts` +12 −3"), expansível.
  - Edições mostram um mini diff.
  - Comandos mostram o comando e a saída (truncada, com "ver tudo").
  - Ferramentas em sequência do mesmo tipo são agrupadas ("Leu 6 arquivos").
- **Rodapé de turno:** duração, tokens e custo estimado (quando houver), e o modelo.
- **Erros do provedor:** um cartão com a mensagem, "Tentar de novo" e, se for limite de uso, o horário de liberação.
- **Interromper:** o botão Parar no composer (`Esc` duas vezes) chama `turn.interrupt`. A thread volta a `idle`, e a fila continua (ver M1-04).
- **Rolagem:** gruda no fim durante o streaming, a menos que você role para cima ("↓ Novas mensagens").

## Painel direito, aba Contexto
- Barra de uso do contexto (tokens usados sobre a janela, com cores a partir de 70% e de 85%).
- Modelo e esforço, modo de permissão, branch e worktree (abrir no Explorer, copiar caminho).
- PR e CI (quando houver), issue de origem (quando houver), arquivos tocados nesta thread (lista clicável que abre a aba Arquivos).

## Critérios de aceite
- [ ] Mandar uma mensagem faz o Claude Code responder em streaming na worktree certa (teste de integração com o SDK simulado e um teste manual real).
- [ ] O modo `auto` mostra aprovações quando o SDK pede. O modo `bypass` não pede.
- [ ] Aprovar ou negar destrava o turno. "Sempre neste projeto" evita a próxima pergunta igual.
- [ ] Reabrir o app retoma a sessão (o agente lembra a conversa).
- [ ] Todos os estados de `01-conversa-folha-estados.html` são reproduzíveis numa página de testes da galeria.
- [ ] A rolagem e o botão Parar funcionam como descrito.
