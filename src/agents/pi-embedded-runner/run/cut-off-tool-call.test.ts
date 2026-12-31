import { Agent, type AgentTool } from "@mariozechner/pi-agent-core";
import {
  createAssistantMessageEventStream,
  parseStreamingJson,
  type AssistantMessage,
} from "@mariozechner/pi-ai";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";

// patches/@mariozechner__pi-agent-core@0.73.0.patch: a tool call cut off by the
// output limit is refused with the reason, before its arguments are checked.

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
/** Claude sends no part of a value it did not finish. */
const WITHOUT_THE_FILE = '{"path":"b.html"';

async function run(first: AssistantMessage) {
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
  await agent.prompt("Save the page");
  const results = agent.state.messages.filter((message) => message.role === "toolResult");
  return { written, results, sessionHook, last: agent.state.messages.at(-1) };
}

describe("a tool call cut off by the output limit", () => {
  it.each([
    ["half of the file arrived", HALF],
    ["none of the file arrived", WITHOUT_THE_FILE],
  ])("does not run and says why when %s", async (_name, json) => {
    const { written, results, sessionHook, last } = await run(reply([call("1", json)], "length"));
    expect(written).toEqual([]);
    expect(sessionHook).not.toHaveBeenCalled();
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringContaining("Send it in smaller parts") }],
    });
    expect(last).toMatchObject({ role: "assistant", stopReason: "stop" });
  });

  it("leaves the calls that arrived whole before it", async () => {
    const { written, results } = await run(reply([call("1", WHOLE), call("2", HALF)], "length"));
    expect(written.map((file) => file.path)).toEqual(["a.html"]);
    expect(results.map((result) => (result as { isError: boolean }).isError)).toEqual([
      false,
      true,
    ]);
  });

  it("changes nothing for a reply that ended normally", async () => {
    const { written, sessionHook } = await run(reply([call("1", WHOLE)], "toolUse"));
    expect(written).toHaveLength(1);
    expect(sessionHook).toHaveBeenCalledOnce();
  });
});
