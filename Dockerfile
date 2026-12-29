# syntax=docker/dockerfile:1.7
# Lean app-only Docker image for af-rsch (Next.js standalone).
# No bundled SearXNG, no Python/uWSGI, and no Playwright/Chromium.
# Designed to pair with external SearXNG and external Crawl4AI services
# (falls back to lightweight HTTP Fetch + Readability when Crawl4AI is unset).
# For an all-in-one image with bundled SearXNG + Chromium, use Dockerfile.full.

FROM node:26.14.0-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS base
ENV NODE_ENV=production \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    DATA_DIR=/data \
    NEXT_TELEMETRY_DISABLED=1
WORKDIR /app
RUN mkdir -p /data/data /data/data/uploads && chown -R node:node /data

# --- deps ---------------------------------------------------------------
# better-sqlite3 has no prebuild for node 26 and compiles from source.
FROM base AS deps
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json .npmrc ./
ENV npm_config_onnxruntime_node_install_cuda=skip
ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip
RUN --mount=type=secret,id=npmrc,target=/root/.npmrc npm ci --include=dev --no-audit --no-fund

# --- build ---------------------------------------------------------------
FROM deps AS build
COPY tsconfig.json next.config.mjs next-env.d.ts postcss.config.mjs drizzle.config.mjs tailwind.config.mjs ./
COPY src ./src
COPY public ./public
COPY drizzle ./drizzle
RUN mkdir -p /app/data && npm run build

# --- runtime ---------------------------------------------------------------
FROM base AS runtime
ARG BUILD_VERSION=
ARG GIT_COMMIT=
ARG SOURCE_URL=
ENV BUILD_VERSION=$BUILD_VERSION \
    GIT_COMMIT=$GIT_COMMIT
LABEL org.opencontainers.image.version="$BUILD_VERSION" \
      org.opencontainers.image.revision="$GIT_COMMIT" \
      org.opencontainers.image.source="$SOURCE_URL"
COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/.next/static ./.next/static
COPY --from=build --chown=node:node /app/public ./public
COPY --from=build --chown=node:node /app/drizzle ./drizzle
COPY --chown=node:node entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh
USER node
EXPOSE 3000
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/entrypoint.sh"]
