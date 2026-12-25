import { Plugin } from "@opencode/plugin"
import { readFileSync, existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

// a fixed token count (e.g. 55000) or a percentage string (e.g. "55%")
const DEFAULT_THRESHOLD: number | string = "80%"
const FALLBACK_CONTEXT_SIZE = 100000
const SYSTEM_OVERHEAD_TOKENS = 4000
const CHARS_PER_TOKEN = 2.2
const SUMMARY_MARKER = "=== CONTEXT_SUMMARY_CHECKPOINT ==="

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

      // 1. Find the latest assistant message containing the summary checkpoint
      let summaryIndex = -1
      for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        const role = msg?.role ?? msg?.info?.role
        if (role === "assistant" && JSON.stringify(msg).includes(SUMMARY_MARKER)) {
          summaryIndex = i
          break
        }
      }

      // 2. Trim ALL old messages prior to the latest checkpoint (including the initial message)
      if (summaryIndex > 0) {
        messages.splice(0, summaryIndex)
      }
      
      // 3. Estimate total active tokens (messages + system/MCP overhead)
      const messageTokens = Math.ceil(JSON.stringify(messages).length / CHARS_PER_TOKEN)
      const totalTokens = messageTokens + SYSTEM_OVERHEAD_TOKENS

      // 4. Append a clean user checkpoint instruction when threshold is reached
      if (totalTokens >= tokenLimit) {
        const compactPrompt = [
          "SYSTEM NOTICE: Context memory limit reached. All previous messages (including the initial user prompt) will be WIPED and replaced solely by your summary below.",
          `1. Start your response strictly with the line: ${SUMMARY_MARKER}`,
          "2. Write a detailed technical summary preserving all concrete facts (goal, key findings, exact file paths, line numbers, function/class names, errors, and exact remaining steps) without fluff.",
          "3. Right after the summary, continue executing any active tasks if there are any right now (otherwise wait or conclude as appropriate)."
        ].join("\n")

        messages.push({
          role: "user",
          content: [{ type: "text", text: compactPrompt }]
        })
      }
    })
  }
})
