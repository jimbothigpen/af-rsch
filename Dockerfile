# Lean app-only Docker image for af-rsch (Next.js standalone).
# No bundled SearXNG, no Python/uWSGI, and no Playwright/Chromium.
# Designed to pair with external SearXNG and external Crawl4AI services
# (falls back to lightweight HTTP Fetch + Readability when Crawl4AI is unset).
# For an all-in-one image with bundled SearXNG + Chromium, use Dockerfile.full.

FROM node:26.14.0-slim AS builder

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json .npmrc ./
ENV npm_config_onnxruntime_node_install_cuda=skip
RUN npm ci --no-audit --no-fund

COPY tsconfig.json next.config.mjs next-env.d.ts postcss.config.js drizzle.config.ts tailwind.config.ts ./
COPY src ./src
COPY public ./public
COPY drizzle ./drizzle

RUN mkdir -p /app/data
RUN npm run build

FROM node:26.14.0-slim AS runner

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates wget \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    DATA_DIR=/data

ARG BUILD_VERSION=
ARG GIT_COMMIT=
ENV BUILD_VERSION=$BUILD_VERSION \
    GIT_COMMIT=$GIT_COMMIT

COPY --from=builder /app/public ./public
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/drizzle ./drizzle
COPY entrypoint.sh ./entrypoint.sh

RUN mkdir -p /data/data /data/data/uploads \
    && chown -R node:node /app /data \
    && chmod +x ./entrypoint.sh

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/api/health >/dev/null || exit 1

CMD ["/app/entrypoint.sh"]