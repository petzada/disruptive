# Spec M1-04: composer, fila e compactação

ADR 0003 §Mensagens durante a execução e §Compactação. Tela: `01-conversa-padrao.html` (composer). Contrato: `message.send`, `queue.*`, `workspace.searchFiles`, `attachment.upload`, `commands.list` e `thread.compact`. Portar: `T3/.../workspace/{WorkspaceSearchIndex,WorkspaceEntries}.ts`, `attachmentStore.ts`, `provider/Drivers/{ClaudeSkills,ClaudeSkillDispatch}.ts`, `shared/composer*`, `IdleCompaction.ts` e `ContextHandoffService.ts`.

## Composer
- Campo de várias linhas que cresce até 40% da altura. `Enter` envia e `Shift+Enter` quebra a linha. O rascunho fica salvo por thread.
- **Barra inferior:**
  - seletor de agente (só Claude no M1; os outros aparecem desabilitados com "em breve");
  - modelo e esforço;
  - permissão (Automático ou Bypass; Bypass tem cor de alerta);
  - anexar;
  - Enviar com um menu ▾ ("Trabalhar na pasta atual", só na primeira mensagem).
- **`@` (arquivo):**
  - abre uma lista com busca difusa nos arquivos da worktree (até 50 resultados, em menos de 100 ms após indexar);
  - `Enter` insere um chip `@caminho`;
  - pastas também podem ser escolhidas;
  - ao enviar, o chip vira `FileRef`, e o adaptador passa o caminho ao Claude.
  - `@bot` aparece no M3; no M1, a lista não mostra bots.
- **Imagens:**
  - colar (`Ctrl+V`), arrastar ou anexar (png, jpg, webp e gif; até 10 MB cada; até 10 por mensagem);
  - aparecem como miniaturas removíveis;
  - outros arquivos arrastados viram `@caminho` se estiverem dentro da worktree; senão, são copiados para os anexos e referenciados pelo caminho.
- **`/` (comandos):**
  - lista os comandos embutidos do disruptive (`/compact`, `/clear` (nova thread na mesma worktree), `/model`, `/permissions`, `/review` (abre a tela de diff)) e as skills e comandos do Claude (usuário e projeto, via `commands.list`);
  - escolher uma skill insere `/nome` e o SDK executa.

## Fila e "Enviar agora"
- Enviar com o turno rodando põe a mensagem na **fila da thread** (`delivery: "auto"`). A fila aparece acima do composer, com os itens numerados, editáveis e removíveis.
- Quando o turno acaba, a primeira da fila é enviada como um novo turno, e assim por diante. Se o turno acabar com erro ou aprovação pendente, a fila **pausa** e mostra "Fila pausada", com o botão "Continuar".
- **"Enviar agora"** (ícone ⚡ em cada item, ou `Ctrl+Enter` no composer):
  - entrega no turno atual (steer) se o adaptador suporta;
  - o Claude Agent SDK suporta mensagens de streaming durante o turno.
  - Se não suportar: o botão fica desabilitado, com a dica "Este agente não aceita mensagens no meio do turno".

## Compactação
- **Gatilhos:**
  - automático: `contextUsage ≥ 85%` no fim de um turno;
  - manual: o botão na aba Contexto ou `/compact`;
  - troca de agente (M5).
- **Processo:**
  1. pede o resumo estruturado (objetivo, decisões, arquivos tocados, estado atual e próximos passos) ao Claude Haiku 5.5 via API, se houver chave em Ajustes › Chaves. Senão, pede ao próprio Claude Code, num turno oculto;
  2. inicia uma nova sessão do SDK com o resumo como primeira mensagem do sistema;
  3. adiciona o marcador "Contexto compactado" na timeline, com o resumo expansível.
- O histórico visível da thread não muda: compactar só afeta o que o agente lembra.

## Critérios de aceite
- [ ] `@` encontra arquivos rapidamente num repositório com 10 mil arquivos e insere o chip. O Claude recebe a referência.
- [ ] Colar uma imagem e enviar faz o Claude "ver" a imagem.
- [ ] As skills do usuário aparecem em `/` e rodam.
- [ ] A fila: 3 mensagens enviadas durante um turno saem em ordem, uma por turno. Editar ou remover funciona. A fila pausa com erro ou aprovação.
- [ ] "Enviar agora" chega ao agente no meio do turno.
- [ ] A compactação automática a 85% e a manual funcionam. Depois dela, o agente continua a tarefa usando o resumo.
- [ ] O rascunho do composer sobrevive a trocar de thread e a reiniciar o app.
