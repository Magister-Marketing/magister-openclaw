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
  touchSessionContextState,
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

function baseline(fresh: string): SessionContextState {
  return planSessionContext({
    fresh,
    state: null,
    messages: [],
    brandFullTier: false,
    now: 1_000,
  }).state;
}

function turn(state: SessionContextState, fresh: string, messages: AgentMessage[] = []) {
  return planSessionContext({
    fresh,
    state,
    messages,
    brandFullTier: false,
    now: 2_000,
  });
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
  it("names the snapshot by its content alone, not the clock or the session", () => {
    const fresh = render({ live_marketing_plan: "- [todo] A" });
    const first = baseline(fresh);
    // A snapshot that could not be stored is taken again: same bytes.
    expect(baseline(fresh).addition).toBe(first.addition);
    expect(first.addition).toContain(`context id ${first.id}`);
    // planSessionContext takes no session: another chat starting on the same
    // state sends the same bytes and reads the block from the cache.
    expect(baseline(render({ live_marketing_plan: "- [done] A" })).id).not.toBe(first.id);
  });

  it("sends only the live sections that changed, and only once", () => {
    const state = baseline(render({ live_marketing_plan: "- [todo] A", workflow_summary: "W1" }));

    const turn2 = turn(
      state,
      render({ live_marketing_plan: "- [done] A", workflow_summary: "W1" }),
    );
    expect(turn2.systemPromptAddition).toBe(state.addition);
    expect(turn2.turnContext?.content).toContain(`context id ${state.id}`);
    expect(turn2.turnContext?.content).toContain("- [done] A");
    expect(turn2.turnContext?.content).not.toContain("W1");
    expect(turn2.stateChanged).toBe(false);

    const turn3 = turn(
      state,
      render({ live_marketing_plan: "- [done] A", workflow_summary: "W2" }),
      [delivered(turn2)],
    );
    expect(turn3.turnContext?.content).toContain("W2");
    expect(turn3.turnContext?.content).not.toContain("- [done] A");

    const turn4 = turn(
      state,
      render({ live_marketing_plan: "- [done] A", workflow_summary: "W2" }),
      [delivered(turn2), delivered(turn3)],
    );
    expect(turn4.turnContext).toBeUndefined();
  });

  it("reports a finished workflow run, so the agent never reads a stale last run", () => {
    const listing = (run: string) => `- Weekly report\n  - Last run: ${run}`;
    const state = baseline(render({ workflow_summary: listing("never") }));
    expect(
      turn(state, render({ workflow_summary: listing("2026-12-07 11:00 x failed") })).turnContext
        ?.content,
    ).toContain("Last run: 2026-12-07 11:00 x failed");
  });

  it("re-sends an update that never reached the transcript", () => {
    const state = baseline(render({ live_marketing_plan: "- [todo] A" }));
    const changed = render({ live_marketing_plan: "- [done] A" });
    const attempt1 = turn(state, changed);
    // The attempt failed before its prompt was saved: the retry sends it again.
    const attempt2 = turn(state, changed);
    expect(attempt2.turnContext?.content).toContain("- [done] A");
    expect(attempt2.turnContext?.details).toEqual(attempt1.turnContext?.details);
  });

  it("ignores updates that belong to another snapshot", () => {
    const old = baseline(
      render({ live_marketing_plan: "- [todo] A", confirmed_user_profile: "v1" }),
    );
    const update = turn(
      old,
      render({ live_marketing_plan: "- [done] A", confirmed_user_profile: "v1" }),
    );
    const current = baseline(
      render({ live_marketing_plan: "- [todo] A", confirmed_user_profile: "v2" }),
    );
    const plan = turn(
      current,
      render({ live_marketing_plan: "- [done] A", confirmed_user_profile: "v2" }),
      [delivered(update)],
    );
    expect(plan.turnContext?.content).toContain(`context id ${current.id}`);
    expect(plan.turnContext?.content).toContain("- [done] A");
  });

  it("takes a new snapshot when memory or the brand changes, so old text leaves the prompt", () => {
    const state = baseline(
      render({ live_marketing_plan: "- [todo] A", shared_marketing_context: "rule 1" }),
    );
    const revoked = turn(
      state,
      render({ live_marketing_plan: "- [todo] A", shared_marketing_context: "access was denied" }),
    );
    expect(revoked.stateChanged).toBe(true);
    expect(revoked.turnContext).toBeUndefined();
    expect(revoked.systemPromptAddition).toContain("access was denied");
    expect(revoked.systemPromptAddition).not.toContain("rule 1");

    const removed = turn(state, render({ live_marketing_plan: "- [todo] A" }));
    expect(removed.stateChanged).toBe(true);
    expect(removed.systemPromptAddition).not.toContain("rule 1");
  });

  it("reports a fallback plan that differs, and nothing for a plan it could not read", () => {
    // PLAN.md is rewritten on every plan change: when the live read fails it
    // can hold a newer plan than the live one the model last had.
    const state = baseline(render({ live_marketing_plan: "- [todo] A\n- [todo] B" }));
    const fallback = turn(
      state,
      render({ cached_marketing_plan: "current state unavailable\n- [done] A" }),
    );
    expect(fallback.turnContext?.content).toContain("source=cached_marketing_plan");
    expect(fallback.turnContext?.content).toContain("- [done] A");
    const unread = turn(state, "");
    expect(unread.stateChanged).toBe(false);
    expect(unread.turnContext).toBeUndefined();
  });

  it("reports a newer fallback plan when the model only ever saw the fallback", () => {
    // The live read timed out on every turn: PLAN.md is all the model has, and
    // the Gateway rewrites it when the plan changes.
    const state = baseline(render({ cached_marketing_plan: "- [ready] A" }));
    expect(
      turn(state, render({ cached_marketing_plan: "- [done] A" })).turnContext?.content,
    ).toContain("- [done] A");
  });

  it("reports the first live plan after a session started on the fallback", () => {
    const state = baseline(render({ cached_marketing_plan: "- [todo] A" }));
    expect(
      turn(state, render({ live_marketing_plan: "- [todo] A" })).turnContext?.content,
    ).toContain("source=live_marketing_plan");
  });

  it("corrects an earlier update when a new snapshot gets that snapshot's id back", () => {
    const x = render({ live_marketing_plan: "- [todo] A", confirmed_user_profile: "v1" });
    const snapshotX = baseline(x);
    // Under X the model was told A is done...
    const done = turn(
      snapshotX,
      render({ live_marketing_plan: "- [done] A", confirmed_user_profile: "v1" }),
    );
    // ...then memory moved the session to another snapshot, and now everything
    // is back to X's exact content (A reopened, the memory edit reverted).
    const snapshotY = baseline(
      render({ live_marketing_plan: "- [done] A", confirmed_user_profile: "v2" }),
    );
    const back = turn(snapshotY, x, [delivered(done)]);
    expect(back.stateChanged).toBe(true);
    expect(back.state.id).toBe(snapshotX.id);
    // The history's update names this id and says done; the block says todo.
    expect(back.turnContext?.content).toContain(`context id ${snapshotX.id}`);
    expect(back.turnContext?.content).toContain("- [todo] A");
  });

  it("keeps the brand tier with the session, through a compaction", () => {
    const state = baseline(render({ brand_file_overrides: "short" }));
    const rose = planSessionContext({
      fresh: render({ brand_file_overrides: "short and long" }),
      state,
      messages: [],
      brandFullTier: true,
      now: 2_000,
    });
    expect(rose.stateChanged).toBe(true);
    expect(rose.state.brandFullTier).toBe(true);
    expect(rose.systemPromptAddition).toContain("short and long");

    const summary = [
      { role: "compactionSummary", summary: "s", tokensBefore: 1, timestamp: 3_000 },
    ] as AgentMessage[];
    const compacted = turn(rose.state, render({ brand_file_overrides: "short and long" }), summary);
    expect(compacted.stateChanged).toBe(true);
    expect(compacted.state.brandFullTier).toBe(true);
    expect(compacted.state.compactionAt).toBe(3_000);

    // The same compaction does not trigger a second snapshot.
    const after = turn(
      compacted.state,
      render({ brand_file_overrides: "short and long" }),
      summary,
    );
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
    await writeFile(join(dir, name ?? ""), JSON.stringify({ ...state, version: 1 }));
    expect(await readSessionContextState(dir, "session-1")).toBeNull();
  });

  it("prunes only snapshots unused for two weeks; a use counts", async () => {
    const state = baseline("");
    await writeSessionContextState(dir, "old", state);
    const [oldName] = await readdir(dir);
    await writeSessionContextState(dir, "new", state);
    const now = Date.now();
    const stale = new Date(now - 15 * 24 * 60 * 60 * 1000);
    for (const name of await readdir(dir)) {
      await utimes(join(dir, name), stale, stale);
    }
    // Both were written long ago; "new" was used today.
    await touchSessionContextState(dir, "new", now);

    await pruneSessionContextStates(dir, now);
    const left = await readdir(dir);
    expect(left).toHaveLength(1);
    expect(left).not.toContain(oldName);
  });
});
