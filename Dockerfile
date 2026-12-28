# syntax=docker/dockerfile:1.7

FROM node:24-bookworm-slim AS build

# Standard BuildKit proxy build args (only present during RUN, never persisted to image ENV).
# They let prebuild-install fetch native binaries in restricted networks instead of compiling C++.
ARG HTTP_PROXY
ARG HTTPS_PROXY
ARG NO_PROXY
ARG http_proxy
ARG https_proxy
ARG no_proxy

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
COPY packages/shared/package.json packages/shared/package.json

RUN pnpm install --frozen-lockfile

COPY . .

# Build the SPA and materialise a production-only node_modules tree for the API.
# `pnpm deploy` copies the package to <target> and rewrites workspace deps to local
# injected copies inside .pnpm/*/node_modules. Node 24 native TypeScript stripping
# refuses files whose realpath contains node_modules, so @easily/shared must point
# to /app/packages/shared (outside node_modules) instead. The deploy target keeps
# the repo's apps/api depth so ROOT_DIR (src/../../..) resolves to /app.
RUN pnpm --filter @easily/web build \
 && pnpm --filter @easily/api deploy --prod /deploy/app/apps/api \
 && cd /deploy/app/apps/api \
 && rm -rf node_modules/@easily/shared node_modules/.pnpm/node_modules/@easily/shared \
 && ln -s /app/packages/shared node_modules/@easily/shared \
 && rm -rf node_modules/.pnpm/@easily+shared@* \
           tests tsconfig.json vitest.config.ts pnpm-lock.yaml pnpm-workspace.yaml

FROM node:24-bookworm-slim AS runtime

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3101 \
    APP_ORIGIN=http://localhost:3101 \
    DATABASE_PATH=/app/data/easily-english.db \
    CHROMIUM_PATH=/usr/bin/chromium \
    AUTO_SEED=true \
    PDF_WARMUP=false \
    PDF_BROWSER_IDLE_MS=300000 \
    PDF_MAX_QUEUE=8 \
    NODE_OPTIONS="--max-old-space-size=384 --expose-gc"

# Chromium + Noto CJK are required for server-side Chinese PDF rendering.
# curl backs HEALTHCHECK and wordbook curl fallback; tini is PID 1.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates \
      chromium \
      curl \
      fonts-noto-cjk \
      tini \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Runtime receives only production node_modules + API source (schema.sql & Saira.ttf
# live under src/) + shared source + built web assets. No pnpm/tsx/vite/vitest.
COPY --from=build /deploy/app/apps/api/package.json /app/apps/api/package.json
COPY --from=build /deploy/app/apps/api/node_modules /app/apps/api/node_modules
COPY apps/api/src /app/apps/api/src
COPY packages/shared/package.json /app/packages/shared/package.json
COPY packages/shared/src /app/packages/shared/src
COPY --from=build /app/apps/web/dist /app/apps/web/dist

# Bundle only manifest.json and the 3 preload zips (~5.5 MiB total; other 70 MiB of
# source zips stay excluded via .dockerignore). entrypoint.sh re-populates
# /app/data/source-books from /app/seed-data when a volume hides image data.
COPY data/source-books/manifest.json /app/seed-data/source-books/manifest.json
COPY data/source-books/1521164673602_GaoZhongluan_2.zip /app/seed-data/source-books/1521164673602_GaoZhongluan_2.zip
COPY data/source-books/1521164675301_GaoZhong_2.zip /app/seed-data/source-books/1521164675301_GaoZhong_2.zip
COPY data/source-books/1521164679263_GaoZhong_3.zip /app/seed-data/source-books/1521164679263_GaoZhong_3.zip

COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

RUN chmod 755 /usr/local/bin/docker-entrypoint.sh \
 && mkdir -p /app/data/source-books /app/data/cache \
 && cp -a /app/seed-data/source-books/. /app/data/source-books/ \
 && chmod -R a+rX /app \
 && chown -R node:node /app/data /app/seed-data

LABEL org.opencontainers.image.source="https://github.com/YangZiyueZY/EasyEnglishLearning" \
      org.opencontainers.image.title="Easily English Learning" \
      org.opencontainers.image.description="Self-hosted English learning web app" \
      org.opencontainers.image.licenses="AGPL-3.0-only"

USER node

EXPOSE 3101
VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD curl -fsS --max-time 3 "http://127.0.0.1:${PORT:-3101}/api/health" || exit 1

ENTRYPOINT ["tini", "--", "/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "apps/api/src/index.ts"]
