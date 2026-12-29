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
    "SYSTEM NOTICE: Context limit reached. All prior messages will be wiped and replaced solely by your visible output below.",
    "CRITICAL INSTRUCTION FOR REASONING MODELS: Do NOT draft, outline, or rehearse the summary inside your `<think>` / reasoning block. Keep internal reasoning empty, and stream the filled template directly into your visible response.",
    "Fill in the exact template below starting on line 1 with zero preamble and zero tool calls:",
    "",
    SUMMARY_MARKER,
    "## ORIGINAL TASK (VERBATIM)",
    "[Copy the exact initial user prompt and explicit constraints word-for-word; if a previous checkpoint exists, copy its ORIGINAL TASK unchanged]",
    "",
    "## KEY CONTEXT & FINDINGS",
    "[Concrete file paths, line numbers, code snippets, data structures, API contracts, and verified facts]",
    "",
    "## COMPLETED (DO NOT REPEAT)",
    "[Exact files read/edited, commands run, and full outcomes of finished subtasks]",
    "",
    "## NEXT REMAINING STEPS",
    "[Numbered list of exact unfinished actions required to complete ORIGINAL TASK, or write `NONE` if 100% solved]"
  ].join("\n")
}

export default Plugin.define({
  id: "opencode-smart-cache-compact",
  async setup(context: any, pluginOptions?: any) {
    const projectDir = context?.directory || context?.location?.directory
    const compactTriggeredSessions = new Set<string>()
    const latestSessionMeta = new Map<string, { agent?: string; model?: any }>()
    const textPartsById = new Map<string, string>()

    await context.session.hook("context", async (event: any) => {
      const messages = event?.messages
      if (!Array.isArray(messages) || messages.length === 0) return

      const sessionID =
        event?.sessionID ??
        messages[messages.length - 1]?.info?.sessionID ??
        messages[messages.length - 1]?.sessionID

      if (sessionID) {
        const lastInfo = messages[messages.length - 1]?.info ?? messages[messages.length - 1]
        latestSessionMeta.set(sessionID, {
          agent: lastInfo?.agent ?? event?.agent,
          model: lastInfo?.model ?? event?.model,
        })
      }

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
        if (sessionID) compactTriggeredSessions.add(sessionID)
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
        if (sessionID) compactTriggeredSessions.add(sessionID)
        messages.push({
          role: "user",
          content: [{ type: "text", text: buildCompactPrompt() }]
        })
      }
    })

    const controller = new AbortController()
    ;(async () => {
      try {
        const sub = context.event.subscribe({
          signal: controller.signal,
          types: ["message.part.updated", "message.part.delta", "session.execution.succeeded"],
        })

        for await (const ev of sub) {
          const type = ev?.type
          const data = ev?.data ?? {}
          const sid = data?.sessionID

          // Track visible text parts (strictly ignoring reasoning/thinking)
          if (type === "message.part.updated" || type === "message.part.delta") {
            const part = data?.part ?? data
            if (part?.type === "reasoning" || data?.field === "reasoning") continue

            const partId = String(part?.id ?? data?.partID ?? "")
            if (partId) {
              if (typeof part?.text === "string") {
                textPartsById.set(partId, part.text)
              } else if (typeof data?.delta === "string") {
                textPartsById.set(partId, (textPartsById.get(partId) ?? "") + data.delta)
              }
            }
          }

          // When session finishes generating the checkpoint, send continuation prompt
          if (type === "session.execution.succeeded" && sid && compactTriggeredSessions.has(sid)) {
            compactTriggeredSessions.delete(sid)

            // Check if the generated checkpoint explicitly states `NEXT REMAINING STEPS: NONE`
            let latestText = ""
            for (const txt of textPartsById.values()) {
              if (txt.includes(SUMMARY_MARKER)) latestText = txt
            }
            textPartsById.clear()

            const isFullyDone =
              latestText.includes("NEXT REMAINING STEPS") &&
              /NEXT REMAINING STEPS[\s:*`#-]*NONE\b/i.test(latestText)

            if (isFullyDone) continue

            // Brief pause so OpenCode finishes tearing down the previous execution lock
            await new Promise((r) => setTimeout(r, 250))

            const meta = latestSessionMeta.get(sid)
            const continueText = "Continue executing NEXT REMAINING STEPS."

            try {
              await context.session.prompt({
                sessionID: sid,
                ...(meta?.agent ? { agent: meta.agent } : {}),
                ...(meta?.model ? { model: meta.model } : {}),
                parts: [{ type: "text", text: continueText }],
              })
            } catch {
              try {
                await context.session.prompt({
                  sessionID: sid,
                  text: continueText,
                  ...(meta?.agent ? { agent: meta.agent } : {}),
                  ...(meta?.model ? { model: meta.model } : {}),
                })
              } catch {}
            }
          }
        }
      } catch {}
    })()

    return () => controller.abort()
  }
})
