# Spec M4-06: Internet emprestada

[Épico #84](https://github.com/petzada/disruptive/issues/84). ADRs 0002, 0004, 0006, 0009. Contratos: [bots-rpc](../../contracts/bots-rpc.md) e [ade-rpc](../../contracts/ade-rpc.md).

## Objetivo

Deixar o browser de um bot abrir um site pela internet do PC do dono, quando o site recusa o endereço da VPS. O bot pede num cartão ("usar a internet do seu PC para <domínio>?"), o dono aprova por tarefa, e o tráfego daquele domínio sai por um túnel até o ade-server, que repassa pela rede do PC. O empréstimo vale até o fim do turno ou por no máximo 2 h. Com o PC desligado, o cartão diz isso e o pedido não é atendido.

## Fora de escopo

- Qualquer tráfego que não seja do browser do bot (CLIs, `web.read`, MCP, e-mail e git continuam saindo pela VPS).
- HTTP sem TLS, portas diferentes de 443, UDP e QUIC pelo PC.
- Empréstimo permanente, por bot ou por rotina sem cartão (`docs/07` B1: "por tarefa").
- Rodar qualquer coisa no PC além de abrir conexões TLS para o domínio aprovado.
- A extensão e o navegador do dono (M5).

## Referências

- **ADRs:** [0006](../../adr/0006-navegador.md) (§4 Internet emprestada), [0002](../../adr/0002-arquitetura-pc-vps.md) (§Bots e o PC: a única exceção pedida por tarefa e aprovada num cartão), [0004](../../adr/0004-bots.md) (§Aprovações padrão: internet emprestada por tarefa).
- **Decisões rodada 2:** `docs/07-decisoes-rodada-2.md` §B1, §D11 (os bots usam só o browser deles, com a internet emprestada quando aprovada), §E9.
- **Mapa de reaproveitamento:** `A/apps/server/runner/{egress,egress-relay,egress-share}.ts`, `A/packages/engine/src/{egress-share,egress-fetch}.ts` e `A/packages/adapters/src/proxy-dial.ts` (**b**: no agentes.chat o emprestador é outra máquina do workspace; aqui é o ade-server do PC, com o cartão por tarefa acrescentado). Do `egress-share.ts` vêm o controle de fluxo (`pause`/`resume`, `HOLD_AT` 2 MiB, `RELEASE_AT` 512 KiB, `BUFFERED_MAX` 16 MiB) e o prazo de discagem. Registrar em `THIRD_PARTY_NOTICES.md`.
- **Telas:** não há cartão desenhado. [4.6.3] desenha a partir de `design/guide-cartao.html`, `guide-avisos.html` e `04-aprovacoes.html`, e registra no `DESIGN.md`.
- **Base existente:** `apps/egress-proxy/src/{address,target}.ts` (regras de endereço interno, reaproveitadas no PC), `apps/bots-server/src/git/proxy.ts` (listener interno na rede dos containers, padrão para o relay), `apps/bots-server/src/approvals/`, `apps/bots-server/src/events/socket.ts` (tickets de uso único), `apps/ade-server/src/settings/`. Dependências do M4: [4.5.2] (browser do bot no runner) e [4.1.1].

## Modelo de dados e migrações

Faixa reservada: **0023** (`0023_internet_emprestada.sql`), aditiva e compatível com rollback.

- **`egress_loan`**: um empréstimo pedido por um turno.
  - `id uuid PRIMARY KEY`, `workspace_id`, `bot_id`, `project_id` (FK composta para `bot_project`), `run_id uuid NOT NULL`
  - `approval_id uuid` (FK composta para `tool_approval`; nulo quando o cartão já nasce indisponível)
  - `domain text NOT NULL CHECK (domain ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$' AND char_length(domain) <= 253)` (domínio registrável em minúsculas e punycode; sem IP, sem curinga)
  - `reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 300)`
  - `state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'active', 'ended', 'denied', 'expired', 'unavailable'))`
  - `lender_device_id uuid` (desktop que empresta), `approved_at`, `expires_at` (no máximo `approved_at + 2 h`), `ended_at`
  - `end_reason text CHECK (end_reason IS NULL OR end_reason IN ('run_end', 'owner', 'timeout', 'pc_offline', 'unlinked'))`
  - `bytes_up bigint NOT NULL DEFAULT 0`, `bytes_down bigint NOT NULL DEFAULT 0`, `version integer NOT NULL DEFAULT 1`
  - Índice único parcial `(workspace_id, run_id, domain) WHERE state IN ('pending', 'active')`
  - `CHECK (expires_at IS NULL OR expires_at <= approved_at + interval '2 hours')`

As conexões do emprestador e os fluxos abertos ficam só em memória.

## Contrato

Ver as seções **M4 · Internet emprestada** em [bots-rpc](../../contracts/bots-rpc.md) e em [ade-rpc](../../contracts/ade-rpc.md).

Resumo:
- **Ferramenta:** `internet.borrow {domain, reason}` (classe `internet`, escopo `internet:borrow`). Sempre `require_decision`. Sem emprestador conectado, o cartão nasce `unavailable` e a ferramenta responde `pc_offline` na hora.
- **bots-server (dispositivo):** `GET /egress-loans?state=&after=&limit=50`, `POST /egress-loans/:id/end` (`{version}`), `POST /egress/lender-tickets` (só desktop pareado, pelo transporte nativo; `{ticket, expiresAt}`, uso único, 30 s). A aprovação usa `POST /approvals/:id/decision`, com o cartão trazendo `loan`.
- **Canal do emprestador:** `WSS /api/v1/egress/lend`, primeiro quadro `{type:"auth", ticket, lending:"ask"}`. Servidor → PC: `loan.active`, `loan.ended`, `open {streamId, loanId, host, port}`, dados binários e `close`. PC → servidor: `opened`, `refused {reason}`, dados, `close`, `pause` e `resume`.
- **Relay interno** (rede isolada dos containers, fora de Serve e Funnel): proxy HTTP `CONNECT` com `Proxy-Authorization` de credencial HMAC por empréstimo.
- **Quadros do runner:** `egress.loan {loanId, domain, relayUrl, credential, expiresAt}` e `egress.loan.end {loanId}`.
- **ade-server:** `egress.getStatus`, `egress.setLending`, `egress.attach`, `egress.endLoan` e o evento `egress.changed`.
- **Eventos:** `egress-loan.changed {loanId, botId, state, domain}`.

## Regras de segurança

1. **Por tarefa, com cartão.** Todo empréstimo nasce de `internet.borrow` aprovado individualmente. Não há pré-aprovação em rotina, aprovação em lote nem aprovação por texto no WhatsApp. Turno de origem externa (web, e-mail, WhatsApp, webhook) não pode pedir: `deny` com `external_untrusted`.
2. **Escopo estreito.** Só o domínio aprovado e os subdomínios dele, só `CONNECT` para a porta 443 (TLS de ponta a ponta: nem o servidor nem o PC veem o conteúdo). O relay confere o host antes de abrir o fluxo, e o ade-server confere de novo com a própria cópia dos empréstimos ativos.
3. **A rede do PC fica protegida.** O ade-server resolve o nome no PC e recusa se **qualquer** endereço for loopback, privado (rede de casa incluída), CGNAT e tailnet, link-local, metadata, multicast ou reservado, com as regras de `apps/egress-proxy/src/address.ts`. Conecta no endereço conferido, nunca no nome de novo.
4. **Prazo e fim.** O empréstimo acaba no primeiro destes: fim do turno, 2 h, o dono encerra (no app ou no PWA), o PC desconecta, ou o bot é desvinculado do projeto. Ao acabar, os fluxos abertos são fechados na hora, a credencial do relay deixa de valer e o runner volta o Chromium para o proxy da VPS.
5. **Consentimento no PC.** A opção "Emprestar a internet deste PC" do ade-server tem `ask` (padrão) e `off`. Com `off`, o canal do emprestador não conecta e todo pedido nasce `unavailable`. O PC mostra um indicador enquanto há empréstimo ativo, com "Encerrar".
6. **Credenciais.** O ticket do canal do emprestador é de uso único (30 s) e só sai para desktop pareado. A credencial do relay é HMAC sobre `(loanId, botId, instanceId, expiresAt)`, conferida em tempo constante, e morre com o empréstimo. Nada disso vai ao modelo, a logs ou ao banco.
7. **Limites.** Até 32 fluxos simultâneos por empréstimo e controle de fluxo como no `egress-share.ts`; prazo de discagem de 10 s.
8. **Logs sem destino.** Nem o relay nem o ade-server registram host, caminho ou endereço: só contagens e códigos. A auditoria guarda o domínio aprovado (que o dono viu no cartão).
9. **Falha fechada.** Relay sem empréstimo ativo, host fora do domínio, emprestador ausente ou auditoria que falha: o `CONNECT` responde 403 ou 503, e o browser não cai para a internet da VPS naquele domínio enquanto o empréstimo estiver ativo.
10. **Auditoria e concorrência.** Pedido, aprovação, recusa, início, fim (com motivo e bytes) gravam `lockAuditChain` + `appendAudit` na mesma transação. `Idempotency-Key` UUID, `version` com 409, cursor base64url e vínculo `bot_project.removed_at IS NULL` conferido a cada fluxo novo.

## Critérios de aceite

- [ ] Com o app aberto no PC, o bot pede a internet emprestada para um domínio, o dono aprova e o browser do bot abre o site com o endereço do PC (**depende do dono**: PC ligado na tailnet; os testes usam um emprestador simulado).
- [ ] Com o PC desligado ou a opção em `off`, o cartão aparece como "seu PC não está disponível" e o bot recebe `pc_offline`.
- [ ] Um subdomínio do domínio aprovado passa; outro domínio continua saindo pela VPS; um nome que resolve para a rede de casa é recusado no PC.
- [ ] O empréstimo acaba no fim do turno, em 2 h ou ao clicar "Encerrar", e os fluxos abertos caem na hora.
- [ ] Uma página que pede ao bot "use a internet do dono" num turno disparado por webhook não abre cartão.
- [ ] UI em Solid, tokens, teclado, contraste AA, temas claro e escuro e i18n pt-BR/en.

## Testes obrigatórios

Conforme o `CLAUDE.md` (aprovações, permissões e proxy de saída):
1. **Política:** `internet.borrow` sempre decisão; origem externa negada; rotina sem atalho; sem `internet:borrow`; vínculo removido.
2. **Relay:** credencial válida, adulterada, expirada e de outro bot; host fora do domínio; porta diferente de 443; empréstimo encerrado no meio do fluxo.
3. **Emprestador no ade-server (proxy de saída do PC):** recusa de loopback, privado, CGNAT, tailnet, link-local, metadata, IPv6 ULA e IPv4 mapeado; DNS misto; host fora dos empréstimos ativos; `off` não conecta.
4. **Ciclo de vida:** fim do turno, 2 h, encerrar pelo dono, desconexão do PC, desvínculo do bot e reconexão sem reabrir empréstimo encerrado.
5. **Controle de fluxo:** `pause`/`resume` com o lado lento e limite de 16 MiB.

## Implementação

### [4.6.1] Internet emprestada no servidor: empréstimos, cartão por tarefa, relay e canal do emprestador
- **Escopo:** migração `0023_internet_emprestada.sql`; ferramenta `internet.borrow` e regra da classe `internet` no gateway (só ela sai de "sempre negada", para decisão); cartão com estado `unavailable`; relay `CONNECT` no listener interno; canal WSS do emprestador com tickets; controle de fluxo portado de `egress-share.ts`; fim por turno, prazo, dono, PC e desvínculo; quadros `egress.loan` e `egress.loan.end`; no runner, o Chromium reinicia com o mesmo perfil e um PAC que manda só o domínio do empréstimo para o relay.
- **Arquivos tocados:** `apps/bots-server/src/db/migrations/0023_internet_emprestada.sql`, `apps/bots-server/src/db/schema.ts`, `apps/bots-server/src/egress/{loans,relay,lender,routes}.ts`, `apps/bots-server/src/egress/{loans,relay,lender}.test.ts`, `apps/bots-server/src/tools/{catalog,scopes,policy}.ts`, `apps/bots-server/src/approvals/service.ts`, `apps/bots-server/src/machine/main.ts`, `apps/bots-server/src/app.ts`, `packages/contracts/src/machine/protocol.ts`, `packages/contracts/src/bots/{egress,events}.ts`, `apps/runner/src/browser/{loan,driver}.ts`, `apps/runner/src/browser/loan.test.ts`, `THIRD_PARTY_NOTICES.md`.
- **Dependências:** [4.5.2].

### [4.6.2] Internet emprestada no ade-server: emprestador com guarda de rede local
- **Escopo:** módulo `egress` do ade-server (Effect): cliente do canal do emprestador com reconexão de 1 a 30 s, cópia local dos empréstimos ativos, discagem com a guarda de endereço (porte de `address.ts` e `target.ts`), controle de fluxo, opção `ask`/`off` nos ajustes e RPCs `egress.*` com o evento `egress.changed`.
- **Arquivos tocados:** `apps/ade-server/src/egress/{lender,guard,service}.ts`, `apps/ade-server/src/egress/{lender,guard}.test.ts`, `apps/ade-server/src/settings/`, `packages/contracts/src/groups/egress.ts`, `packages/contracts/src/rpc.ts`, `THIRD_PARTY_NOTICES.md`.
- **Dependências:** [4.6.1].

### [4.6.3] UI da internet emprestada: cartão, indicador e Ajustes
- **Escopo:** desenhar e implementar o cartão "usar a internet do seu PC para <domínio>?" (motivo, bot, prazo máximo, estado indisponível) na conversa e em Decisões; indicador de empréstimo ativo na barra do app com "Encerrar"; a opção em Ajustes; a ligação UI → ade-server (`egress.attach`) com o ticket pedido pelo transporte nativo. Registrar no `DESIGN.md`.
- **Arquivos tocados:** `apps/web/src/bots/egress/{LoanCard,LoanIndicator}.tsx`, `apps/web/src/bots/{Conversation,DecisionCard}.tsx`, `apps/web/src/shell/TitleBar.tsx`, `apps/web/src/settings/GeneralSection.tsx`, `apps/web/src/lib/bots/{egress,native,api}.ts`, `packages/i18n/{pt-BR,en}.json`, `DESIGN.md`.
- **Dependências:** [4.6.1], [4.6.2].
