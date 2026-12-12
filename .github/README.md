# `.github`

Configuração do GitHub do disruptive:

- `workflows/ci.yml`: CI de PR (typecheck, lint, testes e build em Ubuntu e Windows).
- `pull_request_template.md`: modelo de PR.
- `ISSUE_TEMPLATE/`: modelos de issue (tarefa e bug). Issues em branco estão desligadas.

## Proteção da `main`

A proteção é configurada à mão, em **Settings › Branches** (ou **Settings › Rules › Rulesets**). Checklist:

- [ ] Regra para a branch `main`.
- [ ] PR obrigatória antes do merge (sem push direto).
- [ ] Status checks obrigatórios: `check (ubuntu-latest)` e `check (windows-latest)`.
- [ ] Branch atualizada com a `main` antes do merge.
- [ ] Sem force-push.
- [ ] Sem deleção da branch.
- [ ] Em **Settings › General › Pull Requests**: só **squash merge** habilitado.
- [ ] Em **Settings › General › Pull Requests**: **apagar a branch automaticamente** após o merge.

> **Observação:** o repositório é privado no plano gratuito, e o GitHub só permite proteger branches (ou usar rulesets) em repositório privado com GitHub Pro ou Team, ou tornando o repositório público. Até lá, a regra é seguida por processo: toda mudança entra por PR com o CI verde, sem push direto nem force-push na `main`. Os ajustes de squash merge e de apagar a branch após o merge funcionam no plano gratuito e já podem ser ligados.
