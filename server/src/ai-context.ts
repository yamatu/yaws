import type { AIConfig } from "./ai-profiles.js";

export type ModelLimits = {
  contextWindow: number;
  maxOutputTokens: number;
  /** Safe input token budget after reserving output tokens and safety margin. */
  inputBudget: number;
};

/**
 * Estimates context window & output limits for a configured model.
 * Priority: explicit profile override → official catalog limits → model-name
 * heuristics → conservative 64k default (safe for CJK workloads).
 */
export function resolveModelLimits(
  config: Pick<AIConfig, "model" | "contextWindow" | "maxOutputTokens">,
  catalog?: { contextWindow?: number; maxTokens?: number } | null,
): ModelLimits {
  let contextWindow = 64_000;
  let rawMaxOutput = 8_192;

  if (catalog?.contextWindow && catalog.contextWindow >= 4096) {
    contextWindow = catalog.contextWindow;
    if (catalog.maxTokens && catalog.maxTokens >= 256) {
      rawMaxOutput = catalog.maxTokens;
    }
  } else {
    const m = String(config.model ?? "").toLowerCase();
    if (/gemini[-_ ]?(2|3|4|1\.5)/i.test(m)) {
      contextWindow = 1_000_000;
      rawMaxOutput = 16_384;
    } else if (/claude[-_ ]?(3|4|sonnet|opus|haiku)/i.test(m)) {
      contextWindow = 200_000;
      rawMaxOutput = 16_384;
    } else if (/gpt-4\.1|gpt-5/i.test(m)) {
      contextWindow = 400_000;
      rawMaxOutput = 16_384;
    } else if (/gpt-4o|o1|o3|o4|codex/i.test(m)) {
      contextWindow = 128_000;
      rawMaxOutput = 16_384;
    } else if (/deepseek/i.test(m)) {
      contextWindow = /r1|reasoner|v3|chat/i.test(m) ? 64_000 : 64_000;
      rawMaxOutput = 8_192;
    } else if (/kimi|moonshot-v1-128k|k2/i.test(m)) {
      contextWindow = 128_000;
      rawMaxOutput = 8_192;
    } else if (/qwen|glm-4|llama-3|mistral|minimax|doubao|hunyuan/i.test(m)) {
      contextWindow = 128_000;
      rawMaxOutput = 8_192;
    } else if (/32k/i.test(m)) {
      contextWindow = 32_000;
      rawMaxOutput = 4_096;
    } else if (/16k/i.test(m)) {
      contextWindow = 16_000;
      rawMaxOutput = 4_096;
    } else if (/8k/i.test(m)) {
      contextWindow = 8_192;
      rawMaxOutput = 2_048;
    }
  }

  if (config.contextWindow && config.contextWindow >= 4096) {
    contextWindow = config.contextWindow;
  }
  if (config.maxOutputTokens && config.maxOutputTokens >= 256) {
    rawMaxOutput = config.maxOutputTokens;
  }

  // Never let an overly huge catalog `maxTokens` (e.g. 128k on a 200k window)
  // starve the input budget.
  const maxOutputTokens = Math.max(
    1024,
    Math.min(rawMaxOutput, Math.floor(contextWindow * 0.25), 16_384),
  );
  const inputBudget = Math.max(
    4096,
    Math.floor((contextWindow - maxOutputTokens) * 0.9),
  );
  return { contextWindow, maxOutputTokens, inputBudget };
}

/**
 * Multi-script token estimator calibrated for Chinese + English + code/JSON.
 * Runs in O(n) with zero external tokenizer dependencies.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let tokens = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    // Surrogate pair (emoji / rare CJK extension) -> ~2 tokens per code point
    if (code >= 0xd800 && code <= 0xdbff) {
      tokens += 2.0;
      i += 1;
      continue;
    }
    // CJK Unified Ideographs, punctuation, Kana, Hangul, Fullwidth forms
    if (
      (code >= 0x3000 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      tokens += 1.45;
    } else if (code > 127) {
      tokens += 1.1;
    } else if (
      code === 123 || // {
      code === 125 || // }
      code === 91 || // [
      code === 93 || // ]
      code === 34 || // "
      code === 58 || // :
      code === 44 || // ,
      code === 47 || // /
      code === 92 || // \
      code === 10 // \n
    ) {
      tokens += 0.45;
    } else {
      tokens += 0.28;
    }
  }
  return Math.ceil(tokens);
}

/** Head+tail slicing that preserves both starting context and trailing error lines. */
export function clipHeadTail(text: string, maxChars: number, tailRatio = 0.65): string {
  if (!text || text.length <= maxChars) return text;
  if (maxChars < 120) return `${text.slice(0, maxChars)}\n…(已截断)`;
  const notice = `\n\n…[中间省略 ${text.length - maxChars} 字符以防上下文溢出]…\n\n`;
  const avail = Math.max(40, maxChars - notice.length);
  const tailLen = Math.floor(avail * Math.min(0.85, Math.max(0.15, tailRatio)));
  const headLen = avail - tailLen;
  return `${text.slice(0, headLen)}${notice}${text.slice(text.length - tailLen)}`;
}

/**
 * Classifies upstream HTTP status + error body/message to detect context window
 * overflow across OpenAI, Anthropic, Gemini/Antigravity, DeepSeek, OpenRouter,
 * vLLM, Ollama, and relays.
 */
export function isContextOverflowError(status: number, raw: string): boolean {
  if (status !== 400 && status !== 413 && status !== 422 && status !== 500) {
    return false;
  }
  const text = String(raw ?? "").toLowerCase();
  if (status === 413 && (!text || /too large|limit|exceed|payload|request|token|context/.test(text))) {
    return true;
  }
  if (!text) return false;
  return (
    /context_length_exceeded/.test(text) ||
    /maximum context length/.test(text) ||
    /prompt is too long/.test(text) ||
    /input is too long/.test(text) ||
    /exceeds? (?:the )?(?:model'?s? )?(?:maximum )?context/.test(text) ||
    /context window/.test(text) && /(exceed|limit|too long|overflow|maximum)/.test(text) ||
    /input token count.*exceed/.test(text) ||
    /too many tokens/.test(text) ||
    /tokens? (?:exceed|exceeded|limit|maximum)/.test(text) && /(input|prompt|request|context|max_tokens)/.test(text) ||
    /input length and max_tokens exceed/.test(text) ||
    /request_too_large/.test(text) && /token|context|prompt|length/.test(text) ||
    /reduce the length of the messages/.test(text) ||
    /string_above_max_length/.test(text)
  );
}

const IMAGE_EST_TOKENS = 1400;
const STALE_IMAGE_NOTE = "[此前附带的图片已查看，后续轮次省略以节省上下文]";

function estimateContentPartTokens(part: any): number {
  if (!part || typeof part !== "object") return 0;
  if (part.type === "image_url" || part.type === "input_image" || part.type === "image") {
    return IMAGE_EST_TOKENS;
  }
  if (typeof part.text === "string") return estimateTokens(part.text);
  return estimateTokens(JSON.stringify(part));
}

export function estimateChatMessageTokens(msg: any): number {
  if (!msg || typeof msg !== "object") return 0;
  let total = 6;
  if (typeof msg.content === "string") {
    total += estimateTokens(msg.content);
  } else if (Array.isArray(msg.content)) {
    for (const part of msg.content) total += estimateContentPartTokens(part);
  }
  if (typeof msg.reasoning_content === "string") {
    total += estimateTokens(msg.reasoning_content);
  }
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      total += 12;
      total += estimateTokens(String(tc?.function?.name ?? ""));
      total += estimateTokens(String(tc?.function?.arguments ?? ""));
    }
  }
  if (msg.native && Array.isArray(msg.native.content)) {
    for (const block of msg.native.content) {
      if (block?.type === "thinking" && typeof block.thinking === "string") {
        total += estimateTokens(block.thinking);
      }
    }
  }
  return total;
}

export function estimateResponsesItemTokens(item: any): number {
  if (!item || typeof item !== "object") return 0;
  let total = 8;
  if (typeof item.content === "string") {
    total += estimateTokens(item.content);
  } else if (Array.isArray(item.content)) {
    for (const part of item.content) total += estimateContentPartTokens(part);
  }
  if (typeof item.arguments === "string") total += estimateTokens(item.arguments);
  if (typeof item.output === "string") total += estimateTokens(item.output);
  if (typeof item.encrypted_content === "string") {
    total += Math.ceil(item.encrypted_content.length / 4);
  }
  if (Array.isArray(item.summary)) {
    for (const s of item.summary) {
      if (typeof s?.text === "string") total += estimateTokens(s.text);
    }
  }
  return total;
}

export function estimateToolDefsTokens(tools: unknown[]): number {
  if (!Array.isArray(tools) || !tools.length) return 0;
  return estimateTokens(JSON.stringify(tools));
}

/** Demotes base64 image parts on a Chat Completions message to a lightweight note. */
function stripChatImages(msg: any): boolean {
  if (!Array.isArray(msg?.content)) return false;
  let changed = false;
  const next = msg.content.map((part: any) => {
    if (part?.type === "image_url" || part?.type === "image") {
      changed = true;
      return { type: "text", text: STALE_IMAGE_NOTE };
    }
    return part;
  });
  if (changed) msg.content = next;
  return changed;
}

/** Demotes base64 image parts on a Responses API input item. */
function stripResponsesImages(item: any): boolean {
  if (!Array.isArray(item?.content)) return false;
  let changed = false;
  const next = item.content.map((part: any) => {
    if (part?.type === "input_image" || part?.type === "image_url") {
      changed = true;
      return { type: "input_text", text: STALE_IMAGE_NOTE };
    }
    return part;
  });
  if (changed) item.content = next;
  return changed;
}

/** Compacts huge `write_file` payloads inside older tool call arguments. */
function foldToolCallArgs(rawArgs: string, maxChars: number): string {
  if (!rawArgs || rawArgs.length <= maxChars) return rawArgs;
  try {
    const parsed = JSON.parse(rawArgs);
    if (parsed && typeof parsed === "object" && typeof parsed.content === "string" && parsed.content.length > 600) {
      return JSON.stringify({
        ...parsed,
        content: `[已折叠，原文 ${parsed.content.length} 字符]`,
      });
    }
  } catch {
    // not valid JSON; leave untouched so provider doesn't reject malformed JSON args
  }
  return rawArgs;
}

/** Partition Chat Completions messages (after system) into atomic groups so
 *  trimming never separates `assistant.tool_calls` from its `role: "tool"` results. */
function groupChatMessages(items: any[]): any[][] {
  const groups: any[][] = [];
  let i = 0;
  while (i < items.length) {
    const msg = items[i];
    if (msg?.role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      const group = [msg];
      i++;
      while (i < items.length && items[i]?.role === "tool") {
        group.push(items[i]);
        i++;
      }
      groups.push(group);
      continue;
    }
    groups.push([msg]);
    i++;
  }
  return groups;
}

/** Partition Responses API input items into atomic groups so trimming never
 *  orphans `function_call_output` from its `function_call` / `reasoning`. */
function groupResponsesItems(items: any[]): any[][] {
  const groups: any[][] = [];
  let i = 0;
  while (i < items.length) {
    const item = items[i];
    if (item?.role === "user") {
      groups.push([item]);
      i++;
      continue;
    }
    // Group contiguous assistant / reasoning / function_call + matching function_call_output items.
    const group: any[] = [];
    while (i < items.length && items[i]?.role !== "user") {
      group.push(items[i]);
      i++;
    }
    if (group.length) groups.push(group);
  }
  return groups;
}

export type CompactResult = {
  estimatedTokens: number;
  compacted: boolean;
  droppedGroups: number;
};

/**
 * Multi-tier proactive & reactive compactor for Chat Completions `messages`
 * (also consumed by Anthropic & Official adapters via `toContext()`).
 * Preserves index 0 (`role: "system"`), the latest user message, and atomic
 * tool_call / tool_result pairs.
 */
export function compactChatMessages(
  messages: any[],
  opts: {
    inputBudget: number;
    fixedOverheadTokens: number;
    calibration?: number;
    /** 0.85 for proactive compaction, 0.6 / 0.4 for reactive overflow recovery. */
    targetRatio?: number;
    /** Demote images from user messages that have already been answered by an assistant turn. */
    demoteAnsweredImages?: boolean;
  },
): CompactResult {
  const cal = Math.max(0.7, Math.min(2.0, opts.calibration ?? 1));
  const targetTokens = Math.max(2048, Math.floor(opts.inputBudget * (opts.targetRatio ?? 0.86)));
  const hasSystem = messages.length > 0 && messages[0]?.role === "system";
  const systemMsg = hasSystem ? messages[0] : null;
  const body = hasSystem ? messages.slice(1) : messages.slice();

  let compacted = false;
  let droppedGroups = 0;

  // Tier 1: Demote images from user messages that already have an assistant reply after them.
  if (opts.demoteAnsweredImages !== false) {
    let seenAssistant = false;
    for (let i = body.length - 1; i >= 0; i--) {
      if (body[i]?.role === "assistant") seenAssistant = true;
      else if (seenAssistant && body[i]?.role === "user") {
        if (stripChatImages(body[i])) compacted = true;
      }
    }
  }

  const measure = (list: any[]) => {
    let t = opts.fixedOverheadTokens;
    if (systemMsg) t += estimateChatMessageTokens(systemMsg);
    for (const m of list) t += estimateChatMessageTokens(m);
    return Math.ceil(t * cal);
  };

  let est = measure(body);
  if (est <= targetTokens) {
    messages.splice(0, messages.length, ...(systemMsg ? [systemMsg] : []), ...body);
    return { estimatedTokens: est, compacted, droppedGroups };
  }

  // Tier 2: Shrink older tool outputs & fold huge write_file tool_call args (keep last 2 groups fresh).
  const groups = groupChatMessages(body);
  const keepFreshTail = 2;
  const toolMaxChars = (opts.targetRatio ?? 0.86) < 0.7 ? 600 : 1400;
  for (let g = 0; g < Math.max(0, groups.length - keepFreshTail); g++) {
    for (const msg of groups[g]) {
      if (msg?.role === "tool" && typeof msg.content === "string" && msg.content.length > toolMaxChars) {
        msg.content = clipHeadTail(msg.content, toolMaxChars, 0.65);
        compacted = true;
      }
      if (msg?.role === "assistant") {
        if (Array.isArray(msg.tool_calls)) {
          for (const tc of msg.tool_calls) {
            if (typeof tc?.function?.arguments === "string" && tc.function.arguments.length > 1500) {
              const folded = foldToolCallArgs(tc.function.arguments, 1500);
              if (folded !== tc.function.arguments) {
                tc.function.arguments = folded;
                compacted = true;
              }
            }
          }
        }
        // Strip old native thinking blocks once the round is older than the tail.
        if (msg.native) {
          delete msg.native;
          compacted = true;
        }
        if (typeof msg.reasoning_content === "string" && msg.reasoning_content.length > 400) {
          delete msg.reasoning_content;
          compacted = true;
        }
      }
    }
  }

  let flat = groups.flat();
  est = measure(flat);
  if (est <= targetTokens) {
    messages.splice(0, messages.length, ...(systemMsg ? [systemMsg] : []), ...flat);
    return { estimatedTokens: est, compacted, droppedGroups };
  }

  // Tier 3: Drop oldest atomic groups while preserving at least the last user message + latest group.
  const kept = [...groups];
  const lastUserGroupIdx = (() => {
    for (let i = kept.length - 1; i >= 0; i--) {
      if (kept[i].some((m) => m?.role === "user")) return i;
    }
    return kept.length - 1;
  })();

  let dropIdx = 0;
  while (kept.length > 2 && measure(kept.flat()) > targetTokens) {
    // Prefer dropping before the most recent user message; if already there, drop oldest non-latest group.
    const removableEnd = kept.length - 1;
    const candidate = dropIdx < lastUserGroupIdx - droppedGroups ? 0 : 0;
    if (candidate >= removableEnd) break;
    // Never drop the sole remaining user prompt if it's the only user message left.
    const userGroups = kept.filter((g) => g.some((m) => m?.role === "user")).length;
    if (userGroups <= 1 && kept[candidate].some((m) => m?.role === "user")) {
      if (kept.length <= 2) break;
      // Drop the oldest non-user group right after it instead.
      const alt = kept.findIndex((g, idx) => idx > 0 && idx < kept.length - 1 && !g.some((m) => m?.role === "user"));
      if (alt < 0) break;
      kept.splice(alt, 1);
      droppedGroups++;
      compacted = true;
      continue;
    }
    kept.splice(candidate, 1);
    droppedGroups++;
    dropIdx++;
    compacted = true;
  }

  // Insert a compact breadcrumb notice so the model knows earlier history was trimmed.
  if (droppedGroups > 0) {
    kept.unshift([
      {
        role: "user",
        content: `[系统提示：因对话上下文接近模型上限，已自动折叠最早的 ${droppedGroups} 组历史消息与工具输出。请基于剩余上下文继续完成当前任务。]`,
      },
    ]);
  }

  // Tier 4: If even the latest tool outputs are still gigantic, shrink them as a last resort.
  flat = kept.flat();
  if (measure(flat) > targetTokens) {
    for (const msg of flat) {
      if (msg?.role === "tool" && typeof msg.content === "string" && msg.content.length > 2000) {
        msg.content = clipHeadTail(msg.content, 2000, 0.7);
        compacted = true;
      } else if (msg?.role === "assistant" && typeof msg.content === "string" && msg.content.length > 6000) {
        msg.content = clipHeadTail(msg.content, 6000, 0.7);
        compacted = true;
      } else if (msg?.role === "user" && typeof msg.content === "string" && msg.content.length > 16000) {
        msg.content = clipHeadTail(msg.content, 16000, 0.7);
        compacted = true;
      }
    }
  }

  est = measure(flat);
  messages.splice(0, messages.length, ...(systemMsg ? [systemMsg] : []), ...flat);
  return { estimatedTokens: est, compacted, droppedGroups };
}

/**
 * Multi-tier proactive & reactive compactor for OpenAI Responses API `input` array.
 * Keeps `function_call` and `function_call_output` strictly paired.
 */
export function compactResponsesInput(
  input: any[],
  opts: {
    systemPrompt: string;
    inputBudget: number;
    fixedOverheadTokens: number;
    calibration?: number;
    targetRatio?: number;
    demoteAnsweredImages?: boolean;
  },
): CompactResult {
  const cal = Math.max(0.7, Math.min(2.0, opts.calibration ?? 1));
  const targetTokens = Math.max(2048, Math.floor(opts.inputBudget * (opts.targetRatio ?? 0.86)));
  const sysTokens = estimateTokens(opts.systemPrompt);
  const body = input.slice();
  let compacted = false;
  let droppedGroups = 0;

  if (opts.demoteAnsweredImages !== false) {
    let seenNonUser = false;
    for (let i = body.length - 1; i >= 0; i--) {
      if (body[i]?.role !== "user") seenNonUser = true;
      else if (seenNonUser) {
        if (stripResponsesImages(body[i])) compacted = true;
      }
    }
  }

  const measure = (list: any[]) => {
    let t = opts.fixedOverheadTokens + sysTokens;
    for (const item of list) t += estimateResponsesItemTokens(item);
    return Math.ceil(t * cal);
  };

  let est = measure(body);
  if (est <= targetTokens) {
    input.splice(0, input.length, ...body);
    return { estimatedTokens: est, compacted, droppedGroups };
  }

  const groups = groupResponsesItems(body);
  const keepFreshTail = 2;
  const toolMaxChars = (opts.targetRatio ?? 0.86) < 0.7 ? 600 : 1400;
  for (let g = 0; g < Math.max(0, groups.length - keepFreshTail); g++) {
    groups[g] = groups[g].filter((item) => {
      // Strip encrypted reasoning blocks from older completed rounds to reclaim tokens.
      if (item?.type === "reasoning") {
        compacted = true;
        return false;
      }
      return true;
    });
    for (const item of groups[g]) {
      if (item?.type === "function_call_output" && typeof item.output === "string" && item.output.length > toolMaxChars) {
        item.output = clipHeadTail(item.output, toolMaxChars, 0.65);
        compacted = true;
      }
      if (item?.type === "function_call" && typeof item.arguments === "string" && item.arguments.length > 1500) {
        const folded = foldToolCallArgs(item.arguments, 1500);
        if (folded !== item.arguments) {
          item.arguments = folded;
          compacted = true;
        }
      }
    }
  }

  const kept = groups.filter((g) => g.length > 0);
  while (kept.length > 2 && measure(kept.flat()) > targetTokens) {
    const userGroups = kept.filter((g) => g.some((m) => m?.role === "user")).length;
    if (userGroups <= 1 && kept[0].some((m) => m?.role === "user")) {
      const alt = kept.findIndex((g, idx) => idx > 0 && idx < kept.length - 1 && !g.some((m) => m?.role === "user"));
      if (alt < 0) break;
      kept.splice(alt, 1);
      droppedGroups++;
      compacted = true;
      continue;
    }
    kept.shift();
    droppedGroups++;
    compacted = true;
  }

  if (droppedGroups > 0) {
    kept.unshift([
      {
        role: "user",
        content: `[系统提示：因对话上下文接近模型上限，已自动折叠最早的 ${droppedGroups} 组历史消息与工具输出。请基于剩余上下文继续完成当前任务。]`,
      },
    ]);
  }

  const flat = kept.flat();
  if (measure(flat) > targetTokens) {
    for (const item of flat) {
      if (item?.type === "function_call_output" && typeof item.output === "string" && item.output.length > 2000) {
        item.output = clipHeadTail(item.output, 2000, 0.7);
        compacted = true;
      } else if (item?.role === "user" && typeof item.content === "string" && item.content.length > 16000) {
        item.content = clipHeadTail(item.content, 16000, 0.7);
        compacted = true;
      }
    }
  }

  est = measure(flat);
  input.splice(0, input.length, ...flat);
  return { estimatedTokens: est, compacted, droppedGroups };
}
