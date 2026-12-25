import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import {
  onInternalDiagnosticEvent,
  type DiagnosticEventPayload,
} from "openclaw/plugin-sdk/diagnostic-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createConversationSessionState,
  readConversationSessionState,
  writeConversationSessionState,
} from "./checkpoint-state.js";
import { parseCheckpointRecords } from "./checkpoint-store.js";
import { summaryMaxOutputTokens } from "./checkpoint-summarizer.js";
import { resolveConversationCheckpointConfig } from "./conversation-config.js";
import { ConversationCheckpointManager } from "./conversation-manager.js";
import { hashIdentifier } from "./conversation-text.js";

describe("conversation checkpoint integration", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "magister-conversation-manager-"));
    delete process.env.GATEWAY_TOKEN;
    delete process.env.MAGISTER_LOCAL_MUTATION_ENFORCEMENT;
  });

  afterEach(async () => {
    vi.useRealTimers();
    await rm(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("captures a short chat and freezes its bounded recall in the next session", async () => {
    const evidence = "Our target audience is independent dental practices.";
    const preferenceEvidence = "Please keep reports concise.";
    const runEmbeddedPiAgent = vi.fn(async () => ({
      payloads: [
        {
          text: JSON.stringify({
            summary:
              "The project targets independent dental practices and the initial audience definition is complete.",
            topics: ["target audience", "reporting style"],
          }),
        },
      ],
    }));
    const api = makeApi(runEmbeddedPiAgent);
    const config = resolveConversationCheckpointConfig(
      { conversationCheckpoints: { mode: "active" } },
      null,
    );
    const manager = new ConversationCheckpointManager(api, config);
    const firstContext = {
      agentId: "marketing",
      sessionId: "session-one",
      sessionKey: "agent:marketing:web:user-one",
      workspaceDir: dir,
      trigger: "user",
    };
    expect(await manager.buildPromptContext(firstContext)).toBeUndefined();
    expect(
      (
        await readConversationSessionState({
          workspaceDir: dir,
          sessionHash: hashIdentifier(firstContext.sessionId),
          agentId: "marketing",
        })
      ).recallFrozen,
    ).toBe(true);
    await manager.captureAgentEnd(
      {
        success: true,
        messages: [
          { role: "user", content: `${evidence} ${preferenceEvidence}` },
          {
            role: "assistant",
            content: "I documented the audience and will use it to shape the campaign strategy.",
          },
        ],
      },
      firstContext,
    );
    await manager.finalizeSessionForTest({
      workspaceDir: dir,
      sessionHash: hashIdentifier(firstContext.sessionId),
    });

    expect(runEmbeddedPiAgent).toHaveBeenCalledOnce();
    expect(runEmbeddedPiAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "magister-gateway",
        model: "anthropic/claude-haiku-4-5",
        disableTools: true,
        // Identity line only: the summary must not carry the agent's skills
        // catalog and tooling prompt (~27k tokens) for a 12k-char transcript.
        promptMode: "none",
        bootstrapContextMode: "lightweight",
        reasoningLevel: "off",
        // The default 800-character summary: summarizeCheckpoint sends the scaled cap.
        streamParams: { maxTokens: summaryMaxOutputTokens(800) },
        cleanupBundleMcpOnRunEnd: true,
        timeoutMs: 30_000,
        // Magister fork: an explicit session key is what puts X-Session-Id on
        // the outbound LLM request, so the gateway can route this summary to
        // the cheap platform-funded model instead of the project's chat model.
        sessionKey: expect.stringMatching(/^conversation-checkpoint-/),
      }),
    );
    await expect(access(join(dir, "MEMORY.md"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(join(dir, "USER.md"))).rejects.toMatchObject({ code: "ENOENT" });

    const newContext = {
      agentId: "marketing",
      sessionId: "session-two",
      sessionKey: firstContext.sessionKey,
      workspaceDir: dir,
      trigger: "user",
    };
    const recall = await manager.buildPromptContext(newContext);
    expect(recall).toContain("Recent chats:");
    expect(recall).toContain("independent dental practices");
    expect(await manager.buildPromptContext(newContext)).toBe(recall);
    // Frozen recall is part of the cached prompt prefix: a non-user turn on
    // the same session must keep it, not drop and later restore it.
    expect(await manager.buildPromptContext({ ...newContext, trigger: "manual" })).toBe(recall);
    // A session that never froze recall still gets none from a non-user turn.
    expect(
      await manager.buildPromptContext({
        ...newContext,
        sessionId: "session-three",
        trigger: "manual",
      }),
    ).toBeUndefined();
  });

  it("excludes the current session's own checkpoint from its recall", async () => {
    const summaries = [
      {
        summary: "The current session produced its own campaign checkpoint.",
        topics: ["current campaign"],
      },
      {
        summary: "Another project session approved the launch positioning.",
        topics: ["launch positioning"],
      },
    ];
    const runEmbeddedPiAgent = vi.fn(async () => {
      const summary = summaries.shift();
      if (!summary) {
        throw new Error("unexpected summary request");
      }
      return { payloads: [{ text: JSON.stringify(summary) }] };
    });
    const api = makeApi(runEmbeddedPiAgent);
    const config = resolveConversationCheckpointConfig(
      { conversationCheckpoints: { mode: "active" } },
      null,
    );
    const manager = new ConversationCheckpointManager(api, config);
    const currentContext = {
      agentId: "marketing",
      sessionId: "current-session",
      workspaceDir: dir,
      trigger: "user",
    };
    const otherContext = {
      ...currentContext,
      sessionId: "other-session",
    };

    await manager.captureAgentEnd(
      {
        success: true,
        messages: [
          { role: "user", content: "Build the detailed campaign plan for this session." },
          { role: "assistant", content: "The campaign plan and milestones are complete." },
        ],
      },
      currentContext,
    );
    await manager.finalizeSessionForTest({
      workspaceDir: dir,
      sessionHash: hashIdentifier(currentContext.sessionId),
    });
    await manager.captureAgentEnd(
      {
        success: true,
        messages: [
          { role: "user", content: "Approve the detailed positioning in another session." },
          { role: "assistant", content: "The launch positioning is approved." },
        ],
      },
      otherContext,
    );
    await manager.finalizeSessionForTest({
      workspaceDir: dir,
      sessionHash: hashIdentifier(otherContext.sessionId),
    });

    const recall = await manager.buildPromptContext(currentContext);
    expect(recall).toContain("Another project session approved the launch positioning.");
    expect(recall).not.toContain("current session produced its own campaign checkpoint");
    expect(await manager.buildPromptContext(currentContext)).toBe(recall);
  });

  it("does not add a later checkpoint to a session that started without recall", async () => {
    const runEmbeddedPiAgent = vi.fn(async () => ({
      payloads: [
        {
          text: JSON.stringify({
            summary: "Another project session approved the launch positioning.",
            topics: ["launch positioning"],
          }),
        },
      ],
    }));
    const manager = new ConversationCheckpointManager(
      makeApi(runEmbeddedPiAgent),
      resolveConversationCheckpointConfig({ conversationCheckpoints: { mode: "active" } }, null),
    );
    const currentContext = {
      agentId: "marketing",
      sessionId: "current-session",
      workspaceDir: dir,
      trigger: "user",
    };
    const otherContext = { ...currentContext, sessionId: "other-session" };

    expect(await manager.buildPromptContext(currentContext)).toBeUndefined();
    await manager.captureAgentEnd(
      {
        success: true,
        messages: [
          { role: "user", content: "Approve the detailed positioning in another session." },
          { role: "assistant", content: "The launch positioning is approved." },
        ],
      },
      otherContext,
    );
    await manager.finalizeSessionForTest({
      workspaceDir: dir,
      sessionHash: hashIdentifier(otherContext.sessionId),
    });

    // Recall is part of the cached prompt prefix, so it is fixed at the first turn.
    expect(await manager.buildPromptContext(currentContext)).toBeUndefined();
    expect(
      await manager.buildPromptContext({ ...currentContext, sessionId: "later-session" }),
    ).toContain("Another project session approved the launch positioning.");
  });

  it("removes quiescent session state after a session-end checkpoint", async () => {
    const runEmbeddedPiAgent = vi.fn(async () => ({
      payloads: [
        {
          text: JSON.stringify({
            summary: "The completed planning session produced a launch decision.",
            topics: ["launch"],
          }),
        },
      ],
    }));
    const api = makeApi(runEmbeddedPiAgent);
    const config = resolveConversationCheckpointConfig(
      { conversationCheckpoints: { mode: "active" } },
      null,
    );
    const manager = new ConversationCheckpointManager(api, config);
    const ctx = {
      agentId: "marketing",
      sessionId: "ended-session",
      workspaceDir: dir,
      trigger: "user",
    };
    const sessionHash = hashIdentifier(ctx.sessionId);
    await manager.captureAgentEnd(
      {
        success: true,
        messages: [
          { role: "user", content: "Complete the detailed campaign launch plan." },
          { role: "assistant", content: "The launch plan and decision are complete." },
        ],
      },
      ctx,
    );

    manager.scheduleSessionEnd(ctx);

    const statePath = join(
      dir,
      ".magister",
      "state",
      "conversation-checkpoints",
      "sessions",
      `${sessionHash}.json`,
    );
    await vi.waitFor(async () => {
      expect(
        await readFile(join(dir, "memory", `${new Date().toISOString().slice(0, 10)}.md`), "utf8"),
      ).toContain("completed planning session");
      await expect(access(statePath)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  it("checkpoints a meaningful short chat after the idle window", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 6, 22, 12));
    const runEmbeddedPiAgent = vi.fn(async () => ({
      payloads: [
        {
          text: JSON.stringify({
            summary: "The short launch-planning chat produced a concrete next step.",
            topics: ["launch planning"],
          }),
        },
      ],
    }));
    const api = makeApi(runEmbeddedPiAgent);
    const config = resolveConversationCheckpointConfig(
      { conversationCheckpoints: { mode: "active", idleMinutes: 1 } },
      null,
    );
    const manager = new ConversationCheckpointManager(api, config);
    manager.start(dir);
    await manager.captureAgentEnd(
      {
        success: true,
        messages: [
          { role: "user", content: "Please map the launch campaign and its next milestone." },
          { role: "assistant", content: "The campaign sequence and next milestone are ready." },
        ],
      },
      {
        agentId: "marketing",
        sessionId: "idle-session",
        workspaceDir: dir,
        trigger: "user",
      },
    );

    await vi.advanceTimersByTimeAsync(60_001);
    await vi.waitFor(async () => {
      expect(await readFile(join(dir, "memory", "2026-07-22.md"), "utf8")).toContain(
        "short launch-planning chat",
      );
    });
    // The state write follows the summary; cleanup must not race it.
    await vi.waitFor(() => expect(manager["activeFinalizations"].size).toBe(0));
    manager.stop();
    expect(runEmbeddedPiAgent).toHaveBeenCalledOnce();
  });

  it("honors retry deadlines and writes a deterministic fallback after three failures", async () => {
    vi.useFakeTimers();
    const startedAt = Date.UTC(2026, 6, 22, 12);
    vi.setSystemTime(startedAt);
    const runEmbeddedPiAgent = vi.fn(async () => {
      throw new Error("model unavailable");
    });
    const api = makeApi(runEmbeddedPiAgent);
    const config = resolveConversationCheckpointConfig(
      { conversationCheckpoints: { mode: "active" } },
      null,
    );
    const manager = new ConversationCheckpointManager(api, config);
    const ctx = {
      agentId: "marketing",
      sessionId: "retry-session",
      sessionKey: "agent:marketing:web:retry-user",
      workspaceDir: dir,
      trigger: "user",
    };
    const sessionHash = hashIdentifier(ctx.sessionId);
    await manager.captureAgentEnd(
      {
        success: true,
        messages: [
          { role: "user", content: "Please prepare the launch plan for our dental campaign." },
          { role: "assistant", content: "I prepared the launch plan and captured next steps." },
        ],
      },
      ctx,
    );

    await manager.finalizeSessionForTest({ workspaceDir: dir, sessionHash });
    expect(runEmbeddedPiAgent).toHaveBeenCalledTimes(1);
    let state = await readConversationSessionState({
      workspaceDir: dir,
      sessionHash,
      agentId: "marketing",
    });
    expect(state).toMatchObject({ retryCount: 1, retryAt: startedAt + 60_000 });
    expect(state.pending).toHaveLength(2);

    await manager.finalizeSessionForTest({ workspaceDir: dir, sessionHash });
    expect(runEmbeddedPiAgent).toHaveBeenCalledTimes(1);

    vi.setSystemTime(startedAt + 60_001);
    await manager.finalizeSessionForTest({ workspaceDir: dir, sessionHash });
    expect(runEmbeddedPiAgent).toHaveBeenCalledTimes(2);

    vi.setSystemTime(startedAt + 60_001 + 5 * 60_000 + 1);
    await manager.finalizeSessionForTest({ workspaceDir: dir, sessionHash });
    expect(runEmbeddedPiAgent).toHaveBeenCalledTimes(3);
    expect(await readFile(join(dir, "memory", "2026-07-22.md"), "utf8")).toContain(
      "Conversation checkpoint",
    );
    state = await readConversationSessionState({
      workspaceDir: dir,
      sessionHash,
      agentId: "marketing",
    });
    expect(state).toMatchObject({ retryCount: 0, sequence: 1, pending: [] });
    expect(state.inFlight).toBeUndefined();
  });

  describe("while the Gateway is unavailable", () => {
    const startedAt = Date.UTC(2026, 11, 24, 22);
    const sessionId = "outage-session";
    const sessionHash = hashIdentifier(sessionId);
    const HOUR_MS = 60 * 60_000;
    // What the embedded runner really answers for a run past its 30 s limit.
    const timedOut = {
      payloads: [
        { text: "Request timed out before a response was generated. Try again.", isError: true },
      ],
      meta: { durationMs: 30_000, aborted: true },
    };
    const summarized = {
      payloads: [
        {
          text: JSON.stringify({
            summary: "The dental launch plan was approved with a spring start.",
            topics: ["launch plan"],
          }),
        },
      ],
    };
    let losses: DiagnosticEventPayload[];
    let stopListening: () => void;

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(startedAt);
      losses = [];
      stopListening = onInternalDiagnosticEvent((event) => {
        if (event.type === "memory.checkpoint.details_lost") {
          losses.push(event);
        }
      });
    });

    afterEach(() => stopListening());

    // Each attempt runs in a new manager, as after a restart: only the state
    // on disk carries the retries.
    const makeManager = (run: ReturnType<typeof vi.fn>) =>
      new ConversationCheckpointManager(
        makeApi(run),
        resolveConversationCheckpointConfig({ conversationCheckpoints: { mode: "active" } }, null),
      );

    const readState = () =>
      readConversationSessionState({ workspaceDir: dir, sessionHash, agentId: "marketing" });

    const capture = (run: ReturnType<typeof vi.fn>, id = sessionId) =>
      makeManager(run).captureAgentEnd(
        {
          success: true,
          messages: [
            { role: "user", content: "Please prepare the launch plan for our dental campaign." },
            { role: "assistant", content: "I prepared the launch plan and captured next steps." },
          ],
        },
        { agentId: "marketing", sessionId: id, workspaceDir: dir, trigger: "user" },
      );

    const retryUntilStored = async (run: ReturnType<typeof vi.fn>, maxAttempts = 100) => {
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        await makeManager(run).finalizeSessionForTest({ workspaceDir: dir, sessionHash });
        const state = await readState();
        if (state.sequence > 0) {
          return;
        }
        vi.setSystemTime((state.retryAt ?? Date.now()) + 1);
      }
      throw new Error("checkpoint was never stored");
    };

    it("keeps the conversation through a three-hour outage", async () => {
      const run = vi.fn(async () => (Date.now() < startedAt + 3 * HOUR_MS ? timedOut : summarized));
      await capture(run);
      await retryUntilStored(run);

      expect(Date.now()).toBeLessThan(startedAt + 4 * HOUR_MS);
      // 1 min, 5 min, then every 30 min: one model run per attempt.
      expect(run).toHaveBeenCalledTimes(9);
      // Filed under the day of the conversation, though it was stored after midnight.
      const daily = await readFile(join(dir, "memory", "2026-12-24.md"), "utf8");
      expect(daily).toContain("dental launch plan was approved");
      expect(daily).not.toContain("not persisted");
      expect(losses).toEqual([]);
      const state = await readState();
      expect(state).toMatchObject({ retryCount: 0, pending: [] });
      expect(state.transientRetryCount).toBeUndefined();
    });

    it("reports nothing when a retry succeeds after two failures", async () => {
      const run = vi
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error("Too many requests"), { status: 429 }))
        .mockRejectedValueOnce(Object.assign(new Error("Bad gateway"), { status: 502 }))
        .mockResolvedValue(summarized);
      await capture(run);
      await retryUntilStored(run);
      expect(run).toHaveBeenCalledTimes(3);
      expect(losses).toEqual([]);
    });

    it("stores a stub and reports one loss when the outage outlasts the retries", async () => {
      const run = vi.fn(async () => timedOut);
      await capture(run);
      await retryUntilStored(run);

      const hours = (Date.now() - startedAt) / HOUR_MS;
      expect(hours).toBeGreaterThan(23);
      expect(hours).toBeLessThan(24.5);
      expect(await readFile(join(dir, "memory", "2026-12-24.md"), "utf8")).toContain(
        "not persisted",
      );
      expect(losses).toHaveLength(1);
      expect(losses[0]).toMatchObject({
        failureKind: "timeout",
        reasonCode: "retry_horizon_reached",
        attempts: 50,
        userTurns: 1,
      });
      expect(JSON.stringify(losses)).not.toContain("dental");
    });

    it("gives up on unusable output after three attempts, whatever the outage added", async () => {
      const run = vi
        .fn()
        .mockResolvedValueOnce(timedOut)
        .mockResolvedValueOnce(timedOut)
        .mockResolvedValue({ payloads: [{ text: "I cannot summarize this." }] });
      await capture(run);
      await retryUntilStored(run);
      expect(run).toHaveBeenCalledTimes(5);
      expect(losses).toHaveLength(1);
      expect(losses[0]).toMatchObject({
        failureKind: "invalid_output",
        reasonCode: "attempt_limit_reached",
        attempts: 5,
      });
    });

    it("does not lose a conversation to one failure after a long suspend", async () => {
      const run = vi
        .fn()
        .mockResolvedValueOnce(timedOut)
        .mockResolvedValueOnce(timedOut)
        .mockResolvedValue(summarized);
      await capture(run);
      await makeManager(run).finalizeSessionForTest({ workspaceDir: dir, sessionHash });
      vi.setSystemTime(startedAt + 72 * HOUR_MS);
      await retryUntilStored(run);
      expect(run).toHaveBeenCalledTimes(3);
      expect(losses).toEqual([]);
    });

    it("reports a loss once when writing the stub has to be retried", async () => {
      const run = vi.fn(async () => ({ payloads: [{ text: "not json" }] }));
      await capture(run);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await makeManager(run).finalizeSessionForTest({ workspaceDir: dir, sessionHash });
        vi.setSystemTime(((await readState()).retryAt ?? 0) + 1);
      }
      await writeFile(join(dir, "memory"), "blocks the daily directory", "utf8");
      await expect(
        makeManager(run).finalizeSessionForTest({ workspaceDir: dir, sessionHash }),
      ).rejects.toMatchObject({ code: "EEXIST" });
      expect(losses).toEqual([]);

      await rm(join(dir, "memory"), { force: true });
      vi.setSystemTime(((await readState()).retryAt ?? 0) + 1);
      await retryUntilStored(run);
      expect(run).toHaveBeenCalledTimes(3);
      expect(losses).toHaveLength(1);
      expect(losses[0]).toMatchObject({ failureKind: "invalid_output", attempts: 3 });
    });

    const refused = {
      payloads: [{ text: "402 Monthly budget exceeded", isError: true }],
      meta: { durationMs: 200 },
    };

    it("keeps the conversation when a team tops up an hour later", async () => {
      const run = vi.fn(async () => (Date.now() < startedAt + HOUR_MS ? refused : summarized));
      await capture(run);
      await retryUntilStored(run);
      expect(await readFile(join(dir, "memory", "2026-12-24.md"), "utf8")).toContain(
        "dental launch plan was approved",
      );
      expect(losses).toEqual([]);
    });

    it("marks the stub of a team that never tops up as refused, not failed", async () => {
      const run = vi.fn(async () => refused);
      await capture(run);
      await retryUntilStored(run);
      expect(run).toHaveBeenCalledTimes(50);
      expect(losses).toHaveLength(1);
      expect(losses[0]).toMatchObject({
        failureKind: "billing",
        reasonCode: "credit_or_plan_refused",
      });
    });

    // Three prompts' worth of pending text.
    const seedBacklog = async (id: string, lastActivityAt: number) => {
      const state = createConversationSessionState({
        sessionHash: hashIdentifier(id),
        agentId: "marketing",
      });
      state.lastActivityAt = lastActivityAt;
      state.pending = ["a", "b", "c"].map((name) => ({
        role: "user" as const,
        text: `${id} `.padEnd(9_000, name),
        fingerprint: name.repeat(64),
      }));
      await writeConversationSessionState(dir, state);
    };

    it("settles a failure every chunk shares once, for the whole backlog", async () => {
      const run = vi.fn(async () => {
        throw Object.assign(new Error("Bad request"), { status: 400 });
      });
      await seedBacklog(sessionId, startedAt);
      await retryUntilStored(run);
      expect(run).toHaveBeenCalledTimes(3);
      expect(losses).toHaveLength(1);
      expect(losses[0]).toMatchObject({ failureKind: "format", userTurns: 3 });
      expect((await readState()).pending).toEqual([]);
    });

    it("gives up only on the chunk whose summary is unusable", async () => {
      const run = vi.fn(async () => ({ payloads: [{ text: "not json" }] }));
      await seedBacklog(sessionId, startedAt);
      await retryUntilStored(run);
      expect(losses[0]).toMatchObject({ failureKind: "invalid_output", userTurns: 1 });
      expect((await readState()).pending).toHaveLength(2);
    });

    it("serves the longest-waiting session before more of a long backlog", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const ids = ["wait-a", "wait-b", "wait-c", "wait-d"];
      for (const [index, id] of ids.entries()) {
        await seedBacklog(id, startedAt - HOUR_MS + index);
      }
      const served: string[] = [];
      const run = vi.fn(async ({ prompt }: { prompt: string }) => {
        served.push(ids.find((id) => prompt.includes(`user: ${id} `)) ?? "unknown");
        return summarized;
      });
      const manager = makeManager(run);
      manager["knownWorkspaces"].add(dir);
      for (let tick = 0; tick < 4; tick += 1) {
        vi.setSystemTime(startedAt + tick * 60_000);
        await manager["tick"]();
        await vi.waitFor(() => expect(manager["activeFinalizations"].size).toBe(0));
      }
      expect(served.slice(0, 4).toSorted()).toEqual(ids);
      expect(served.slice(4).toSorted()).toEqual(ids);
    });

    describe("in an active chat", () => {
      const MINUTE_MS = 60_000;
      const marker = (turn: number, role: string) => `[${role}-${turn}]`;
      const half = (turn: number, role: string) => marker(turn, role).padEnd(2_250, "x");

      // The real paths: agent_end captures, the service tick retries.
      async function chatThroughOutage(params: {
        turns: number;
        turnEveryMs: number;
        outageMs: number;
      }) {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(startedAt);
        const answeredAt: number[] = [];
        let covered = "";
        const run = vi.fn(async ({ prompt }: { prompt: string }) => {
          if (Date.now() < startedAt + params.outageMs) {
            return timedOut;
          }
          answeredAt.push(Date.now());
          covered += prompt;
          return summarized;
        });
        const manager = makeManager(run);
        manager["knownWorkspaces"].add(dir);
        const settle = () =>
          vi.waitFor(() => expect(manager["activeFinalizations"].size).toBe(0), { interval: 1 });
        const messages: { role: string; content: string }[] = [];
        const endAt = startedAt + params.outageMs + 2 * HOUR_MS;
        for (let now = startedAt, turn = 0; now < endAt; now += MINUTE_MS) {
          vi.setSystemTime(now);
          if (turn < params.turns && now >= startedAt + turn * params.turnEveryMs) {
            messages.push({ role: "user", content: half(turn, "user") });
            messages.push({ role: "assistant", content: half(turn, "assistant") });
            turn += 1;
            await manager.captureAgentEnd(
              { success: true, messages: [...messages] },
              { agentId: "marketing", sessionId, workspaceDir: dir, trigger: "user" },
            );
            await settle();
          }
          await manager["tick"]();
          await settle();
        }
        return { answeredAt, covered };
      }

      it("covers every turn of a four-hour outage, one chunk at a time", async () => {
        const { answeredAt, covered } = await chatThroughOutage({
          turns: 8,
          turnEveryMs: 30 * MINUTE_MS,
          outageMs: 4 * HOUR_MS,
        });
        for (let turn = 0; turn < 8; turn += 1) {
          expect(covered).toContain(marker(turn, "user"));
          expect(covered).toContain(marker(turn, "assistant"));
        }
        expect(answeredAt).toHaveLength(4);
        for (let index = 1; index < answeredAt.length; index += 1) {
          expect(answeredAt[index] - answeredAt[index - 1]).toBeGreaterThan(MINUTE_MS / 2);
        }
        expect((await readState()).pending).toEqual([]);
        expect(losses).toEqual([]);
      });

      it("reports the turns dropped at the cap once, and covers the rest", async () => {
        const { covered } = await chatThroughOutage({
          turns: 60,
          turnEveryMs: 4 * MINUTE_MS,
          outageMs: 4 * HOUR_MS,
        });
        // 200,000 characters hold the last 44 of 60 turns of 4,500.
        expect(covered).not.toContain(marker(15, "user"));
        for (let turn = 16; turn < 60; turn += 1) {
          expect(covered).toContain(marker(turn, "user"));
          expect(covered).toContain(marker(turn, "assistant"));
        }
        expect(losses).toHaveLength(1);
        expect(losses[0]).toMatchObject({
          failureKind: "backlog_overflow",
          reasonCode: "pending_cap_reached",
          userTurns: 16,
        });
      });

      it("gives up on the whole backlog with one stub and one event", async () => {
        await chatThroughOutage({
          turns: 8,
          turnEveryMs: 30 * MINUTE_MS,
          outageMs: 25 * HOUR_MS,
        });
        expect(losses).toHaveLength(1);
        expect(losses[0]).toMatchObject({ reasonCode: "retry_horizon_reached", userTurns: 8 });
        expect((await readState()).pending).toEqual([]);
      });
    });

    it("splits a message longer than a prompt instead of dropping its start", async () => {
      const text = `START ${"x".repeat(15_000)} END`;
      const run = vi.fn(async (_params: unknown) => summarized);
      const state = createConversationSessionState({ sessionHash, agentId: "marketing" });
      // As an older version left it: claimed whole, then restarted.
      state.lastActivityAt = startedAt;
      state.inFlight = {
        checkpointId: "older",
        entries: [{ role: "user", text, fingerprint: "a".repeat(64) }],
        startedAt,
        sequence: 1,
        startFingerprint: "a".repeat(64),
        endFingerprint: "a".repeat(64),
      };
      await writeConversationSessionState(dir, state);
      await makeManager(run).finalizeSessionForTest({ workspaceDir: dir, sessionHash });
      vi.setSystemTime(startedAt + HOUR_MS);
      await makeManager(run).finalizeSessionForTest({ workspaceDir: dir, sessionHash });
      const prompts = run.mock.calls.map(([params]) => (params as { prompt: string }).prompt);
      expect(prompts).toHaveLength(2);
      expect(prompts[0]).toContain("START");
      expect(prompts[1]).toContain("END");
      expect((await readState()).pending).toEqual([]);
    });

    it("retries a backlog of sessions two at a time", async () => {
      let release: (value: typeof summarized) => void = () => undefined;
      const answered = new Promise<typeof summarized>((resolve) => {
        release = resolve;
      });
      const run = vi.fn(() => answered);
      for (let index = 0; index < 5; index += 1) {
        await capture(run, `backlog-${index}`);
      }
      vi.setSystemTime(startedAt + HOUR_MS);
      vi.useRealTimers();
      vi.spyOn(Date, "now").mockReturnValue(startedAt + HOUR_MS);
      const manager = makeManager(run);
      manager.start(dir);
      try {
        await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(run).toHaveBeenCalledTimes(2);
      } finally {
        manager.stop();
        release(summarized);
      }
      await vi.waitFor(async () => {
        const daily = await readFile(join(dir, "memory", "2026-12-24.md"), "utf8");
        expect(parseCheckpointRecords(daily)).toHaveLength(2);
      });
    });
  });

  it("records proposals without touching canonical memory in shadow mode", async () => {
    const runEmbeddedPiAgent = vi.fn(async () => ({
      payloads: [
        {
          text: JSON.stringify({
            summary: "The user completed a detailed campaign planning conversation.",
            topics: ["campaign planning"],
          }),
        },
      ],
    }));
    const api = makeApi(runEmbeddedPiAgent);
    const config = resolveConversationCheckpointConfig(
      { conversationCheckpoints: { mode: "shadow" } },
      null,
    );
    const manager = new ConversationCheckpointManager(api, config);
    const ctx = {
      agentId: "marketing",
      sessionKey: "agent:marketing:web:shadow-user",
      workspaceDir: dir,
      trigger: "user",
    };
    const sessionHash = hashIdentifier(ctx.sessionKey);
    await manager.captureAgentEnd(
      {
        success: true,
        messages: [
          { role: "user", content: "Let's create a detailed campaign plan for the new launch." },
          { role: "assistant", content: "The campaign phases and launch criteria are now ready." },
        ],
      },
      ctx,
    );
    await manager.finalizeSessionForTest({ workspaceDir: dir, sessionHash });

    await expect(access(join(dir, "memory"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(join(dir, "MEMORY.md"))).rejects.toMatchObject({ code: "ENOENT" });
    const shadowDir = join(dir, ".magister", "state", "conversation-checkpoints", "shadow");
    const shadowFiles = await readdir(shadowDir);
    expect(shadowFiles).toHaveLength(1);
    expect(await readFile(join(shadowDir, shadowFiles[0]), "utf8")).toContain(
      "campaign planning conversation",
    );
  });

  it("defers a prepared write failure and reuses its model output, id, and date", async () => {
    vi.useFakeTimers();
    const startedAt = Date.UTC(2026, 6, 22, 23, 59);
    vi.setSystemTime(startedAt);
    const runEmbeddedPiAgent = vi.fn(async () => ({
      payloads: [
        {
          text: JSON.stringify({
            summary: "The user completed a detailed launch planning conversation.",
            topics: ["launch planning"],
          }),
        },
      ],
    }));
    const api = makeApi(runEmbeddedPiAgent);
    const config = resolveConversationCheckpointConfig(
      { conversationCheckpoints: { mode: "active" } },
      null,
    );
    const manager = new ConversationCheckpointManager(api, config);
    const ctx = {
      agentId: "marketing",
      sessionId: "prepared-retry-session",
      workspaceDir: dir,
      trigger: "user",
    };
    const sessionHash = hashIdentifier(ctx.sessionId);
    await manager.captureAgentEnd(
      {
        success: true,
        messages: [
          { role: "user", content: "Please build the detailed launch sequence for the campaign." },
          { role: "assistant", content: "The launch sequence and handoff are complete." },
        ],
      },
      ctx,
    );
    await writeFile(join(dir, "memory"), "blocks the daily directory", "utf8");

    await expect(
      manager.finalizeSessionForTest({ workspaceDir: dir, sessionHash }),
    ).rejects.toMatchObject({ code: "EEXIST" });
    expect(runEmbeddedPiAgent).toHaveBeenCalledTimes(1);
    let state = await readConversationSessionState({
      workspaceDir: dir,
      sessionHash,
      agentId: "marketing",
    });
    expect(state.inFlight?.prepared?.summary).toContain("launch planning");
    expect(state.inFlight?.startedAt).toBe(startedAt);
    expect(state.retryAt).toBe(startedAt + 5 * 60_000);
    const checkpointId = state.inFlight?.checkpointId;
    if (!checkpointId) {
      throw new Error("prepared checkpoint id missing");
    }

    await manager.finalizeSessionForTest({ workspaceDir: dir, sessionHash });
    expect(runEmbeddedPiAgent).toHaveBeenCalledTimes(1);

    await rm(join(dir, "memory"), { force: true });
    await mkdir(join(dir, "memory"));
    vi.setSystemTime(startedAt + 5 * 60_000 + 1);
    await manager.finalizeSessionForTest({ workspaceDir: dir, sessionHash });
    expect(runEmbeddedPiAgent).toHaveBeenCalledTimes(1);
    const daily = await readFile(join(dir, "memory", "2026-07-22.md"), "utf8");
    expect(parseCheckpointRecords(daily).map((record) => record.checkpointId)).toEqual([
      checkpointId,
    ]);
    await expect(access(join(dir, "memory", "2026-07-23.md"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    state = await readConversationSessionState({
      workspaceDir: dir,
      sessionHash,
      agentId: "marketing",
    });
    expect(state).toMatchObject({ sequence: 1, retryCount: 0 });
    expect(state.inFlight).toBeUndefined();
  });

  it("ignores failed, non-user, and reviewer runs", async () => {
    const runEmbeddedPiAgent = vi.fn();
    const api = makeApi(runEmbeddedPiAgent);
    const config = resolveConversationCheckpointConfig(
      { conversationCheckpoints: { mode: "active" } },
      null,
    );
    const manager = new ConversationCheckpointManager(api, config);
    const messages = [
      { role: "user", content: "This is a detailed conversation that would normally be saved." },
      { role: "assistant", content: "I completed the detailed project work." },
    ];
    await manager.captureAgentEnd(
      { success: false, messages },
      { sessionId: "failed", workspaceDir: dir, trigger: "user" },
    );
    await manager.captureAgentEnd(
      { success: true, messages },
      { sessionId: "manual", workspaceDir: dir, trigger: "manual" },
    );
    await manager.captureAgentEnd(
      { success: true, messages },
      { agentId: "reviewer", sessionId: "review", workspaceDir: dir, trigger: "user" },
    );
    for (const sessionId of ["failed", "manual", "review"]) {
      await manager.finalizeSessionForTest({
        workspaceDir: dir,
        sessionHash: hashIdentifier(sessionId),
      });
    }
    expect(runEmbeddedPiAgent).not.toHaveBeenCalled();
  });

  it("finalizes pre-compaction capture once when the transcript is seen again", async () => {
    const runEmbeddedPiAgent = vi.fn(async () => ({
      payloads: [
        {
          text: JSON.stringify({
            summary: "The long planning chat reached a stable pre-compaction checkpoint.",
            topics: ["planning"],
          }),
        },
      ],
    }));
    const api = makeApi(runEmbeddedPiAgent);
    const config = resolveConversationCheckpointConfig(
      { conversationCheckpoints: { mode: "active" } },
      null,
    );
    const manager = new ConversationCheckpointManager(api, config);
    const ctx = {
      agentId: "marketing",
      sessionId: "compaction-session",
      workspaceDir: dir,
      trigger: "user",
    };
    const checkpointDate = new Date().toISOString().slice(0, 10);
    const messages = [
      { role: "user", content: "Build the complete launch plan with channels and milestones." },
      { role: "assistant", content: "The channel plan and all milestones are complete." },
    ];
    await manager.captureAgentEnd({ success: true, messages }, ctx);
    await manager.captureBeforeCompaction(messages, ctx);
    const sessionHash = hashIdentifier(ctx.sessionId);
    await vi.waitFor(async () => {
      const state = await readConversationSessionState({
        workspaceDir: dir,
        sessionHash,
        agentId: "marketing",
      });
      expect(state.sequence).toBe(1);
    });

    await manager.captureBeforeCompaction(messages, ctx);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const daily = await readFile(join(dir, "memory", `${checkpointDate}.md`), "utf8");
    expect(parseCheckpointRecords(daily)).toHaveLength(1);
    expect(runEmbeddedPiAgent).toHaveBeenCalledTimes(1);
  });

  function makeApi(runEmbeddedPiAgent: ReturnType<typeof vi.fn>): OpenClawPluginApi {
    return {
      config: {
        agents: {
          list: [{ id: "marketing", workspace: dir }],
          defaults: { userTimezone: "UTC" },
        },
      },
      pluginConfig: {
        conversationCheckpoints: { mode: "active" },
      },
      runtime: {
        agent: {
          resolveAgentDir: () => dir,
          runEmbeddedPiAgent,
        },
      },
      logger: {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    } as unknown as OpenClawPluginApi;
  }
});
