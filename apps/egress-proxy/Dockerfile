# syntax=docker/dockerfile:1
# Proxy de saída dos bots (ADR 0004, spec M2-03). Construir a partir da raiz do repositório:
#   docker build -f apps/egress-proxy/Dockerfile -t disruptive-egress-proxy:dev .
# Sem dependências de runtime além do Bun. Roda sem root, com raiz somente leitura (ver deploy/egress/README.md).
ARG BUN_IMAGE=oven/bun:1.4.5-alpine

FROM ${BUN_IMAGE} AS build
WORKDIR /repo
COPY apps/egress-proxy/ apps/egress-proxy/
RUN bun apps/egress-proxy/scripts/build.ts

FROM ${BUN_IMAGE}
WORKDIR /app
COPY --from=build /repo/apps/egress-proxy/dist/ /app/
ENV EGRESS_PORT=3128 \
    BUN_RUNTIME_TRANSPILER_CACHE_PATH=0
USER bun
EXPOSE 3128
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 CMD ["bun", "/app/health.js"]
CMD ["bun", "/app/main.js"]
