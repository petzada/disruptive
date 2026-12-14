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
- Cérebros: os drivers das CLIs (Claude Code, ACP e API) chegam no M2-04. Até lá, todo `session.start` termina em `failed {code: "brain_unavailable"}` e nada roda no container a pedido do servidor.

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

- `bun test apps/runner` roda os testes de política, protocolo, conexão e reconexão com relógio e socket falsos.
- `bun run --filter @disruptive/runner build` gera `dist/main.js`.
