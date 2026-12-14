# Imagem de teste do bots-server (não vai para produção).
FROM oven/bun:1.4.5-alpine
# A pasta existe na imagem com o dono certo: o volume logs herda essa permissão no primeiro uso.
RUN mkdir -p /var/log/disruptive && chown bun:bun /var/log/disruptive
WORKDIR /app
COPY server.ts .
USER bun
ENV BUN_RUNTIME_TRANSPILER_CACHE_PATH=0
EXPOSE 3000
CMD ["bun", "server.ts"]
