import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const DEFAULT_THRESHOLD: number | string = "80%";
const FALLBACK_CONTEXT_SIZE = 100000;
const SYSTEM_OVERHEAD_TOKENS = 4000;
const CHARS_PER_TOKEN = 2.5;
const SUMMARY_MARKER = "=== CONTEXT_SUMMARY_CHECKPOINT ===";
const COMPACT_NOTICE_PREFIX = "SYSTEM NOTICE: Context memory limit reached.";
const PLUGIN_ID = "opencode-smart-cache-compact";

function stripJsonComments(jsonc: string): string {
  return jsonc.replace(
    /\\"|"(?:\\"|[^"])*"|(\/\/.*|\/\*[\s\S]*?\*\/)/g,
    (match, comment) => (comment ? "" : match)
  );
}

/**
 * Extracts message text, optionally stripping thinking/reasoning blocks when checking for checkpoints.
 */
function extractMessageText(msg: any, skipReasoning = false): string {
  if (!msg) return "";
  const content = msg.content ?? msg.parts;
  if (typeof content === "string") {
    return skipReasoning
      ? content.replace(/^<think>[\s\S]*?<\/think>\s*/i, "")
      : content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") {
          return skipReasoning
            ? part.replace(/^<think>[\s\S]*?<\/think>\s*/i, "")
            : part;
        }
        if (skipReasoning && (part?.type === "reasoning" || part?.type === "thinking")) {
          return "";
        }
        if (part?.type === "text" && typeof part.text === "string") {
          return skipReasoning
            ? part.text.replace(/^<think>[\s\S]*?<\/think>\s*/i, "")
            : part.text;
        }
        return "";
      })
      .join("\n");
  }
  return "";
}

function readThresholdFromConfig(projectDir?: string): number | string | undefined {
  const paths = [
    projectDir ? join(projectDir, "opencode.jsonc") : "",
    projectDir ? join(projectDir, "opencode.json") : "",
    join(homedir(), ".config", "opencode", "opencode.jsonc"),
    join(homedir(), ".config", "opencode", "opencode.json"),
  ].filter(Boolean);

  for (const p of paths) {
    try {
      if (!existsSync(p)) continue;
      const raw = readFileSync(p, "utf-8");
      const cleanJson = stripJsonComments(raw).replace(/,\s*([}\]])/g, "$1");
      const config = JSON.parse(cleanJson);

      const pluginsSection = config?.plugins ?? config?.plugin;
      let pluginCfg: any;

      if (Array.isArray(pluginsSection)) {
        const objEntry = pluginsSection.find(
          (item) =>
            item &&
            typeof item === "object" &&
            !Array.isArray(item) &&
            typeof item.package === "string" &&
            item.package.includes(PLUGIN_ID)
        );
        if (objEntry?.options) {
          pluginCfg = objEntry.options;
        } else {
          const tupleEntry = pluginsSection.find(
            (item) => Array.isArray(item) && item[0] === PLUGIN_ID
          );
          pluginCfg = tupleEntry?.[1];
        }
      } else if (pluginsSection && typeof pluginsSection === "object") {
        pluginCfg = pluginsSection[PLUGIN_ID];
      }

      if (
        pluginCfg &&
        (typeof pluginCfg.threshold === "number" || typeof pluginCfg.threshold === "string")
      ) {
        return pluginCfg.threshold;
      }
    } catch {
      // Ignore malformed JSON and fall back to the next config path
    }
  }
  return undefined;
}

function resolveTokenLimit(threshold: number | string, contextSize: number): number {
  if (typeof threshold === "number" && Number.isFinite(threshold) && threshold > 0) {
    return threshold;
  }
  const match = String(threshold).trim().match(/^(\d+(?:\.\d+)?)%$/);
  if (match) {
    return Math.floor((parseFloat(match[1]) / 100) * contextSize);
  }
  const parsed = Number(threshold);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : Math.floor(contextSize * 0.8);
}

export default {
  id: PLUGIN_ID,
  async setup(ctx: any) {
    const projectDir = ctx?.location?.directory ?? ctx?.directory;

    await ctx.session.hook("context", async (event: any) => {
      const messages = event?.messages;
      if (!Array.isArray(messages) || messages.length === 0) return;

      const threshold: number | string =
        ctx?.options?.threshold ?? readThresholdFromConfig(projectDir) ?? DEFAULT_THRESHOLD;
      const contextSize = event?.model?.limit?.context || FALLBACK_CONTEXT_SIZE;
      const tokenLimit = resolveTokenLimit(threshold, contextSize);

      // 1. Find the latest checkpoint strictly at the beginning of an assistant response
      let summaryIndex = -1;
      for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i];
        const role = msg?.role ?? msg?.info?.role;
        if (role === "assistant") {
          const text = extractMessageText(msg, true).trim();
          if (text.startsWith(SUMMARY_MARKER)) {
            summaryIndex = i;
            break;
          }
        }
      }

      // 2. Trim history prior to the checkpoint while preserving system prompt and valid role order (user -> assistant)
      if (summaryIndex > 0) {
        const firstRole = messages[0]?.role ?? messages[0]?.info?.role;
        const startIndex = firstRole === "system" ? 1 : 0;

        if (summaryIndex > startIndex) {
          const prevMsg = messages[summaryIndex - 1];
          const prevRole = prevMsg?.role ?? prevMsg?.info?.role;
          const prevText = extractMessageText(prevMsg, false);

          if (prevRole === "user" && prevText.length < 500 && summaryIndex - 1 >= startIndex) {
            messages.splice(startIndex, summaryIndex - 1 - startIndex);
            summaryIndex = startIndex + 1;
          } else {
            messages.splice(startIndex, summaryIndex - startIndex, {
              role: "user",
              content: [{ type: "text", text: "Resume task from the latest technical checkpoint:" }],
            });
            summaryIndex = startIndex + 1;
          }
        }
      }

      // 3. Estimate active context size from message text and system prompts
      const systemChars = Array.isArray(event?.system)
        ? event.system.join("\n").length
        : 0;
      const msgChars = messages.reduce((acc, msg) => acc + extractMessageText(msg, false).length, 0);
      const totalTokens =
        Math.ceil((msgChars + systemChars) / CHARS_PER_TOKEN) + SYSTEM_OVERHEAD_TOKENS;

      if (totalTokens < tokenLimit) return;

      // 4. Prevent duplicate compaction notices at the tail of the message queue
      const lastMsg = messages[messages.length - 1];
      const lastRole = lastMsg?.role ?? lastMsg?.info?.role;
      if (lastRole === "user" && extractMessageText(lastMsg, false).includes(COMPACT_NOTICE_PREFIX)) {
        return;
      }

      // 5. Prevent infinite compaction loops if the checkpoint itself exceeds the token limit
      const messagesAfterSummary =
        summaryIndex >= 0 ? messages.length - 1 - summaryIndex : messages.length;
      if (summaryIndex >= 0 && messagesAfterSummary < 2) {
        return;
      }

      const compactPrompt = [
        `${COMPACT_NOTICE_PREFIX} All previous messages (including the initial user prompt) will be WIPED and replaced solely by your summary below.`,
        `1. Start your response strictly with the line: ${SUMMARY_MARKER}`,
        "2. Write a detailed technical summary preserving all concrete facts (goal, key findings, exact file paths, line numbers, function/class names, errors, and exact remaining steps) without fluff.",
        "3. Right after the summary, continue executing any active tasks if there are any right now (otherwise wait or conclude as appropriate).",
      ].join("\n");

      messages.push({
        role: "user",
        content: [{ type: "text", text: compactPrompt }],
      });
    });
  },
};
