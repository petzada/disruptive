# Proxy de saída dos bots

Spec [M2-03](../../docs/specs/m2/03-runner.md) (Aplicar o proxy de saída), issue #162, ADRs 0002, 0004 e 0006. Código em `apps/egress-proxy`, imagem em `apps/egress-proxy/Dockerfile`, serviço em `compose.egress.yaml`.

## O que faz

- É a **única saída** de rede dos containers dos bots. Fala HTTP com URL absoluta (`GET http://…`) e `CONNECT host:porta` (HTTPS e qualquer TLS). Não segue redirecionamentos: o 3xx volta ao bot, e o próximo pedido passa pela mesma conferência.
- Por pedido: confere a porta (padrão 80 e 443), recusa nomes internos sem resolver (`localhost`, `*.local`, `*.internal`, `*.lan`, `*.home.arpa`, `*.test`, `*.example`, `*.invalid` e nomes de um rótulo só, como `postgres` ou `bots-server`), resolve **todos** os endereços do nome, recusa se **qualquer um** for interno, e conecta no endereço conferido (IPv4 primeiro), nunca no nome de novo.
- Interno: loopback, `0.0.0.0/8`, privados (`10/8`, `172.16/12`, `192.168/16`), CGNAT e tailnet (`100.64/10`), link-local e metadata (`169.254/16`), faixas de documentação, benchmark e reservadas, multicast e broadcast. Em IPv6, só passa unicast global (`2000::/3`) fora de `2001::/23`, `2001:db8::/32`, `2002::/16` e `3fff::/20`; assim ULA (inclusive a tailnet `fd7a:115c:a1e0::/48` e o metadata `fd00:ec2::254`), link-local, NAT64 e IPv4 compatível ficam fora. IPv4 mapeado (`::ffff:a.b.c.d`, em qualquer grafia) segue as regras do IPv4.
- Respostas: `403` destino ou porta recusados, `502` nome que não resolve ou destino que recusa, `504` prazo de conexão, `400` pedido fora do formato, `431` cabeçalho acima de 64 KiB, `503` acima do limite de conexões.
- Logs em JSON por linha, só com o motivo (`blocked`, `port`, `unreachable`…). Nunca com host, caminho ou endereço.

## Contrato com o launcher (#163)

O isolamento vem de duas camadas: a rede de cada bot não tem rota para fora, e o proxy só repassa o que conferiu. O launcher precisa manter as duas.

1. **Proxy antes de tudo.** Só criar ou retomar um bot com o container do proxy saudável (`docker inspect -f '{{.State.Health.Status}}'` igual a `healthy`). Ache o container pelo rótulo `disruptive.role=egress-proxy`. Sem proxy saudável, o bot não sobe (falha fechada).
2. **Uma rede interna por bot**, nunca compartilhada entre bots:
   `docker network create --internal --label disruptive.bot=<botId> dsr-bot-<botId>`.
   Bots em redes diferentes não têm rota entre si, e o proxy recusa os endereços privados das redes do Docker.
3. **Ligar o proxy à rede do bot com o alias `egress`:**
   `docker network connect --alias egress dsr-bot-<botId> <container do proxy>`.
4. **Container do bot só nessa rede** (`--network dsr-bot-<botId>`). Nunca em `egress-out`, na rede `bridge` padrão nem em qualquer rede sem `--internal`. Variáveis:
   `HTTP_PROXY=http://egress:3128`, `HTTPS_PROXY=http://egress:3128` e as mesmas em minúsculas (`http_proxy`, `https_proxy`). Sem `ALL_PROXY`: o proxy não fala SOCKS. `NO_PROXY` só para nomes internos que o launcher também ligar a essa rede (por exemplo, o canal de máquina, decisão do #163).
5. **DNS:** o bot não precisa de DNS externo (quem resolve é o proxy). Exige Docker Engine 26 ou mais novo, cujo DNS embutido não repassa consultas de containers só em redes internas. O teste de integração confere isso com uma fixture.
6. **Faixas do Docker privadas.** Os `default-address-pools` do daemon têm de ficar em faixas privadas (o padrão). Uma rede de bot numa faixa pública seria alcançável pelo proxy.
7. **Remoção:** `docker network disconnect dsr-bot-<botId> <container do proxy>` e depois `docker network rm dsr-bot-<botId>`, junto com o container do bot. Reconciliar na subida: rede de bot sem bot é removida, bot sem a rede ou sem o proxy ligado não sobe.
8. **Recriação do proxy** (atualização da imagem): as ligações às redes dos bots se perdem. O launcher religa o proxy a toda rede `disruptive.bot=*` antes de liberar os bots de novo.

O proxy não autentica clientes: quem chega nele já é um bot na sua própria rede. Ele também não registra para onde cada bot foi.

## Saída do Firecrawl

[Spec M4-04](../../docs/specs/m4/04-firecrawl.md), issue #293. O Firecrawl e o Playwright do `deploy/compose.yaml` saem pelo mesmo proxy, na rede interna `crawl-proxy` (alias `egress`), declarada nos dois arquivos com o nome fixo `${DISRUPTIVE_SCOPE:-disruptive}-crawl-proxy` para os dois projetos acharem a mesma rede. Eles não têm outra rede com saída: sem o proxy, ficam sem internet. As mesmas regras valem para eles: portas 80 e 443, nada de privado, tailnet, link-local ou metadata, e cada redirecionamento volta ao Firecrawl e passa de novo pela checagem. O proxy não roteia pacotes entre `crawl-proxy` e as redes dos bots (`ip_forward` desligado) e recusa os endereços privados de ambas.

## Na VPS (install.sh e deploy por tag)

Issue #325. O `install.sh` (etapa de [bootstrap](../bootstrap/README.md)) copia este arquivo para `/opt/disruptive/egress/compose.egress.yaml`, constrói a imagem `disruptive-egress-proxy:<versão>` (fixada em `EGRESS_PROXY_IMAGE` no `compose.env`) e sobe o proxy **antes** do compose principal, no projeto próprio `disruptive-egress`, só com o `compose.env`:

```sh
docker compose -p disruptive-egress --project-directory /opt/disruptive --env-file /etc/disruptive/compose.env \
  -f /opt/disruptive/egress/compose.egress.yaml up -d --wait egress-proxy
```

A rede `crawl-proxy` tem o mesmo nome fixo nos dois projetos, e o proxy já leva os rótulos `disruptive.role` e `disruptive.scope` que o launcher procura. A [atualização por tag](../update/README.md) repete o mesmo `up` antes de pausar a fila: sem o arquivo, sem `EGRESS_PROXY_IMAGE` ou sem proxy saudável, ela para sem trocar nada. Rodar de novo é seguro: sem mudança, o container fica como está.

Os testes estáticos dos dois fluxos ficam em `deploy.test.ts`; a ordem real das chamadas, em `deploy/bootstrap/bootstrap.test.ts` e `deploy/update/test.sh`.

## Configuração

| Variável | Padrão | O que é |
|---|---|---|
| `EGRESS_PORT` | `3128` | Porta de escuta (em todas as redes do proxy) |
| `EGRESS_ALLOWED_PORTS` | `80,443` | Portas de destino aceitas |
| `EGRESS_MAX_CONNECTIONS` | `512` | Conexões simultâneas de clientes |
| `EGRESS_LISTEN_HOST` | `0.0.0.0` | Interface de escuta |

Valor inválido derruba a subida.

## Testes

- `bun test apps/egress-proxy`: endereços (IPv4, IPv6, mapeado), DNS misto, troca de endereço, redirecionamento, CONNECT, destino público permitido e recusas, com resolvedor falso e fixtures no loopback.
- `bun test deploy/egress`: regras do `compose.egress.yaml` e da imagem, e a presença do proxy no `install.sh` e no atualizador (`deploy.test.ts`), sem Docker.
- Integração em container (Linux com Docker Engine 26+ e Compose 2.24+):

  ```sh
  bash deploy/egress/test/integration.sh
  # ou: DISRUPTIVE_EGRESS_IT=1 bun test deploy/egress
  ```

  Sobe o proxy pelo `compose.egress.yaml`, duas redes de bots, uma fixture "pública" e uma privada. Confere HTTP e CONNECT pelo proxy, recusa de privado, outro bot, o próprio proxy, metadata, tailnet e loopback, recusa depois de redirecionamento, ausência de TCP, UDP e DNS direto (com controles positivos: o mesmo cliente, num container com rota, faz UDP 5353, UDP 53 e a consulta DNS chegarem às fixtures, e os contadores por porta são comparados antes e depois dos probes negativos; erro inesperado do cliente, do `docker exec` ou da leitura de log reprova), logs sem endereços e falha fechada com o proxy parado e morto. A fixture "pública" fica numa ponte local do Docker na faixa `EGRESS_IT_PUBLIC_SUBNET` (padrão `11.250.0.0/24`): o proxy só aceita endereços públicos, então a faixa não pode ser privada, mas os pacotes não saem da máquina. Nada de terceiros é contatado, e tudo é apagado no fim (`KEEP=1` mantém).
