# Imagem de teste (não vai para produção): fixture de destino (fixture.ts) e cliente de bot (client.ts).
FROM oven/bun:1.4.5-alpine
WORKDIR /app
COPY fixture.ts client.ts ./
USER bun
ENV BUN_RUNTIME_TRANSPILER_CACHE_PATH=0
CMD ["bun", "fixture.ts"]
