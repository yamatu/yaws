import test from "node:test";
import assert from "node:assert/strict";
import {
  clipHeadTail,
  compactChatMessages,
  compactResponsesInput,
  estimateTokens,
  isContextOverflowError,
  resolveModelLimits,
} from "../src/ai-context.ts";

test("resolveModelLimits infers windows per model family and caps maxOutputTokens", () => {
  const ds = resolveModelLimits({ model: "deepseek-chat" });
  assert.equal(ds.contextWindow, 64_000);
  assert.ok(ds.inputBudget > 40_000 && ds.inputBudget < ds.contextWindow);

  const claude = resolveModelLimits({ model: "claude-sonnet-4-5" });
  assert.equal(claude.contextWindow, 200_000);

  // Huge catalog maxTokens must not starve the input budget.
  const huge = resolveModelLimits(
    { model: "custom" },
    { contextWindow: 200_000, maxTokens: 128_000 },
  );
  assert.ok(huge.maxOutputTokens <= 16_384);
  assert.ok(huge.inputBudget >= 150_000);

  // Explicit profile overrides take priority.
  const custom = resolveModelLimits({
    model: "my-local-llm",
    contextWindow: 32_768,
    maxOutputTokens: 4_096,
  });
  assert.equal(custom.contextWindow, 32_768);
  assert.equal(custom.maxOutputTokens, 4_096);
});

test("estimateTokens accounts for CJK density higher than ASCII", () => {
  const en = estimateTokens("check nginx error log on production server");
  const zh = estimateTokens("检查生产服务器上的 nginx 错误日志并定位根因");
  assert.ok(zh > en, `expected CJK (${zh}) > ASCII (${en}) for similar char counts`);
});

test("clipHeadTail keeps both head and trailing error lines", () => {
  const body = `HEADER_LINE\n${"x".repeat(5000)}\nFINAL_ERROR: ECONNREFUSED`;
  const clipped = clipHeadTail(body, 400, 0.65);
  assert.ok(clipped.startsWith("HEADER_LINE"));
  assert.ok(clipped.endsWith("FINAL_ERROR: ECONNREFUSED"));
  assert.ok(clipped.includes("中间省略"));
});

test("isContextOverflowError classifies provider overflow errors across vendors", () => {
  assert.equal(isContextOverflowError(400, "This model's maximum context length is 65536 tokens"), true);
  assert.equal(isContextOverflowError(400, "prompt is too long: 210000 tokens > 200000 maximum"), true);
  assert.equal(isContextOverflowError(400, "input token count exceeds the maximum number of tokens allowed"), true);
  assert.equal(isContextOverflowError(413, "payload too large"), true);
  assert.equal(isContextOverflowError(400, "invalid api key"), false);
  assert.equal(isContextOverflowError(429, "rate limit exceeded"), false);
});

test("compactChatMessages preserves atomic tool-call groups and system + latest user", () => {
  const messages = [
    { role: "system", content: "You are an ops assistant." },
    { role: "user", content: "first question" },
    {
      role: "assistant",
      content: "",
      tool_calls: [
        { id: "call_1", type: "function", function: { name: "read_log", arguments: '{"command":"cat /a"}' } },
      ],
    },
    { role: "tool", tool_call_id: "call_1", content: "LOG ".repeat(3000) },
    { role: "assistant", content: "first answer" },
    { role: "user", content: "second question" },
    {
      role: "assistant",
      content: "",
      tool_calls: [
        { id: "call_2", type: "function", function: { name: "run_command", arguments: '{"command":"df -h"}' } },
      ],
    },
    { role: "tool", tool_call_id: "call_2", content: "DF ".repeat(3000) },
    { role: "assistant", content: "second answer" },
    { role: "user", content: "current question" },
  ];

  const res = compactChatMessages(messages, {
    inputBudget: 1200,
    fixedOverheadTokens: 200,
    targetRatio: 0.85,
  });

  assert.equal(res.compacted, true);
  assert.equal(messages[0].role, "system");
  assert.equal(messages[messages.length - 1].content, "current question");
  // Verify no orphaned `tool` message without a preceding `assistant` with matching `tool_calls`.
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === "tool") {
      let found = false;
      for (let j = i - 1; j >= 0; j--) {
        if (messages[j].role === "assistant" && Array.isArray(messages[j].tool_calls)) {
          if (messages[j].tool_calls.some((tc) => tc.id === messages[i].tool_call_id)) {
            found = true;
            break;
          }
        }
        if (messages[j].role !== "tool") break;
      }
      assert.ok(found, `orphaned tool message at index ${i}`);
    }
  }
});

test("compactResponsesInput keeps function_call and function_call_output paired", () => {
  const input = [
    { role: "user", content: "q1" },
    { type: "function_call", call_id: "c1", name: "read_log", arguments: "{}" },
    { type: "function_call_output", call_id: "c1", output: "A".repeat(12000) },
    { role: "assistant", content: "a1" },
    { role: "user", content: "q2" },
  ];
  const res = compactResponsesInput(input, {
    systemPrompt: "sys",
    inputBudget: 900,
    fixedOverheadTokens: 100,
    targetRatio: 0.85,
  });
  assert.equal(res.compacted, true);
  assert.equal(input[input.length - 1].content, "q2");
  const calls = new Set(input.filter((x) => x.type === "function_call").map((x) => x.call_id));
  for (const item of input) {
    if (item.type === "function_call_output") {
      assert.ok(calls.has(item.call_id), `orphaned function_call_output ${item.call_id}`);
    }
  }
});
