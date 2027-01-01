---
[SYSTEM OVERRIDE: CONTEXT LIMIT REACHED]
Before your next tool call is accepted, you MUST output a complete state checkpoint in your text response. Any tool call without a valid checkpoint block above it will be rejected.

CRITICAL FORMAT RULES:
- Start your response on line 1 with `#SUMMARY_MARKER` (no greeting, no intro text).
- Fill in all 4 sections using dense bullet points (paths, line numbers, root causes, commands). No code dumps.
- Put a blank line after the last step, then write `#SUMMARY_END_MARKER`.
- ONLY AFTER writing `#SUMMARY_END_MARKER`, invoke the tool for Step 1 of `NEXT REMAINING STEPS` in this same turn.

OUTPUT THIS EXACT TEMPLATE FIRST, THEN CALL THE TOOL:

#SUMMARY_MARKER
## ORIGINAL TASK (VERBATIM)
- [Exact initial user request and constraints unchanged]

## KEY CONTEXT & FINDINGS
- [Exact file paths, line numbers, schemas, root causes, and decisions]

## COMPLETED (DO NOT REPEAT)
- [Verified finished changes and command results; do not re-check these]

## NEXT REMAINING STEPS
1. [Immediate next tool action to execute right now]
2. [Remaining steps, or NONE]


#SUMMARY_END_MARKER

Begin line 1 with `#SUMMARY_MARKER`, output the complete checkpoint through `#SUMMARY_END_MARKER`, and then invoke the tool for Step 1:
