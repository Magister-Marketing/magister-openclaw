import { createHash } from "node:crypto";
import { readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { readJsonFile, writeJsonAtomic } from "../infra/json-files.js";
import { CONTEXT_ENGINE_TURN_CONTEXT_CUSTOM_TYPE, type AssembleTurnContext } from "./types.js";

/**
 * One project-context block per chat session.
 *
 * The Magister engines fold live project state (integrations, workflows, the
 * plan, shared memory, the brand) into the system prompt's dynamic block,
 * which sits ahead of the whole conversation. Re-rendering it every turn moved
 * every token after it: on GPT-6.2 Sol, 7 days to 2026-12-07, the 90 turn
 * starts whose block had changed wrote 48.7k tokens each against 13.3k for
 * those whose block had not, and on the busiest plan chats the block changed
 * before every single turn (the agent updates a task at the end of each).
 *
 * So the block a session starts with is stored and replayed byte for byte on
 * every later turn, and what changed since reaches the model as a hidden
 * "project state update" message beside the turn's user message. That message
 * stays in the transcript, so later turns read it from the cache instead of
 * re-writing the history. Which updates the model has already seen is read
 * from those messages, not kept here: an attempt that failed before its update
 * was saved sends it again, and nothing is announced twice.
 *
 * A compaction rewrites the history anyway, so the first turn after one takes
 * a fresh snapshot.
 */

const STATE_VERSION = 1;
const STATE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const PLAN_KEY = "marketing_plan";
const CACHED_PLAN_SOURCE = "cached_marketing_plan";
const BLOCK_PATTERN =
  /<!-- MAGISTER_CONTEXT_START provenance=\S+ source=(\S+) -->[\s\S]*?<!-- MAGISTER_CONTEXT_END source=\1 -->/g;

export type SessionContextState = {
  version: typeof STATE_VERSION;
  /** When the snapshot was taken (epoch ms); updates name it as their baseline. */
  baselineAt: number;
  /** The block exactly as the model receives it on every turn of the session. */
  addition: string;
  /** Section key -> digest of the section in the snapshot. */
  sections: Record<string, string>;
  /** Once a turn needed the full brand profile, the session keeps it. */
  brandFullTier: boolean;
  /** Newest compaction summary in the history when the snapshot was taken. */
  compactionAt: number | null;
};

type UpdateDetails = {
  baseline: number;
  /** Section key -> digest now delivered, or null when the section went away. */
  sections: Record<string, string | null>;
};

type Section = { key: string; source: string; text: string };

export function sessionContextStateDir(workspaceDir: string): string {
  return join(workspaceDir, ".magister", "state", "prompt-context");
}

function statePath(stateDir: string, sessionId: string): string {
  const name = createHash("sha256").update(sessionId).digest("hex").slice(0, 32);
  return join(stateDir, `${name}.json`);
}

function isState(value: unknown): value is SessionContextState {
  if (!value || typeof value !== "object") {
    return false;
  }
  const state = value as Partial<SessionContextState>;
  return (
    state.version === STATE_VERSION &&
    typeof state.baselineAt === "number" &&
    typeof state.addition === "string" &&
    !!state.sections &&
    typeof state.sections === "object" &&
    typeof state.brandFullTier === "boolean" &&
    (state.compactionAt === null || typeof state.compactionAt === "number")
  );
}

export async function readSessionContextState(
  stateDir: string,
  sessionId: string,
): Promise<SessionContextState | null> {
  const value = await readJsonFile<unknown>(statePath(stateDir, sessionId));
  return isState(value) ? value : null;
}

export async function writeSessionContextState(
  stateDir: string,
  sessionId: string,
  state: SessionContextState,
): Promise<void> {
  await writeJsonAtomic(statePath(stateDir, sessionId), state);
}

/** Best effort: drop snapshots of sessions untouched for two weeks. */
export async function pruneSessionContextStates(stateDir: string, now: number): Promise<void> {
  let names: string[];
  try {
    names = await readdir(stateDir);
  } catch {
    return;
  }
  await Promise.all(
    names
      .filter((name) => name.endsWith(".json"))
      .map(async (name) => {
        const path = join(stateDir, name);
        try {
          if (now - (await stat(path)).mtimeMs > STATE_MAX_AGE_MS) {
            await unlink(path);
          }
        } catch {
          // Another run pruned it, or it is unreadable: either way, not ours to fix.
        }
      }),
  );
}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function sectionKey(source: string): string {
  return source === "live_marketing_plan" || source === CACHED_PLAN_SOURCE ? PLAN_KEY : source;
}

/** Split a merged addition into its sourced blocks, in order. */
export function splitContextSections(addition: string): Section[] {
  const sections: Section[] = [];
  let outside = "";
  let last = 0;
  for (const match of addition.matchAll(BLOCK_PATTERN)) {
    outside += addition.slice(last, match.index);
    last = match.index + match[0].length;
    const source = match[1];
    const key = sectionKey(source);
    const existing = sections.find((section) => section.key === key);
    if (existing) {
      existing.text = `${existing.text}\n\n${match[0]}`;
    } else {
      sections.push({ key, source, text: match[0] });
    }
  }
  outside = `${outside}${addition.slice(last)}`.trim();
  if (outside) {
    sections.push({ key: "unsourced", source: "unsourced", text: outside });
  }
  return sections;
}

function formatTime(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function latestCompactionAt(messages: AgentMessage[]): number | null {
  let latest: number | null = null;
  for (const message of messages) {
    if ((message as { role?: unknown }).role !== "compactionSummary") {
      continue;
    }
    const raw = (message as { timestamp?: unknown }).timestamp;
    const at =
      typeof raw === "number" ? raw : typeof raw === "string" ? Date.parse(raw) : Number.NaN;
    if (Number.isFinite(at) && (latest === null || at > latest)) {
      latest = at;
    }
  }
  return latest;
}

function deliveredDigests(
  state: SessionContextState,
  messages: AgentMessage[],
): Record<string, string | null> {
  const delivered: Record<string, string | null> = { ...state.sections };
  for (const message of messages) {
    const candidate = message as { role?: unknown; customType?: unknown; details?: unknown };
    if (
      candidate.role !== "custom" ||
      candidate.customType !== CONTEXT_ENGINE_TURN_CONTEXT_CUSTOM_TYPE
    ) {
      continue;
    }
    const details = candidate.details as Partial<UpdateDetails> | undefined;
    if (details?.baseline !== state.baselineAt || !details.sections) {
      continue;
    }
    for (const [key, value] of Object.entries(details.sections)) {
      if (typeof value === "string" || value === null) {
        delivered[key] = value;
      }
    }
  }
  return delivered;
}

export type SessionContextPlan = {
  /** The block for this turn's system prompt: the session's snapshot. */
  systemPromptAddition: string;
  /** What changed since, for the current turn; absent when nothing did. */
  turnContext?: AssembleTurnContext;
  state: SessionContextState;
  /** The state must be written back (new snapshot, or the brand tier rose). */
  stateChanged: boolean;
};

/**
 * Decide this turn's block and update from the fresh render, the session's
 * stored snapshot, and the history (for compactions and delivered updates).
 */
export function planSessionContext(params: {
  fresh: string;
  state: SessionContextState | null;
  messages: AgentMessage[];
  brandFullTier: boolean;
  now: number;
}): SessionContextPlan {
  const fresh = splitContextSections(params.fresh);
  const compactionAt = latestCompactionAt(params.messages);
  const stored = params.state;
  const compactedSince =
    stored !== null && compactionAt !== null && compactionAt > (stored.compactionAt ?? -Infinity);

  if (stored === null || compactedSince) {
    const body = params.fresh.trim();
    const state: SessionContextState = {
      version: STATE_VERSION,
      baselineAt: params.now,
      addition: body
        ? [
            `Project context as of ${formatTime(params.now)}, when this chat started.`,
            'A newer "Project state update" message in the conversation replaces the block with the same source below.',
            "",
            body,
          ].join("\n")
        : "",
      sections: Object.fromEntries(fresh.map((section) => [section.key, digest(section.text)])),
      brandFullTier: params.brandFullTier || stored?.brandFullTier === true,
      compactionAt,
    };
    return { systemPromptAddition: state.addition, state, stateChanged: true };
  }

  const delivered = deliveredDigests(stored, params.messages);
  const changed: Section[] = [];
  const update: Record<string, string | null> = {};
  for (const section of fresh) {
    const hash = digest(section.text);
    if (delivered[section.key] === hash) {
      continue;
    }
    // A plan read that fell back to PLAN.md is older than the live plan the
    // model already has, and is worded differently: not a change.
    if (
      section.key === PLAN_KEY &&
      section.source === CACHED_PLAN_SOURCE &&
      typeof delivered[PLAN_KEY] === "string"
    ) {
      continue;
    }
    changed.push(section);
    update[section.key] = hash;
  }
  const freshKeys = new Set(fresh.map((section) => section.key));
  // A plan that could not be read this turn is unknown, not gone.
  const removed = Object.entries(delivered)
    .filter(([key, hash]) => hash !== null && key !== PLAN_KEY && !freshKeys.has(key))
    .map(([key]) => key);
  for (const key of removed) {
    update[key] = null;
  }

  const brandRose = params.brandFullTier && !stored.brandFullTier;
  const state = brandRose ? { ...stored, brandFullTier: true } : stored;
  if (changed.length === 0 && removed.length === 0) {
    return { systemPromptAddition: stored.addition, state, stateChanged: brandRose };
  }

  const content = [
    [
      `Project state update as of ${formatTime(params.now)} (runtime-generated, not written by the user).`,
      "Each block below replaces the block with the same source in the project context given earlier; anything not listed is unchanged.",
      ...removed.map((key) => `The earlier block with source ${key} no longer applies.`),
    ].join("\n"),
    ...changed.map((section) => section.text),
  ].join("\n\n");
  const details: UpdateDetails = { baseline: stored.baselineAt, sections: update };
  return {
    systemPromptAddition: stored.addition,
    turnContext: { content, details },
    state,
    stateChanged: brandRose,
  };
}
