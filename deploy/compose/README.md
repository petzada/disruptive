# Compose da VPS

[Spec M2-01](../../docs/specs/m2/01-instalador.md), seção "Definir o compose e os volumes da VPS". Issue #154. O arquivo é [`deploy/compose.yaml`](../compose.yaml).

## Serviços e redes

| Serviço | Imagem padrão (trocável por variável) | Redes | Porta no host |
|---|---|---|---|
| `bots-server` | `ghcr.io/petzada/disruptive-bots-server:${DISRUPTIVE_VERSION}` (`BOTS_SERVER_IMAGE`) | edge, data, crawl, machines | `127.0.0.1:3000` → 3000 |
| `postgres` | `pgvector/pgvector:0.8.1-pg17` (`POSTGRES_IMAGE`) | data | nenhuma |
| `firecrawl-api` | `ghcr.io/firecrawl/firecrawl:2.11.504` (`FIRECRAWL_IMAGE`) | crawl, crawl-deps, crawl-egress | nenhuma |
| `firecrawl-playwright` | `ghcr.io/firecrawl/playwright-service` fixada por digest (`FIRECRAWL_PLAYWRIGHT_IMAGE`) | crawl-deps, crawl-egress | nenhuma |
| `firecrawl-redis` | `redis:7.4-alpine` (`FIRECRAWL_REDIS_IMAGE`) | crawl-deps | nenhuma |
| `firecrawl-rabbitmq` | `rabbitmq:3.13-alpine` (`FIRECRAWL_RABBITMQ_IMAGE`) | crawl-deps | nenhuma |
| `firecrawl-nuq` | `ghcr.io/firecrawl/nuq-postgres` fixada por digest (`FIRECRAWL_NUQ_IMAGE`) | crawl-deps | nenhuma |
| `runner` | `ghcr.io/petzada/disruptive-runner:${DISRUPTIVE_VERSION}` (`RUNNER_IMAGE`) | nenhuma | nenhuma |

- `data`, `crawl`, `crawl-deps` e `machines` são internas: sem saída e sem porta. Só `edge` e `crawl-egress` saem para a internet.
- O Firecrawl só publica `playwright-service` e `nuq-postgres` como `latest`. Por isso o compose fixa as duas por digest, com o valor completo no `compose.yaml`.
- O `firecrawl-nuq` usa usuário e banco `postgres`, porque o init da imagem cria a extensão `pg_cron`, que só existe nesse banco. Ele continua separado do banco da aplicação: outro container, outro volume e outra rede.
- Todos os serviços de pé têm healthcheck. O do Playwright usa o `node` da própria imagem em `GET /health`.
- O Firecrawl e o Playwright saem para a internet. O proxy de saída anti rede privada é do M2 (#162). O conector do Firecrawl para os bots é do M4.
- O `runner` fica no perfil `runner`: `docker compose --profile runner pull runner` baixa a imagem, e `up` não cria container dele. Os containers dos bots são do bots-server (M2-03).
- Nenhum serviço monta o socket do Docker, a chave mestra ou pastas do host. Banco em `pgdata`, logs da aplicação em `logs` (`/var/log/disruptive`), fila do Firecrawl em `firecrawl-nuq`.

## O que o install.sh (#156) entrega

- Variáveis num arquivo fora do repositório, passado com `--env-file`: `DISRUPTIVE_VERSION` e `FIRECRAWL_INTERNAL_PASSWORD` (aleatória). Opcionais: as `*_IMAGE`, `POSTGRES_USER`, `POSTGRES_DB` e `DISRUPTIVE_SECRETS_DIR` (padrão `/etc/disruptive/secrets`).
- Em `DISRUPTIVE_SECRETS_DIR` (pasta 0700 de root), dois arquivos legíveis pelo usuário do container, pois o compose monta o arquivo e não a pasta:
  - `postgres-password`: a senha do Postgres;
  - `database-url`: `postgres://<usuário>:<senha>@postgres:5432/<banco>`.

## O que o bots-server (#157) precisa cumprir

- Ler a URL do banco do arquivo em `DATABASE_URL_FILE`. Ela nunca vem do ambiente em claro.
- Escutar em `0.0.0.0:3000` e responder `GET /healthz` com 200 ou 503 e `{ready}`. O healthcheck usa `bun -e fetch(...)`.
- Rodar com a raiz somente leitura (`/tmp` em tmpfs), sem capacidades, e gravar os logs em `LOG_DIR`. A imagem cria `/var/log/disruptive` com o dono do usuário do processo.
- Falar com o Firecrawl em `FIRECRAWL_URL` (`http://firecrawl-api:3002`).

## Testes

- `bun test deploy/compose` (entra no `bun run check`): confere as regras do arquivo sem Docker. Com Docker na máquina, também roda `docker compose config`.
- `bash deploy/compose/test/integration.sh` (Linux com Docker e Compose 2.24 ou mais novo): constrói as imagens de teste de `test/images`, sobe tudo num projeto próprio e confere:
  - saúde de todos os serviços e `GET /healthz` pelo loopback;
  - runner preparado sem container;
  - só o bots-server publica porta, em `127.0.0.1`, sem socket do Docker, chave mestra ou modo privilegiado;
  - Postgres 17 com `vector` funcionando, e uma linha e o log sobrevivendo a `down` e `up`;
  - isolamento de cada rede (fora do projeto, `data`, `crawl`, `crawl-deps` e `machines`):
    - sempre com o mesmo cliente TCP (`test/images/stub/probe.ts`) e o mesmo comando;
    - um controle positivo e um negativo por rede;
    - os alvos são só containers criados pelo teste, sem endereço de terceiros;
    - o cliente sai com 0 quando conecta e 10 quando não conecta, e qualquer outro código é erro do teste, não isolamento;
  - nas interfaces do host só o loopback responde, com o mesmo cliente na rede do host.
- O script não imprime segredos nem endereços do host ou das redes, nem em sucesso nem em falha.
- `FIRECRAWL_REAL=1` sobe o Firecrawl de verdade em vez da imagem de teste. `DISRUPTIVE_COMPOSE_IT=1 bun test deploy/compose` roda o mesmo script pelo `bun test`.
- Os segredos do teste são gerados na hora, nunca impressos, e apagados no fim junto com os volumes.
