import { Plugin } from "@opencode/plugin"
import { readFileSync, existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const DEFAULT_THRESHOLD: number | string = "80%"
const FALLBACK_CONTEXT_SIZE = 100000
const SYSTEM_OVERHEAD_TOKENS = 9000
const CHARS_PER_TOKEN = 4.0
const SUMMARY_MARKER = "=== CONTEXT_SUMMARY_CHECKPOINT ==="
const MANUAL_TRIGGER_MARKER = "=== MANUAL_CONTEXT_SUMMARY_CHECKPOINT ==="

function readThresholdFromConfig(projectDir?: string): number | string | undefined {
  const paths = [
    projectDir ? join(projectDir, "opencode.jsonc") : "",
    projectDir ? join(projectDir, "opencode.json") : "",
    join(homedir(), ".config", "opencode", "opencode.jsonc"),
    join(homedir(), ".config", "opencode", "opencode.json"),
  ].filter(Boolean)

  for (const p of paths) {
    try {
      if (!existsSync(p)) continue
      const raw = readFileSync(p, "utf-8")
      const m = raw.match(/"threshold"\s*:\s*(?:"([^"]+)"|(\d+))/)
      if (m) return m[1] !== undefined ? m[1] : Number(m[2])
    } catch {}
  }
  return undefined
}

function resolveTokenLimit(threshold: number | string, contextSize: number): number {
  if (typeof threshold === "number") return threshold
  const match = String(threshold).trim().match(/^(\d+(?:\.\d+)?)%$/)
  if (match) {
    return Math.floor((parseFloat(match[1]) / 100) * contextSize)
  }
  const parsed = Number(threshold)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 55000
}

function extractCleanText(msg: any): string {
  const content = msg?.parts ?? msg?.content
  let rawText = ""

  if (typeof content === "string") {
    rawText = content
  } else if (Array.isArray(content)) {
    const firstText = content.find(
      (p) => typeof p === "string" || (p?.type === "text" && typeof p?.text === "string")
    )
    rawText = typeof firstText === "string" ? firstText : firstText?.text ?? ""
  }

  return rawText.replace(/^\s*<think>[\s\S]*?<\/think>\s*/i, "").trim()
}

function isSummaryCheckpoint(msg: any): boolean {
  const clean = extractCleanText(msg)
  if (clean) return clean.startsWith(SUMMARY_MARKER)
  return JSON.stringify(msg).includes(SUMMARY_MARKER)
}

function isManualTrigger(msg: any): boolean {
  const clean = extractCleanText(msg)
  if (clean) return clean.startsWith(MANUAL_TRIGGER_MARKER)
  return JSON.stringify(msg).includes(MANUAL_TRIGGER_MARKER)
}

/**
 * Computes exact active context tokens matching OpenCode's status bar:
 * uses real backend token usage from the last completed assistant message
 * + character estimation only for messages added after it.
 */
function getExactContextTokens(messages: any[], wasTrimmed: boolean): number {
  if (!wasTrimmed) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const info = messages[i]?.info ?? messages[i]
      const role = info?.role
      const t = info?.tokens

      if (role === "assistant" && t && typeof t === "object") {
        const input = Number(t.input || 0)
        const output = Number(t.output || 0)
        const cacheRead = Number(t.cache?.read ?? t.cachedInputTokens ?? 0)

        const promptTokens = input > 0 ? input + cacheRead : cacheRead
        const exactBase = promptTokens + output

        if (exactBase > 0) {
          let tailChars = 0
          for (let j = i + 1; j < messages.length; j++) {
            tailChars += JSON.stringify(messages[j]).length
          }
          return exactBase + Math.ceil(tailChars / CHARS_PER_TOKEN)
        }
      }
    }
  }

  return Math.ceil(JSON.stringify(messages).length / CHARS_PER_TOKEN) + SYSTEM_OVERHEAD_TOKENS
}

function buildCompactPrompt(): string {
  return [
    "SYSTEM NOTICE: Context compaction triggered. ALL previous messages (including the initial user prompt) will be WIPED and replaced solely by your visible response below.",
    "0. Skip planning—immediately emit `=== CONTEXT_SUMMARY_CHECKPOINT ===` as your very first visible tokens and fill out the four sections directly.",
    `1. Start your visible output strictly with the line: ${SUMMARY_MARKER}`,
    "2. Write a comprehensive, high-density technical checkpoint preserving ALL critical context so no details are lost after history wipe:",
    "   - ORIGINAL TASK (VERBATIM): Copy the exact initial user request and all explicit constraints/rules word-for-word (if a previous checkpoint exists, carry its ORIGINAL TASK forward unchanged).",
    "   - KEY CONTEXT & FINDINGS: Relevant code snippets, data structures, API contracts, architectural details, and discovered facts.",
    "   - COMPLETED (DO NOT REPEAT): Exact files already read/edited, commands run, and full outcomes/outputs of completed subtasks.",
    "   - NEXT REMAINING STEPS: List exact unfinished actions required to complete ORIGINAL TASK, or write `NONE` if and only if the entire ORIGINAL TASK is 100% solved.",
    "3. EXECUTION RULE (MANDATORY):",
    "   - If NEXT REMAINING STEPS is `NONE` (or requires no further tools, only final synthesis): write the final response right after the checkpoint and stop.",
    "   - Otherwise: you MUST invoke the required tool for step 1 right now at the end of this message to keep the session active. Your turn is NOT finished until the tool call is emitted."
  ].join("\n")
}

export default Plugin.define({
  id: "opencode-smart-cache-compact",
  async setup(context: any, pluginOptions?: any) {
    const projectDir = context?.directory || context?.location?.directory

    await context.session.hook("context", async (event: any) => {
      const messages = event?.messages
      if (!Array.isArray(messages) || messages.length === 0) return

      const opts = pluginOptions ?? context?.plugin?.options ?? context?.options ?? {}
      const threshold: number | string =
        opts.threshold ?? readThresholdFromConfig(projectDir) ?? DEFAULT_THRESHOLD

      const contextSize = event?.model?.limit?.context || FALLBACK_CONTEXT_SIZE
      const tokenLimit = resolveTokenLimit(threshold, contextSize)

      // 1. Find the latest assistant message starting strictly with the summary checkpoint
      let summaryIndex = -1
      for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        const role = msg?.role ?? msg?.info?.role
        if (role === "assistant" && isSummaryCheckpoint(msg)) {
          summaryIndex = i
          break
        }
      }

      // 2. Trim ALL old messages prior to the latest checkpoint (including the initial user message)
      let wasTrimmed = false
      if (summaryIndex > 0) {
        messages.splice(0, summaryIndex)
        wasTrimmed = true
      }

      const lastMsg = messages[messages.length - 1]
      const lastRole = lastMsg?.role ?? lastMsg?.info?.role
      const lastStr = JSON.stringify(lastMsg)
      const isPendingTool =
        lastRole === "assistant" &&
        (lastStr.includes('"tool-invocation"') ||
          lastStr.includes('"tool_use"') ||
          lastStr.includes('"status":"running"') ||
          lastStr.includes('"status":"pending"'))

      // 2.5 Check if a manual compaction trigger was emitted by the assistant
      const recentAssistant = [...messages]
        .slice(-2)
        .reverse()
        .find((m) => (m?.role ?? m?.info?.role) === "assistant")

      if (recentAssistant && isManualTrigger(recentAssistant) && !isPendingTool) {
        messages.push({
          role: "user",
          content: [{ type: "text", text: buildCompactPrompt() }]
        })
        return
      }

      // 3. Estimate total active tokens using exact OpenCode token telemetry
      const totalTokens = getExactContextTokens(messages, wasTrimmed)

      // 4. Append a clean user checkpoint instruction when threshold is reached (and no tool call is mid-flight)
      if (totalTokens >= tokenLimit && !isPendingTool) {
        messages.push({
          role: "user",
          content: [{ type: "text", text: buildCompactPrompt() }]
        })
      }
    })
  }
})
