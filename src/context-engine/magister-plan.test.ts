import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LegacyContextEngine } from "./legacy.js";
import { MagisterPlanContextEngine } from "./magister-plan.js";

describe("MagisterPlanContextEngine", () => {
  let dir: string;
  let fallbackPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "plan-engine-test-"));
    fallbackPath = join(dir, "PLAN.md");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("folds the gateway live-plan summary into the system prompt", async () => {
    const fetchImpl = vi.fn(
      async (_input: string, init?: { headers?: Record<string, string> }) => ({
        ok: true,
        status: 200,
        json: async () => ({
          plan_id: "plan-1",
          version: 1,
          summary_hash: "hash-1",
          summary: "## Current Marketing Plan\n\nPriority items:\n- [ready] Fix metadata",
        }),
        init,
      }),
    );
    const engine = new MagisterPlanContextEngine({
      gatewayBaseUrl: "http://gateway.test",
      gatewayToken: "machine-token",
      fallbackPath,
      fetchImpl,
      inner: new LegacyContextEngine(),
    });

    const res = await engine.assemble({ sessionId: "s1", messages: [] });

    expect(fetchImpl).toHaveBeenCalledWith(
      "http://gateway.test/api/orchestrator/current-plan/summary",
      expect.objectContaining({
        headers: { Authorization: "Bearer machine-token" },
      }),
    );
    expect(res.systemPromptAddition).toContain("Current Marketing Plan");
    expect(res.systemPromptAddition).toContain("Fix metadata");
    expect(res.systemPromptAddition).toContain(
      "provenance=trusted_project_state source=live_marketing_plan",
    );
  });

  it("adds the current-plan heading when gateway returns a bare summary", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        summary: "Priority items:\n- [ready] Fix metadata",
      }),
    }));
    const engine = new MagisterPlanContextEngine({
      gatewayBaseUrl: "http://gateway.test",
      gatewayToken: "machine-token",
      fallbackPath,
      fetchImpl,
      inner: new LegacyContextEngine(),
    });

    const res = await engine.assemble({ sessionId: "s1", messages: [] });

    expect(res.systemPromptAddition).toContain("## Current Marketing Plan");
    expect(res.systemPromptAddition).toContain("Fix metadata");
  });

  it("falls back to PLAN.md when the gateway summary is unavailable", async () => {
    await writeFile(fallbackPath, "# Current Marketing Plan\n\n- [ready] Draft page");
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 503,
      json: async () => ({}),
    }));
    const engine = new MagisterPlanContextEngine({
      gatewayBaseUrl: "http://gateway.test",
      gatewayToken: "machine-token",
      fallbackPath,
      fetchImpl,
      inner: new LegacyContextEngine(),
    });

    const res = await engine.assemble({ sessionId: "s1", messages: [] });

    expect(res.systemPromptAddition).toContain("Current Marketing Plan");
    expect(res.systemPromptAddition).toContain("Draft page");
    expect(res.systemPromptAddition).toContain("source=cached_marketing_plan");
    expect(res.systemPromptAddition).toContain("snapshot may be outdated");
    expect(res.systemPromptAddition).not.toContain("source=live_marketing_plan");
  });

  describe("a gateway that is slow to answer", () => {
    // Answers after `delayMs`, or rejects the moment the request is aborted.
    const slowGateway = (delayMs: number) =>
      vi.fn(
        (_input: string, init?: { signal?: AbortSignal }) =>
          new Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>(
            (resolve, reject) => {
              const timer = setTimeout(
                () =>
                  resolve({
                    ok: true,
                    status: 200,
                    json: async () => ({ summary: "- [impact_pending] Draft page" }),
                  }),
                delayMs,
              );
              init?.signal?.addEventListener("abort", () => {
                clearTimeout(timer);
                reject(new Error("This operation was aborted"));
              });
            },
          ),
      );
    const planSource = async (delayMs: number, elapsedMs: number) => {
      await writeFile(fallbackPath, "- [waiting_approval] Draft page");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const engine = new MagisterPlanContextEngine({
          gatewayToken: "machine-token",
          fallbackPath,
          fetchImpl: slowGateway(delayMs),
          inner: new LegacyContextEngine(),
        });
        const assembled = engine.assemble({ sessionId: "s1", messages: [] });
        await vi.advanceTimersByTimeAsync(elapsedMs);
        return (await assembled).systemPromptAddition ?? "";
      } finally {
        vi.useRealTimers();
      }
    };

    it("still gives the first turn after a start the live plan", async () => {
      // 2026-12-27: every machine whose log was read gave up at 750 ms on its
      // first turn, and the gateway's 200 landed within a second of that.
      const prompt = await planSource(1_750, 1_750);
      expect(prompt).toContain("source=live_marketing_plan");
      expect(prompt).not.toContain("snapshot may be outdated");
    });

    it("falls back rather than hold the turn when no answer comes", async () => {
      const prompt = await planSource(60_000, 3_000);
      expect(prompt).toContain("source=cached_marketing_plan");
    });
  });

  it("labels a fallback read as cached and the next good read as live", async () => {
    await writeFile(fallbackPath, "- [waiting_approval] Draft page");
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          summary: "- [impact_pending] Draft page",
        }),
      })
      .mockRejectedValueOnce(new Error("timed out"))
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          summary: "- [impact_pending] Draft page",
        }),
      });
    const engine = new MagisterPlanContextEngine({
      gatewayToken: "machine-token",
      fallbackPath,
      fetchImpl,
      inner: new LegacyContextEngine(),
    });
    await engine.assemble({ sessionId: "s1", messages: [] });
    const fallback = await engine.assemble({ sessionId: "s1", messages: [] });
    expect(fallback.systemPromptAddition).toContain("source=cached_marketing_plan");
    const recovered = await engine.assemble({ sessionId: "s1", messages: [] });
    expect(recovered.systemPromptAddition).toContain("source=live_marketing_plan");
    expect(recovered.systemPromptAddition).toContain("[impact_pending]");
  });

  it("returns inner result unchanged when no gateway token or PLAN.md exists", async () => {
    const engine = new MagisterPlanContextEngine({
      gatewayToken: "",
      fallbackPath,
      inner: new LegacyContextEngine(),
    });

    const res = await engine.assemble({ sessionId: "s1", messages: [] });

    expect(res.systemPromptAddition ?? "").not.toContain("Current Marketing Plan");
  });
});
