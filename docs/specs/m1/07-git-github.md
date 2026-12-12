# Spec M1-07: git e GitHub

ADR 0003 §Git e GitHub e §Texto gerado. Tela: `11-revisar-pr.html`. Contrato: `git.*`, `pr.fixFailures`, `github.*` e o evento `pr.updated`. Portar: `T3/.../git/{GitManager,GitWorkflowService}.ts`, `pullRequest/`, `packages/source-control-github` (só GitHub), `orchestration-v2/{pullRequestWatch,PullRequestWatchReactor}.ts`, `issue/IssueService.ts`, `ThreadIssueService.ts`, `textGeneration/` e `textGenerationPrompts.ts`.

## Autenticação (M1)
- Ordem: `GH_TOKEN`/`GITHUB_TOKEN` do ambiente, depois `gh auth token`. O token master do Vault entra no M2.
- Sem nenhum dos dois: o cartão "Conecte o GitHub" com dois caminhos:
  - "Entrar com gh": abre o terminal com `gh auth login`;
  - "Colar token": salvo no keyring do Windows.
- As chamadas usam `fetch` para `api.github.com` (REST e GraphQL). Nada de GitHub App.

## Commit, push e PR
- **Botão principal no cabeçalho da thread** ("Enviar alterações"), com estados:
  - sem mudanças → desabilitado;
  - mudanças sem commit → "Commit e PR";
  - commits não enviados → "Push e PR";
  - PR aberta → "PR #N" (abre a PR) e o menu ▾ (Commit, Push, Atualizar PR).
- **"Commit e PR"** (`git.shipIt`):
  1. `git add -A` na worktree;
  2. mensagem de commit gerada (resumo em pt-BR no padrão `tipo(escopo): resumo`, a partir do diff), editável num popover antes de confirmar (`Enter` confirma);
  3. `git push -u origin dsr/<slug>`;
  4. cria a PR para a branch padrão, com título e corpo gerados (o que mudou, por quê e como testar, mais `Closes #N` se a thread veio de uma issue), editáveis antes de criar;
  5. "Rascunho" é opcional (checkbox).
- Erros de git (conflito, hook falhando, push recusado) aparecem num cartão com o stderr e o botão "Pedir ao agente para resolver", que manda o erro para a fila.

## CI e reviews de volta ao agente
- Com uma PR aberta, o ade-server consulta a cada 60 s: o estado da PR, os checks e os reviews e comentários novos.
- A aba Contexto e o cabeçalho mostram o estado do CI (pendente, passou, falhou). Uma notificação do sistema avisa quando o CI falha ou chega um review, com a janela sem foco.
- **"Corrigir"** (`pr.fixFailures`) aparece quando o CI falhou ou há reviews pedindo mudança. Ele monta uma mensagem com:
  - os nomes dos checks que falharam e o trecho final do log (até 200 linhas por check, via API de Actions);
  - os comentários de review (arquivo, linha e texto).
  - A mensagem vai para a fila.
- Com a PR mergeada, a thread mostra "Mergeada", e a limpeza de M1-02 entra em ação.

## Issue vira thread
- No menu do projeto e em "Nova thread ▾", a opção "A partir de uma issue" lista as issues abertas do repositório, com busca.
- Escolher uma cria uma thread com a primeira mensagem: título, corpo e comentários da issue, mais a instrução "Implemente esta issue. Siga o CLAUDE.md do repositório."
  - A mensagem é editável antes de enviar.
  - O slug vem de `<número>-<título>`.
- A thread guarda o `issue`, e a PR criada leva `Closes #N`.

## Critérios de aceite
- [ ] Ciclo completo num repositório de teste: issue → thread → mudanças → "Commit e PR" → a PR aparece no GitHub com `Closes #N`.
- [ ] Um CI vermelho gera notificação e o botão "Corrigir". A mensagem enviada contém o log da falha.
- [ ] Um review com comentários chega ao agente com arquivo e linha.
- [ ] Um push recusado mostra um cartão útil, sem travar a thread.
- [ ] Sem `gh` e sem token, o fluxo de conexão funciona, e o token fica no keyring, nunca em texto.
