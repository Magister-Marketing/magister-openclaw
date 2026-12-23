import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import "./test-helpers/fast-coding-tools.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  cleanupEmbeddedPiRunnerTestWorkspace,
  createEmbeddedPiRunnerOpenAiConfig,
  createEmbeddedPiRunnerTestWorkspace,
  type EmbeddedPiRunnerTestWorkspace,
  immediateEnqueue,
} from "./test-helpers/pi-embedded-runner-e2e-fixtures.js";

let runEmbeddedPiAgent: typeof import("./pi-embedded-runner/run.js").runEmbeddedPiAgent;
let workspace: EmbeddedPiRunnerTestWorkspace;
/** The latest turn a model call answered. */
let answered = "";

beforeAll(async () => {
  vi.useRealTimers();
  ({ runEmbeddedPiAgent } = await import("./pi-embedded-runner/run.js"));
  workspace = await createEmbeddedPiRunnerTestWorkspace("openclaw-retry-after-error-");
  // The real back-off starts at 2 s and doubles.
  await fs.writeFile(
    path.join(workspace.agentDir, "settings.json"),
    JSON.stringify({ retry: { baseDelayMs: 10 } }),
  );
}, 180_000);

afterAll(async () => {
  await cleanupEmbeddedPiRunnerTestWorkspace(workspace);
});

/** One turn whose model calls answer `failures` in order, then succeed. */
async function runTurn(id: string, failures: string[], abortSignal?: AbortSignal) {
  let modelCalls = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const failure = failures[modelCalls++];
      answered = id;
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (failure) {
        // As the Magister Gateway sends a provider's error on an open stream.
        res.end(`data: ${JSON.stringify({ error: { message: failure } })}\n\n`);
        return;
      }
      const chunk = (delta: unknown, finish_reason: string | null) =>
        res.write(
          `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
        );
      chunk({ role: "assistant", content: "the full answer" }, null);
      chunk({}, "stop");
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const config = createEmbeddedPiRunnerOpenAiConfig(["mock-retry"]);
  const provider = config.models!.providers!.openai as unknown as Record<string, unknown>;
  provider.api = "openai-completions";
  provider.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  provider.request = { allowPrivateNetwork: true };
  for (const model of provider.models as Array<Record<string, unknown>>) {
    model.api = "openai-completions";
    model.contextWindow = 200_000;
  }
  const phases: string[] = [];
  const codes: unknown[] = [];
  try {
    await runEmbeddedPiAgent({
      sessionId: id,
      sessionKey: `agent:test:${id}`,
      sessionFile: path.join(workspace.workspaceDir, `${id}.jsonl`),
      workspaceDir: workspace.workspaceDir,
      agentDir: workspace.agentDir,
      config,
      prompt: "hello",
      provider: "openai",
      model: "mock-retry",
      timeoutMs: 60_000,
      runId: id,
      enqueue: immediateEnqueue,
      abortSignal,
      onAgentEvent: (event: { stream: string; data: Record<string, unknown> }) => {
        if (event.stream === "lifecycle" && event.data.phase !== "start") {
          phases.push(String(event.data.phase));
          codes.push(event.data.terminalCode);
        }
      },
    } as unknown as Parameters<typeof runEmbeddedPiAgent>[0]).catch(() => {});
  } finally {
    server.close();
  }
  return { phases, codes, modelCalls };
}

const RATE_LIMIT = "429 Your organization's own Anthropic API key reached its rate limit (429).";

// 2026-12-22, RacebookHQ: the first 429 ended the chat's stream, the run went on
// retrying, and the answer it then wrote never reached the customer.
describe("a provider error the run retries", { timeout: 120_000 }, () => {
  it.each([
    ["429", RATE_LIMIT],
    ["529", "529 Overloaded"],
    ["502", "502 The AI provider returned a temporary error (502 Bad Gateway)."],
  ])("sends only the retry's end, never an error first (%s)", async (id, message) => {
    const { phases, modelCalls } = await runTurn(`recovers-${id}`, [message]);
    expect(phases).toEqual(["end"]);
    expect(modelCalls).toBe(2);
  });

  it("sends one error when every retry fails", async () => {
    const { phases, modelCalls } = await runTurn("gives-up", Array(100).fill(RATE_LIMIT));
    expect(phases).toEqual(["error"]);
    expect(modelCalls).toBeGreaterThan(1);
  });

  it("ends as stopped when the person stops it while it waits to retry", async () => {
    const settings = path.join(workspace.agentDir, "settings.json");
    await fs.writeFile(settings, JSON.stringify({ retry: { baseDelayMs: 60_000 } }));
    const controller = new AbortController();
    const turn = runTurn("stopped", Array(100).fill(RATE_LIMIT), controller.signal);
    await vi.waitFor(() => expect(answered).toBe("stopped"), { timeout: 60_000 });
    setTimeout(() => controller.abort(), 500);
    const { phases, codes, modelCalls } = await turn;
    await fs.writeFile(settings, JSON.stringify({ retry: { baseDelayMs: 10 } }));
    expect(modelCalls).toBe(1);
    expect(phases).toEqual(["error"]);
    expect(codes).toEqual(["aborted"]);
  });

  it("sends only the last error when the retry fails differently", async () => {
    const { phases } = await runTurn("fails-differently", [
      RATE_LIMIT,
      ...Array(100).fill("400 The key was refused."),
    ]);
    expect(phases).toEqual(["error"]);
  });
});
