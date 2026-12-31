# opencode-smart-cache-compact

A lightweight OpenCode V2 plugin for **KV-cache-preserving inline context compaction**, designed specifically for local LLM backends (`ik_llama.cpp`, `llama.cpp`, Ollama) and agentic workflows with subagents.

## Why this plugin?

1. **Preserves KV-Cache during summarization:** Standard compaction rebuilds the system prompt, strips tools, or alters earlier messages, invalidating your server's prefix cache and forcing slow full-prompt reprocessing. This plugin appends an inline checkpoint instruction at the very end of the active context so the summary is generated at **100% KV-cache hit**, and only trims older messages on the *next* turn.
2. **Seamless agent & subagent continuation:** Works independently per session (`main` agent and spawned subagents) with single-turn summary + tool execution and automatic recovery if either the primary agent or a subagent pauses prematurely.
3. **Customizable prompt template:** Supports an optional `~/.config/opencode/smart-cache-compact/prompt.md` file with `#SUMMARY_MARKER` and `#SUMMARY_END_MARKER` placeholders, falling back to the built-in single-turn checkpoint prompt.
4. **Zero external LLM calls:** Uses the active session's warm cache to summarize its own state and seamlessly resume execution.

## Installation

1. Disable built-in compaction and register the plugin in `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "compaction": {
    "auto": false,
    "prune": false
  },
  "plugins": [
    {
      "package": "opencode-smart-cache-compact",
      "options": {
        "threshold": "80%" // a fixed token count (e.g. 55000) or a percentage string (e.g. "55%")
      }
    }
  ]
}
```

2. *(Optional)* Copy the `smart-compact` skill to `~/.config/opencode/skills/` to trigger compaction manually via prompt or before handing off heavy tasks.

3. *(Optional)* Copy and edit the `prompt.md` to `~/.config/opencode/smart-cache-compact/prompt.md` to customize the compaction instructions. Use `#SUMMARY_MARKER` and `#SUMMARY_END_MARKER` placeholders where the checkpoint boundaries should be inserted.

## How It Works

1. **History Trimming (`session.hook("context")`):** Before each LLM request, the plugin scans `messages` for the latest `[CONTEXT_SUMMARY_CHECKPOINT]` block and removes all earlier messages (`splice(0, checkpointIdx)`), keeping only the active system prompt, tools, checkpoint summary, and subsequent turns.
2. **Inline Checkpoint Injection:** When active context usage reaches `threshold` (calculated against the model's context limit or a `100,000` token fallback)—or when the `MANUAL_CONTEXT_SUMMARY_CHECKPOINT:` marker is detected—the plugin loads `~/.config/opencode/smart-cache-compact/prompt.md` (or uses the built-in prompt) and appends it as an inline user instruction at the tail of `messages`, preserving a 100% KV-cache hit.
3. **Single-Turn Checkpoint + Tool Call:** In a single assistant turn, the model outputs the visible checkpoint block wrapped in `[CONTEXT_SUMMARY_CHECKPOINT]` and `[/CONTEXT_SUMMARY_CHECKPOINT]` and immediately emits the `tool_calls` for Step 1 of `## NEXT REMAINING STEPS`, keeping OpenCode's execution loop running without interruption.

## Agent & Subagent Continuation Flow

1. **Primary Agent Continuation & Auto-Nudge Fallback:**
   - Because the model emits the checkpoint text and the next `tool_calls` in the **same turn**, OpenCode's agent loop normally continues without pausing.
   - If the primary agent stops prematurely after writing a checkpoint without emitting a tool call (while `## NEXT REMAINING STEPS` is not `NONE`), the plugin automatically dispatches a follow-up user nudge (`Continue executing step 1...`) so the primary agent immediately resumes work on the compacted context window.
2. **Subagent Isolation & Parent-Driven Recovery:**
   - Each spawned subagent runs in its own isolated `sessionID` with its own system prompt and toolset, generating its own inline `[CONTEXT_SUMMARY_CHECKPOINT]` on its warm KV-cache without polluting the parent session.
   - If a subagent stops right after emitting its checkpoint (returning the checkpoint text to the caller instead of completing its subtask), the parent orchestrator agent automatically recognizes the uncompleted checkpoint (`## NEXT REMAINING STEPS`) and resumes that exact subagent session (`task_id` / `session_id`) until the subtask is finished.

## Credits

Built with the assistance of Google AI.

## License

MIT
