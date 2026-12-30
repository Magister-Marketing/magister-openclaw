import { Agent, type AgentTool } from "@mariozechner/pi-agent-core";
import {
  createAssistantMessageEventStream,
  parseStreamingJson,
  type AssistantMessage,
} from "@mariozechner/pi-ai";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { CUT_OFF_TOOL_CALL_REASON, refuseCutOffToolCalls } from "./cut-off-tool-call.js";

const usage = {
  input: 1,
  output: 16_384,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 16_385,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function reply(
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"],
): AssistantMessage {
  return {
    role: "assistant",
    api: "openai-completions",
    provider: "magister-gateway",
    model: "test",
    content,
    stopReason,
    usage,
    timestamp: 0,
  };
}

/** The arguments as the transport builds them from what arrived. */
const call = (id: string, json: string) => ({
  type: "toolCall" as const,
  id,
  name: "write",
  arguments: parseStreamingJson(json) as Record<string, unknown>,
});
const WHOLE = '{"path":"a.html","content":"<html></html>"}';
const HALF = '{"path":"b.html","content":"<html><body><h1>Pri';

async function run(first: AssistantMessage, guard: boolean) {
  const written: Array<{ path: string; content: string }> = [];
  const parameters = Type.Object({ path: Type.String(), content: Type.String() });
  const write: AgentTool<typeof parameters> = {
    name: "write",
    label: "write",
    description: "Write a file",
    parameters,
    execute: async (_id, params) => {
      written.push(params);
      return { content: [{ type: "text", text: "saved" }], details: undefined };
    },
  };
  const replies = [first, reply([{ type: "text", text: "Done." }], "stop")];
  const agent = new Agent({
    streamFn: () => {
      const stream = createAssistantMessageEventStream();
      const message = replies.shift()!;
      queueMicrotask(() => {
        stream.push({ type: "done", reason: message.stopReason as "stop", message });
        stream.end();
      });
      return stream;
    },
  });
  agent.state.tools = [write];
  const sessionHook = vi.fn(async () => undefined);
  agent.beforeToolCall = sessionHook;
  if (guard) {
    refuseCutOffToolCalls(agent);
  }
  await agent.prompt("Save the page");
  const results = agent.state.messages.filter((message) => message.role === "toolResult");
  return { written, results, sessionHook, last: agent.state.messages.at(-1) };
}

describe("refuseCutOffToolCalls", () => {
  it("shows why it is needed: without it, half a file is saved as if it were whole", async () => {
    const { written } = await run(reply([call("1", HALF)], "length"), false);
    expect(written).toEqual([{ path: "b.html", content: "<html><body><h1>Pri" }]);
  });

  it("refuses the cut-off call, says so, and lets the model go on", async () => {
    const { written, results, sessionHook, last } = await run(
      reply([call("1", HALF)], "length"),
      true,
    );
    expect(written).toEqual([]);
    expect(sessionHook).not.toHaveBeenCalled();
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      isError: true,
      content: [{ type: "text", text: CUT_OFF_TOOL_CALL_REASON }],
    });
    expect(last).toMatchObject({ role: "assistant", stopReason: "stop" });
  });

  it("still runs the calls that arrived whole before it", async () => {
    const { written, results } = await run(
      reply([call("1", WHOLE), call("2", HALF)], "length"),
      true,
    );
    expect(written.map((file) => file.path)).toEqual(["a.html"]);
    expect(results.map((result) => (result as { isError: boolean }).isError)).toEqual([
      false,
      true,
    ]);
  });

  it("leaves every other reply to the session's own hooks", async () => {
    const { written, sessionHook } = await run(reply([call("1", WHOLE)], "toolUse"), true);
    expect(written).toHaveLength(1);
    expect(sessionHook).toHaveBeenCalledOnce();
  });
});
