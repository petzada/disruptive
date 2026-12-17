# Launcher restrito e entrada de máquina

Spec [M2-03](../../docs/specs/m2/03-runner.md) (Gerenciar containers e credenciais por bot), issue #163, ADRs 0002, 0004 e 0006. Contrato do canal: [bots-rpc.md › Canal de máquina](../../docs/contracts/bots-rpc.md#canal-de-máquina--m2-03-e-m2-04). Contrato do launcher: `packages/contracts/src/machine/launcher.ts`.

## Peças

| Peça | Onde roda | Código |
|---|---|---|
| Launcher restrito | No host, como serviço systemd (`disruptive-launcher.service`). É o único processo com acesso ao Docker | `deploy/launcher/src` |
| Entrada de máquina do bots-server | Container `bots-machine` (`compose.launcher.yaml`), processo separado da API HTTP | `apps/bots-server/src/machine` |
| Proxy de saída | Container `egress-proxy` (`deploy/egress`) | `apps/egress-proxy` |
| Runner | Um container por bot, criado pelo launcher | `apps/runner` |

```
entrada de máquina ──socket Unix (4 operações)──▶ launcher (host) ──docker CLI──▶ container do bot
        ▲                                                                              │
        └──────────── WS /api/machines/connect, na rede interna do bot ────────────────┘
                                     (alias "machine"; saída só pelo alias "egress")
```

## O que o launcher aceita

Só `start {botId, instanceId, credential}`, `stop {botId}`, `list` e `health`, em `POST /v1/launcher` no socket `/run/disruptive-launcher/api/launcher.sock` (0660, grupo `disruptive-launcher`). Chave a mais, outra operação ou outra versão é recusada antes de qualquer efeito. Não existe comando arbitrário, escolha de imagem, volume, rede, limite, usuário ou comando: tudo isso é fixo na configuração do launcher e em `runArgs` (`src/docker.ts`).

Cada bot recebe:
- um container `dsr-bot-<botId>` da imagem `LAUNCHER_RUNNER_IMAGE` (versão fixa), usuário `10001:10001`, 2,5 GB de RAM sem swap, 2 vCPU, 1024 processos, raiz só leitura com `/tmp` em tmpfs, sem capacidades, `no-new-privileges`, sem reinício automático;
- o volume próprio `dsr-bot-<botId>-home` em `/home/bot`, que fica ao parar e é reaproveitado ao retomar;
- uma rede `--internal` própria, `dsr-bot-<botId>`, com endereçamento privado (IPv4 em 10/8, 172.16/12 ou 192.168/16; IPv6 só ULA, como no contrato de `deploy/egress/README.md`) e exatamente o proxy (alias `egress`), a entrada de máquina (alias `machine`) e o próprio bot;
- a credencial da instância num arquivo `<LAUNCHER_CREDENTIALS_DIR>/<botId>/<instanceId>`, montado só leitura em `/run/disruptive/credential`. Nunca em argumento, variável ou log;
- `HTTP_PROXY`/`HTTPS_PROXY` (e as minúsculas) apontando para `http://egress:3128`, e `NO_PROXY`/`no_proxy` com `machine,localhost,127.0.0.1,::1`: a entrada e o loopback do container, onde fica a ponte de ferramentas do runner (#347). Todo o resto sai pelo proxy.

Falha fechada: sem proxy saudável (`proxy_unavailable`) ou sem a entrada (`machine_unavailable`) nada sobe. Rede que não é interna, sem endereçamento privado, de outro escopo, sem um dos membros esperados ou com membro estranho, endereço do bot fora da faixa privada, volume de outro bot, ou container que não ficou exatamente como pedido (`isolation_failed`): o container é removido e a credencial apagada.

Concorrência: toda operação de um bot segura a trava daquele bot, e o nome único do container no Docker impede duplicata mesmo entre reinícios do launcher.

Reconciliação (na subida e a cada `LAUNCHER_RECONCILE_MS`), bot a bot e sob a trava de cada um, relendo o Docker já com a trava (nunca com uma foto anterior, para não apagar a credencial de um `start` concorrente): rede de bot sem bot é removida; bot sem rede isolada (interna, privada, do escopo), com container fora do contrato ou com endereço público é removido; proxy e entrada voltam a toda rede de bot (proxy recriado perde as ligações) e membro estranho é desligado, e se a rede não ficar exatamente com os membros esperados o bot é removido; credencial daquele bot sem container é apagada. Só recursos com o rótulo `disruptive.scope=<LAUNCHER_SCOPE>` são tocados.

## Credenciais e canal de máquina

A entrada de máquina gera uma credencial aleatória de 32 bytes por instância, guarda só o SHA-256 em memória e a entrega ao launcher no corpo do pedido. Ela vale 6 h e começa pendente: só fica ativa depois que o launcher confirma o isolamento ("só liberar o runner com isolamento ativo"). O `hello` precisa da credencial ativa, da mesma instância e vir do endereço daquele container na rede do bot. Revogar fecha o socket com 4401, e o runner sai com código 2. Se o bot deve rodar, a entrada sobe uma instância nova com credencial nova, no mesmo volume.

A entrada guarda o estado desejado de cada bot (rodar ou parado de propósito) em `MACHINE_STATE_FILE` (volume `machine-state`, 0600, gravado antes de agir). Depois de uma queda, as credenciais em memória se perdem: até a primeira reconciliação terminar, `hello` com credencial desconhecida é fechado com 1013 (o runner tenta de novo, não sai), e não com 4401. A reconciliação então sobe com credenciais novas todo bot autorizado, esteja o container rodando ou já parado (por exemplo, um runner que saiu antes da correção), e não ressuscita um bot parado de propósito. Um bot só fica autorizado (registrado para rodar) depois que o primeiro `start` deu certo: um `start` recusado (sem proxy, sem a entrada, runner que sai na hora ou registro que não grava) não deixa nada, não fica enfileirado e não sobe depois sozinho; repetido, é avaliado de novo. Um bot já autorizado que cai continua autorizado e volta quando o proxy volta. Container de bot sem registro (por exemplo, queda entre o container subir e o registro ser gravado) é removido, nunca adotado; o volume fica. Se o arquivo de estado existe mas está corrompido ou ilegível, a entrada não adivinha nem o sobrescreve: registra o diagnóstico (sem o conteúdo) e sai com 78; o dono corrige ou remove o arquivo e reinicia. Credencial antiga nunca volta a valer: depois da reconciliação ela é recusada com 4401. O WS só escuta nas redes internas dos bots e na rede `machine-home` (interna, sem mais ninguém). Não há porta publicada, Serve nem Funnel.

Use o mesmo `DISRUPTIVE_SCOPE` (padrão `disruptive`) nos dois projetos Compose da instalação. Só a API e a entrada de máquina montam o volume temporário `<escopo>-machine-control` em `/run/machine` (0700, UID/GID 1000). A entrada atende em `control.sock` e a API atende o transporte interno do Git em `control.sock.git`. Os sockets desaparecem quando os dois serviços param.

Para usar o controle local da entrada (`start`, `stop`, `revoke`, `status`), execute o cliente no container da máquina.

```sh
docker exec <bots-machine> bun /app/ctl.js start <botId>
```

## Instalação na VPS

O `install.sh` instala e atualiza tudo (issue #344), de forma idempotente. Não há passo manual:

1. constrói `disruptive-bots-machine:<versão>` a partir de `deploy/launcher/Dockerfile` (ou usa `BOTS_MACHINE_IMAGE`). A imagem leva o binário do launcher em `/opt/disruptive-launcher/disruptive-launcher`;
2. cria o grupo de sistema `disruptive-launcher` e grava o gid em `LAUNCHER_SOCKET_GID`, no `compose.env`;
3. ativa o Vault (`disruptive-vault.socket`) e sobe o proxy de saída saudável no projeto `disruptive-egress`;
4. extrai o binário da imagem (`docker run --pull=never --network none --entrypoint /bin/cat`) para `/usr/local/lib/disruptive/disruptive-launcher` (0755). Também grava `/etc/disruptive/launcher.env` (0600, sem segredos: `LAUNCHER_RUNNER_IMAGE` e `LAUNCHER_SOCKET_GID`) e instala a unidade `disruptive-launcher.service`. Depois habilita o launcher e espera ele ficar ativo, com o socket criado. O launcher só é reiniciado quando o binário, o `launcher.env` ou a unidade mudam;
5. sobe o compose principal (o `bots-server` monta o volume `<escopo>-machine-control`);
6. sobe o `bots-machine` no mesmo projeto do proxy (`disruptive-egress`, com `compose.egress.yaml` e `compose.launcher.yaml`), com o mesmo volume `machine-control` e a rede `machine-home`.

Assim o binário do launcher e a entrada de máquina são sempre da mesma versão. O [atualizador](../update/README.md) troca os dois juntos, a partir da imagem aprovada por digest, com reversão.

Um `egress-proxy` em outro projeto do Compose deixa o launcher com dois proxies no escopo. Por isso o instalador recusa seguir até ele ser removido.

Para construir à mão, fora da VPS:

```sh
docker build -f deploy/launcher/Dockerfile -t disruptive-bots-machine:dev .
docker build -f deploy/launcher/Dockerfile --target launcher-bin --output type=local,dest=./out .
```

## Configuração

| Variável (launcher) | Padrão | O que é |
|---|---|---|
| `LAUNCHER_RUNNER_IMAGE` | obrigatória | Imagem do runner com tag ou digest (nunca `latest`) |
| `LAUNCHER_SOCKET_GID` | sem | Grupo dono do socket |
| `LAUNCHER_SOCKET` | `/run/disruptive-launcher/api/launcher.sock` | Socket da API |
| `LAUNCHER_CREDENTIALS_DIR` | `/run/disruptive-launcher/credentials` | Arquivos de credencial (0700). Nunca dentro da pasta do socket |
| `LAUNCHER_SCOPE` | `disruptive` | Rótulo `disruptive.scope` dos recursos tocados |
| `LAUNCHER_MACHINE_PORT` | `3100` | Porta da entrada nas redes dos bots |
| `LAUNCHER_RECONCILE_MS` | `10000` | Intervalo da reconciliação |
| `LAUNCHER_DOCKER` | `/usr/bin/docker` | CLI do Docker |

| Variável (entrada de máquina) | Padrão | O que é |
|---|---|---|
| `MACHINE_PORT` | `3100` | Porta do WS nas redes dos bots |
| `LAUNCHER_SOCKET` | `/run/disruptive-launcher/api/launcher.sock` | Socket do launcher |
| `MACHINE_CONTROL_SOCKET` | `/run/machine/control.sock` | Controle local |
| `MACHINE_HEARTBEAT_MS` | `25000` | Intervalo do ping |
| `MACHINE_RECONCILE_MS` | `15000` | Intervalo da reconciliação |
| `MACHINE_CREDENTIAL_TTL_MS` | 6 h | Validade da credencial (no máximo 6 h) |
| `MACHINE_STATE_FILE` | `/var/lib/disruptive-machine/desired.json` | Estado desejado dos bots, sobrevive à queda da entrada |

## Testes

- `bun test deploy/launcher apps/bots-server/src/machine`: concorrência, volume, isolamento entre bots, falha fechada sem proxy, revogação, reconciliação após queda (entrada, launcher, proxy recriado), API e argumentos do Docker, com um Docker em memória; handshake real do WS (credencial, identidade, endereço, versão, substituição, ack e heartbeat); regras do compose, da imagem e da unidade; e o typecheck de `deploy/launcher`.
- Integração com Docker de verdade (Linux com Docker Engine 26+, Compose 2.24+ e curl):

  ```sh
  bash deploy/launcher/test/integration.sh
  # ou: DISRUPTIVE_LAUNCHER_IT=1 bun test deploy/launcher
  # RUNNER_IMAGE=disruptive-runner:dev reaproveita uma imagem do runner já construída
  ```

  Constrói proxy, entrada, binário do launcher e runner, sobe tudo num escopo descartável e confere falha fechada sem proxy, concorrência pela entrada e direto no launcher, runner real conectado, limites reais do cgroup (2,5 GB e 2 vCPU), uid 10001 sem capacidades, volume preservado, isolamento de volume e rede entre bots, revogação com 4401, reconciliação após queda da entrada e do launcher, religação do proxy recriado, saída fechada com o proxy parado e logs sem credencial. Nada de terceiros é contatado, sem login nem navegador. Tudo é apagado no fim (`KEEP=1` mantém).
