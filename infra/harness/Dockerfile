# Cowoker pi harness (issue #3)
#
# Build:
#   docker build -t cowoker/harness-pi:1.9.0 infra/harness
#
# The API starts this image per agent node and communicates through the
# /agent (pi config, writable) and /control (execution/transcript, writable)
# bind mounts. Versions are pinned: pi-acp is 0.0.x, so upgrades are explicit.
FROM node:24-slim

WORKDIR /app
ENV NODE_ENV=production \
    PI_SKIP_VERSION_CHECK=1 \
    PI_CODING_AGENT_DIR=/agent

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY bin ./bin
COPY src ./src
RUN chmod +x /app/bin/pi-cowoker

ENTRYPOINT ["node", "/app/src/session-runner.mjs"]
