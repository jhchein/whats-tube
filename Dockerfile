FROM node:26-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS base
LABEL org.opencontainers.image.source="https://github.com/jhchein/whats-tube" \
      org.opencontainers.image.description="A small, local-first recommender for your next film or series." \
      org.opencontainers.image.licenses="MIT"
ENV NODE_ENV=production
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY public ./public
COPY scripts ./scripts
USER node
EXPOSE 4317
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4317)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "src/server.mjs"]

# Optional stage with Azure CLI preinstalled for `DECISION_AUTH=azure-cli` inside Docker.
# BuildKit skips this stage during default builds (`target: runtime`).
FROM base AS azure-cli
USER root
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv ca-certificates \
  && python3 -m venv /opt/az \
  && /opt/az/bin/pip install --no-cache-dir --upgrade pip \
  && /opt/az/bin/pip install --no-cache-dir azure-cli \
  && mkdir -p /home/node/.azure && chown node:node /home/node/.azure \
  && rm -rf /var/lib/apt/lists/*
ENV PATH="/opt/az/bin:$PATH"
ENV AZURE_CORE_COLLECT_TELEMETRY=false
ENV AZURE_LOGGING_ENABLE_LOG_FILE=false
USER node

# Default lean runtime stage (no Azure CLI, and strip unused npm/corepack to reduce image CVE surface).
FROM base AS runtime
USER root
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
USER node
