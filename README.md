# opencode-smart-cache-compact

A lightweight OpenCode V2 plugin for **KV-cache-preserving inline context compaction**, designed specifically for local LLM backends (`ik_llama.cpp`, `llama.cpp`, Ollama) and agentic workflows with subagents.

## Why this plugin?

1. **Preserves KV-Cache during summarization:** Standard compaction rebuilds the prompt or alters earlier messages, invalidating your server's prefix cache and forcing slow full-prompt reprocessing. This plugin appends an inline checkpoint instruction at the very end of the active context so the summary is generated at **100% KV-cache hit**, and only trims older messages on the *next* turn.
2. **Full subagent isolation:** Works independently per session (`main` agent and spawned subagents) without leaking compaction prompts across sessions.
3. **Zero external LLM calls:** Uses the active session's warm cache to summarize its own state and seamlessly continue working.

## Installation & Configuration

Disable OpenCode's built-in compaction and register the plugin in your `opencode.jsonc`:

```jsonc
{
  "compaction": {
    "auto": false,
    "prune": false
  },
  "plugins": [
    {
      "package": "https://github.com/maxkain/opencode-smart-cache-compact",
      "options": {
        "threshold": "80%" // Supports percentage ("80%") or fixed token count (80000)
      }
    }
  ]
}
```

### Local Installation

Clone the repository anywhere on your machine and reference the local directory path:

```jsonc
{
  "compaction": {
    "auto": false,
    "prune": false
  },
  "plugins": [
    {
      "package": "/path/to/opencode-smart-cache-compact",
      "options": {
        "threshold": "55%"
      }
    }
  ]
}
```

## How It Works

1. Before each LLM request (`session.hook("context")`), the plugin checks for the latest `=== CONTEXT_SUMMARY_CHECKPOINT ===` message and trims everything prior to it.
2. When active context usage reaches `threshold` (calculated against the model's context limit or a `100,000` token fallback), it appends a checkpoint prompt instructing the model to output a self-contained technical summary starting with `=== CONTEXT_SUMMARY_CHECKPOINT ===` and continue its active task.
3. On the subsequent turn, all messages before that checkpoint are removed from the outgoing payload, freeing up your server's context window.

## License

MIT
