import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const DEFAULT_THRESHOLD: number | string = "80%";
const FALLBACK_CONTEXT_SIZE = 100000;
const SYSTEM_OVERHEAD_TOKENS = 9000;
const CHARS_PER_TOKEN = 2.4;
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
 * Extracts full text representation of a message, including tool inputs/outputs
 * so token estimation accurately reflects large file reads and bash outputs.
 */
function extractMessageText(msg: any, skipReasoning = false): string {
  if (!msg) return "";
  const content = msg.parts ?? msg.content;

  if (typeof content === "string") {
    return skipReasoning
      ? content.replace(/^<think>[\s\S]*?<\/think>\s*/i, "")
      : content;
  }

  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (!part) return "";
        if (typeof part === "string") {
          return skipReasoning
            ? part.replace(/^<think>[\s\S]*?<\/think>\s*/i, "")
            : part;
        }

        const pType = part.type;
        if (skipReasoning && (pType === "reasoning" || pType === "thinking")) {
          return "";
        }

        if (pType === "text" && typeof part.text === "string") {
          return skipReasoning
            ? part.text.replace(/^<think>[\s\S]*?<\/think>\s*/i, "")
            : part.text;
        }

        if (pType === "reasoning" || pType === "thinking") {
          return typeof part.text === "string"
            ? part.text
            : typeof part.thinking === "string"
            ? part.thinking
            : "";
        }

        // OpenCode V2 tool parts: { type: "tool", tool: "...", state: { input, output, error } }
        if (
          pType === "tool" ||
          pType === "tool-invocation" ||
          pType === "tool-result" ||
          pType === "tool_use" ||
          pType === "tool_result"
        ) {
          if (skipReasoning) return "";
          const chunks: string[] = [];
          if (part.tool) chunks.push(String(part.tool));
          if (part.name) chunks.push(String(part.name));
          const state = part.state ?? part;
          if (state.input !== undefined) {
            chunks.push(typeof state.input === "string" ? state.input : JSON.stringify(state.input));
          }
          if (state.output !== undefined) {
            chunks.push(typeof state.output === "string" ? state.output : JSON.stringify(state.output));
          }
          if (state.content !== undefined) {
            chunks.push(typeof state.content === "string" ? state.content : JSON.stringify(state.content));
          }
          if (state.error !== undefined) {
            chunks.push(String(state.error));
          }
          return chunks.join("\n");
        }

        // Fallback for any other structured part
        if (!skipReasoning && typeof part === "object") {
          return JSON.stringify(part);
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }

  return "";
}

/**
 * Computes accurate active context tokens using server-reported usage from the last
 * completed assistant message plus char-based estimation for subsequent messages.
 */
function estimateTotalTokens(messages: any[], event: any): number {
  let lastUsageIndex = -1;
  let baseTokens = 0;

  for (let i = messages.length - 1; i >= 0; i--) {
    const info = messages[i]?.info ?? messages[i];
    const tokens = info?.tokens;
    if (tokens && typeof tokens === "object") {
      const input = Number(tokens.input || 0);
      const output = Number(tokens.output || 0);
      const reasoning = Number(tokens.reasoning || 0);
      const cacheRead = Number(tokens.cache?.read || 0);
      const sum = input + output + reasoning + cacheRead;
      if (sum > 0) {
        lastUsageIndex = i;
        baseTokens = sum;
        break;
      }
    }
  }

  // If we have exact usage from the backend, only estimate messages appended after it
  if (lastUsageIndex >= 0) {
    let tailChars = 0;
    for (let i = lastUsageIndex + 1; i < messages.length; i++) {
      tailChars += extractMessageText(messages[i], false).length;
    }
    return baseTokens + Math.ceil(tailChars / CHARS_PER_TOKEN);
  }

  // Fallback before the first assistant response
  const systemChars = Array.isArray(event?.system)
    ? event.system.join("\n").length
    : 0;
  const msgChars = messages.reduce((acc, msg) => acc + extractMessageText(msg, false).length, 0);
  const overhead = systemChars > 0 ? 0 : SYSTEM_OVERHEAD_TOKENS;
  return Math.ceil((msgChars + systemChars) / CHARS_PER_TOKEN) + overhead;
}

/**
 * Builds a user message compatible with both OpenCode V2 ({ info, parts }) and flat ({ role, content }) schemas.
 */
function buildUserMessage(messages: any[], text: string): any {
  const usesInfoWrapper = messages.some((m) => m && typeof m.info === "object" && m.info !== null);
  if (!usesInfoWrapper) {
    return {
      role: "user",
      content: [{ type: "text", text }],
    };
  }

  const refUser = [...messages].reverse().find((m) => (m?.info?.role ?? m?.role) === "user")?.info ?? {};
  const msgId = `msg_compact_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const partId = `prt_compact_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  return {
    info: {
      id: msgId,
      sessionID: refUser.sessionID ?? "default",
      role: "user",
      time: { created: Date.now() },
      ...(refUser.agent ? { agent: refUser.agent } : {}),
      ...(refUser.model ? { model: refUser.model } : {}),
    },
    parts: [
      {
        id: partId,
        sessionID: refUser.sessionID ?? "default",
        messageID: msgId,
        type: "text",
        text,
      },
    ],
  };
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
      const contextSize =
        event?.model?.limit?.context || ctx?.model?.limit?.context || FALLBACK_CONTEXT_SIZE;
      const tokenLimit = resolveTokenLimit(threshold, contextSize);

      // 1. Find the latest checkpoint strictly at the beginning of an assistant response
      let summaryIndex = -1;
      for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i];
        const role = msg?.info?.role ?? msg?.role;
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
        const firstRole = messages[0]?.info?.role ?? messages[0]?.role;
        const startIndex = firstRole === "system" ? 1 : 0;

        if (summaryIndex > startIndex) {
          const prevMsg = messages[summaryIndex - 1];
          const prevRole = prevMsg?.info?.role ?? prevMsg?.role;
          const prevText = extractMessageText(prevMsg, false);

          if (prevRole === "user" && prevText.length < 1500 && summaryIndex - 1 >= startIndex) {
            messages.splice(startIndex, summaryIndex - 1 - startIndex);
            summaryIndex = startIndex + 1;
          } else {
            messages.splice(
              startIndex,
              summaryIndex - startIndex,
              buildUserMessage(messages, "Resume task from the latest technical checkpoint:")
            );
            summaryIndex = startIndex + 1;
          }
        }
      }

      // 3. Estimate active context size using real backend token usage + tool payload lengths
      const totalTokens = estimateTotalTokens(messages, event);

      if (totalTokens < tokenLimit) return;

      // 4. Prevent duplicate compaction notices at the tail of the message queue
      const lastMsg = messages[messages.length - 1];
      const lastRole = lastMsg?.info?.role ?? lastMsg?.role;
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

      messages.push(buildUserMessage(messages, compactPrompt));
    });
  },
};
