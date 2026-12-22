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

const hooks = vi.hoisted(() => ({ whilePreparing: () => {} }));

vi.mock("./pi-bundle-mcp-tools.js", () => ({
  retireSessionMcpRuntime: vi.fn(async () => true),
  getOrCreateSessionMcpRuntime: async () => ({
    sessionId: "bundle-mcp-runtime",
    sessionKey: "agent:test:bundle-mcp-e2e",
    workspaceDir: "/tmp",
    configFingerprint: "test",
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
    markUsed: () => {},
    getCatalog: async () => ({
      version: 1,
      generatedAt: Date.now(),
      servers: {},
      tools: [],
    }),
    callTool: async () => ({
      content: [{ type: "text", text: "FROM-BUNDLE" }],
    }),
    dispose: async () => {},
  }),
  materializeBundleMcpToolsForRun: async () => {
    hooks.whilePreparing();
    const tool = {
      name: "bundleProbe__bundle_probe",
      label: "bundle_probe",
      description: "Bundle MCP probe",
      parameters: { type: "object", properties: {} },
      execute: async () => ({
        content: [{ type: "text", text: "FROM-BUNDLE" }],
        details: {
          mcpServer: "bundleProbe",
          mcpTool: "bundle_probe",
        },
      }),
    };
    return {
      tools: [tool],
      dispose: async () => {},
    };
  },
}));

let runEmbeddedPiAgent: typeof import("./pi-embedded-runner/run.js").runEmbeddedPiAgent;
let workspace: EmbeddedPiRunnerTestWorkspace;
let server: http.Server;
const modelCalls: string[] = [];

beforeAll(async () => {
  vi.useRealTimers();
  ({ runEmbeddedPiAgent } = await import("./pi-embedded-runner/run.js"));
  workspace = await createEmbeddedPiRunnerTestWorkspace("openclaw-stop-starting-");
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (part) => (body += part));
    req.on("end", () => {
      modelCalls.push(body);
      const chunk = (delta: unknown, finish_reason: string | null) =>
        res.write(
          `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
        );
      res.writeHead(200, { "content-type": "text/event-stream" });
      chunk({ role: "assistant", content: "ok" }, null);
      chunk({}, "stop");
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
}, 180_000);

afterAll(async () => {
  server.close();
  await cleanupEmbeddedPiRunnerTestWorkspace(workspace);
});

// 2026-12-21, on a test lane: a child stopped while it was starting made six
// more model calls. Not starting the prompt fixed that and lost the message.
describe("a turn stopped while it is starting", () => {
  it.each(["the first turn", "a later turn"])(
    "makes no model call, and the next turn still knows the message (%s)",
    { timeout: 120_000 },
    async (which) => {
      const id = which.replaceAll(" ", "-");
      const config = createEmbeddedPiRunnerOpenAiConfig(["mock-stop"]);
      const provider = config.models!.providers!.openai as unknown as Record<string, unknown>;
      provider.api = "openai-completions";
      provider.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
      provider.request = { allowPrivateNetwork: true };
      for (const model of provider.models as Array<Record<string, unknown>>) {
        model.api = "openai-completions";
        model.contextWindow = 200_000;
      }
      const turn = (prompt: string, abortSignal?: AbortSignal) =>
        runEmbeddedPiAgent({
          sessionId: id,
          sessionKey: `agent:test:${id}`,
          sessionFile: path.join(workspace.workspaceDir, `${id}.jsonl`),
          workspaceDir: workspace.workspaceDir,
          agentDir: workspace.agentDir,
          config,
          prompt,
          provider: "openai",
          model: "mock-stop",
          timeoutMs: 30_000,
          runId: `${id}-${prompt}`,
          enqueue: immediateEnqueue,
          abortSignal,
        } as Parameters<typeof runEmbeddedPiAgent>[0]);
      if (which === "a later turn") {
        await turn("hello");
      }
      const before = modelCalls.length;
      const controller = new AbortController();
      hooks.whilePreparing = () => controller.abort();
      await turn("compare the pricing of Acme", controller.signal).catch(() => {});
      hooks.whilePreparing = () => {};

      await turn("do it for Beta too");
      expect(modelCalls.length - before).toBe(1);
      expect(modelCalls.at(-1)).toContain("compare the pricing of Acme");
    },
  );
});
