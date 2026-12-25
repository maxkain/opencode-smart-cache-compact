---
name: smart-compact
description: Inline KV-cache-preserving context compaction. Trigger this skill immediately whenever the user asks to compact, summarize, compress, or clear context/memory, or before starting a large new subtask.
---
SYSTEM NOTICE: Context compaction triggered. All previous messages will be WIPED and replaced solely by your summary below.
1. Start your response strictly with the line: === CONTEXT_SUMMARY_CHECKPOINT ===
2. Write a detailed technical summary preserving all concrete facts (goal, key findings, exact file paths, line numbers, function/class names, errors, and exact remaining steps) without fluff.
3. Right after the summary, continue executing any active tasks if there are any right now (otherwise wait or conclude as appropriate).
