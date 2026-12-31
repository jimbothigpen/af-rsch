# Agentic Digest

Generate Agentic Digests asynchronously after completed search responses.

Preserve the human response when digest generation fails.

Store digests in `messages.agenticDigest` and `research_jobs.agenticDigest`.

Use `format: "brief"` to request a digest.

Use `format: "full"` to request a complete response.

Default MCP `rsch_research_search` and `rsch_research_result` to `brief`.

Default `/api/searches` to `full`.

Use `extractor`, `utility`, and `writerSpeed` model roles for digest generation.
