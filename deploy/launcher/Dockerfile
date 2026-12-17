# syntax=docker/dockerfile:1
# Launcher restrito e entrada de máquina do bots-server (spec M2-03, issue #163). Construir a partir da raiz:
#
#   # imagem da entrada de máquina (alvo padrão)
#   docker build -f deploy/launcher/Dockerfile -t disruptive-bots-machine:dev .
#   # binário do launcher, que roda no host (systemd), não em container
#   docker build -f deploy/launcher/Dockerfile --target launcher-bin --output type=local,dest=./out .
#
# O binário sai para a arquitetura de quem constrói (x86_64 ou aarch64). A imagem da entrada também leva uma cópia
# dele em /opt/disruptive-launcher (issue #344): o install.sh e o atualizador o extraem da imagem aprovada por digest,
# então o launcher do host e a entrada de máquina são sempre da mesma versão. O container nunca o executa.
ARG BUN_IMAGE=oven/bun:1.4.5

FROM ${BUN_IMAGE} AS build
WORKDIR /repo
COPY . .
RUN bun install --frozen-lockfile --production --filter @disruptive/contracts
RUN bun build apps/bots-server/src/machine/main.ts apps/bots-server/src/machine/ctl.ts \
      --target bun --outdir /out/machine --minify-syntax --minify-whitespace
RUN bun build deploy/launcher/src/main.ts --compile --outfile /out/launcher/disruptive-launcher

FROM scratch AS launcher-bin
COPY --from=build /out/launcher/disruptive-launcher /disruptive-launcher

FROM ${BUN_IMAGE}-slim AS machine
WORKDIR /app
ENV NODE_ENV=production \
    MACHINE_PORT=3100
# Arquivos do root e só leitura para o usuário do processo.
COPY --from=build /out/machine/ ./
# Só para extração pelo host (docker run --entrypoint /bin/cat). Root e só leitura para o usuário do processo.
COPY --from=build /out/launcher/disruptive-launcher /opt/disruptive-launcher/disruptive-launcher
# Estado desejado dos bots (só ids e flags), no volume próprio da entrada. Existir com dono bun faz o volume vazio
# herdar essas permissões no primeiro uso.
RUN mkdir -p /var/lib/disruptive-machine && chown bun:bun /var/lib/disruptive-machine \
 && chmod 0700 /var/lib/disruptive-machine
USER bun
EXPOSE 3100
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD ["bun", "-e", "fetch('http://127.0.0.1:' + (process.env.MACHINE_PORT || 3100) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["bun", "main.js"]
