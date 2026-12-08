import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MagisterIntegrationsContextEngine,
  registerMagisterIntegrationsContextEngine,
} from "./magister-integrations.js";
import { getContextEngineFactory, listContextEngineIds } from "./registry.js";
import type {
  AssembleResult,
  CompactResult,
  ContextEngine,
  ContextEngineInfo,
  IngestResult,
} from "./types.js";

function makeMessage(text = "hi"): AgentMessage {
  return { role: "user", content: text, timestamp: 1 } as AgentMessage;
}

function makeInnerSpy(overrides?: Partial<AssembleResult>): {
  inner: ContextEngine;
  ingest: ReturnType<typeof vi.fn>;
  assemble: ReturnType<typeof vi.fn>;
  afterTurn: ReturnType<typeof vi.fn>;
  compact: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
} {
  const ingest = vi.fn(async (): Promise<IngestResult> => ({ ingested: true }));
  const assemble = vi.fn(
    async (params: { messages: AgentMessage[] }): Promise<AssembleResult> => ({
      messages: params.messages,
      estimatedTokens: 7,
      ...overrides,
    }),
  );
  const afterTurn = vi.fn(async () => {});
  const compact = vi.fn(async (): Promise<CompactResult> => ({ ok: true, compacted: false }));
  const dispose = vi.fn(async () => {});

  const info: ContextEngineInfo = { id: "inner-spy", name: "Inner Spy" };

  const inner: ContextEngine = {
    info,
    ingest,
    assemble,
    afterTurn,
    compact,
    dispose,
  };

  return { inner, ingest, assemble, afterTurn, compact, dispose };
}

describe("MagisterIntegrationsContextEngine", () => {
  let tempDir: string;
  let filePath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "magister-integrations-test-"));
    filePath = join(tempDir, "INTEGRATIONS.md");
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("returns inner result unchanged when INTEGRATIONS.md is missing", async () => {
    const { inner } = makeInnerSpy();
    const engine = new MagisterIntegrationsContextEngine({ filePath, inner });

    const result = await engine.assemble({
      sessionId: "s1",
      messages: [makeMessage()],
    });

    expect(result.systemPromptAddition).toBeUndefined();
    expect(result.estimatedTokens).toBe(7);
  });

  it("appends INTEGRATIONS.md content", async () => {
    writeFileSync(filePath, "# Slack\n✅ Connected\n", "utf8");
    const { inner } = makeInnerSpy();
    const engine = new MagisterIntegrationsContextEngine({ filePath, inner });

    const result = await engine.assemble({
      sessionId: "s1",
      messages: [makeMessage()],
    });

    expect(result.systemPromptAddition).toContain("## Available Integrations");
    expect(result.systemPromptAddition).toContain("# Slack");
    expect(result.systemPromptAddition).toContain(
      "provenance=trusted_project_state source=integration_readiness",
    );
  });

  it("renders the current file on every assemble, with no change note of its own", async () => {
    // Changes between turns are reported by the outermost engine
    // (magister-memory freezes the block per session); this one only renders.
    writeFileSync(filePath, "v1\n", "utf8");
    const { inner } = makeInnerSpy();
    const engine = new MagisterIntegrationsContextEngine({ filePath, inner });

    await engine.assemble({ sessionId: "s1", messages: [makeMessage()] });
    writeFileSync(filePath, "v2\n", "utf8");
    const second = await engine.assemble({ sessionId: "s1", messages: [makeMessage()] });

    expect(second.systemPromptAddition).toContain("v2");
    expect(second.systemPromptAddition).not.toContain("v1");
    expect(second.systemPromptAddition).not.toContain("Note:");
  });

  it("merges with an inner systemPromptAddition rather than replacing it", async () => {
    writeFileSync(filePath, "x\n", "utf8");
    const { inner } = makeInnerSpy({
      messages: [],
      estimatedTokens: 7,
      systemPromptAddition: "inner addition",
    });
    const engine = new MagisterIntegrationsContextEngine({ filePath, inner });

    const result = await engine.assemble({
      sessionId: "s1",
      messages: [makeMessage()],
    });

    expect(result.systemPromptAddition?.startsWith("inner addition")).toBe(true);
    expect(result.systemPromptAddition).toContain("## Available Integrations");
  });

  it("delegates ingest, afterTurn, compact, and dispose to the inner engine", async () => {
    const spy = makeInnerSpy();
    const engine = new MagisterIntegrationsContextEngine({ filePath, inner: spy.inner });

    await engine.ingest({ sessionId: "s1", message: makeMessage() });
    await engine.afterTurn({
      sessionId: "s1",
      sessionFile: "/tmp/x",
      messages: [],
      prePromptMessageCount: 0,
    });
    await engine.compact({ sessionId: "s1", sessionFile: "/tmp/x" });
    await engine.dispose();

    expect(spy.ingest).toHaveBeenCalledOnce();
    expect(spy.afterTurn).toHaveBeenCalledOnce();
    expect(spy.compact).toHaveBeenCalledOnce();
    expect(spy.dispose).toHaveBeenCalledOnce();
  });
});

describe("registerMagisterIntegrationsContextEngine", () => {
  it("registers the engine under id 'magister-integrations'", () => {
    registerMagisterIntegrationsContextEngine();
    expect(listContextEngineIds()).toContain("magister-integrations");
    const factory = getContextEngineFactory("magister-integrations");
    expect(factory).toBeDefined();
    const engine = factory!({});
    expect(engine).toBeInstanceOf(MagisterIntegrationsContextEngine);
  });
});
