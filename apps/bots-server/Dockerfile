# syntax=docker/dockerfile:1
# Imagem do bots-server. Construir a partir da raiz do repositório:
#   docker build -f apps/bots-server/Dockerfile .
# Configuração só por ambiente: DATABASE_URL ou DATABASE_URL_FILE (segredo), PORT (3000) e HOST.

FROM oven/bun:1.4.5 AS build
WORKDIR /repo
COPY . .
RUN bun install --frozen-lockfile --filter @disruptive/bots-server --filter @disruptive/web
RUN cd apps/web && bun run build:pwa
RUN bun apps/bots-server/scripts/build.ts

FROM oven/bun:1.4.5-slim
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000
# Arquivos do root e só leitura para o usuário do processo.
COPY --from=build /repo/apps/bots-server/dist/ ./
COPY --from=build /repo/apps/web/build/pwa/ ./web/pwa/
# Ponto de montagem do volume de logs. Existir com dono bun:bun na imagem faz o volume vazio
# herdar essas permissões no primeiro uso, já que a raiz roda read_only e o processo é o usuário bun.
RUN mkdir -p /var/log/disruptive && chown bun:bun /var/log/disruptive && chmod 0750 /var/log/disruptive
USER bun
EXPOSE 3000
# Pronto só depois das migrações e com o banco respondendo (GET /healthz = 200).
HEALTHCHECK --interval=10s --timeout=3s --start-period=30s --retries=3 \
  CMD ["bun", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["bun", "main.js"]
