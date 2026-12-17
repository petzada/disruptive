# Compose da VPS

[Spec M2-01](../../docs/specs/m2/01-instalador.md), seção "Definir o compose e os volumes da VPS". Issue #154. O arquivo é [`deploy/compose.yaml`](../compose.yaml).

## Serviços e redes

| Serviço | Imagem padrão (trocável por variável) | Redes | Porta no host |
|---|---|---|---|
| `bots-server` | `ghcr.io/petzada/disruptive-bots-server:${DISRUPTIVE_VERSION}` (`BOTS_SERVER_IMAGE`) | edge, data, crawl, machines, server-egress | `127.0.0.1:3000` → 3000 |
| `egress-server` | `ghcr.io/petzada/disruptive-egress-proxy:${DISRUPTIVE_VERSION}` (`EGRESS_PROXY_IMAGE`) | server-egress, server-egress-out | nenhuma |
| `postgres` | `pgvector/pgvector:0.8.1-pg17` (`POSTGRES_IMAGE`) | data | nenhuma |
| `firecrawl-api` | `ghcr.io/firecrawl/firecrawl:2.11.504` (`FIRECRAWL_IMAGE`) | crawl, crawl-deps, crawl-proxy | nenhuma |
| `firecrawl-playwright` | `ghcr.io/firecrawl/playwright-service` fixada por digest (`FIRECRAWL_PLAYWRIGHT_IMAGE`) | crawl-deps, crawl-proxy | nenhuma |
| `firecrawl-redis` | `redis:7.4-alpine` (`FIRECRAWL_REDIS_IMAGE`) | crawl-deps | nenhuma |
| `firecrawl-rabbitmq` | `rabbitmq:3.13-alpine` (`FIRECRAWL_RABBITMQ_IMAGE`) | crawl-deps | nenhuma |
| `firecrawl-nuq` | `ghcr.io/firecrawl/nuq-postgres` fixada por digest (`FIRECRAWL_NUQ_IMAGE`) | crawl-deps | nenhuma |
| `runner` | `ghcr.io/petzada/disruptive-runner:${DISRUPTIVE_VERSION}` (`RUNNER_IMAGE`) | nenhuma | nenhuma |

- `data`, `crawl`, `crawl-deps`, `crawl-proxy`, `machines` e `server-egress` são internas: sem saída e sem porta. Só `edge` e `server-egress-out` saem para a internet.
- O `egress-server` (spec M4-01, #282) é o proxy de saída do próprio `bots-server`: mesma imagem do proxy dos bots, portas de destino 443, 993, 465 e 587. O `bots-server` o usa por `EGRESS_SERVER_PROXY` (padrão `http://egress-server:3128`; vazia, a saída é direta, ainda checada por `net/guarded-fetch.ts`).
- O Firecrawl só publica `playwright-service` e `nuq-postgres` como `latest`. Por isso o compose fixa as duas por digest, com o valor completo no `compose.yaml`.
- O `firecrawl-nuq` usa usuário e banco `postgres`, porque o init da imagem cria a extensão `pg_cron`, que só existe nesse banco. Ele continua separado do banco da aplicação: outro container, outro volume e outra rede.
- Todos os serviços de pé têm healthcheck. O do Playwright usa o `node` da própria imagem em `GET /health`.
- O Firecrawl e o Playwright saem para a internet só pelo proxy de saída dos bots ([spec M4-04](../../docs/specs/m4/04-firecrawl.md), #293). Eles ficam na rede interna `crawl-proxy`, onde o `egress-proxy` de [`deploy/egress`](../egress/README.md) entra com o alias `egress`, e recebem `HTTP_PROXY`, `HTTPS_PROXY` (e as minúsculas) e `PROXY_SERVER` apontando para `http://egress:3128`. `NO_PROXY` só lista os serviços do próprio Firecrawl e o loopback do container. O proxy recusa privado, tailnet, link-local e metadata depois de resolver, e não segue redirecionamentos: cada salto passa pela mesma checagem.
- A rede `crawl-proxy` tem nome fixo (`${DISRUPTIVE_SCOPE:-disruptive}-crawl-proxy`), o mesmo nos dois arquivos de compose, porque o proxy sobe em outro projeto. Sem o proxy de pé, o Firecrawl fica sem saída nenhuma (falha fechada): o servidor continua de pé e as leituras falham com `firecrawl_unavailable`. Para derrubar a rede, desça os dois projetos.
- O `runner` fica no perfil `runner`: `docker compose --profile runner pull runner` baixa a imagem, e `up` não cria container dele. Os containers dos bots são do bots-server (M2-03).
- Nenhum serviço monta o socket do Docker, a chave mestra ou pastas do host. Banco em `pgdata`, logs da aplicação em `logs` (`/var/log/disruptive`), fila do Firecrawl em `firecrawl-nuq`.

## Destino do Funnel (`gate.yaml`)

`compose/gate.yaml` sobe o `deploy/ingress/gate.ts` no mesmo projeto, como o serviço `ingress-gate`:

- usa o Bun da imagem do bots-server, na mesma versão, e monta só o `gate.ts`, somente leitura;
- fica na rede do host para escutar em `127.0.0.1:3100`, onde o Funnel chega. O `gate.ts` recusa qualquer endereço fora do loopback. O serviço não publica porta e não entra em nenhuma rede do compose;
- roda como `bun`, com raiz somente leitura, sem capacidades e com `no-new-privileges`;
- fica saudável só se responder 404 com `x-disruptive-ingress: gate`, a mesma sonda do `ingress.sh`.

Regras em `gate.test.ts`.

## O que o install.sh (#156) entrega

Detalhes no [README do bootstrap](../bootstrap/README.md).

- O compose roda de uma cópia em `/opt/disruptive` (`compose.yaml`, `compose/gate.yaml` e `ingress/gate.ts`), no projeto `disruptive`.
- Antes dele, o proxy de saída (`egress/compose.egress.yaml`) sobe saudável no projeto `disruptive-egress` (issue #325). Sem ele, o Firecrawl fica sem internet. Detalhes no [README do proxy](../egress/README.md#na-vps-installsh-e-deploy-por-tag).
- Variáveis em dois arquivos fora do repositório, passados com `--env-file`:
  - `/etc/disruptive/compose.env` (0600): `DISRUPTIVE_VERSION`, `BOTS_SERVER_IMAGE`, `RUNNER_IMAGE`, `EGRESS_PROXY_IMAGE`, `DISRUPTIVE_SECRETS_DIR`, `DISRUPTIVE_HTTP_PORT`, `DISRUPTIVE_GATE_PORT`, `DISRUPTIVE_GATE_FILE` e `BOTS_WEB_ORIGIN`;
  - `/etc/disruptive/secrets/firecrawl.env` (0600): `FIRECRAWL_INTERNAL_PASSWORD`, aleatória.
- `BOTS_WEB_ORIGIN` é a origem HTTPS do Serve (`https://<nó>.<tailnet>.ts.net`). Vazia, o login web responde 403.
- Em `DISRUPTIVE_SECRETS_DIR` (pasta 0700 de root), dois arquivos legíveis pelo usuário do container, pois o compose monta o arquivo e não a pasta:
  - `postgres-password`: a senha do Postgres;
  - `database-url`: `postgres://<usuário>:<senha>@postgres:5432/<banco>`.

## O que o bots-server (#157) precisa cumprir

- Ler a URL do banco do arquivo em `DATABASE_URL_FILE`. Ela nunca vem do ambiente em claro.
- Escutar em `0.0.0.0:3000` e responder `GET /healthz` com 200 ou 503 e `{ready}`. O healthcheck usa `bun -e fetch(...)`.
- Rodar com a raiz somente leitura (`/tmp` em tmpfs), sem capacidades, e gravar os logs em `LOG_DIR`. A imagem cria `/var/log/disruptive` com o dono do usuário do processo.
- Falar com o Firecrawl em `FIRECRAWL_URL` (`http://firecrawl-api:3002`), pela rede `crawl`. O cliente (`apps/bots-server/src/firecrawl/client.ts`) confere a URL alvo com as regras da `net/guarded-fetch.ts` antes de cada pedido, e a saúde aparece em `GET /api/v1/integrations/firecrawl`.

## Testes

- `bun test deploy/compose` (entra no `bun run check`): confere as regras do arquivo sem Docker. Com Docker na máquina, também roda `docker compose config`.
- `bash deploy/compose/test/integration.sh` (Linux com Docker e Compose 2.24 ou mais novo): constrói as imagens de teste de `test/images`, sobe tudo num projeto próprio e confere:
  - saúde de todos os serviços e `GET /healthz` pelo loopback;
  - runner preparado sem container;
  - só o bots-server publica porta, em `127.0.0.1`, sem socket do Docker, chave mestra ou modo privilegiado;
  - Postgres 17 com `vector` funcionando, e uma linha e o log sobrevivendo a `down` e `up`;
  - o proxy de saída (`deploy/egress/compose.egress.yaml`, imagem construída de `apps/egress-proxy`) sobe no mesmo projeto;
  - isolamento de cada rede (fora do projeto, `data`, `crawl`, `crawl-deps`, `crawl-proxy` e `machines`):
    - sempre com o mesmo cliente TCP (`test/images/stub/probe.ts`) e o mesmo comando;
    - um controle positivo e um negativo por rede;
    - os alvos são só containers criados pelo teste, sem endereço de terceiros;
    - o cliente sai com 0 quando conecta e 10 quando não conecta, e qualquer outro código é erro do teste, não isolamento;
  - Firecrawl e Playwright só em redes internas, com `HTTPS_PROXY` apontando para o proxy;
  - pelo proxy, a partir da rede do Firecrawl, rede do Docker, Postgres, nome de serviço e loopback são recusados com 403 (`test/images/stub/proxyget.ts`). Metadata, tailnet e redirecionamento para privado ficam nos testes do proxy (`bun test apps/egress-proxy` e `deploy/egress/test/integration.sh`), porque este script não usa IP literal fora do loopback;
  - nas interfaces do host só o loopback responde, com o mesmo cliente na rede do host.
- O script não imprime segredos nem endereços do host ou das redes, nem em sucesso nem em falha.
- `FIRECRAWL_REAL=1` sobe o Firecrawl de verdade em vez da imagem de teste. `DISRUPTIVE_COMPOSE_IT=1 bun test deploy/compose` roda o mesmo script pelo `bun test`.
- Os segredos do teste são gerados na hora, nunca impressos, e apagados no fim junto com os volumes.
