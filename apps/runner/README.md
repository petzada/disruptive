# runner

Processo dentro do container de cada bot (ADR 0004). Spec: [M2-03](../../docs/specs/m2/03-runner.md), seção "Criar a imagem e o protocolo reduzido". Contrato: [canal de máquina](../../docs/contracts/bots-rpc.md#canal-de-máquina--m2-03-e-m2-04), com os schemas em `packages/contracts/src/machine`.

## O que faz nesta versão

- Conecta ao bots-server pelo WebSocket interno `/api/machines/connect`. O primeiro quadro é `hello {v, instanceId, credential, lastAck}`, e nada mais sai ou entra antes de `ready`.
- Confere a identidade em toda conexão: se `ready.botId` não for o bot para o qual o container foi criado, fecha com 4403 e encerra.
- Recebe só os comandos tipados de sessão: `session.start`, `message`, `interrupt` e `tool.result`. Qualquer outro tipo, chave a mais ou versão diferente de 1 é recusado antes de qualquer efeito. Não há comando genérico de host, instalação remota, desktop nem VNC.
- Ack cumulativo nos dois sentidos.
  - Saída: cada quadro é validado contra o contrato antes de entrar na outbox (um quadro inválido nunca é reenviado), fica guardado até o ack do servidor e é reenviado após reconectar. `done` e `failed` sempre cabem, então o resultado de uma run não se perde por fila cheia: a run termina em `failed {code: "backlog_full"}`. Texto longo é dividido pelo tamanho já escapado em JSON, sem cortar pares substitutos, com `offset` em bytes UTF-8.
  - Entrada: o ack só sai depois de o quadro ser aceito. Se o tratamento falhar, o socket cai sem ack e o servidor reenvia a partir do `lastAck`. Depois de 3 falhas do mesmo quadro, a run dele termina em `failed {code: "runner_error"}`. Com a outbox cheia, os quadros recebidos esperam sem ack. Repetido é descartado e lacuna derruba o socket. Efeitos são deduplicados por `runId`, `messageId` e `callId`.
- Heartbeat: dois intervalos sem nenhum quadro derrubam o socket. Reconexão de 1 a 30 s com variação.
- Ferramentas: bloqueadas por padrão. Uma ferramenta só chega ao servidor como `tool.request` se a política do runner tiver uma regra para ela. Comandos de host (shell, exec, instaladores, docker, ssh, desktop, VNC) são recusados mesmo se alguém tentar colocá-los na política. O servidor valida bot, projeto, turno e autorização de novo a cada chamada.
- Cérebros: Claude Code (M2-04, abaixo). ACP e API chegam na #165; até lá um `session.start` desses tipos termina em `failed {code: "brain_unavailable"}`.

## Sessões Claude Code (M2-04)

Spec [M2-04](../../docs/specs/m2/04-sessoes.md), issue #164. Código em `src/claude`.

- **Conta:** só a assinatura em que o bot entrou dentro do próprio container, por código de dispositivo. O login fica em `/home/bot/.claude/.credentials.json`, no volume do bot; o runner só confere se o arquivo existe, nunca lê o conteúdo. Sem ele, o run termina em `login_required` e nenhuma CLI sobe. A CLI recebe um ambiente montado do zero por lista permitida: `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, Bedrock, Vertex e a credencial da máquina nunca chegam a ela. Não há reserva paga, implícita ou não.
- **Login:** enquanto a rota `POST /bots/:id/login` não existe, o dono entra uma vez pelo terminal da VPS: `docker exec -it -u bot dsr-bot-<botId> claude` e `/login`, seguindo o código de dispositivo. Nenhum teste faz login.
- **Ferramentas:** nenhuma até a política do M2-07. A CLI sobe com `--tools ""`, cada ferramenta própria negada pelo nome, `--strict-mcp-config` sem servidor, `--setting-sources ""`, `--disable-slash-commands` e `--permission-mode dontAsk`. Se o modelo ainda assim pedir uma ferramenta, a CLI é parada e o run termina em `tool_blocked`.
- **A CLI conduz o loop:** um processo `claude -p` com stream-json na entrada e na saída por sessão, mantido entre turnos (no máximo 4, parado após 10 min ocioso). Cada `message` vira uma linha de usuário; o texto sai como `delta`, o uso como `usage` e o fim como `done {resumeId}` com o id de sessão da CLI.
- **Prefixo estável e histórico incremental:** as instruções vão para `--append-system-prompt-file`, num arquivo reescrito só quando o texto muda. Processo com outro prefixo, modelo ou projeto é trocado, nunca reaproveitado. Só a mensagem nova é escrita: o histórico é o da sessão da CLI, retomada com `--resume` quando o processo não está mais vivo.
- **Projetos:** cada projeto tem a pasta `/home/bot/projects/<projectId>`, e o Claude Code guarda o histórico por pasta. O diário `/home/bot/.disruptive/sessions.json` (0600) liga cada sessão do servidor a um projeto e a uma sessão da CLI, com todos os UUIDs em minúsculas (outra grafia é o mesmo id). Sessão pedida em outro projeto, ou `resumeId` de outro projeto, termina em `project_mismatch`; `resumeId` de outra sessão ou conversa do mesmo projeto termina em `session_mismatch`. O vínculo só é gravado quando o run começa de fato: `session_busy`, `capacity` ou falha ao subir a CLI não mudam nada. Se a CLI disser, no `init` ou no `result`, outro `session_id` que não o vinculado, ela é parada com `session_mismatch` e nada é gravado. Um diário que existe mas não abre ou não faz sentido falha fechado: os runs terminam em `journal_unavailable` e o arquivo nunca é sobrescrito, para o dono conferir.
- **Interrupção, queda e retomada:** `interrupt` para a CLI; o próximo turno retoma a sessão. CLI que morre no meio do turno dá `brain_exited`, CLI calada por 15 min dá `brain_stalled`, e nada é repetido sozinho. O diário guarda o destino de cada `messageId`: **aceita** só com prova de que o modelo está trabalhando nela (um delta, a resposta ou um pedido de ferramenta), nunca no `init` nem quando a CLI recusa o turno antes do modelo (login, limite do plano, modelo inexistente: a repetição escreve o pedido inteiro de novo); **concluída** quando o turno dela termina bem. Repetida depois de uma queda, a mensagem aceita não é escrita de novo (a CLI recebe só um aviso para continuar de onde parou), e a concluída não pede outro turno: o run termina em `done` na hora. O runner lê todo o stdout da CLI antes de tratar a saída do processo, para não perder o `result` de um processo curto. `No conversation found` dá `resume_unavailable` e a próxima vez começa uma sessão nova no mesmo projeto.
- **Códigos de falha:** `login_required`, `plan_limit`, `model_unavailable`, `resume_unavailable`, `provider_unavailable`, `brain_failed`, `brain_exited`, `brain_stalled`, `tool_blocked`, `project_mismatch`, `session_mismatch`, `journal_unavailable`, `session_busy`, `capacity`, `invalid_brain`, `brain_unavailable`. Nunca o texto do provedor; o stderr da CLI é descartado.

## Configuração

Só por ambiente, definido pelo launcher (M2-03, "Gerenciar containers e credenciais por bot"):

| Variável | Uso |
|---|---|
| `DISRUPTIVE_MACHINE_URL` | `wss://…/api/machines/connect`. `ws://` só para um host de um rótulo (nome de serviço na rede interna isolada). Sem usuário, senha, query ou outro caminho. |
| `DISRUPTIVE_INSTANCE_ID` | UUID desta instância do container. |
| `DISRUPTIVE_BOT_ID` | UUID do bot deste container. |
| `DISRUPTIVE_MACHINE_CREDENTIAL_FILE` | Arquivo com a credencial efêmera da instância (preferido). |
| `DISRUPTIVE_MACHINE_CREDENTIAL` | A credencial em si. Não use as duas. |

O launcher (`deploy/launcher`) monta a credencial da instância só leitura em `/run/disruptive/credential` e passa `DISRUPTIVE_MACHINE_CREDENTIAL_FILE` apontando para ela; a variável com o valor nunca é usada em produção. As variáveis da credencial saem do ambiente do processo logo depois da leitura, para que as CLIs não as herdem. Os logs (JSON no stderr) levam só códigos, contagens e ids: nunca a credencial, texto de mensagem ou argumentos de ferramenta.

Códigos de saída: 0 parado ou substituído, 2 credencial recusada (expirada ou revogada), 3 outra versão do protocolo, 4 bot errado, 78 configuração inválida.

## Imagem

`Dockerfile` (contexto na raiz do repositório): Node 24 slim como base, Bun 1.4.5, git, Claude Code CLI, Gemini CLI, agent-browser e Chromium, todos em versões fixas por `ARG`. O Chromium vem na revisão fixada pelo `playwright-core`, com as bibliotecas do sistema. Telemetria e atualização automática das CLIs ficam desligadas. O usuário final é `bot` (uid 10001), com `HOME=/home/bot`, que é o volume próprio de cada bot. O runner empacotado fica em `/opt/disruptive-runner`, só leitura para o bot.

```sh
docker build -f apps/runner/Dockerfile -t disruptive-runner:dev .
docker run --rm --network none disruptive-runner:dev /opt/disruptive-runner/smoke.sh
```

O smoke confere:
- o usuário: não root, `bot`, `/home/bot` gravável, sem `sudo`;
- o arquivo de sistema do Gemini CLI: `0644 root:root`, senão a CLI o ignora e a telemetria desligada junto;
- `bun`, `git`, `claude`, `gemini` e `agent-browser`: cada um precisa sair com status 0 e responder uma linha só, com a versão fixada no Dockerfile, sem aviso;
- o Chromium só com `ldd`, também pelo status, sem iniciar o navegador.

Em erro, a saída da CLI não é impressa. Não faz login nem chamada paga, e roda sem rede. `image/smoke.test.ts` roda as funções do smoke num `sh` real com CLIs falsas.

## Desenvolvimento

- `bun test apps/runner` roda os testes de política, protocolo, conexão e reconexão com relógio e socket falsos, e os do driver do Claude Code com uma CLI simulada (`src/testing/claude.ts`): login ausente, streaming, interrupção, queda, retomada sem duplicar e troca de projeto. Nenhum teste chama o `claude` de verdade.
- `bun test apps/bots-server/src/sessions` inclui o ponta a ponta: coordenador com PGlite, socket real de `/api/machines/connect`, runner real e CLI simulada.
- `bun run --filter @disruptive/runner build` gera `dist/main.js`.
