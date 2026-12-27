# syntax=docker/dockerfile:1.7

FROM node:24-bookworm-slim AS build

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH

RUN npm install --global pnpm@12.21.0

WORKDIR /app

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates \
      g++ \
      make \
      python3 \
 && rm -rf /var/lib/apt/lists/*

# Copy dependency manifests first so source edits keep the dependency layer cached.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY packages/shared/package.json packages/shared/package.json

RUN pnpm install --frozen-lockfile

COPY . .

RUN pnpm --filter @easily/web build

FROM node:24-bookworm-slim AS runtime

ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3101 \
    APP_ORIGIN=http://localhost:3101 \
    DATABASE_PATH=/app/data/easily-english.db \
    CHROMIUM_PATH=/usr/bin/chromium \
    AUTO_SEED=true

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates \
      chromium \
      fonts-noto-cjk \
      tini \
 && rm -rf /var/lib/apt/lists/* \
 && npm install --global pnpm@12.21.0

WORKDIR /app

COPY --from=build /app /app
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

RUN chmod 755 /usr/local/bin/docker-entrypoint.sh \
 && chmod -R a+rX /app \
 && mkdir -p /app/data/cache \
 && chown -R node:node /app/data

LABEL org.opencontainers.image.source="https://github.com/YangZiyueZY/EasyEnglishLearning" \
      org.opencontainers.image.title="Easily English Learning" \
      org.opencontainers.image.description="Self-hosted English learning web app" \
      org.opencontainers.image.licenses="AGPL-3.0-only"

USER node

EXPOSE 3101
VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || '3101') + '/api/health').then((r) => { if (!r.ok) process.exit(1); }).catch(() => process.exit(1));"

ENTRYPOINT ["tini", "--", "/usr/local/bin/docker-entrypoint.sh"]
CMD ["pnpm", "--filter", "@easily/api", "start"]
