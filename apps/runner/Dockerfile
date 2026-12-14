# syntax=docker/dockerfile:1
# Imagem base de cada bot (ADR 0004, spec M2-03). Construir a partir da raiz do repositório:
#   docker build -f apps/runner/Dockerfile -t disruptive-runner:dev .
# Smoke sem rede, sem login e sem abrir o navegador:
#   docker run --rm --network none disruptive-runner:dev /opt/disruptive-runner/smoke.sh
#
# Todas as versões são fixas. Para trocar uma, mude o ARG e rode o smoke de novo.
ARG BUN_IMAGE=oven/bun:1.4.5
ARG NODE_IMAGE=node:24.24.0-bookworm-slim

FROM ${BUN_IMAGE} AS build
WORKDIR /repo
COPY . .
RUN bun install --frozen-lockfile --production --filter @disruptive/runner
RUN bun apps/runner/scripts/build.ts

FROM ${BUN_IMAGE} AS bun

FROM ${NODE_IMAGE}
ARG CLAUDE_CODE_VERSION=2.1.346
ARG GEMINI_CLI_VERSION=0.73.0
ARG AGENT_BROWSER_VERSION=0.45.0
ARG PLAYWRIGHT_CORE_VERSION=1.66.0

ENV DEBIAN_FRONTEND=noninteractive \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false \
    PLAYWRIGHT_BROWSERS_PATH=/opt/chromium

# git e certificados. Sem sudo, sem servidor de desktop e sem VNC.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# Bun na mesma versão do repositório.
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s /usr/local/bin/bun /usr/local/bin/bunx

# CLIs dos cérebros e do navegador, em versões fixas. O Chromium vem na revisão fixada pelo playwright-core, com as
# bibliotecas do sistema; o playwright-core sai depois. Nada aqui faz login nem chama serviço pago.
RUN npm install -g \
      "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
      "@google/gemini-cli@${GEMINI_CLI_VERSION}" \
      "agent-browser@${AGENT_BROWSER_VERSION}" \
      "playwright-core@${PLAYWRIGHT_CORE_VERSION}" \
 && playwright-core install --with-deps chromium \
 && npm uninstall -g playwright-core \
 && chrome="$(find /opt/chromium -type f -name chrome -path '*/chromium-*/*' | head -n 1)" \
 && test -n "$chrome" \
 && ln -s "$chrome" /usr/local/bin/chromium \
 && chmod -R a+rX /opt/chromium \
 && npm cache clean --force \
 && rm -rf /root/.npm /root/.cache /tmp/* /var/lib/apt/lists/*

# Sem telemetria nem atualização automática nas CLIs. O Gemini CLI lê as configurações do sistema deste arquivo.
# O arquivo precisa ser só de root (0644): gravável por grupo ou outros, a CLI o ignora com um aviso. O diretório é
# criado antes, 0755: criado pelo COPY ele herdaria o --chmod=0644, sem travessia, e o bot não leria o arquivo.
RUN install -d -o root -g root -m 0755 /etc/gemini-cli
COPY --chown=root:root --chmod=0644 apps/runner/image/gemini-system-settings.json /etc/gemini-cli/settings.json
RUN chown root:root /etc/gemini-cli /etc/gemini-cli/settings.json \
 && chmod 0755 /etc/gemini-cli \
 && chmod 0644 /etc/gemini-cli/settings.json
ENV GEMINI_CLI_SYSTEM_SETTINGS_PATH=/etc/gemini-cli/settings.json \
    GEMINI_TELEMETRY_ENABLED=false \
    DISABLE_AUTOUPDATER=1 \
    DISABLE_TELEMETRY=1 \
    DISABLE_ERROR_REPORTING=1 \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
    AGENT_BROWSER_EXECUTABLE_PATH=/usr/local/bin/chromium \
    AGENT_BROWSER_NO_VERSION_CHECK=1

# Usuário sem root. /home/bot é o volume próprio de cada bot (repositórios e perfil do navegador).
RUN userdel --remove node \
 && groupadd --gid 10001 bot \
 && useradd --uid 10001 --gid bot --home-dir /home/bot --create-home --shell /bin/bash bot \
 && chmod 0750 /home/bot

# O runner e o smoke ficam fora do volume, só leitura para o bot.
COPY --from=build /repo/apps/runner/dist/ /opt/disruptive-runner/
COPY --chmod=0555 apps/runner/image/smoke.sh /opt/disruptive-runner/smoke.sh

# Versões que o smoke exige de cada CLI.
# Git vem do Debian bookworm (série 2.39); o patch acompanha as atualizações de segurança da distribuição.
ENV DISRUPTIVE_EXPECT_GIT_SERIES=2.39 \
    DISRUPTIVE_EXPECT_BUN=1.4.5 \
    DISRUPTIVE_EXPECT_CLAUDE_CODE=${CLAUDE_CODE_VERSION} \
    DISRUPTIVE_EXPECT_GEMINI_CLI=${GEMINI_CLI_VERSION} \
    DISRUPTIVE_EXPECT_AGENT_BROWSER=${AGENT_BROWSER_VERSION}

ENV HOME=/home/bot \
    NODE_ENV=production
USER bot
WORKDIR /home/bot
CMD ["bun", "/opt/disruptive-runner/main.js"]
