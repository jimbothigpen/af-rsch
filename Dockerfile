# Lean app-only Docker image for Vane (Next.js standalone).
# No bundled SearXNG, no Python/uWSGI, and no Playwright/Chromium.
# Designed to pair with external SearXNG and external Crawl4AI services
# (falls back to lightweight HTTP Fetch + Readability when Crawl4AI is unset).
# For an all-in-one image with bundled SearXNG + Chromium, use Dockerfile.full.

FROM node:24.5.0-slim AS builder

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /home/vane

COPY package.json yarn.lock ./
ENV npm_config_onnxruntime_node_install_cuda=skip
RUN yarn install --frozen-lockfile --network-timeout 600000

COPY tsconfig.json next.config.mjs next-env.d.ts postcss.config.js drizzle.config.ts tailwind.config.ts ./
COPY src ./src
COPY public ./public
COPY drizzle ./drizzle

RUN mkdir -p /home/vane/data
RUN yarn build

FROM node:24.5.0-slim AS runner

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates wget \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /home/vane

ENV NODE_ENV=production \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    DATA_DIR=/home/vane

COPY --from=builder /home/vane/public ./public
COPY --from=builder /home/vane/.next/static ./.next/static
COPY --from=builder /home/vane/.next/standalone ./
COPY --from=builder /home/vane/drizzle ./drizzle

RUN mkdir -p /home/vane/data /home/vane/uploads \
    && chown -R node:node /home/vane

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/api/health >/dev/null || exit 1

CMD ["node", "server.js"]
