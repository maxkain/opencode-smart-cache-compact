import { Plugin } from "@opencode/plugin"
import { readFileSync, existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const DEFAULT_THRESHOLD: number | string = "80%"
const FALLBACK_CONTEXT_SIZE = 100000
const SYSTEM_OVERHEAD_TOKENS = 7000
const CHARS_PER_TOKEN = 4.0
const SUMMARY_MARKER = "[CONTEXT_SUMMARY_CHECKPOINT]"
const SUMMARY_END_MARKER = SUMMARY_MARKER.replace("[", "[/")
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

function isSummaryCheckpoint(msg: any): boolean {
  if (!msg) return false
  return JSON.stringify(msg).includes(SUMMARY_MARKER)
}

function isManualTrigger(msg: any): boolean {
  if (!msg) return false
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
    "SYSTEM NOTICE: Context limit reached. Output a dense, lossless visible checkpoint in `content` (max ~500 words) AND invoke the next tool in this single turn.",
    `1. Reasoning (\`<think>\`): Brief (under 100 words) to verify the exact initial task, critical findings, and next tool call. NEVER write \`${SUMMARY_MARKER}\` or draft the summary inside \`<think>\`—thinking is discarded!`,
    `2. Visible text (\`content\`): REQUIRED—output the block starting with \`${SUMMARY_MARKER}\` on line 1, and put TWO newlines (a completely blank line) after the last item of \`## NEXT REMAINING STEPS\` so \`${SUMMARY_END_MARKER}\` sits flush-left outside any list:`,
    "",
    SUMMARY_MARKER,
    "## ORIGINAL TASK (VERBATIM)",
    "[Exact initial task and all explicit user constraints word-for-word; carry forward unchanged from any prior checkpoint]",
    "",
    "## KEY CONTEXT & FINDINGS",
    "[Dense bullets: exact file paths, line numbers, API signatures/schemas, root causes, and user decisions—keep critical technical facts, NO multi-line code dumps]",
    "",
    "## COMPLETED (DO NOT REPEAT)",
    "[Dense bullets of verified finished work: exact files modified/created, commands run, and confirmed results—treat this section as ground truth after resume; do NOT re-read or re-verify these items]",
    "",
    "## NEXT REMAINING STEPS",
    "1. [Immediate action 1 — execute directly without re-checking COMPLETED items]",
    "2. [Action 2]",
    "",
    SUMMARY_END_MARKER,
    "",
    `3. Tool call (\`tool_calls\`): ONLY AFTER writing \`${SUMMARY_END_MARKER}\` in visible \`content\`, emit the tool call for step 1 of \`NEXT REMAINING STEPS\` in this same turn (unless \`NEXT REMAINING STEPS\` is \`NONE\`).`
  ].join("\n")
}

export default Plugin.define({
  id: "opencode-smart-cache-compact",
  async setup(context: any, pluginOptions?: any) {
    const projectDir = context?.location?.directory || context?.directory
    const compactTriggeredSessions = new Set<string>()
    const streamBuffers = new Map<string, string>()
    const lastCompactionTime = new Map<string, number>()

    await context.session.hook("context", async (event: any) => {
      const messages = event?.messages
      if (!Array.isArray(messages) || messages.length === 0) return

      const sessionID =
        event?.sessionID ??
        messages[messages.length - 1]?.info?.sessionID ??
        messages[messages.length - 1]?.sessionID

      const opts = pluginOptions ?? context?.plugin?.options ?? context?.options ?? {}
      const threshold: number | string =
        opts.threshold ?? readThresholdFromConfig(projectDir) ?? DEFAULT_THRESHOLD

      const contextSize = event?.model?.limit?.context || FALLBACK_CONTEXT_SIZE
      const tokenLimit = resolveTokenLimit(threshold, contextSize)

      // 1. Find the latest assistant checkpoint message
      let summaryIndex = -1
      for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        const role = msg?.role ?? msg?.info?.role
        if (role === "assistant" && isSummaryCheckpoint(msg)) {
          summaryIndex = i
          break
        }
      }

      // 2. Trim ALL old messages prior to the latest checkpoint
      let wasTrimmed = false
      if (summaryIndex > 0) {
        messages.splice(0, summaryIndex)
        wasTrimmed = true
      }

      // 2.5 Never compact again until at least 4 new messages (2 full turns) happen after the checkpoint
      if (summaryIndex !== -1 && messages.length < 5) {
        return
      }

      // Clean up any trailing duplicate SUMMARY_MARKER emitted by the model
      if (messages[0] && Array.isArray(messages[0].parts)) {
        for (const p of messages[0].parts) {
          if (typeof p?.text === "string") {
            const firstIdx = p.text.indexOf(SUMMARY_MARKER)
            if (firstIdx !== -1) {
              const secondIdx = p.text.indexOf(SUMMARY_MARKER, firstIdx + SUMMARY_MARKER.length)
              if (secondIdx !== -1) {
                p.text = p.text.slice(0, secondIdx).trimEnd()
              }
            }
          }
        }
      }

      const now = Date.now()
      const lastTime = sessionID ? lastCompactionTime.get(sessionID) ?? 0 : 0
      if (now - lastTime < 15000) {
        return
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

      // 3. Check for manual compaction trigger
      const recentAssistant = [...messages]
        .slice(-2)
        .reverse()
        .find((m) => (m?.role ?? m?.info?.role) === "assistant")

      if (recentAssistant && isManualTrigger(recentAssistant) && !isPendingTool) {
        if (sessionID) {
          compactTriggeredSessions.add(sessionID)
          lastCompactionTime.set(sessionID, now)
        }
        messages.push({
          role: "user",
          content: [{ type: "text", text: buildCompactPrompt() }],
        })
        return
      }

      // 4. Trigger automatic compaction when token threshold is reached
      const totalTokens = getExactContextTokens(messages, wasTrimmed)

      if (totalTokens >= tokenLimit && !isPendingTool) {
        if (sessionID) {
          compactTriggeredSessions.add(sessionID)
          lastCompactionTime.set(sessionID, now)
        }
        messages.push({
          role: "user",
          content: [{ type: "text", text: buildCompactPrompt() }],
        })
      }
    })

    const resumePrimarySession = async (sid: string, bufferedText: string) => {
      // Do NOT auto-prompt child subagent sessions
      try {
        const sessionInfo = await context.session.get({ sessionID: sid })
        if (sessionInfo?.parentID) return
      } catch {}

      // Skip ONLY if the model explicitly finished all remaining steps
      if (/NEXT REMAINING STEPS[\s:*`#-]*NONE\b/i.test(bufferedText)) return

      await new Promise((r) => setTimeout(r, 400))
      try {
        await context.session.prompt({
          sessionID: sid,
          text: "Continue executing NEXT REMAINING STEPS.",
        })
      } catch {
        await new Promise((r) => setTimeout(r, 800))
        try {
          await context.session.prompt({
            sessionID: sid,
            text: "Continue executing NEXT REMAINING STEPS.",
          })
        } catch {}
      }
    }

    const controller = new AbortController()
    ;(async () => {
      while (!controller.signal.aborted) {
        try {
          const stream = context.event.subscribe({
            signal: controller.signal,
          })

          for await (const ev of stream) {
            const data = ev?.data ?? {}
            const sid: string | undefined = data.sessionID ?? data.session?.id

            if (!sid || !compactTriggeredSessions.has(sid)) continue

            if (ev?.type !== "session.execution.succeeded") {
              const part = data.part ?? data
              if (part?.type !== "reasoning" && data.field !== "reasoning") {
                if (typeof part?.text === "string" && part.text.length > 0) {
                  streamBuffers.set(sid, part.text)
                } else if (typeof data.delta === "string" && data.delta.length > 0) {
                  streamBuffers.set(sid, (streamBuffers.get(sid) ?? "") + data.delta)
                }
              }
              continue
            }

            compactTriggeredSessions.delete(sid)
            const bufferedText = streamBuffers.get(sid) ?? ""
            streamBuffers.delete(sid)

            void resumePrimarySession(sid, bufferedText)
          }
        } catch {
          if (controller.signal.aborted) break
          await new Promise((r) => setTimeout(r, 500))
        }
      }
    })()

    return () => controller.abort()
  },
})
