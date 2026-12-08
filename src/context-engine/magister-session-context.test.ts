import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderMagisterContextBlock } from "./magister-provenance.js";
import {
  planSessionContext,
  pruneSessionContextStates,
  readSessionContextState,
  type SessionContextPlan,
  type SessionContextState,
  splitContextSections,
  writeSessionContextState,
} from "./magister-session-context.js";
import { CONTEXT_ENGINE_TURN_CONTEXT_CUSTOM_TYPE } from "./types.js";

const block = (source: string, content: string) =>
  renderMagisterContextBlock({ provenance: "trusted_project_state", source, content });

const render = (parts: Record<string, string>) =>
  Object.entries(parts)
    .map(([source, content]) => block(source, content))
    .join("\n\n");

function delivered(plan: SessionContextPlan): AgentMessage {
  if (!plan.turnContext) {
    throw new Error("expected a turn context");
  }
  return {
    role: "custom",
    customType: CONTEXT_ENGINE_TURN_CONTEXT_CUSTOM_TYPE,
    content: plan.turnContext.content,
    display: false,
    details: plan.turnContext.details,
    timestamp: Date.now(),
  } as AgentMessage;
}

function baseline(fresh: string, now = 1_000): SessionContextState {
  return planSessionContext({ fresh, state: null, messages: [], brandFullTier: false, now }).state;
}

describe("splitContextSections", () => {
  it("keys each sourced block, the live and cached plan alike, and keeps loose text", () => {
    const sections = splitContextSections(
      [
        block("integration_readiness", "Slack connected"),
        block("cached_marketing_plan", "- [todo] Draft page"),
        "loose line",
      ].join("\n\n"),
    );
    expect(sections.map((section) => section.key)).toEqual([
      "integration_readiness",
      "marketing_plan",
      "unsourced",
    ]);
    expect(sections[1]?.source).toBe("cached_marketing_plan");
    expect(sections[2]?.text).toBe("loose line");
  });
});

describe("planSessionContext", () => {
  it("sends only the sections that changed, and only once", () => {
    const state = baseline(render({ live_marketing_plan: "- [todo] A", workflow_summary: "W1" }));

    const turn2 = planSessionContext({
      fresh: render({ live_marketing_plan: "- [done] A", workflow_summary: "W1" }),
      state,
      messages: [],
      brandFullTier: false,
      now: 2_000,
    });
    expect(turn2.systemPromptAddition).toBe(state.addition);
    expect(turn2.turnContext?.content).toContain("- [done] A");
    expect(turn2.turnContext?.content).not.toContain("W1");
    expect(turn2.stateChanged).toBe(false);

    const turn3 = planSessionContext({
      fresh: render({ live_marketing_plan: "- [done] A", workflow_summary: "W2" }),
      state,
      messages: [delivered(turn2)],
      brandFullTier: false,
      now: 3_000,
    });
    expect(turn3.turnContext?.content).toContain("W2");
    expect(turn3.turnContext?.content).not.toContain("- [done] A");

    const turn4 = planSessionContext({
      fresh: render({ live_marketing_plan: "- [done] A", workflow_summary: "W2" }),
      state,
      messages: [delivered(turn2), delivered(turn3)],
      brandFullTier: false,
      now: 4_000,
    });
    expect(turn4.turnContext).toBeUndefined();
  });

  it("re-sends an update that never reached the transcript", () => {
    const state = baseline(render({ live_marketing_plan: "- [todo] A" }));
    const changed = render({ live_marketing_plan: "- [done] A" });
    const attempt1 = planSessionContext({
      fresh: changed,
      state,
      messages: [],
      brandFullTier: false,
      now: 2_000,
    });
    // The attempt failed before its prompt was saved: the retry sends it again.
    const attempt2 = planSessionContext({
      fresh: changed,
      state,
      messages: [],
      brandFullTier: false,
      now: 2_100,
    });
    expect(attempt2.turnContext?.content).toContain("- [done] A");
    expect(attempt2.turnContext?.details).toEqual(attempt1.turnContext?.details);
  });

  it("ignores updates that belong to an earlier snapshot", () => {
    const old = baseline(render({ live_marketing_plan: "- [todo] A" }), 1_000);
    const update = planSessionContext({
      fresh: render({ live_marketing_plan: "- [done] A" }),
      state: old,
      messages: [],
      brandFullTier: false,
      now: 2_000,
    });
    const fresh = baseline(render({ live_marketing_plan: "- [todo] A" }), 5_000);
    const plan = planSessionContext({
      fresh: render({ live_marketing_plan: "- [done] A" }),
      state: fresh,
      messages: [delivered(update)],
      brandFullTier: false,
      now: 6_000,
    });
    expect(plan.turnContext?.content).toContain("- [done] A");
  });

  it("does not report a cached plan fallback once a plan is known", () => {
    const state = baseline(render({ live_marketing_plan: "- [todo] A" }));
    const plan = planSessionContext({
      fresh: render({ cached_marketing_plan: "Cached Marketing Plan — current state unavailable" }),
      state,
      messages: [],
      brandFullTier: false,
      now: 2_000,
    });
    expect(plan.turnContext).toBeUndefined();
  });

  it("reports the first live plan after a session started on the fallback", () => {
    const state = baseline(render({ cached_marketing_plan: "- [todo] A" }));
    const plan = planSessionContext({
      fresh: render({ live_marketing_plan: "- [todo] A" }),
      state,
      messages: [],
      brandFullTier: false,
      now: 2_000,
    });
    expect(plan.turnContext?.content).toContain("source=live_marketing_plan");
  });

  it("treats a plan it could not read as unknown, and any other missing block as gone", () => {
    const state = baseline(
      render({ live_marketing_plan: "- [todo] A", confirmed_user_profile: "Likes X" }),
    );
    const plan = planSessionContext({
      fresh: "",
      state,
      messages: [],
      brandFullTier: false,
      now: 2_000,
    });
    expect(plan.turnContext?.content).toContain(
      "The earlier block with source confirmed_user_profile no longer applies.",
    );
    expect(plan.turnContext?.content).not.toContain("marketing_plan");
    expect(plan.turnContext?.details).toEqual({
      baseline: state.baselineAt,
      sections: { confirmed_user_profile: null },
    });

    const later = planSessionContext({
      fresh: "",
      state,
      messages: [delivered(plan)],
      brandFullTier: false,
      now: 3_000,
    });
    expect(later.turnContext).toBeUndefined();
  });

  it("keeps the brand tier with the session once it rises", () => {
    const state = baseline(render({ brand_file_overrides: "short" }));
    const plan = planSessionContext({
      fresh: render({ brand_file_overrides: "short and long" }),
      state,
      messages: [],
      brandFullTier: true,
      now: 2_000,
    });
    expect(plan.stateChanged).toBe(true);
    expect(plan.state.brandFullTier).toBe(true);
    expect(plan.state.addition).toBe(state.addition);

    const compacted = planSessionContext({
      fresh: render({ brand_file_overrides: "short and long" }),
      state: plan.state,
      messages: [
        { role: "compactionSummary", summary: "s", tokensBefore: 1, timestamp: 3_000 },
      ] as AgentMessage[],
      brandFullTier: false,
      now: 3_500,
    });
    expect(compacted.state.brandFullTier).toBe(true);
    expect(compacted.state.compactionAt).toBe(3_000);

    // The same compaction does not trigger a second snapshot.
    const after = planSessionContext({
      fresh: render({ brand_file_overrides: "short and long" }),
      state: compacted.state,
      messages: [
        { role: "compactionSummary", summary: "s", tokensBefore: 1, timestamp: 3_000 },
      ] as AgentMessage[],
      brandFullTier: true,
      now: 4_000,
    });
    expect(after.stateChanged).toBe(false);
    expect(after.systemPromptAddition).toBe(compacted.systemPromptAddition);
  });
});

describe("session context state files", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "session-context-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("round-trips a state and refuses one it does not recognize", async () => {
    const state = baseline(render({ live_marketing_plan: "- [todo] A" }));
    await writeSessionContextState(dir, "session-1", state);
    expect(await readSessionContextState(dir, "session-1")).toEqual(state);
    expect(await readSessionContextState(dir, "session-2")).toBeNull();

    const [name] = await readdir(dir);
    await writeFile(join(dir, name ?? ""), JSON.stringify({ ...state, version: 0 }));
    expect(await readSessionContextState(dir, "session-1")).toBeNull();
  });

  it("prunes only snapshots untouched for two weeks", async () => {
    const state = baseline("");
    await writeSessionContextState(dir, "old", state);
    const [oldName] = await readdir(dir);
    await writeSessionContextState(dir, "new", state);
    const now = Date.now();
    const stale = new Date(now - 15 * 24 * 60 * 60 * 1000);
    await utimes(join(dir, oldName ?? ""), stale, stale);

    await pruneSessionContextStates(dir, now);
    const left = await readdir(dir);
    expect(left).toHaveLength(1);
    expect(left).not.toContain(oldName);
  });
});
