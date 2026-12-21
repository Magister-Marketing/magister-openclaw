import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanupTempPaths,
  createContextEngineAttemptRunner,
  createContextEngineBootstrapAndAssemble,
  resetEmbeddedAttemptHarness,
  testModel,
} from "./attempt.spawn-workspace.test-support.js";

// 2026-12-21, on a test lane: a child stopped while it was starting made six
// more model calls, each asking for a tool that answered "Aborted".
describe("a run stopped before its first model call", () => {
  const tempPaths: string[] = [];
  beforeEach(() => {
    resetEmbeddedAttemptHarness();
  });
  afterEach(async () => {
    await cleanupTempPaths(tempPaths);
  });

  const run = (abortSignal: AbortSignal, sessionPrompt: (session: never) => Promise<void>) =>
    createContextEngineAttemptRunner({
      contextEngine: createContextEngineBootstrapAndAssemble(),
      sessionKey: "agent:main:subagent:stopped",
      tempPaths,
      sessionPrompt,
      attemptOverrides: { abortSignal },
    });

  it("never starts the conversation", async () => {
    const controller = new AbortController();
    controller.abort();
    const prompt = vi.fn(async () => {});
    const result = await run(controller.signal, prompt);
    expect(prompt).not.toHaveBeenCalled();
    expect(result.aborted).toBe(true);
  });

  it("makes no model call when the stop comes just after the conversation began", async () => {
    const controller = new AbortController();
    let stopReason: string | undefined;
    await run(controller.signal, async (session: never) => {
      controller.abort();
      const { agent } = session as {
        agent: {
          streamFn: (...args: unknown[]) => { result: () => Promise<{ stopReason: string }> };
        };
      };
      const stream = await agent.streamFn(testModel, { messages: [] }, {});
      stopReason = (await stream.result()).stopReason;
    });
    await vi.waitFor(() => expect(stopReason).toBe("aborted"));
  });
});
