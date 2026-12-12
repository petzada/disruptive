# Spec M1-02: threads e worktrees

ADR 0003 §Thread = worktree. Contrato: `thread.*`. Portar: `T3/.../ThreadLaunchService.ts`, `packages/shared/src/git.ts`, `vcs/{GitVcsDriverCore,worktreeRemoval}.ts` e `ThreadSettlementService.ts`.

## Criação
1. A thread é criada no momento do **primeiro envio**. Antes disso, "Nova thread" é só um composer vazio.
2. Com a primeira mensagem:
   - o título é gerado em paralelo (modelo pequeno; até 6 palavras, no idioma da mensagem);
   - enquanto ele não chega, o título provisório são os primeiros 40 caracteres.
3. `slug` = kebab-case do título gerado, até 40 caracteres, só `[a-z0-9-]`. Em colisão, entra um sufixo `-2`, `-3`.
4. **Projeto com git e remoto `origin`:**
   - `git fetch origin --prune`;
   - a branch padrão é `origin/HEAD`, senão `origin/main`, senão `origin/master`;
   - `git worktree add -b dsr/<slug> <worktrees>/<repo>/<slug> origin/<padrão>`.
5. **Com git e sem remoto:** a mesma coisa a partir da branch local `main`/`master`/HEAD.
6. **Sem git,** ou com a opção "Trabalhar na pasta atual" (menu ▾ ao lado de Enviar): `workspace.kind = "folder"`.
7. **Setup da worktree:** se existir `.disruptive/setup.ps1` (ou `setup.sh` com Git Bash) no repositório, ele roda na worktree antes do agente começar. A saída aparece num bloco recolhível na timeline. Senão, se houver `bun.lock`, `package-lock.json` ou `pnpm-lock.yaml`, roda a instalação correspondente.
8. O agente só começa depois do setup. Se o setup falhar, a thread fica em `error`, com os botões "Tentar de novo" e "Continuar mesmo assim".

## Ciclo de vida
- **Estados:**
  - `idle`;
  - `running` (turno ativo);
  - `waiting` (aprovação pendente ou pergunta do agente);
  - `error`;
  - `archived`.
- **Arquivar manualmente** (menu da thread): pergunta se remove a worktree. A remoção só acontece com `git status` limpo; senão, avisa e oferece "Remover mesmo assim" (destrutivo, com confirmação).
- **Limpeza automática** (outbox, a cada 10 min e ao ganhar foco). Para cada thread com worktree, sem turno ativo, cuja PR foi mergeada ou cuja branch já está contida em `origin/<padrão>`:
  - com `git status` limpo e sem commits fora do remoto: remove a worktree, apaga a branch local, arquiva a thread e adiciona o marcador "worktree removida";
  - senão: cria uma notificação e um cartão na thread, "PR mergeada; há mudanças locais", com as opções "Remover" e "Manter".
- **Threads arquivadas** aparecem em "ver mais › Arquivadas" e podem ser lidas. Enviar uma mensagem numa thread arquivada recria a worktree a partir da branch (se ainda existir) ou cria uma nova thread com link.

## Critérios de aceite
- [ ] Uma thread nova num repositório com remoto cria a worktree em `origin/<padrão>` atualizado (teste com repositório local "bare" como remoto).
- [ ] Os casos sem remoto, sem git e "pasta atual" funcionam.
- [ ] O slug é estável e não colide (teste unitário).
- [ ] O setup roda e a falha é tratada.
- [ ] A limpeza automática remove só com tudo limpo e nunca perde commits (teste com repositório sujo e com commit não enviado).
- [ ] Reiniciar o app no meio de um turno deixa a thread em `idle`, com o marcador "interrompido", e retomável.
