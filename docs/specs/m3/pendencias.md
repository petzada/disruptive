# M3 · Pendências avaliadas no fechamento

Pontos levantados durante a integração do M3 (e alguns herdados do M2), com a decisão tomada para cada um. A regra foi a de sempre: o que a spec já decide vale; o resto recebe o padrão conservador e reversível. O que exige código virou issue pequena no milestone M4.

## Resolvidos pelo código

| Pendência | Decisão |
|---|---|
| Ferramenta "allowed" sem executor | Resolvido na #282 ([4.1.1]): só ferramentas com executor no registro (`tools/executors.ts`) entram em `session.start.tools`. Uma ferramenta permitida sem executor não é oferecida ao cérebro. |
| DNS rebinding no push | Resolvido na #282: o push sai por `net/guarded-fetch.ts`, que recusa endereços internos depois de resolver o nome, e pelo `egress-server`, que confere o destino de novo depois de resolver (fecha a janela entre checagem e conexão). Com `EGRESS_SERVER_PROXY` vazio a janela volta a existir; o padrão do compose é ligado. |
| Bots sem ferramentas | Resolvido na #282: o runner oferece ao Claude Code, à API e ao ACP só as ferramentas calculadas pelo servidor, por uma ponte local (`disruptive-tools`). Até então as ferramentas do M2/M3 existiam só no gateway. |
| Ícone `calendar-time` ausente em `packages/ui` | Entra na #255 (tiles de Ferramentas), que já mexe em Rotinas. |

## Viram issue (milestone M4)

| Pendência | Issue |
|---|---|
| Cartão de handoff da DM lê o texto de `formatHandoffMessageText`, porque o histórico não tem `handoffId` | #309 |
| Falta evento de proposta de rotina criada (a DM recarrega ao fim de cada turno) | #310 |
| `/routines` não está no PWA | #311 |
| Detalhe da rotina é um cartão, não o painel lateral do design | #312 |
| Contrato do cartão de aprovação sem origem externa | #313 |
| Evento de pedido de chave não diz o provedor | #314 |
| Proxy de git sem teste com containers reais | #315 |
| Telas sem auditoria de contraste | #316 (a checagem manual no app instalado fica com o dono) |

## Aceitos como estão (decisão registrada)

- **Nome reservado `cloudflare_master`:** continua reservado na finalidade do Vault, sem ferramenta que o use. Nenhum bot recebe esse segredo; ele só será lido quando existir uma ferramenta de deploy com spec própria e aprovação. Reverter é só não usá-lo.
- **Chave da Anthropic presa a `ANTHROPIC_API_KEY`:** o nome fixo é o padrão conservador (uma chave conhecida, fácil de auditar). O M4 usa a mesma chave para o Haiku do roteador ([4.7.2]). Aceitar outros nomes ou várias chaves por provedor fica para quando houver pedido concreto.
- **Rollback da `0014` com a imagem antiga:** a imagem do M2 ignora `bot_project.removed_at`, então, durante um rollback, um bot desvinculado logicamente volta a enxergar o projeto. É aceito porque o rollback é uma janela curta de operação; o procedimento em `docs/proximos-passos.md` deve revincular ou excluir de fato os vínculos removidos antes de voltar a imagem, se isso importar naquele momento.
- **Concessões de ferramentas sem tela:** as rotas `GET/PUT /bots/:id/projects/:projectId/grants` entraram na #282, mas a tela (e a liberação no proxy do desktop) é da [4.1.4] (#285). Até lá, cada bot fica só com as permissões de git, que é o padrão de falha fechada.
