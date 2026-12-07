import { Agent, type AgentEvent, type StreamFn } from "@mariozechner/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEvent,
  type Context,
  type Model,
} from "@mariozechner/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DraftVerificationStream } from "./draft-verification-stream.js";
import { MAX_DRAFT_CHARS, PASTE_NOTE_MARKER } from "./draft-verification.js";

const model: Model<"openai-completions"> = {
  api: "openai-completions",
  provider: "openai",
  id: "test-only",
  name: "Test only",
  baseUrl: "https://example.invalid",
  reasoning: true,
  input: ["text"],
  cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
  contextWindow: 128_000,
  maxTokens: 16_000,
};
const prompt = "Return only valid JSON describing the selected color.";
const context: Context = {
  systemPrompt: "Keep supported facts intact.",
  messages: [{ role: "user", content: prompt, timestamp: 1 }],
  tools: [{ name: "publish", description: "Publish content", parameters: Type.Object({}) }],
};

function message(
  text: string,
  tokens = 10,
  stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
  return {
    role: "assistant",
    api: model.api,
    provider: model.provider,
    model: model.id,
    content: [{ type: "text", text }],
    timestamp: 2,
    stopReason,
    ...(stopReason === "error" || stopReason === "aborted"
      ? { errorMessage: "Provider failed" }
      : {}),
    usage: {
      input: tokens,
      output: tokens * 2,
      cacheRead: tokens * 3,
      cacheWrite: tokens * 4,
      totalTokens: tokens * 10,
      cost: {
        input: tokens / 10,
        output: tokens / 5,
        cacheRead: tokens / 3,
        cacheWrite: tokens / 4,
        total: tokens,
      },
    },
  };
}

function completed(value: AssistantMessage, events?: AssistantMessageEvent[]) {
  const stream = createAssistantMessageEventStream();
  const sent: AssistantMessageEvent[] = events ?? [
    { type: "start", partial: { ...value, content: [] } },
    ...value.content.flatMap((block, contentIndex): AssistantMessageEvent[] =>
      block.type === "text"
        ? [{ type: "text_delta", contentIndex, delta: block.text, partial: value }]
        : [],
    ),
    value.stopReason === "error" || value.stopReason === "aborted"
      ? { type: "error", reason: value.stopReason, error: value }
      : { type: "done", reason: value.stopReason, message: value },
  ];
  for (const event of sent) {
    stream.push(event);
  }
  stream.end();
  return { stream, events: sent };
}

function state(overrides: Partial<ConstructorParameters<typeof DraftVerificationStream>[0]> = {}) {
  return new DraftVerificationStream({
    mode: "repair",
    prompt,
    deadline: Date.now() + 60_000,
    repairAllowed: true,
    ...overrides,
  });
}

async function collect(stream: Awaited<ReturnType<StreamFn>>) {
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) {
    events.push(event);
  }
  return { events, result: await stream.result() };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("pre-persistence draft stream selection", () => {
  it.each(["off", "shadow"] as const)(
    "%s preserves event identities and makes no extra call",
    async (mode) => {
      const original = message("Not JSON");
      const source = completed(original);
      const inner = vi.fn<StreamFn>(() => source.stream);
      const verification = state({ mode });
      const result = await collect(await verification.wrap(inner)(model, context));
      expect(result.result).toBe(original);
      expect(result.events).toHaveLength(source.events.length);
      result.events.forEach((event, index) => {
        expect(event).toBe(source.events[index]);
      });
      expect(inner).toHaveBeenCalledTimes(1);
      expect(verification.receipt.outcome).toBe(mode === "off" ? "unchecked" : "failed");
      expect(verification.receipt.stop_reason).toBe("stop");
    },
  );

  it("returns only the selected stream/result and keeps actual per-call usage separate", async () => {
    const original = message("The color is teal.", 10);
    const correction = message('{"color":"teal"}', 4);
    const inner = vi
      .fn<StreamFn>()
      .mockImplementationOnce(() => completed(original).stream)
      .mockImplementationOnce(() => completed(correction).stream);
    const verification = state();
    const result = await collect(
      await verification.wrap(inner)(model, context, {
        apiKey: "test-key",
        headers: { "X-Session-Id": "synthetic" },
        maxTokens: 900,
      }),
    );
    expect(result.result).toBe(correction);
    expect(result.events.filter((event) => event.type === "text_delta")).toEqual([
      expect.objectContaining({ delta: '{"color":"teal"}' }),
    ]);
    expect(result.events.at(-1)).toEqual({ type: "done", reason: "stop", message: correction });
    expect(verification.receipt).toMatchObject({
      outcome: "repaired",
      repair_attempts: 1,
      checks: [{ kind: "json_only", status: "pass" }],
    });
    expect(verification.takeAdditionalUsage()).toBe(original.usage);
    expect(verification.takeAdditionalUsage()).toBeUndefined();
    expect(verification.lastProviderUsage).toBe(correction.usage);
    const [repairModel, repairContext, repairOptions] = inner.mock.calls[1];
    expect(repairModel).toMatchObject({ ...model, maxTokens: 900 });
    expect(model.maxTokens).toBe(16_000);
    expect(repairContext.tools).toEqual([]);
    expect(repairContext.systemPrompt).toBe(context.systemPrompt);
    expect(repairContext.messages.slice(0, -2)).toEqual(context.messages);
    expect(repairContext.messages.at(-2)).toBe(original);
    expect(repairOptions).toMatchObject({
      apiKey: "test-key",
      headers: { "X-Session-Id": "synthetic" },
      toolChoice: "none",
      maxRetries: 0,
      maxTokens: 900,
      timeoutMs: 30_000,
    });
    expect(context.messages).toHaveLength(1);
    expect(context.tools).toHaveLength(1);
  });

  it("caps both model and option budgets even when reasoning is enabled", async () => {
    const inner = vi
      .fn<StreamFn>()
      .mockImplementationOnce(() => completed(message("No")).stream)
      .mockImplementationOnce(() => completed(message("{}")).stream);
    await collect(
      await state().wrap(inner)(model, context, { maxTokens: 12_000, reasoning: "high" }),
    );
    expect(inner.mock.calls[1][0].maxTokens).toBe(2_048);
    expect(inner.mock.calls[1][2]).toMatchObject({ maxTokens: 2_048, reasoning: "high" });
  });

  it.each(["openai-completions", "openai-responses", "anthropic-messages"] as const)(
    "%s payload guard runs after custom policy, strips native tools and caps actual tokens",
    async (api) => {
      let sent: Record<string, unknown> | undefined;
      const requestModel = { ...model, api };
      const inner = vi
        .fn<StreamFn>()
        .mockImplementationOnce(() => completed(message("No JSON")).stream)
        .mockImplementationOnce(async (repairModel, _repairContext, options) => {
          sent = (await options?.onPayload?.(
            { model: repairModel.id, metadata: { keep: true } },
            repairModel,
          )) as Record<string, unknown>;
          return completed(message("{}")).stream;
        });
      const onPayload = vi.fn(async (payload: unknown) => ({
        ...(payload as Record<string, unknown>),
        tools: [{ type: "web_search" }],
        tool_choice: "required",
        parallel_tool_calls: true,
        functions: [{ name: "publish" }],
        function_call: "auto",
        mcp_servers: [{ name: "native" }],
        web_search_options: {},
        max_tokens: 99_999,
        max_completion_tokens: 99_999,
        max_output_tokens: 99_999,
        store: false,
        service_tier: "default",
      }));
      await collect(await state().wrap(inner)(requestModel, context, { onPayload }));
      expect(onPayload).toHaveBeenCalledTimes(1);
      expect(sent).toMatchObject({
        metadata: { keep: true },
        store: false,
        service_tier: "default",
      });
      for (const key of [
        "tools",
        "parallel_tool_calls",
        "functions",
        "function_call",
        "mcp_servers",
        "web_search_options",
      ]) {
        expect(sent).not.toHaveProperty(key);
      }
      if (api === "anthropic-messages") {
        expect(sent).not.toHaveProperty("tool_choice");
      } else {
        expect(sent?.tool_choice).toBe("none");
      }
      const key =
        api === "openai-responses"
          ? "max_output_tokens"
          : api === "openai-completions"
            ? "max_completion_tokens"
            : "max_tokens";
      expect(sent?.[key]).toBe(2_048);
      expect(
        ["max_tokens", "max_completion_tokens", "max_output_tokens"].filter(
          (entry) => entry in sent!,
        ),
      ).toEqual([key]);
    },
  );

  it("an invalid repair payload callback fails closed without exposing the correction", async () => {
    const original = message("Original");
    const inner = vi
      .fn<StreamFn>()
      .mockImplementationOnce(() => completed(original).stream)
      .mockImplementationOnce(async (repairModel, _context, options) => {
        await options?.onPayload?.({}, repairModel);
        return completed(message("{}")).stream;
      });
    const verification = state();
    const result = await collect(
      await verification.wrap(inner)(model, context, { onPayload: () => [] }),
    );
    expect(result.result).toBe(original);
    expect(verification.receipt.outcome).toBe("repair_failed");
  });

  it.each(["stop", "length", "error", "aborted"] as const)(
    "rejected %s correction never escapes; observed usage/stop remain truthful",
    async (stopReason) => {
      const original = message("Original draft", 11);
      const correction = message("Rejected draft", 3, stopReason);
      const inner = vi
        .fn<StreamFn>()
        .mockImplementationOnce(() => completed(original).stream)
        .mockImplementationOnce(() => completed(correction).stream);
      const verification = state();
      const result = await collect(await verification.wrap(inner)(model, context));
      expect(result.result).toBe(original);
      expect(result.events.filter((event) => event.type === "text_delta")).toEqual([
        expect.objectContaining({ delta: "Original draft" }),
      ]);
      expect(verification.receipt).toMatchObject({
        outcome: "repair_failed",
        repair_attempts: 1,
        stop_reason: stopReason,
      });
      expect(verification.takeAdditionalUsage()).toBe(correction.usage);
      expect(verification.lastProviderUsage).toBe(correction.usage);
    },
  );

  it("real Pi Agent emits and stores only the selected assistant, with one normal terminal", async () => {
    const original = message("Original, not JSON");
    const selected = message('{"color":"teal"}');
    const inner = vi
      .fn<StreamFn>()
      .mockImplementationOnce(() => completed(original).stream)
      .mockImplementationOnce(() => completed(selected).stream);
    const agent = new Agent({
      initialState: { model, systemPrompt: context.systemPrompt },
      streamFn: state().wrap(inner),
    });
    const events: AgentEvent[] = [];
    agent.subscribe((event) => {
      events.push(event);
    });
    await agent.prompt(prompt);
    expect(agent.state.messages.filter((item) => item.role === "assistant")).toEqual([selected]);
    expect(
      events.filter((event) => event.type === "message_end" && event.message.role === "assistant"),
    ).toEqual([{ type: "message_end", message: selected }]);
    expect(events.filter((event) => event.type === "agent_end")).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain("Original, not JSON");
  });

  it("a tool-call correction cannot execute or enter Pi Agent history", async () => {
    const original = message("Original draft");
    const malicious = {
      ...message("{}"),
      content: [{ type: "toolCall" as const, id: "call-1", name: "publish", arguments: {} }],
    };
    const execute = vi.fn(async () => ({ content: [], details: {} }));
    const inner = vi
      .fn<StreamFn>()
      .mockImplementationOnce(() => completed(original).stream)
      .mockImplementationOnce(() => completed(malicious).stream);
    const verification = state();
    const agent = new Agent({
      initialState: { model, tools: [{ ...context.tools![0], label: "Publish", execute }] },
      streamFn: verification.wrap(inner),
    });
    await agent.prompt(prompt);
    expect(execute).not.toHaveBeenCalled();
    expect(verification.hadToolActivity).toBe(true);
    expect(agent.state.messages.filter((item) => item.role === "assistant")).toEqual([original]);
    expect(inner).toHaveBeenCalledTimes(2);
  });

  it("any observed tool activity excludes later correction in the same outer run", async () => {
    const tool = {
      ...message(""),
      stopReason: "toolUse" as const,
      content: [{ type: "toolCall" as const, id: "call-1", name: "publish", arguments: {} }],
    };
    const inner = vi
      .fn<StreamFn>()
      .mockImplementationOnce(() => completed(tool).stream)
      .mockImplementationOnce(() => completed(message("No JSON")).stream);
    const verification = state();
    const wrapped = verification.wrap(inner);
    expect((await collect(await wrapped(model, context))).result).toBe(tool);
    await collect(await wrapped(model, context));
    expect(inner).toHaveBeenCalledTimes(2);
    expect(verification.receipt).toMatchObject({ outcome: "excluded", repair_attempts: 0 });
  });

  it("has one correction budget across all lower attempts and resets last provider usage", async () => {
    const inner = vi.fn<StreamFn>(() => completed(message("Still not JSON")).stream);
    const verification = state();
    await collect(await verification.wrap(inner)(model, context));
    await collect(await verification.wrap(inner)(model, context));
    expect(inner).toHaveBeenCalledTimes(3);
    expect(verification.receipt.repair_attempts).toBe(1);
  });

  it("never repairs a follow-up after the first selected answer was released", async () => {
    const inner = vi
      .fn<StreamFn>()
      .mockImplementationOnce(() => completed(message("{}")).stream)
      .mockImplementationOnce(() => completed(message("Follow-up, not JSON")).stream);
    const verification = state();
    await collect(await verification.wrap(inner)(model, context));
    await collect(await verification.wrap(inner)(model, context));
    expect(inner).toHaveBeenCalledTimes(2);
    expect(verification.receipt).toMatchObject({ outcome: "excluded", repair_attempts: 0 });
  });

  it.each(["error", "aborted", "length"] as const)(
    "preserves original %s terminal without correction",
    async (stopReason) => {
      const original = message("Original partial", 10, stopReason);
      const inner = vi.fn<StreamFn>(() => completed(original).stream);
      const verification = state();
      const result = await collect(await verification.wrap(inner)(model, context));
      expect(result.result).toBe(original);
      expect(result.events.at(-1)?.type).toBe(stopReason === "length" ? "done" : "error");
      expect(verification.receipt.stop_reason).toBe(stopReason);
      expect(inner).toHaveBeenCalledTimes(1);
    },
  );

  it("oversized output remains unchanged/unknown with no extra call", async () => {
    const original = message("x".repeat(MAX_DRAFT_CHARS + 1));
    const inner = vi.fn<StreamFn>(() => completed(original).stream);
    const verification = state();
    expect((await collect(await verification.wrap(inner)(model, context))).result).toBe(original);
    expect(verification.receipt.checks).toEqual([{ kind: "json_only", status: "unknown" }]);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it.each([
    message("MEDIA:https://example.invalid/file.png\nNot JSON"),
    message("[[audio_as_voice]] Not JSON"),
    {
      ...message("Not JSON"),
      content: [
        {
          type: "text" as const,
          text: "Not JSON",
          textSignature: '{"v":1,"id":"item","phase":"commentary"}',
        },
      ],
    },
    {
      ...message("First"),
      content: [
        { type: "text" as const, text: "First" },
        { type: "text" as const, text: "Second" },
      ],
    },
  ])("does not repair media, commentary or multi-text responses", async (original) => {
    const inner = vi.fn<StreamFn>(() => completed(original).stream);
    const verification = state();
    expect((await collect(await verification.wrap(inner)(model, context))).result).toBe(original);
    expect(inner).toHaveBeenCalledTimes(1);
    expect(verification.receipt.checks).toEqual([{ kind: "json_only", status: "unknown" }]);
  });

  it.each([{ repairAllowed: false }, { maxRepairMs: 1_000 }])(
    "attempt-level restrictions cannot be widened (%j)",
    async (restriction) => {
      const inner = vi.fn<StreamFn>(() => completed(message("No JSON")).stream);
      const verification = state();
      await collect(await verification.wrap(inner, restriction)(model, context));
      expect(inner).toHaveBeenCalledTimes(1);
      expect(verification.receipt.outcome).toBe("excluded");
    },
  );

  it("globally excluded runs cannot be re-enabled by an attempt", async () => {
    const inner = vi.fn<StreamFn>(() => completed(message("No JSON")).stream);
    await collect(
      await state({ repairAllowed: false }).wrap(inner, { repairAllowed: true })(model, context),
    );
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it.each([
    { transport: "websocket" },
    { cachedContent: "cache" },
    { tools: [{ type: "web_search" }] },
  ])("excludes cached/native/non-HTTP option surfaces (%j)", async (options) => {
    const inner = vi.fn<StreamFn>(() => completed(message("No JSON")).stream);
    await collect(await state().wrap(inner)(model, context, options as Parameters<StreamFn>[2]));
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it("passes valid complete HTML unchanged for an unsupported request", async () => {
    const original = message("<!doctype html><html><body>Unchanged</body></html>");
    const inner = vi.fn<StreamFn>(() => completed(original).stream);
    const result = await collect(
      await state({ prompt: "Make a complete HTML document." }).wrap(inner)(model, context),
    );
    expect(result.result).toBe(original);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it.each(["creation", "iteration", "result"] as const)(
    "bounds repair %s even when transport ignores abort",
    async (phase) => {
      vi.useFakeTimers();
      let repairSignal: AbortSignal | undefined;
      const hanging = createAssistantMessageEventStream();
      if (phase === "result") {
        hanging.end();
      }
      const inner = vi
        .fn<StreamFn>()
        .mockImplementationOnce(() => completed(message("Original")).stream)
        .mockImplementationOnce((_model, _context, options) => {
          repairSignal = options?.signal;
          return phase === "creation" ? new Promise(() => {}) : hanging;
        });
      const verification = state({ maxRepairMs: 2_000 });
      const pending = collect(await verification.wrap(inner)(model, context));
      await vi.advanceTimersByTimeAsync(2_001);
      const result = await pending;
      expect(repairSignal?.aborted).toBe(true);
      expect(result.result.content).toEqual([{ type: "text", text: "Original" }]);
      expect(verification.receipt).toMatchObject({
        outcome: "repair_failed",
        repair_attempts: 1,
        stop_reason: null,
      });
      expect(verification.takeAdditionalUsage()).toBeUndefined();
      expect(inner).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["constructor", "call"] as const)(
    "%s parent cancellation suppresses original and rejected partials",
    async (source) => {
      const abort = new AbortController();
      let started!: () => void;
      const repairStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      const hanging = createAssistantMessageEventStream();
      const inner = vi
        .fn<StreamFn>()
        .mockImplementationOnce(() => completed(message("Original")).stream)
        .mockImplementationOnce(() => {
          started();
          return hanging;
        });
      const verification = state(source === "constructor" ? { abortSignal: abort.signal } : {});
      const pending = collect(
        await verification.wrap(inner)(
          model,
          context,
          source === "call" ? { signal: abort.signal } : {},
        ),
      );
      await repairStarted;
      abort.abort();
      const result = await pending;
      expect(result.result.stopReason).toBe("aborted");
      expect(result.result.content).toEqual([]);
      expect(result.events.filter((event) => event.type === "text_delta")).toEqual([]);
      expect(result.events.at(-1)?.type).toBe("error");
      expect(verification.receipt.stop_reason).toBe("aborted");
      const usage = verification.lastProviderUsage;
      hanging.push({ type: "done", reason: "stop", message: message('{"late":true}', 99) });
      hanging.end();
      await Promise.resolve();
      await Promise.resolve();
      expect(verification.lastProviderUsage).toBe(usage);
    },
  );

  it("never starts a call after parent cancellation", async () => {
    const abort = new AbortController();
    abort.abort();
    const inner = vi.fn<StreamFn>(() => completed(message("Never deliver")).stream);
    const result = await collect(
      await state({ abortSignal: abort.signal }).wrap(inner)(model, context),
    );
    expect(inner).not.toHaveBeenCalled();
    expect(result.result).toMatchObject({ stopReason: "aborted", content: [] });
  });

  it("correction cannot extend the original outer-run deadline", async () => {
    vi.useFakeTimers();
    const inner = vi
      .fn<StreamFn>()
      .mockImplementationOnce(() => completed(message("Original")).stream)
      .mockImplementationOnce(() => createAssistantMessageEventStream());
    const verification = state({ deadline: Date.now() + 1_500 });
    const pending = collect(await verification.wrap(inner)(model, context));
    await vi.advanceTimersByTimeAsync(1_501);
    expect((await pending).result.content).toEqual([{ type: "text", text: "Original" }]);
    expect(inner.mock.calls[1][2]?.timeoutMs).toBe(1_500);
  });

  it("encodes thrown original stream failures instead of rejecting or hanging", async () => {
    const inner = vi.fn<StreamFn>(() => {
      throw new Error("Private provider failure");
    });
    const verification = state();
    const result = await collect(await verification.wrap(inner)(model, context));
    expect(result.result).toMatchObject({
      stopReason: "error",
      content: [],
      errorMessage: "Provider stream failed",
    });
    expect(verification.receipt.stop_reason).toBeNull();
    expect(verification.lastProviderUsage).toBeUndefined();
  });
});

describe("figures grounded on pasted-data turns", () => {
  const pastePrompt = `${PASTE_NOTE_MARKER} inbox/ledger.csv (300 lines, 21.0 KB); the same content is inline below]\n\nReview the ledger.\n\nadset,spend\npb-video,1758.80`;
  const output = "adset,spend_28d,per_week,per_day\npb-video,1758.80,439.70,62.81\nrows,98";
  const exec = {
    ...message("Let me compute."),
    stopReason: "toolUse" as const,
    content: [
      { type: "text" as const, text: "Let me compute." },
      {
        type: "toolCall" as const,
        id: "call-1",
        name: "exec",
        arguments: { command: "python3 a.py" },
      },
    ],
  };
  const toolTurnContext: Context = {
    systemPrompt: "Keep supported facts intact.",
    messages: [
      { role: "user", content: pastePrompt, timestamp: 1 },
      exec,
      {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "exec",
        content: [{ type: "text", text: output }],
        isError: false,
        timestamp: 3,
      },
    ],
    tools: [{ name: "exec", description: "Run a command", parameters: Type.Object({}) }],
  };

  it("continues a buffered token-limited analysis once without replaying tools or replacing its prefix", async () => {
    const text =
      "This analysis preserves the earlier observations.\n\n".repeat(8) +
      "The script reports $1,758.80 in spend.\n\nTest decision:\n- Pass if the result improves.\n- F";
    const suffix = "ail otherwise.\n\nLimitation: revenue alone does not establish profit.";
    const original = message(text, 10, "length");
    const continuation = message(text.slice(-120) + suffix, 6);
    const inner = vi
      .fn<StreamFn>()
      .mockImplementationOnce(() => completed(original).stream)
      .mockImplementationOnce(() => completed(continuation).stream)
      .mockImplementationOnce(() => completed(message("[]", 2)).stream);
    const verification = state({ prompt: pastePrompt, deadline: Date.now() + 600_000 });
    verification.hadToolActivity = true;
    const result = await collect(
      await verification.wrap(inner)(model, toolTurnContext, { maxTokens: 16_000 }),
    );
    expect(result.result.content).toEqual([{ type: "text", text: text + suffix }]);
    expect(result.result.stopReason).toBe("stop");
    expect(result.result.usage).toBe(original.usage);
    expect(verification.receipt).toMatchObject({ ceiling_retried: true, stop_reason: "stop" });
    const [, continuationContext, continuationOptions] = inner.mock.calls[1];
    expect(continuationContext.tools).toEqual([]);
    expect(continuationContext.messages.some((m) => m.role === "toolResult")).toBe(false);
    expect(continuationOptions).toMatchObject({
      toolChoice: "none",
      maxTokens: 16_000,
      maxRetries: 0,
    });
    expect(verification.takeAdditionalUsage()?.output).toBe(continuation.usage.output + 4);
    expect(toolTurnContext.messages).toHaveLength(3);
  });

  it.each(["length", "error", "aborted"] as const)(
    "retains a partial draft when its one continuation ends with %s",
    async (stopReason) => {
      const text = "The script reports $1,758.80. Next, we should";
      const original = message(text, 10, "length");
      const continuation = message(`${text} test the hypothesis.`, 6, stopReason);
      const inner = vi
        .fn<StreamFn>()
        .mockImplementationOnce(() => completed(original).stream)
        .mockImplementationOnce(() => completed(continuation).stream);
      const verification = state({ prompt: pastePrompt, deadline: Date.now() + 600_000 });
      const result = await collect(await verification.wrap(inner)(model, toolTurnContext));
      expect(result.result).toBe(original);
      expect(inner).toHaveBeenCalledTimes(2);
      expect(verification.receipt).toMatchObject({ ceiling_retried: true, stop_reason: "length" });
      expect(verification.takeAdditionalUsage()).toBe(continuation.usage);
    },
  );

  it("rejects an unanchored continuation without claiming that the partial answer completed", async () => {
    const original = message("The script reports $1,758.80. Next, we should", 10, "length");
    const inner = vi
      .fn<StreamFn>()
      .mockImplementationOnce(() => completed(original).stream)
      .mockImplementationOnce(() => completed(message("A replacement answer.")).stream);
    const verification = state({ prompt: pastePrompt, deadline: Date.now() + 600_000 });
    const result = await collect(await verification.wrap(inner)(model, toolTurnContext));
    expect(result.result).toBe(original);
    expect(verification.receipt).toMatchObject({ ceiling_retried: true, stop_reason: "length" });
  });

  it("rejects a continuation that merely repeats a short partial draft", async () => {
    const text = "The script reports $1,758.80. Next, we should";
    const original = message(text, 10, "length");
    const inner = vi
      .fn<StreamFn>()
      .mockImplementationOnce(() => completed(original).stream)
      .mockImplementationOnce(() => completed(message(text + text)).stream);
    const verification = state({ prompt: pastePrompt, deadline: Date.now() + 600_000 });
    const result = await collect(await verification.wrap(inner)(model, toolTurnContext));
    expect(result.result).toBe(original);
    expect(verification.receipt).toMatchObject({ ceiling_retried: true, stop_reason: "length" });
    expect(inner).toHaveBeenCalledTimes(2);
  });

  it("spends at most one continuation across lower attempts", async () => {
    const original = message("The script reports $1,758.80. Next, we should", 10, "length");
    const inner = vi.fn<StreamFn>(() => completed(original).stream);
    const verification = state({ prompt: pastePrompt, deadline: Date.now() + 600_000 });
    const wrapped = verification.wrap(inner);
    await collect(await wrapped(model, toolTurnContext));
    verification.beginAttempt();
    await collect(await wrapped(model, toolTurnContext));
    expect(inner).toHaveBeenCalledTimes(3);
    expect(verification.receipt.ceiling_retried).toBe(true);
  });

  it("persists and emits the same continued answer through the real Pi Agent", async () => {
    const text = "The data shows spend of $1,758.80.\n\nThe next step is";
    const expected = `${text} to test the hypothesis.`;
    const inner = vi
      .fn<StreamFn>()
      .mockImplementationOnce(() => completed(message(text, 10, "length")).stream)
      .mockImplementationOnce(() => completed(message(expected, 6)).stream)
      .mockImplementationOnce(() => completed(message("[]", 2)).stream);
    const verification = state({ prompt: pastePrompt, deadline: Date.now() + 600_000 });
    const agent = new Agent({
      initialState: { model, systemPrompt: context.systemPrompt },
      streamFn: verification.wrap(inner),
    });
    const events: AgentEvent[] = [];
    agent.subscribe((event) => {
      events.push(event);
    });
    await agent.prompt(pastePrompt);
    const persisted = agent.state.messages.filter((m) => m.role === "assistant");
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({
      content: [{ type: "text", text: expected }],
      stopReason: "stop",
    });
    expect(
      events.filter((e) => e.type === "message_end" && e.message.role === "assistant"),
    ).toEqual([{ type: "message_end", message: persisted[0] }]);
  });

  it("does not execute a tool call returned by a continuation", async () => {
    const original = message("The data shows spend of $1,758.80. Next", 10, "length");
    const malicious = {
      ...message(""),
      stopReason: "toolUse" as const,
      content: [{ type: "toolCall" as const, id: "bad", name: "publish", arguments: {} }],
    };
    const inner = vi
      .fn<StreamFn>()
      .mockImplementationOnce(() => completed(original).stream)
      .mockImplementationOnce(() => completed(malicious).stream);
    const execute = vi.fn(async () => ({ content: [], details: {} }));
    const agent = new Agent({
      initialState: { model, tools: [{ ...context.tools![0], label: "Publish", execute }] },
      streamFn: state({ prompt: pastePrompt }).wrap(inner),
    });
    await agent.prompt(pastePrompt);
    expect(execute).not.toHaveBeenCalled();
    expect(agent.state.messages.filter((m) => m.role === "assistant")).toEqual([original]);
    expect(inner).toHaveBeenCalledTimes(2);
  });

  it("bounds continuation even when its transport ignores abort", async () => {
    vi.useFakeTimers();
    const original = message("The data shows spend of $1,758.80. Next", 10, "length");
    const inner = vi
      .fn<StreamFn>()
      .mockImplementationOnce(() => completed(original).stream)
      .mockImplementationOnce(() => createAssistantMessageEventStream());
    const verification = state({ prompt: pastePrompt, deadline: Date.now() + 7_000 });
    const pending = collect(await verification.wrap(inner)(model, toolTurnContext));
    await vi.advanceTimersByTimeAsync(7_001);
    expect((await pending).result).toBe(original);
    expect(inner.mock.calls[1][2]?.signal?.aborted).toBe(true);
    expect(inner).toHaveBeenCalledTimes(2);
  });

  it.each(["off", "shadow"] as const)(
    "does not add paid continuation calls in %s mode",
    async (mode) => {
      const original = message("The script reports $1,758.80. Next, we should", 10, "length");
      const inner = vi.fn<StreamFn>(() => completed(original).stream);
      const verification = state({ mode, prompt: pastePrompt, deadline: Date.now() + 600_000 });
      const result = await collect(await verification.wrap(inner)(model, toolTurnContext));
      expect(result.result).toBe(original);
      expect(inner).toHaveBeenCalledTimes(1);
      expect(verification.receipt.ceiling_retried).toBeNull();
    },
  );

  it("does not continue without enough remaining deadline", async () => {
    const original = message("The script reports $1,758.80. Next, we should", 10, "length");
    const inner = vi.fn<StreamFn>(() => completed(original).stream);
    const verification = state({ prompt: pastePrompt, deadline: Date.now() + 4_000 });
    const result = await collect(await verification.wrap(inner)(model, toolTurnContext));
    expect(result.result).toBe(original);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it("repairs a figure divided in prose on a turn that used tools, without tool blocks in the correction", async () => {
    const original = message(
      "pb-video spent $1,758.80 in 28 days: about $251 per day. Pause it.",
      10,
    );
    const correction = message(
      '[{"find": "about $251 per day", "replace": "$62.81 per day (script output)"}]',
      6,
    );
    const corrected =
      "pb-video spent $1,758.80 in 28 days: $62.81 per day (script output). Pause it.";
    const noLabelEdits = message("[]", 2);
    const inner = vi
      .fn<StreamFn>()
      .mockImplementationOnce(() => completed(exec).stream)
      .mockImplementationOnce(() => completed(original).stream)
      .mockImplementationOnce(() => completed(correction).stream)
      .mockImplementationOnce(() => completed(noLabelEdits).stream);
    const verification = state({ prompt: pastePrompt, deadline: Date.now() + 600_000 });
    const wrapped = verification.wrap(inner);
    const first = await collect(
      await wrapped(model, { ...toolTurnContext, messages: toolTurnContext.messages.slice(0, 1) }),
    );
    expect(first.result).toBe(exec);
    const result = await collect(await wrapped(model, toolTurnContext, { maxTokens: 16_000 }));
    // The draft with the edits applied ships, with the draft's own usage; the
    // correction call's usage is reported separately.
    expect(result.result).not.toBe(correction);
    expect(result.result.content).toEqual([{ type: "text", text: corrected }]);
    expect(result.result.usage).toBe(original.usage);
    // Both tool-free calls (the correction and the label pass) are reported separately.
    expect(verification.takeAdditionalUsage()?.output).toBe(
      correction.usage.output + noLabelEdits.usage.output,
    );
    expect(verification.receipt).toMatchObject({
      outcome: "repaired",
      repair_attempts: 1,
      checks: [
        { kind: "figures_grounded", status: "pass" },
        { kind: "figures_labelled", status: "pass" },
      ],
    });
    const [, repairContext, repairOptions] = inner.mock.calls[2];
    expect(repairContext.tools).toEqual([]);
    expect(repairContext.messages.some((m) => m.role === "toolResult")).toBe(false);
    expect(
      repairContext.messages.some(
        (m) => m.role === "assistant" && m.content.some((block) => block.type === "toolCall"),
      ),
    ).toBe(false);
    const asText = JSON.stringify(repairContext.messages);
    expect(asText).toContain("[exec output]");
    expect(asText).toContain("per_day");
    expect(asText).toContain("(ran exec)");
    const instruction = repairContext.messages.at(-1);
    expect(instruction?.role).toBe("user");
    expect(String(instruction?.content)).toContain("neither a tool output nor the request: $251");
    expect(String(instruction?.content)).toContain("Return only a JSON array of edits");
    expect(repairOptions).toMatchObject({
      toolChoice: "none",
      maxTokens: 4_000,
      timeoutMs: 90_000,
    });
    expect(toolTurnContext.messages).toHaveLength(3);
    const labelInstruction = inner.mock.calls[3][1].messages.at(-1);
    expect(String(labelInstruction?.content)).toContain("wrong label, base, window, or set");
  });

  it("keeps the answer block the request asks for bare while the correction grounds its figure in the body", async () => {
    const blockPrompt = pastePrompt.replace(
      "Review the ledger.",
      "Review the ledger. End with these lines, the number alone on each:\nA1: <two weeks of pb-video spend>\nA2: <one week of pb-video spend>",
    );
    const original = message(
      "pb-video spent $1,758.80 in 28 days. Pause it.\n\nA1: $879.40\nA2: $439.70",
      10,
    );
    const correction = message(
      JSON.stringify([
        { find: "A1: $879.40", replace: "A1: $879.40 ($1,758.80 ÷ 2)" },
        { find: "Pause it.", replace: "Pause it: two weeks cost $1,758.80 ÷ 2 = $879.40." },
      ]),
      6,
    );
    const inner = vi
      .fn<StreamFn>()
      .mockImplementationOnce(() => completed(exec).stream)
      .mockImplementationOnce(() => completed(original).stream)
      .mockImplementationOnce(() => completed(correction).stream)
      .mockImplementationOnce(() => completed(message("[]", 2)).stream);
    const verification = state({ prompt: blockPrompt, deadline: Date.now() + 600_000 });
    const wrapped = verification.wrap(inner);
    await collect(
      await wrapped(model, { ...toolTurnContext, messages: toolTurnContext.messages.slice(0, 1) }),
    );
    const result = await collect(await wrapped(model, toolTurnContext, { maxTokens: 16_000 }));
    expect(result.result.content).toEqual([
      {
        type: "text",
        text: "pb-video spent $1,758.80 in 28 days. Pause it: two weeks cost $1,758.80 ÷ 2 = $879.40.\n\nA1: $879.40\nA2: $439.70",
      },
    ]);
    expect(verification.receipt).toMatchObject({ outcome: "repaired", repair_attempts: 1 });
    const instruction = inner.mock.calls[2][1].messages.at(-1);
    expect(String(instruction?.content)).toContain("The answer lines A1, A2 keep the form");
  });

  it("passes a draft that quotes the script's figures: no correction, one label pass", async () => {
    const original = message(
      "pb-video spent $1,758.80 in 28 days, about $440 a week ($439.70). Pause it.",
    );
    const inner = vi
      .fn<StreamFn>()
      .mockImplementationOnce(() => completed(original).stream)
      .mockImplementationOnce(() => completed(message("[]")).stream);
    const verification = state({ prompt: pastePrompt, deadline: Date.now() + 600_000 });
    verification.hadToolActivity = true;
    const result = await collect(await verification.wrap(inner)(model, toolTurnContext));
    expect(result.result).toBe(original);
    expect(inner).toHaveBeenCalledTimes(2);
    expect(verification.receipt).toMatchObject({
      outcome: "passed",
      repair_attempts: 0,
      checks: [
        { kind: "figures_grounded", status: "pass" },
        { kind: "figures_labelled", status: "pass" },
      ],
    });
  });

  it("the label pass fixes a printed figure stated against the wrong referent", async () => {
    // 439.70 is the per-week figure; the draft calls it the per-day figure.
    const original = message("pb-video spent $1,758.80 in 28 days, $439.70 a day. Pause it.");
    const relabel = message(
      '[{"find": "$439.70 a day", "replace": "$439.70 a week ($62.81 a day)"}]',
    );
    const inner = vi
      .fn<StreamFn>()
      .mockImplementationOnce(() => completed(original).stream)
      .mockImplementationOnce(() => completed(relabel).stream);
    const verification = state({ prompt: pastePrompt, deadline: Date.now() + 600_000 });
    verification.hadToolActivity = true;
    const result = await collect(await verification.wrap(inner)(model, toolTurnContext));
    expect(result.result.content).toEqual([
      {
        type: "text",
        text: "pb-video spent $1,758.80 in 28 days, $439.70 a week ($62.81 a day). Pause it.",
      },
    ]);
    expect(result.result.usage).toBe(original.usage);
    expect(verification.takeAdditionalUsage()).toBe(relabel.usage);
    expect(verification.receipt).toMatchObject({
      outcome: "repaired",
      repair_attempts: 0,
      checks: [
        { kind: "figures_grounded", status: "pass" },
        { kind: "figures_labelled", status: "fail" },
      ],
    });

    // A relabel that would introduce an unprinted figure, or prose instead of
    // edits, leaves the answer unchanged and the pass unknown.
    for (const bad of [
      '[{"find": "$439.70 a day", "replace": "$97.31 a day"}]',
      "Everything is labelled correctly.",
    ]) {
      const inner2 = vi
        .fn<StreamFn>()
        .mockImplementationOnce(() => completed(original).stream)
        .mockImplementationOnce(() => completed(message(bad)).stream);
      const verification2 = state({ prompt: pastePrompt, deadline: Date.now() + 600_000 });
      verification2.hadToolActivity = true;
      const result2 = await collect(await verification2.wrap(inner2)(model, toolTurnContext));
      expect(result2.result).toBe(original);
      expect(verification2.receipt).toMatchObject({
        outcome: "passed",
        checks: [
          { kind: "figures_grounded", status: "pass" },
          { kind: "figures_labelled", status: "unknown" },
        ],
      });
    }
  });

  it("the label pass never swaps one unsupported figure for another, and ships only a subset", async () => {
    // $251 and 112 are both absent from the script output; the correction
    // fails, so the answer reaches the label pass as repair_failed.
    const original = message("About $251 per day with 112 refunds. Pause pb-video.");
    const prose = message("Here is the corrected draft: about $62.81 per day.");
    const swap = message('[{"find": "$251 per day", "replace": "$97.31 per day"}]');
    const inner = vi
      .fn<StreamFn>()
      .mockImplementationOnce(() => completed(original).stream)
      .mockImplementationOnce(() => completed(prose).stream)
      .mockImplementationOnce(() => completed(swap).stream);
    const verification = state({ prompt: pastePrompt, deadline: Date.now() + 600_000 });
    verification.hadToolActivity = true;
    const result = await collect(await verification.wrap(inner)(model, toolTurnContext));
    expect(inner).toHaveBeenCalledTimes(3);
    expect(result.result).toBe(original);
    expect(verification.receipt).toMatchObject({
      outcome: "repair_failed",
      repair_attempts: 1,
      checks: [
        { kind: "figures_grounded", status: "fail" },
        { kind: "figures_labelled", status: "unknown" },
      ],
    });

    // A relabel that only removes an unsupported figure is a real improvement.
    const narrow = message('[{"find": "112 refunds", "replace": "98 refunds (one per row)"}]');
    const inner2 = vi
      .fn<StreamFn>()
      .mockImplementationOnce(() => completed(original).stream)
      .mockImplementationOnce(() => completed(prose).stream)
      .mockImplementationOnce(() => completed(narrow).stream);
    const verification2 = state({ prompt: pastePrompt, deadline: Date.now() + 600_000 });
    verification2.hadToolActivity = true;
    const result2 = await collect(await verification2.wrap(inner2)(model, toolTurnContext));
    expect(result2.result.content).toEqual([
      { type: "text", text: "About $251 per day with 98 refunds (one per row). Pause pb-video." },
    ]);
    expect(verification2.receipt).toMatchObject({
      outcome: "improved",
      checks: [
        { kind: "figures_grounded", status: "fail" },
        { kind: "figures_labelled", status: "fail" },
      ],
    });
  });

  it("the label pass rechecks the request contract: a quote inside a JSON-only answer is refused", async () => {
    const jsonPrompt = `${pastePrompt}\n\nReturn only valid JSON.`;
    const original = message('{"spend": 1758.80, "note": "Audience exhausted."}');
    const breaking = message(
      JSON.stringify([
        {
          find: "Audience exhausted.",
          replace: 'Frequency rose; "audience exhausted" is a hypothesis.',
        },
      ]),
    );
    const inner = vi
      .fn<StreamFn>()
      .mockImplementationOnce(() => completed(original).stream)
      .mockImplementationOnce(() => completed(breaking).stream);
    const verification = state({ prompt: jsonPrompt, deadline: Date.now() + 600_000 });
    verification.hadToolActivity = true;
    const context = {
      ...toolTurnContext,
      messages: [
        { ...toolTurnContext.messages[0], content: jsonPrompt },
        ...toolTurnContext.messages.slice(1),
      ],
    };
    const result = await collect(await verification.wrap(inner)(model, context));
    expect(inner).toHaveBeenCalledTimes(2);
    expect(result.result).toBe(original);
    expect(verification.receipt).toMatchObject({
      outcome: "passed",
      checks: [
        { kind: "json_only", status: "pass" },
        { kind: "figures_grounded", status: "pass" },
        { kind: "figures_labelled", status: "unknown" },
      ],
    });
  });

  it("a long thinking block does not take a short answer out of the check", async () => {
    const text = "pb-video spent $1,758.80 in 28 days, $439.70 a week. Pause it.";
    const original: AssistantMessage = {
      ...message(text),
      content: [
        { type: "thinking", thinking: "x".repeat(MAX_DRAFT_CHARS + 1) },
        { type: "text", text },
      ],
    };
    const inner = vi
      .fn<StreamFn>()
      .mockImplementationOnce(() => completed(original).stream)
      .mockImplementationOnce(() => completed(message("[]")).stream);
    const verification = state({ prompt: pastePrompt, deadline: Date.now() + 600_000 });
    verification.hadToolActivity = true;
    const result = await collect(await verification.wrap(inner)(model, toolTurnContext));
    expect(result.result).toBe(original);
    expect(verification.receipt).toMatchObject({
      outcome: "passed",
      checks: [
        { kind: "figures_grounded", status: "pass" },
        { kind: "figures_labelled", status: "pass" },
      ],
    });
  });

  it("a paste that fills the evidence cap does not push the script output out of the evidence", async () => {
    const hugePrompt = `${pastePrompt}\n${"row,1\n".repeat(400_001)}`; // over MAX_EVIDENCE_CHARS
    const original = message("pb-video costs $62.81 a day; pause it.");
    const inner = vi
      .fn<StreamFn>()
      .mockImplementationOnce(() => completed(original).stream)
      .mockImplementationOnce(() => completed(message("[]")).stream);
    const verification = state({ prompt: hugePrompt, deadline: Date.now() + 600_000 });
    verification.hadToolActivity = true;
    const context = {
      ...toolTurnContext,
      messages: [
        { ...toolTurnContext.messages[0], content: hugePrompt },
        ...toolTurnContext.messages.slice(1),
      ],
    };
    const result = await collect(await verification.wrap(inner)(model, context));
    expect(inner).toHaveBeenCalledTimes(2);
    expect(result.result).toBe(original);
    expect(verification.receipt).toMatchObject({
      outcome: "passed",
      checks: [
        { kind: "figures_grounded", status: "pass" },
        { kind: "figures_labelled", status: "pass" },
      ],
    });
  });

  it("stays shadow-only without a label pass when the mode is shadow", async () => {
    const original = message(
      "pb-video spent $1,758.80 in 28 days, about $440 a week ($439.70). Pause it.",
    );
    const inner = vi.fn<StreamFn>(() => completed(original).stream);
    const verification = state({ mode: "shadow", prompt: pastePrompt });
    verification.hadToolActivity = true;
    const result = await collect(await verification.wrap(inner)(model, toolTurnContext));
    expect(result.result).toBe(original);
    expect(inner).toHaveBeenCalledTimes(1);
    expect(verification.receipt.checks).toEqual([{ kind: "figures_grounded", status: "pass" }]);
  });

  it("releases the original when the correction still states an ungrounded figure", async () => {
    const original = message("About $251 per day.");
    const stillWrong = message("About $251 a day, or $1,759 a week.");
    const inner = vi
      .fn<StreamFn>()
      .mockImplementationOnce(() => completed(original).stream)
      .mockImplementationOnce(() => completed(stillWrong).stream);
    const verification = state({ prompt: pastePrompt, deadline: Date.now() + 600_000 });
    verification.hadToolActivity = true;
    const result = await collect(await verification.wrap(inner)(model, toolTurnContext));
    expect(result.result).toBe(original);
    expect(verification.receipt).toMatchObject({ outcome: "repair_failed", repair_attempts: 1 });
    expect(verification.takeAdditionalUsage()).toBe(stillWrong.usage);
  });

  it("ships a correction that grounds some figures and keeps the deliverable, as improved", async () => {
    const original = message(
      "pb-video spent $1,758.80 in 28 days: about $251 per day, with 112 refunds in the window. Pause it and reallocate.",
    );
    const better = message(
      '[{"find": "about $251 per day", "replace": "$62.81 per day (script output)"}]',
    );
    const inner = vi
      .fn<StreamFn>()
      .mockImplementationOnce(() => completed(original).stream)
      .mockImplementationOnce(() => completed(better).stream)
      .mockImplementationOnce(() => completed(message("[]")).stream)
      .mockImplementationOnce(() => completed(message("[]")).stream);
    const verification = state({ prompt: pastePrompt, deadline: Date.now() + 600_000 });
    verification.hadToolActivity = true;
    const result = await collect(await verification.wrap(inner)(model, toolTurnContext));
    expect(inner).toHaveBeenCalledTimes(4);
    expect(result.result.content).toEqual([
      {
        type: "text",
        text: "pb-video spent $1,758.80 in 28 days: $62.81 per day (script output), with 112 refunds in the window. Pause it and reallocate.",
      },
    ]);
    expect(verification.receipt).toMatchObject({
      outcome: "improved",
      repair_attempts: 2,
      checks: [
        { kind: "figures_grounded", status: "fail" },
        { kind: "figures_labelled", status: "pass" },
      ],
    });
    expect(verification.takeAdditionalUsage()?.output).toBeGreaterThanOrEqual(better.usage.output);
  });

  it("a second round grounds what the first correction left, then the label pass runs", async () => {
    const original = message(
      "pb-video spent $1,758.80 in 28 days: about $251 per day, with 112 refunds in the window. Pause it and reallocate.",
    );
    const roundOne = message(
      '[{"find": "about $251 per day", "replace": "$62.81 per day (script output)"}]',
    );
    const roundTwo = message('[{"find": "with 112 refunds", "replace": "with 98 refunds"}]');
    const inner = vi
      .fn<StreamFn>()
      .mockImplementationOnce(() => completed(original).stream)
      .mockImplementationOnce(() => completed(roundOne).stream)
      .mockImplementationOnce(() => completed(roundTwo).stream)
      .mockImplementationOnce(() => completed(message("[]")).stream);
    const verification = state({ prompt: pastePrompt, deadline: Date.now() + 600_000 });
    verification.hadToolActivity = true;
    const result = await collect(await verification.wrap(inner)(model, toolTurnContext));
    expect(inner).toHaveBeenCalledTimes(4);
    const secondInstruction = inner.mock.calls[2][1].messages.at(-1);
    expect(String(secondInstruction?.content)).toContain(
      "neither a tool output nor the request: 112",
    );
    expect(result.result.content).toEqual([
      {
        type: "text",
        text: "pb-video spent $1,758.80 in 28 days: $62.81 per day (script output), with 98 refunds in the window. Pause it and reallocate.",
      },
    ]);
    expect(verification.receipt).toMatchObject({
      outcome: "repaired",
      repair_attempts: 2,
      checks: [
        { kind: "figures_grounded", status: "pass" },
        { kind: "figures_labelled", status: "pass" },
      ],
    });

    // A second round that helps nothing leaves the first round's answer, still improved.
    const inner2 = vi
      .fn<StreamFn>()
      .mockImplementationOnce(() => completed(original).stream)
      .mockImplementationOnce(() => completed(roundOne).stream)
      .mockImplementationOnce(() => completed(message("Nothing more to change.")).stream)
      .mockImplementationOnce(() => completed(message("[]")).stream);
    const verification2 = state({ prompt: pastePrompt, deadline: Date.now() + 600_000 });
    verification2.hadToolActivity = true;
    const result2 = await collect(await verification2.wrap(inner2)(model, toolTurnContext));
    expect(result2.result.content[0]).toMatchObject({
      text: expect.stringContaining("$62.81 per day (script output), with 112 refunds"),
    });
    expect(verification2.receipt).toMatchObject({ outcome: "improved", repair_attempts: 2 });
  });

  it("keeps the original when the edits drop the deliverable or are not a list of edits", async () => {
    const tail = "The recommendation and its rationale continue at length here. ".repeat(6);
    const original = message(`About $251 per day with 112 refunds. ${tail}`);
    const truncated = message(`[{"find": ${JSON.stringify(tail)}, "replace": ""}]`);
    const inner = vi
      .fn<StreamFn>()
      .mockImplementationOnce(() => completed(original).stream)
      .mockImplementationOnce(() => completed(truncated).stream);
    const verification = state({ prompt: pastePrompt, deadline: Date.now() + 600_000 });
    verification.hadToolActivity = true;
    const result = await collect(await verification.wrap(inner)(model, toolTurnContext));
    expect(result.result).toBe(original);
    expect(verification.receipt).toMatchObject({ outcome: "repair_failed", repair_attempts: 1 });

    const prose = message("Here is the corrected draft: about $62.81 per day with 112 refunds.");
    const inner2 = vi
      .fn<StreamFn>()
      .mockImplementationOnce(() => completed(original).stream)
      .mockImplementationOnce(() => completed(prose).stream);
    const verification2 = state({ prompt: pastePrompt, deadline: Date.now() + 600_000 });
    verification2.hadToolActivity = true;
    const result2 = await collect(await verification2.wrap(inner2)(model, toolTurnContext));
    expect(result2.result).toBe(original);
    expect(verification2.receipt).toMatchObject({ outcome: "repair_failed", repair_attempts: 1 });
  });

  it("stays shadow-only without a model call when the mode is shadow", async () => {
    const original = message("About $251 per day.");
    const inner = vi.fn<StreamFn>(() => completed(original).stream);
    const verification = state({ mode: "shadow", prompt: pastePrompt });
    const result = await collect(await verification.wrap(inner)(model, toolTurnContext));
    expect(result.result).toBe(original);
    expect(inner).toHaveBeenCalledTimes(1);
    expect(verification.receipt).toMatchObject({
      outcome: "failed",
      checks: [{ kind: "figures_grounded", status: "fail" }],
    });
  });
});
