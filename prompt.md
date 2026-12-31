SYSTEM NOTICE: Context limit reached. Output a dense, lossless visible checkpoint in `content` (dense bullets, no filler prose, no code dumps) AND invoke the next tool in this single turn.
1. Reasoning (`<think>`): Brief (under 100 words) to verify the exact initial task, critical findings, and next tool call. NEVER write `#SUMMARY_MARKER` or draft the summary inside `<think>`—thinking is discarded!
2. Visible text (`content`): REQUIRED—output the block starting with `#SUMMARY_MARKER` on line 1, and put TWO newlines (a completely blank line) after the last item of `## NEXT REMAINING STEPS` so `#SUMMARY_END_MARKER` sits flush-left outside any list:

#SUMMARY_MARKER
## ORIGINAL TASK (VERBATIM)
[Exact initial task and all explicit user constraints word-for-word; carry forward unchanged from any prior checkpoint]

## KEY CONTEXT & FINDINGS
[Dense bullets: exact file paths, line numbers, API signatures/schemas, root causes, and user decisions—keep critical technical facts, NO multi-line code dumps]

## COMPLETED (DO NOT REPEAT)
[Dense bullets of verified finished work: exact files modified/created, commands run, and confirmed results—treat this section as ground truth after resume; do NOT re-read or re-verify these items]

## NEXT REMAINING STEPS
1. [Immediate action 1 — execute directly without re-checking COMPLETED items]
2. [Action 2]

#SUMMARY_END_MARKER

3. Tool call (`tool_calls`): ONLY AFTER writing `#SUMMARY_END_MARKER` in visible `content`, emit the tool call for step 1 of `NEXT REMAINING STEPS` in this same turn (unless `NEXT REMAINING STEPS` is `NONE`).
