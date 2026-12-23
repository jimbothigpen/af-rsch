# Architecture Overview

Enforce UI gating and security headers in `src/proxy.ts`.

Run search and deep-research pipelines from `src/lib/agents/`.

Use PostgreSQL `halfvec(2560)` vectors for HA RAG storage.

Use Redis for caching, rate limits, locks, and multi-replica job events.

Use S3-compatible storage for uploads and large artifacts.

Serve MCP, A2A, AG-UI, and OpenAI-compatible APIs.
