# Imagem de teste genérica (não vai para produção): servidor de teste (stub.ts), cliente TCP (probe.ts) e cliente
# HTTP pelo proxy de saída (proxyget.ts).
FROM oven/bun:1.4.5-alpine
WORKDIR /app
COPY stub.ts probe.ts proxyget.ts ./
USER bun
ENV BUN_RUNTIME_TRANSPILER_CACHE_PATH=0
CMD ["bun", "stub.ts"]
