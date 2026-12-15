# `af-rsch` Agentic Digest — Architecture & Implementation Spec

## 1. Goal
Preserve `af-rsch`'s rich, narrative, visual research reports for **human readers** while automatically producing a **terse, direct, unambiguous Agentic Digest** alongside every completed research message — serving as the default high-signal payload for external AI agents calling `/api/mcp` and `/api/v1`.

## 2. Core Design & Invariants
1. **Zero Human Latency:** Digest generation runs **asynchronously** right after the writer finishes streaming and saving the human message. It MUST NEVER block the SSE stream or delay the human answer.
2. **Fail-Open:** If the digest LLM call fails or times out, the human message remains completely intact, and MCP/API callers fall back cleanly to the human answer (truncated/stripped of `<think>` and `<uiblock>` tags).
3. **Brevity & Signal-Density Contract:**
   - Terse, direct, unambiguous present-state facts only (~15–25% of human report length, target <= 400–600 tokens).
   - Structured sections:
     - `Summary` (1–2 sentence direct answer)
     - `Key Findings` (crisp bullet points with exact numbers, versions, dates, and `[N]` citations)
     - `Caveats / Gaps` (1–3 bullets if any contradictions or missing data exist; omit if none)
     - `Sources` (`[N] Title — URL`)
   - Zero conversational filler, zero `<think>` blocks, zero `<uiblock>` XML, zero historical obituaries.

## 3. Storage
- Store the digest directly as a typed block (`type: 'agentic_digest'`) inside `messages.response_blocks` (JSONB/JSON) AND/OR a dedicated nullable column `agentic_digest` (`TEXT`) on `messages` (and `research_jobs.agentic_digest` for deep jobs):
  - Recommended: Add nullable `agenticDigest` / `agentic_digest` column on BOTH `messages` (`schema.sqlite.ts`, `schema.pg.ts`, idempotent `ALTER TABLE` in `migrate.ts`) and `research_jobs` so `/api/mcp` and `/api/v1` can fetch it in O(1) without scanning blocks, AND expose `agenticDigest` in `GET /api/chats/[id]` and `MessageRecord`.

## 4. Digest Generator (`src/lib/agents/search/digest.ts`)
- Export `generateAgenticDigest(input: { query: string; humanAnswer: string; sources: Chunk[]; llm: BaseLLM<any> }): Promise<string>`:
  - Uses `resolveRoleLLMChain(['extractor', 'utility', 'writerSpeed'], fallbackLlm)` so it runs on fast configured models (`<extractor-model>` / `<utility-model>` / `<writer-fast-model>`) with zero heavy-writer contention.
  - Strips `<think>...</think>` (including orphan `</think>`) and `<uiblock>...</uiblock>` before feeding the human answer to the digest prompt.
  - Enforces a clean system prompt demanding terse, direct, unambiguous bulleted output preserving `[N]` citations and quantitative facts.
  - Export `triggerAgenticDigestAsync(params)` that fires in the background after `SearchAgent` persists the completed message, updates `messages.agenticDigest` (and `research_jobs.agenticDigest` if deep), and catches/logs all errors fail-open.

## 5. MCP & API Surface (`format: 'brief' | 'full'`)
- **`src/lib/mcp/server.ts` (`/api/mcp`):**
  - `research_search` and `research_result` accept optional `format: 'brief' | 'full'` (default: **`'brief'`**).
  - When `format === 'brief'`: return `agenticDigest` (generating on-demand once if missing and caching back to DB, or falling back cleanly if generation fails) + compact `citations[]`.
  - When `format === 'full'`: return the complete human-facing Markdown answer + `citations[]`.
- **`src/app/api/v1/*` & `src/app/api/search/route.ts`:**
  - Accept optional `format: 'brief' | 'full'` (keep existing default `'full'` on `/api/search` for backward compatibility, or return `agenticDigest` alongside `message` when available).
- **Web UI (Optional Light Polish):**
  - Add a subtle **"Copy Agentic Digest"** icon/button next to the existing Copy button on completed messages (only shown when `agenticDigest` is present) so humans can inspect or paste the terse version into other tools.
