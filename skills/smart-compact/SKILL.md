---
name: smart-compact
description: Inline KV-cache-preserving context compaction. Trigger this skill immediately whenever the user asks to compact, summarize, compress, or clear context/memory, or before starting a large new subtask.
---
To trigger context compaction immediately without terminating your turn:
1. Output strictly the line `=== MANUAL_CONTEXT_SUMMARY_CHECKPOINT ===` as your visible text.
2. In the EXACT SAME turn, invoke `read` with `limit: 1` on any existing file in the project root (e.g., `opencode.json` or `package.json`) so the runtime immediately continues to the compaction step.
