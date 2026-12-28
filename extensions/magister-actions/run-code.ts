// Code the agent writes, run on the brand's machine. The script runs in the
// tool sandbox and reaches Magister through a socket this host serves, so one
// tool call can read, filter and loop over many actions; only what it prints
// goes back to the model.
//
// Two kinds of run share the socket, the SDK and the limits:
// - the hosted agent's run_code: each call is made by the same action tool the
//   agent would call itself (same Gateway checks, envelope, activity log and
//   per-chat availability), never one the machine's tool policy denies;
// - an outside agent's magister_run (Claude Code, Codex, Claude, ChatGPT over
//   MCP): the Gateway opens one request to this machine for the script and
//   keeps it open. Each call the script makes is written to that response as
//   a line; the Gateway makes it inside the MCP request that asked for the
//   run, so that connection's scopes and client rules apply inside the script
//   exactly as outside it, and posts the answer back. This machine never
//   holds that connection's identity, and the Gateway accepts nothing for a
//   run from anywhere but its own open request.
//
// Code may call what the agent may call, under the same rules. An action the
// brand's settings allow runs inside the script, as it does in a chat. One
// that would ask the person does not: the Gateway queues it (the call returns
// at once, and the script goes on), and when the script ends the person is
// asked ONCE for every queued step, as one ordinary approval ("Run 3 steps").
// The Gateway then runs what they approved, in the script's order, stopping
// at the first step that fails. A script that fails asks for nothing. Code
// never answers an approval (no hosted action can, and the Gateway refuses
// the MCP tools that record an answer when a script calls them). What a
// script may call without anyone being asked is the Gateway's decision too
// (code_steps.script_may_call): an action that acts outside Magister and asks
// nobody is refused there unless it is on its reviewed list.
//
// A later step may use an earlier queued step's result, which does not exist
// until the person approves: the SDK hands the script a stand-in that travels
// as a marker ("[[step 1: receipt.url]]"), the card shows the step with the
// marker in place, and the Gateway fills it from the approved step's real
// result when the card runs. Only a call that waits on the card can carry
// one. A script that needs the value itself (to read it, or for a call that
// runs at once) stops there with PENDING_EXIT: the steps queued so far are
// asked for, and the agent does the rest once the person has decided.
//
// The machine's credentials never enter the sandbox. The supervisor binds this
// host's socket into a run's attempt only (sandbox_supervisor.py
// HOST_TOOLS_SOCKET_PATH); reaching it is not authority. Each run gets a
// one-time grant that dies when the run ends; it never rides on a command line
// (the launcher sends it to the supervisor, which leaves it in an owner-only
// file for the SDK). Tool-call hooks see the run, not each call inside it: the
// turn budget counts a run as one call, which its own bounds (600 s, 1,000
// calls, 4 at a time, 25 steps for the person to approve) cap.
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, unlinkSync } from "node:fs";
import http from "node:http";
import { finished } from "node:stream/promises";
import { setImmediate as yieldToIO } from "node:timers/promises";
import { jsonResult, type OpenClawPluginToolContext } from "openclaw/plugin-sdk/core";
import { runWithGatewayDrain } from "openclaw/plugin-sdk/process-runtime";
import { Type } from "typebox";

export const RUN_CODE_TOOL_NAME = "run_code";
export const SANDBOX_LAUNCHER = "/usr/local/bin/magister-tool-sandbox";
export const SDK_DIR = "/usr/local/lib/magister/sdk";
export const GRANT_HEADER = "x-magister-run-grant";
const MAX_CODE_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = 32 * 1024;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_CALLS_PER_RUN = 1000;
/** Calls a run makes at once; the next waits its turn rather than being refused. */
const MAX_CONCURRENT_CALLS = 4;
/** A run's calls its result lists one by one; past this, its failures and the counts. */
const CALLS_SHOWN = 50;
/** The most one approval asks for (Gateway: code_steps.MAX_STEPS). */
const MAX_STEPS_PER_RUN = 25;
/** An earlier step's result inside a later call (Gateway: code_steps.MARKER_RE). */
const STEP_MARKER = /\[\[step ([1-9][0-9]?): [A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+){0,5}\]\]/g;
/** The SDK's exit status for a script that stopped where it needs a queued step's result. */
export const PENDING_EXIT = 75;
/** The error code the SDK ends such a script on. */
export const PENDING_CODE = "needs_earlier_step";
const DEFAULT_TIMEOUT_SECONDS = 120;
const MAX_TIMEOUT_SECONDS = 600;

export type CodeAction = {
  action: string;
  tool_name: string;
  description: string;
  input_schema: Record<string, unknown>;
  side_effect: string;
  spend_limited?: boolean;
  idempotency_policy?: string;
  retry_policy?: string;
  approval_policy: string;
};

type ActionTool = {
  execute: (callId: string, params: Record<string, unknown>) => Promise<{ details?: unknown }>;
};

/** A call queued for the run's one approval: what to ask with when the run ends. */
export type QueuedStep = { action: string; arguments: Record<string, unknown> };

/** One answer as the SDK reads it, whichever backend made the call. */
export type CallAnswer = {
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string; user_action?: string | null } | null;
  /** The action waits for the person: nothing has happened yet. */
  approval?: {
    /**
     * Queued for the run's one approval. Absent when the Gateway asked for
     * this call by itself (one that does not queue): it is then listed alone.
     */
    queued?: QueuedStep;
    operation_id: string | null;
    approval_url: string | null;
    message: string | null;
  } | null;
};

/** How the run's one approval ended, as the model reads it. */
export type StepsOutcome = {
  /**
   * approved: the person approved and every step ran. stopped: they approved
   * and a step did not succeed (the steps after it did not run). denied: they
   * said no. pending: the queued steps await a decision. not_asked:
   * nobody was asked for these steps. unanswered: the request to ask was
   * sent and no answer came back, so the person may have been asked. failed:
   * the approval ended without running the steps (it expired, or could not
   * be read). asked_before: an outside connection's run whose exact steps
   * were asked for before and are already decided; nobody was asked again and
   * nothing new ran (the hosted run reads that decision's own outcome).
   */
  state:
    | "approved"
    | "stopped"
    | "denied"
    | "pending"
    | "not_asked"
    | "unanswered"
    | "failed"
    | "asked_before";
  message: string;
  /** Each step's outcome, in order: status success, failed, running or not_run. */
  steps?: unknown[];
  approval_url?: string;
  decision_note?: string;
};

export type StepsRequest = {
  /** The queued calls, in the order the script made them. */
  steps: QueuedStep[];
  /**
   * One key for these exact steps (``stepsKey``): the same steps ask once,
   * however often they are sent, by this run or by the same script run again.
   */
  idempotencyKey: string;
  signal?: AbortSignal;
  onUpdate?: (update: ReturnType<typeof jsonResult>) => void;
};

/** What a run's calls reach. */
export type Runner = {
  call: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<{ status: number; answer: CallAnswer }>;
  search: (query: string, limit: number) => Promise<unknown[]>;
  /** Unmetered reads whose contract explicitly permits retries. */
  reads?: ReadonlySet<string>;
  /** Reads that cannot add a step, but may consume credits or provider quota. */
  meteredReads?: ReadonlySet<string>;
  /** Whether a call asks the person, when the runner knows before calling. */
  needsApproval?: (name: string) => boolean | undefined;
  /** Ask the person once for the steps a run queued, and wait as an approval-gated call does. */
  askForSteps: (request: StepsRequest) => Promise<StepsOutcome>;
};

type Grant = {
  expiresAt: number;
  runner: Runner;
  calls: Array<{ action: string; ok: boolean; error_code: string | null }>;
  /** Calls queued for the run's one approval, in the order the script made them. */
  steps: QueuedStep[];
  /** Calls the Gateway asked for by themselves (one that does not queue). */
  approvals: Array<{ action: string } & Omit<NonNullable<CallAnswer["approval"]>, "queued">>;
  /** Position among requested approval steps, excluding ordinary reads and direct calls. */
  firstCoveredStep?: number;
  /** Tools that asked for approval in this run, for a runner that cannot say before calling. */
  approvalTools: Set<string>;
  /** Calls that may ask and have not answered yet: counted with the steps once admitted. */
  asking: number;
  /** Calls admitted so far, with those still running. */
  admitted: number;
  inFlight: number;
  /** Dispatched calls only, distinct even for two reads of the same report. */
  dispatched: Map<http.ServerResponse, string>;
  /**
   * Calls waiting for one of the run's MAX_CONCURRENT_CALLS: each call that
   * ends wakes them all, and one whose script stops waiting takes itself out.
   */
  waiting: Array<() => void>;
};

const grants = new Map<string, Grant>();

const TOOL_NAME_ALIASES: Record<string, string> = { bash: "exec", "apply-patch": "apply_patch" };

/**
 * `tools` keys that never change which tools a chat, a Slack thread or a
 * workflow gets: schema delivery, exec and loop settings, draft checks, and
 * `subagents` (whose own allow list keeps run_code from every subagent).
 */
const NEUTRAL_TOOL_KEYS = new Set([
  "deny",
  "deferredSchemas",
  "exec",
  "loopDetection",
  "draftVerification",
  "subagents",
]);

/** A sandbox setting that adds no tool policy: absent, or `{ mode: "off" }`. */
function sandboxOff(sandbox: unknown): boolean {
  if (sandbox === undefined) {
    return true;
  }
  if (!sandbox || typeof sandbox !== "object") {
    return false;
  }
  const keys = Object.keys(sandbox);
  return keys.length === 1 && keys[0] === "mode" && (sandbox as { mode?: unknown }).mode === "off";
}

/** A channel, group or sender tool rule anywhere under `channels`. */
function hasChannelToolRule(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== "object" || depth > 8) {
    return false;
  }
  for (const [key, child] of Object.entries(value)) {
    if (key === "tools" || key === "toolsBySender") {
      return true;
    }
    if (hasChannelToolRule(child, depth + 1)) {
      return true;
    }
  }
  return false;
}

/**
 * The machine's tool policy as a set of denied names, read only when it is
 * plain enough to match exactly as the runtime does: a global `tools.deny` of
 * exact names and nothing else that selects tools. Fail closed: any other
 * `tools` key (an allow list, a profile, a provider or sandbox rule, one this
 * code does not know), a per-agent or default `tools`, a sandbox that is not
 * off, a channel, group or sender tool rule (Slack's per-person rules), or a
 * deny entry that is a glob or a `group:` returns null, and run_code stays off
 * on every surface rather than guess how the runtime would match it. The names
 * are normalized as the runtime normalizes them (lowercase, aliases).
 */
export function plainToolDenyList(config: unknown): Set<string> | null {
  const root = (config ?? {}) as {
    tools?: Record<string, unknown>;
    channels?: unknown;
    agents?: {
      defaults?: { tools?: unknown; sandbox?: unknown };
      list?: Array<{ tools?: unknown; sandbox?: unknown }>;
    };
  };
  const tools = root.tools ?? {};
  for (const [key, value] of Object.entries(tools)) {
    if (!NEUTRAL_TOOL_KEYS.has(key) && !(Array.isArray(value) && value.length === 0)) {
      return null;
    }
  }
  if (hasChannelToolRule(root.channels)) {
    return null;
  }
  const defaults = root.agents?.defaults;
  if (defaults?.tools !== undefined || !sandboxOff(defaults?.sandbox)) {
    return null;
  }
  for (const agent of root.agents?.list ?? []) {
    if (agent?.tools !== undefined || !sandboxOff(agent?.sandbox)) {
      return null;
    }
  }
  const deny = tools.deny ?? [];
  if (!Array.isArray(deny)) {
    return null;
  }
  const names = new Set<string>();
  for (const entry of deny) {
    if (typeof entry !== "string" || /[*?[\]{}:]/.test(entry)) {
      return null;
    }
    const name = entry.trim().toLowerCase();
    names.add(TOOL_NAME_ALIASES[name] ?? name);
  }
  return names;
}

export function needsApproval(action: CodeAction): boolean {
  return action.approval_policy === "exact_payload";
}

function readNames(actions: CodeAction[], hosted: boolean) {
  const reads = new Set<string>();
  const meteredReads = new Set<string>();
  for (const action of actions) {
    if (action.side_effect !== "none" || action.approval_policy !== "none") continue;
    // A paid read cannot add to the card. Its cost still matters if a
    // result was lost. integration_read can reach metered providers too.
    const metered = action.spend_limited === true || action.action === "integration_read";
    const retryable =
      action.spend_limited === false &&
      action.idempotency_policy === "safe_retry" &&
      action.retry_policy === "backoff";
    if (!metered && !retryable) continue;
    const names = metered ? meteredReads : reads;
    names.add(action.action);
    if (hosted) names.add(action.tool_name);
  }
  return { reads, meteredReads };
}

function text(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

/** The hosted action envelope (`ok`, `receipt`, `error.code`) as a CallAnswer. */
export function answerFromEnvelope(envelope: unknown): CallAnswer {
  const env = (envelope ?? {}) as {
    ok?: unknown;
    operation_id?: unknown;
    receipt?: Record<string, unknown>;
    error?: { code?: unknown; message?: unknown; user_action?: unknown } | null;
  };
  if (env.ok === true) {
    return { ok: true, result: env.receipt ?? {} };
  }
  if (env.error?.code === "approval_required") {
    return {
      ok: false,
      approval: {
        operation_id: text(env.operation_id),
        approval_url: text(env.receipt?.approval_url),
        message: text(env.error.message),
      },
    };
  }
  return {
    ok: false,
    error: {
      code: text(env.error?.code) ?? "upstream_failed",
      message: text(env.error?.message) ?? "The action failed.",
      user_action: text(env.error?.user_action),
    },
  };
}

/** An MCP tool's payload (data, or `{error, message}`) as a CallAnswer. */
export function answerFromToolPayload(payload: unknown): CallAnswer {
  const body = (payload ?? {}) as Record<string, unknown>;
  if (typeof body.error === "string") {
    if (body.error === "needs_approval") {
      return {
        ok: false,
        approval: {
          operation_id: text(body.operation_id),
          approval_url: text(body.approval_url),
          message: text(body.message),
        },
      };
    }
    return {
      ok: false,
      error: {
        code: body.error,
        message: text(body.message) ?? "The tool failed.",
        user_action: text(body.user_action),
      },
    };
  }
  return { ok: true, result: payload };
}

// A script can inspect a Google report refusal just like an empty report.
// Count it in the call trace without changing what magister.call returns.
const REPORT_ERRORS = new Set([
  "validation_error",
  "needs_connection",
  "unsupported_operation",
  "not_found",
  "conflict",
  "rate_limited",
  "upstream_failed",
]);

function reportError(answer: CallAnswer): string | null {
  const result = answer.ok ? asObject(answer.result) : null;
  if (result?.ok !== false || result.operation_class !== "read") {
    return null;
  }
  const status = result.status_code;
  const code = result.report_error_code;
  // A setup link means the report did not reach Google. It has no HTTP status.
  if (status === undefined && result.status === "needs_connection" && code === "needs_connection") {
    return code;
  }
  return typeof status === "number" &&
    Number.isInteger(status) &&
    status >= 400 &&
    status <= 599 &&
    typeof code === "string" &&
    REPORT_ERRORS.has(code)
    ? code
    : null;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

const CHECK_OTHER_CALLS = "Other calls may have taken effect. Check their results before retrying.";
const NOT_SENT_MESSAGE = `Nobody was asked for these steps. ${CHECK_OTHER_CALLS}`;

/**
 * A steps request that was sent and got no usable answer (it timed out, the
 * connection dropped, the Gateway answered with an error it did not explain).
 * The Gateway may have asked the person anyway, so this is never reported as
 * "nobody was asked".
 */
export const STEPS_UNANSWERED = Object.freeze({ unanswered: true });

const UNANSWERED_MESSAGE =
  "The request to ask the person for these steps got no answer, so they may have been asked " +
  "anyway. Other calls may have taken effect. Before retrying, check what the person is already " +
  "being asked: a call made with its own idempotency_key reaches the approval it is already on, " +
  "and one made without a key is asked for a second time.";

function stable(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stable);
  }
  const object = asObject(value);
  return object
    ? Object.fromEntries(
        Object.keys(object)
          .toSorted()
          .map((key) => [key, stable(object[key])]),
      )
    : value;
}

/**
 * The key a run's steps are asked under: the same steps, the same key. A
 * script that is run again after its request went unanswered then reaches the
 * approval it already has, as a call repeated with its own idempotency key
 * does, instead of putting a second card in front of the person.
 */
export function stepsKey(steps: QueuedStep[]): string {
  const digest = createHash("sha256")
    .update(JSON.stringify(stable(steps)))
    .digest("hex");
  return `run-code-steps-${digest.slice(0, 40)}`;
}

/** What the person is shown and what happens next, for a request that waits. */
function pendingMessage(receipt: Record<string, unknown>): string {
  const where =
    receipt.approval_presentation === "inline_web"
      ? "A card asking the person to approve these steps is already in the conversation: " +
        "do not print a link, draw another approval, or ask them to confirm in words."
      : receipt.approval_presentation === "slack_card_scheduled"
        ? "A card asking the person to approve these steps is being delivered to the Slack thread: " +
          "give one normal reply and do not send another message about it."
        : "Show the person approval_url once so they can approve these steps.";
  const next =
    receipt.permission_continuation === "automatic"
      ? "Magister resumes this chat with each step's outcome once they decide."
      : "Ask them to come back after deciding.";
  return `These steps are waiting for approval. ${where} ${next} Say briefly what is waiting and end this turn.`;
}

/** The approval envelope a steps request ends with, as a StepsOutcome. */
export function stepsOutcomeFromEnvelope(envelope: unknown): StepsOutcome {
  if (envelope === STEPS_UNANSWERED) {
    return { state: "unanswered", message: UNANSWERED_MESSAGE };
  }
  const env = asObject(envelope);
  if (!env) {
    return { state: "not_asked", message: NOT_SENT_MESSAGE };
  }
  const receipt = asObject(env.receipt) ?? {};
  const error = asObject(env.error);
  if (asObject(env.status)?.terminal !== true) {
    const url = text(receipt.approval_url);
    return {
      state: "pending",
      message: pendingMessage(receipt),
      ...(url ? { approval_url: url } : {}),
    };
  }
  // A decided approval reads back under receipt.approval; one answered at
  // once (already decided when asked again) carries its receipt directly.
  const approval = asObject(receipt.approval);
  const outcome = asObject(approval?.receipt) ?? asObject(receipt.receipt) ?? receipt;
  if (outcome.decision === "denied" || approval?.state === "denied") {
    const note = text(outcome.decision_note);
    return {
      state: "denied",
      message:
        "The person said no to these steps. None of them ran. Do not ask again or do them another way.",
      ...(note ? { decision_note: note } : {}),
    };
  }
  if (Array.isArray(outcome.steps)) {
    const done = outcome.steps.every((step) => asObject(step)?.status === "success");
    return {
      state: done ? "approved" : "stopped",
      message: done
        ? "The person approved and every step ran."
        : (text(outcome.message) ??
          "The person approved, and a step did not succeed. Read each step's outcome before doing anything further."),
      steps: outcome.steps,
    };
  }
  if (error?.code === "validation_error") {
    return {
      state: "not_asked",
      message: `${text(error.message) ?? "A step could not be asked for."} ${NOT_SENT_MESSAGE}`,
    };
  }
  return {
    state: "failed",
    message:
      text(outcome.user_message) ??
      text(outcome.message) ??
      text(error?.message) ??
      "The approval ended without running the steps.",
  };
}

/** The hosted agent's run: calls made by the machine's own action tools. */
export function hostedRunner(
  actions: CodeAction[],
  /** The action's own tool for one call; `onQueued` gets what it sent when the Gateway queues it. */
  toolFor: (
    action: CodeAction,
    onQueued: (sent: Record<string, unknown>) => void,
  ) => ActionTool | null,
  /** The approval envelope for a run's queued steps, or null when it could not be asked. */
  ask: (request: StepsRequest) => Promise<unknown>,
): Runner {
  const byName = new Map<string, CodeAction>();
  for (const action of actions) {
    byName.set(action.action, action);
    byName.set(action.tool_name, action);
  }
  return {
    ...readNames(actions, true),
    async call(name, args) {
      const action = byName.get(name);
      if (!action) {
        return {
          status: 404,
          answer: {
            ok: false,
            error: {
              code: "not_found",
              message: `No action ${name}; magister.search() finds one.`,
            },
          },
        };
      }
      let sent: Record<string, unknown> | null = null;
      const tool = toolFor(action, (params) => {
        sent = params;
      });
      if (!tool) {
        return {
          status: 403,
          answer: {
            ok: false,
            error: {
              code: "not_available",
              message: `${action.action} is not available in this chat.`,
            },
          },
        };
      }
      const result = await tool.execute(`run-code-${randomUUID()}`, args);
      const answer = answerFromEnvelope(result?.details);
      if (answer.approval && sent) {
        answer.approval.queued = { action: action.action, arguments: sent };
      }
      return { status: 200, answer };
    },
    async search(query, limit) {
      return searchActions(actions, query, limit);
    },
    needsApproval(name) {
      const action = byName.get(name);
      return action ? needsApproval(action) : undefined;
    },
    async askForSteps(request) {
      return stepsOutcomeFromEnvelope(await ask(request));
    },
  };
}

function words(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w.length > 1);
}

/** Actions ranked by how many of the query's words their name and summary hold (name counts double). */
export function searchActions(actions: CodeAction[], query: string, limit: number) {
  const wanted = new Set(words(query));
  return actions
    .map((action) => {
      const name = new Set(words(action.action));
      const text = new Set(words(action.description));
      let score = 0;
      for (const word of wanted) {
        score += (name.has(word) ? 2 : 0) + (text.has(word) ? 1 : 0);
      }
      return { action, score };
    })
    .filter((hit) => hit.score > 0)
    .toSorted((a, b) => b.score - a.score || a.action.action.localeCompare(b.action.action))
    .slice(0, limit)
    .map(({ action }) => ({
      name: action.action,
      side_effect: action.side_effect,
      needs_approval: needsApproval(action),
      summary: action.description.split(/(?<=\.)\s/)[0],
      parameters: action.input_schema,
    }));
}

function send(res: http.ServerResponse, status: number, body: unknown) {
  const raw = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(raw),
  });
  res.end(raw);
}

/**
 * A request's JSON body. Settles however the request ends: one whose client
 * left before it was read, or that closes before its end, gets no `end` or
 * `error` afterwards, and reading it would otherwise never end.
 */
function readBody(req: http.IncomingMessage, limit = MAX_BODY_BYTES): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (req.destroyed) {
      reject(new Error("closed"));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        reject(new Error("not json"));
      }
    });
    req.on("error", reject);
    // After `end` this is a no-op; before it, the body never comes.
    req.on("close", () => reject(new Error("closed")));
  });
}

/** The highest step number whose result `value` uses anywhere in its strings, or 0. */
export function latestStepUsed(value: unknown): number {
  if (typeof value === "string") {
    let latest = 0;
    for (const match of value.matchAll(STEP_MARKER)) {
      latest = Math.max(latest, Number(match[1]));
    }
    return latest;
  }
  if (value && typeof value === "object") {
    return Math.max(0, ...Object.values(value).map(latestStepUsed));
  }
  return 0;
}

/**
 * A search that did not answer, or that the Gateway turned away (the
 * connection's rate limit): the script reads it as that error, as a refused
 * call's, never as "no tools".
 */
export class SearchRefused extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** The request's close event also fires on success. The response closes
 * before we send it only if the caller has gone away. */
function nextTurn(grant: Grant, res: http.ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const wake = () => {
      res.off("close", leave);
      resolve();
    };
    const leave = () => {
      const at = grant.waiting.indexOf(wake);
      if (at >= 0) {
        grant.waiting.splice(at, 1);
      }
      wake();
    };
    grant.waiting.push(wake);
    res.once("close", leave);
  });
}

/**
 * Admits one search, or one call of `action`, and reserves it: answers
 * whether the call may ask the person, or null having said why not. A call
 * past the run's MAX_CONCURRENT_CALLS waits for one to end, so a script that
 * works through items in parallel is paced, not refused. Nothing awaits
 * between the last wait and the reservation (for a call that may ask, its
 * place among the steps too), so calls woken together cannot all take the
 * one free call or step. A call whose script stopped waiting for it, before
 * or while it waited, is never admitted: it takes no turn and is not one of
 * the run's calls. A search counts as a call: over MCP the Gateway ranks
 * every tool for each one.
 */
async function admit(
  grant: Grant,
  live: () => boolean,
  res: http.ServerResponse,
  action?: string,
): Promise<boolean | null> {
  while (
    grant.inFlight >= MAX_CONCURRENT_CALLS &&
    grant.admitted < MAX_CALLS_PER_RUN &&
    !res.destroyed
  ) {
    await nextTurn(grant, res);
    if (!live()) {
      send(res, 401, {
        code: "not_authorized",
        message: "The run ended before this call's turn came.",
      });
      return null;
    }
  }
  if (res.destroyed) {
    return null;
  }
  if (grant.admitted >= MAX_CALLS_PER_RUN) {
    send(res, 429, {
      code: "rate_limited",
      message: `One run makes at most ${MAX_CALLS_PER_RUN} calls and searches.`,
    });
    return null;
  }
  const asking =
    action !== undefined &&
    (grant.runner.needsApproval?.(action) ?? grant.approvalTools.has(action));
  if (asking && grant.steps.length + grant.approvals.length + grant.asking >= MAX_STEPS_PER_RUN) {
    send(res, 429, {
      code: "rate_limited",
      message: `One run asks the person to approve at most ${MAX_STEPS_PER_RUN} steps.`,
    });
    return null;
  }
  grant.admitted += 1;
  grant.inFlight += 1;
  grant.asking += asking ? 1 : 0;
  return asking;
}

/** Ends one admitted call and wakes every call waiting for its turn: each looks again. */
function endCall(grant: Grant): void {
  grant.inFlight -= 1;
  for (const wake of grant.waiting.splice(0)) {
    wake();
  }
}

/**
 * What a run's result says of its calls: each one, or past CALLS_SHOWN, how
 * many were made and failed and the failed ones (the first CALLS_SHOWN), so a
 * script over many items does not fill the agent's context.
 */
export function reportedCalls(calls: Grant["calls"]): {
  calls: Grant["calls"];
  calls_made?: number;
  calls_failed?: number;
} {
  if (calls.length <= CALLS_SHOWN) {
    return { calls };
  }
  const failed = calls.filter((entry) => !entry.ok);
  return {
    calls: failed.slice(0, CALLS_SHOWN),
    calls_made: calls.length,
    calls_failed: failed.length,
  };
}

/** The host side of the socket: answers a run's calls, refuses everything else. */
export function createBridgeHandler(now: () => number = Date.now) {
  return async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const token = req.headers[GRANT_HEADER];
    const grant = typeof token === "string" ? grants.get(token) : undefined;
    if (!grant || grant.expiresAt <= now()) {
      send(res, 401, {
        code: "not_authorized",
        message: "Only code started by a Magister run can call Magister.",
      });
      return;
    }
    const live = () => grants.get(token as string) === grant && grant.expiresAt > now();
    const url = new URL(req.url ?? "/", "http://magister");
    if (req.method === "GET" && url.pathname === "/v1/search") {
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 8, 1), 20);
      if ((await admit(grant, live, res)) === null) {
        return;
      }
      try {
        send(res, 200, {
          actions: await grant.runner.search(url.searchParams.get("q") ?? "", limit),
        });
      } catch (error) {
        if (!(error instanceof SearchRefused)) {
          throw error;
        }
        send(res, error.code === "rate_limited" ? 429 : 502, {
          code: error.code,
          message: error.message,
        });
      } finally {
        endCall(grant);
      }
      return;
    }
    const match = /^\/v1\/call\/([A-Za-z0-9_]{1,80})$/.exec(url.pathname);
    if (req.method !== "POST" || !match) {
      send(res, 404, {
        code: "not_found",
        message: "Use POST /v1/call/<action> or GET /v1/search.",
      });
      return;
    }
    const name = match[1];
    const queued = grant.inFlight >= MAX_CONCURRENT_CALLS;
    const asks = await admit(grant, live, res, name);
    if (asks === null) {
      return;
    }
    let made = false;
    try {
      let body: unknown;
      try {
        body = await readBody(req);
      } catch {
        send(res, 400, {
          code: "validation_error",
          message: "The body must be JSON, at most 1 MB.",
        });
        return;
      }
      const args =
        body && typeof body === "object" && "arguments" in body
          ? (body as { arguments: unknown }).arguments
          : body;
      if (!args || typeof args !== "object" || Array.isArray(args)) {
        send(res, 400, { code: "validation_error", message: "The arguments must be an object." });
        return;
      }
      const uses = latestStepUsed(args);
      if (uses > grant.steps.length) {
        send(res, 400, {
          code: "validation_error",
          message: `This run has not queued a step ${uses} to use the result of.`,
        });
        return;
      }
      // A queued body can fill the read buffer, hiding a disconnect behind
      // its last bytes. Keep body reads bounded by the four slots, then
      // allow a poll of the socket before dispatch. The first immediate
      // can run in this same loop iteration. The second follows a poll.
      if (queued) {
        await yieldToIO();
        await yieldToIO();
      }
      if (res.destroyed || !req.socket.writable) {
        return;
      }
      if (!live()) {
        send(res, 401, {
          code: "not_authorized",
          message: "The run ended before this call could start.",
        });
        return;
      }
      made = true;
      grant.dispatched.set(res, name);
      const { status, answer } = await grant.runner.call(name, args as Record<string, unknown>);
      if (status === 200) {
        if (uses && answer.error) {
          // The call carries a result that does not exist yet and cannot wait
          // on the card for it (it runs at once, or its action will not take
          // the marker): the script stops here and the agent makes this call
          // with the real value once the person has decided.
          answer.error = {
            code: PENDING_CODE,
            message: answer.error.message,
            user_action:
              `Make this call after the person decides, with step ${uses}'s real result ` +
              "from the approval's outcome.",
          };
        }
        const refused = reportError(answer);
        grant.calls.push({
          action: name,
          ok: answer.ok && !refused,
          error_code: answer.approval ? "approval_required" : (answer.error?.code ?? refused),
        });
        if (!answer.approval) {
          send(res, 200, answer);
          return;
        }
        grant.approvalTools.add(name);
        const { queued, ...alone } = answer.approval;
        if (queued) {
          // The same call made again (same action, same arguments, its
          // idempotency key among them) is the step it already is, as the
          // call made twice outside a script is one approval.
          const same = JSON.stringify(stable(queued));
          const known = grant.steps.findIndex((step) => JSON.stringify(stable(step)) === same);
          if (known < 0 && grant.steps.length >= MAX_STEPS_PER_RUN) {
            // A tool is only known to ask once it has: the cap is checked
            // again here, so the card is never refused whole for one step.
            send(res, 429, {
              code: "rate_limited",
              message: `One run asks the person to approve at most ${MAX_STEPS_PER_RUN} steps.`,
            });
            return;
          }
          if (known < 0) {
            grant.steps.push(queued);
          }
          // The script reads the step's number; what to ask with stays here.
          send(res, 200, {
            ok: false,
            approval: {
              queued: true,
              step: known < 0 ? grant.steps.length : known + 1,
              message: alone.message,
            },
          });
          return;
        }
        grant.firstCoveredStep ??= grant.steps.length + 1;
        grant.approvals.push({ action: name, ...alone });
        send(res, 200, { ok: false, approval: { queued: false, ...alone } });
        return;
      }
      send(res, status, answer.error ?? { code: "upstream_failed", message: "The call failed." });
    } finally {
      grant.dispatched.delete(res);
      // Every way out gives the turn back. A call whose script left before it
      // was made (its turn came first, then its body never did) also gives
      // back its place among the run's calls: only a call that was made or
      // answered counts. One that was made keeps its turn until it ends.
      endCall(grant);
      grant.asking -= asks ? 1 : 0;
      if (!made && (res.destroyed || !req.socket.writable)) {
        grant.admitted -= 1;
      }
    }
  };
}

let bridge: Promise<boolean> | null = null;

/**
 * Serve the bridge on the socket the supervisor binds, once per process, from
 * the first run: the process that runs the agent's tools serves it (other
 * OpenClaw commands on the machine load this plugin too, and must not take
 * the socket). Resolves false when it cannot listen; a later run tries again.
 */
export function ensureToolsBridge(socketPath: string): Promise<boolean> {
  if (bridge) {
    return bridge;
  }
  const handler = createBridgeHandler();
  const started = new Promise<boolean>((resolve) => {
    try {
      if (existsSync(socketPath)) {
        unlinkSync(socketPath);
      }
      const server = http.createServer((req, res) => {
        handler(req, res).catch(() => {
          if (!res.headersSent) {
            send(res, 500, { code: "upstream_failed", message: "The call failed." });
          }
        });
      });
      server.once("error", () => resolve(false));
      server.listen(socketPath, () => {
        try {
          // The folder's setgid group (repo-shared) is the sandbox's; only owner and group connect.
          chmodSync(socketPath, 0o660);
          resolve(true);
        } catch {
          server.close();
          resolve(false);
        }
      });
    } catch {
      resolve(false);
    }
  });
  bridge = started.then((up) => {
    if (!up) {
      bridge = null;
    }
    return up;
  });
  return bridge;
}

/** The sandbox command for one run: the code and where the SDK is, never the grant. */
export function runCodeArgv(params: {
  language: "python" | "node";
  code: string;
  nodePath: string;
  pauseId: string;
}): string[] {
  // A non-secret correlation ID, unrelated to the run grant. The SDK
  // removes it from the environment before handing control to the script.
  const env = ["/usr/bin/env", `MAGISTER_PAUSE_ID=${params.pauseId}`];
  if (params.language === "python") {
    return [
      ...env,
      `PYTHONPATH=${SDK_DIR}`,
      "python3",
      "-P",
      "-c",
      "__import__('magister')._run()",
      params.code,
    ];
  }
  const prelude = `import magister from ${JSON.stringify(`${SDK_DIR}/magister.mjs`)};\n`;
  return [...env, params.nodePath, "--input-type=module", "-e", prelude + params.code];
}

/** The launcher's arguments: the grant comes from its environment (`--run-grant-from-env`). */
export function launcherArgs(params: {
  workspace: string;
  attempt: string;
  timeout: number;
  argv: string[];
}) {
  return [
    "--workspace",
    params.workspace,
    "--attempt",
    params.attempt,
    "--profile",
    "tool",
    "--timeout",
    String(params.timeout),
    "--run-grant-from-env",
    "--",
    ...params.argv,
  ];
}

/** Drain the launcher continuously. Keep only the last 32 KiB per stream
 * so printing a long result neither kills the script nor grows host memory. */
function captureTail(
  stream: NodeJS.ReadableStream | null,
  pause?: { marker: Buffer; seen: boolean },
): () => string {
  const tail = Buffer.alloc(MAX_OUTPUT_BYTES);
  let bytes = 0;
  const keep = (chunk: Buffer) => {
    bytes += chunk.length;
    const kept = chunk.subarray(-tail.length);
    const start = (bytes - kept.length) % tail.length;
    const copied = kept.copy(tail, start);
    if (copied < kept.length) {
      kept.copy(tail, 0, copied);
    }
  };
  // Shutdown hooks may write after a genuine pause, even enough to evict
  // the marker from the tail. Recognize it while draining stderr and hold
  // back only enough bytes to join a marker split across two reads.
  let pending = Buffer.alloc(0);
  stream?.on("data", (chunk: Buffer) => {
    if (!pause || pause.seen) {
      keep(chunk);
      return;
    }
    const data = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    const start = data.indexOf(pause.marker);
    if (start >= 0) {
      pause.seen = true;
      keep(data.subarray(0, start));
      keep(data.subarray(start + pause.marker.length));
      pending = Buffer.alloc(0);
      return;
    }
    const safe = Math.max(0, data.length - pause.marker.length + 1);
    keep(data.subarray(0, safe));
    pending = Buffer.from(data.subarray(safe));
  });
  return () => {
    keep(pending);
    if (bytes <= tail.length) {
      return tail.toString("utf8", 0, bytes);
    }
    const start = bytes % tail.length;
    const ordered = Buffer.concat([tail.subarray(start), tail.subarray(0, start)]);
    // A cut can fall inside a multibyte character.
    let skip = 0;
    while (skip < ordered.length && (ordered[skip] & 0xc0) === 0x80) {
      skip += 1;
    }
    return `[first ${bytes - tail.length + skip} bytes cut]\n` + ordered.toString("utf8", skip);
  };
}

export type RunResult = {
  ok: boolean;
  exit_code?: number | null;
  timed_out?: boolean;
  stdout?: string;
  stderr?: string;
  calls?: Grant["calls"];
  /** The run's one approval for the steps it queued, when it queued any. */
  approval?: StepsOutcome;
  /** Calls the Gateway asked for by themselves (one that does not queue). */
  approvals_pending?: Grant["approvals"];
  /**
   * The script stopped where it needs the result of a step the person had not
   * approved yet. It did not fail: the steps it queued were asked for.
   */
  paused?: true;
  note?: string;
  error?: { code: string; message: string };
};

const APPROVALS_NOTE =
  "Nothing in approvals_pending has happened: each waits for the person. Tell them what is " +
  "waiting and where to approve it; Magister carries out each one they approve.";

const PAUSED_NOTE =
  "The script stopped where it needs the result of a step that waits for the person (stderr " +
  "says which). It did not fail and nothing after that point ran. Once `approval` shows the " +
  "steps ran, do the rest with the real values in approval.steps; do not run this script again.";

function notAsked(steps: number): StepsOutcome {
  return {
    state: "not_asked",
    message:
      `The script stopped before it could request approval for ${steps} queued step${steps === 1 ? "" : "s"}. ` +
      CHECK_OTHER_CALLS,
  };
}

/** Run one script in the sandbox with a fresh grant over `runner`. */
export async function runScript(params: {
  launcher: string;
  workspace: string;
  runner: Runner;
  language: "python" | "node";
  code: string;
  timeoutSeconds?: number;
  signal?: AbortSignal;
  onUpdate?: StepsRequest["onUpdate"];
}): Promise<RunResult> {
  if (Buffer.byteLength(params.code, "utf8") > MAX_CODE_BYTES) {
    return { ok: false, error: { code: "validation_error", message: "The code is over 64 KB." } };
  }
  const timeout = Math.min(params.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS, MAX_TIMEOUT_SECONDS);
  const grant = randomBytes(24).toString("base64url");
  const record: Grant = {
    expiresAt: Date.now() + (timeout + 30) * 1000,
    runner: params.runner,
    calls: [],
    steps: [],
    approvals: [],
    approvalTools: new Set(),
    asking: 0,
    admitted: 0,
    inFlight: 0,
    dispatched: new Map(),
    waiting: [],
  };
  grants.set(grant, record);
  let result: RunResult;
  try {
    const pauseId = randomUUID();
    const pause = { marker: Buffer.from(`\n[magister-pause:${pauseId}]\n`), seen: false };
    const argv = runCodeArgv({
      pauseId,
      language: params.language,
      code: params.code,
      nodePath: process.execPath,
    });
    const outcome = await new Promise<{
      exit: number | null;
      stdout: string;
      stderr: string;
      killed: boolean;
    }>((resolve) => {
      const child = spawn(
        params.launcher,
        launcherArgs({
          workspace: params.workspace,
          attempt: `run-code-${randomUUID()}`,
          timeout,
          argv,
        }),
        {
          // The launcher's own environment: the grant reaches the
          // supervisor in the request, never on a command line.
          env: {
            PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
            MAGISTER_RUN_GRANT: grant,
            MAGISTER_RUN_STATUS_FD: "3",
          },
          stdio: ["ignore", "pipe", "pipe", "pipe"],
          timeout: (timeout + 15) * 1000,
          killSignal: "SIGKILL",
          // The script stops when what asked for it does (a stopped turn, a
          // closed request): nothing is left running for nobody.
          signal: params.signal,
        },
      );
      // Only the launcher can write to this pipe. Exit code 124 by itself
      // is ambiguous because the user's script can return it too.
      let supervisorTimeout = false;
      child.stdio[3]?.on("data", () => {
        supervisorTimeout = true;
      });
      const stdout = captureTail(child.stdout);
      const stderr = captureTail(child.stderr, pause);
      let failed = false;
      child.once("error", () => {
        failed = true;
      });
      // Close follows exit (or a launch error) and both pipes draining.
      child.once("close", (code) => {
        resolve({
          exit: failed ? null : code,
          stdout: stdout(),
          stderr:
            stderr() || (failed && !params.signal?.aborted ? "The sandbox launcher failed." : ""),
          killed: (supervisorTimeout || child.killed) && !params.signal?.aborted,
        });
      });
    });
    // Only an intentional pause may ask with a read outstanding. A call
    // that might queue another step must never split the approval.
    const reads: string[] = [];
    const verify: string[] = [];
    let mayAddStep = false;
    for (const name of record.dispatched.values()) {
      const gated = record.approvalTools.has(name);
      if (!gated && record.runner.reads?.has(name)) {
        reads.push(name);
      } else {
        verify.push(name);
        if (gated || !record.runner.meteredReads?.has(name)) mayAddStep = true;
      }
    }
    // EX_TEMPFAIL is a normal script exit too. A caught SDK error, or
    // output from an earlier run, must not offer a partial group for approval.
    const stopped = outcome.exit === PENDING_EXIT && pause.seen;
    const paused = stopped && !outcome.killed && record.steps.length > 0 && !mayAddStep;
    const notes = [
      ...(reads.length
        ? [
            `No result for reads still running when the script ended: ${reads.join(", ")}. The original requests may still be running. Wait at least 330 seconds before repeating an unfinished ad report to preserve the search allowance. For future ad scripts use fewer reports or timeout_seconds of at least 360.`,
          ]
        : []),
      ...(verify.length
        ? [
            `Still awaiting a response when the script ended: ${verify.join(", ")}. Do not repeat these calls before checking their outcome and any charges.`,
          ]
        : []),
      ...(paused && !record.firstCoveredStep ? [PAUSED_NOTE] : []),
      ...(record.approvals.length ? [APPROVALS_NOTE] : []),
    ];
    result = {
      ok: paused || (outcome.exit === 0 && !record.dispatched.size),
      exit_code: outcome.exit,
      timed_out: outcome.killed,
      stdout: outcome.stdout,
      stderr: outcome.stderr,
      ...reportedCalls(record.calls.slice()),
      ...(paused ? { paused: true as const } : {}),
      ...(record.approvals.length ? { approvals_pending: record.approvals.slice() } : {}),
      ...(notes.length ? { note: notes.join(" ") } : {}),
    };
  } finally {
    // The script is over: nothing more is queued once the person is asked.
    grants.delete(grant);
  }
  if (record.steps.length && record.firstCoveredStep) {
    // A repeat of an already pending action points at its original approval.
    // Asking for the rest would silently split the script into separate cards.
    result.approval = {
      state: "not_asked",
      message:
        `Step ${record.firstCoveredStep} (${record.approvals[0].action}) is already covered by a pending approval. ` +
        "No new approval was created. Check approvals_pending before requesting any other steps. " +
        CHECK_OTHER_CALLS,
    };
  } else if (record.steps.length) {
    // A script that failed may have stopped half way through what it meant
    // to do: its queued steps are asked for only when it finished, or when
    // it stopped to wait for one of them.
    result.approval = result.ok
      ? await params.runner.askForSteps({
          steps: record.steps,
          idempotencyKey: stepsKey(record.steps),
          signal: params.signal,
          onUpdate: params.onUpdate,
        })
      : notAsked(record.steps.length);
  }
  return result;
}

/** What an outside run asks the Gateway for over its open request. */
export type RunEvent =
  | { type: "call"; tool: string; arguments: Record<string, unknown> }
  | { type: "search"; query: string; limit: number }
  | { type: "steps"; steps: QueuedStep[]; idempotency_key: string };

/**
 * An outside agent's run: every call, search and the run's one approval is
 * asked of the Gateway (`ask`), which answers as the connection that asked
 * for the run. A tool's answer is the MCP tool's payload.
 */
export function outsideRunner(
  ask: (event: RunEvent) => Promise<unknown>,
  actions: CodeAction[] = [],
  readTools: readonly string[] = [],
): Runner {
  const policy = readNames(actions, false);
  const known = new Set(actions.flatMap((action) => [action.action, action.tool_name]));
  // Extra MCP queries come from this connection's Gateway catalog. They cannot add
  // steps. Keep native rules authoritative and never assume a query is free to retry.
  for (const name of readTools) {
    // Only the hosted digest advances its cursor. MCP always passes
    // advance=false, and must also declare the tool as a read here.
    if (!known.has(name) || name === "get_new_advertiser_ads") {
      policy.meteredReads.add(name);
    }
  }
  return {
    ...policy,
    async call(name, args) {
      const payload = await ask({ type: "call", tool: name, arguments: args });
      const answer = answerFromToolPayload(payload);
      if (answer.approval && asObject(payload)?.deferred === true) {
        answer.approval.queued = { action: name, arguments: args };
      }
      return { status: 200, answer };
    },
    async search(query, limit) {
      const answer = asObject(await ask({ type: "search", query, limit }));
      if (Array.isArray(answer?.actions)) {
        return answer.actions;
      }
      throw new SearchRefused(
        typeof answer?.error === "string" ? answer.error : "upstream_failed",
        typeof answer?.message === "string" ? answer.message : "The search got no answer.",
      );
    },
    async askForSteps(request) {
      const outcome = asObject(
        await ask({ type: "steps", steps: request.steps, idempotency_key: request.idempotencyKey }),
      );
      // No answer over the open request: the Gateway may have asked already.
      return typeof outcome?.state === "string" && typeof outcome.message === "string"
        ? (outcome as StepsOutcome)
        : { state: "unanswered", message: UNANSWERED_MESSAGE };
    },
  };
}

const MAX_ANSWER_BYTES = 4 * 1024 * 1024;
const CONNECTION_CLOSED = {
  error: "upstream_failed",
  message: "The connection that asked for this run closed.",
};

/**
 * The two routes an outside run uses, both reachable only with the machine's
 * gateway token. `run` takes the script and answers with lines: first the
 * run's id, then one line per thing the script asks of the Gateway (each with
 * an id), last the result. `answer` takes the Gateway's answer to one of
 * those lines. A run's id is known only to the request that started it.
 */
export function createOutsideRunHandlers(params: {
  actions?: CodeAction[];
  workspace: () => string;
  /** Serve (or find) the bridge; false when this machine has none. */
  bridge: () => Promise<boolean>;
  launcher?: string;
}) {
  const open = new Map<string, Map<string, (answer: unknown) => void>>();
  const reply = (res: http.ServerResponse, status: number, body: unknown) => {
    send(res, status, body);
    return true;
  };
  // A body that is too large, not JSON or not an object reads as null.
  async function readObject(
    req: http.IncomingMessage,
    limit?: number,
  ): Promise<Record<string, unknown> | null> {
    try {
      return asObject(await readBody(req, limit));
    } catch {
      return null;
    }
  }

  async function run(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
    if (req.method !== "POST") {
      return reply(res, 405, { code: "validation_error", message: "Use POST." });
    }
    const body = await readObject(req);
    const language = body?.language;
    const code = body?.code;
    const seconds = body?.timeout_seconds;
    if (
      (language !== "python" && language !== "node") ||
      typeof code !== "string" ||
      !code ||
      (seconds !== undefined &&
        !(typeof seconds === "number" && Number.isInteger(seconds) && seconds >= 5))
    ) {
      return reply(res, 400, {
        code: "validation_error",
        message: "Send {language: python|node, code, timeout_seconds?}.",
      });
    }
    // Only the machine's own sandbox launcher runs a script (a test passes its own).
    const launcher =
      params.launcher ??
      (process.env.MAGISTER_TOOL_SANDBOX_LAUNCHER === SANDBOX_LAUNCHER ? SANDBOX_LAUNCHER : null);
    if (!launcher || !(await params.bridge())) {
      return reply(res, 503, {
        code: "not_available",
        message: "This machine cannot run code yet.",
      });
    }
    if (res.destroyed) {
      return true;
    }
    // An outside script has no agent turn to hold the host open. Only its
    // start enters the drain. Answers for existing runs must keep flowing.
    const accepted = runWithGatewayDrain(async () => {
      const runId = randomUUID();
      const pending = new Map<string, (answer: unknown) => void>();
      open.set(runId, pending);
      const gone = new AbortController();
      const line = (event: Record<string, unknown>) => res.write(`${JSON.stringify(event)}\n`);
      res.on("close", () => {
        // Nobody is left to answer or to read the result: stop the script.
        gone.abort();
        for (const resolve of pending.values()) {
          resolve(CONNECTION_CLOSED);
        }
        pending.clear();
      });
      res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
      line({ type: "run", run: runId });
      try {
        const result = await runScript({
          launcher,
          workspace: params.workspace(),
          runner: outsideRunner(
            (event) =>
              new Promise((resolve) => {
                if (gone.signal.aborted) {
                  resolve(CONNECTION_CLOSED);
                  return;
                }
                const id = randomUUID();
                pending.set(id, resolve);
                line({ ...event, id });
              }),
            params.actions,
            Array.isArray(body?.read_tools)
              ? body.read_tools.filter((name) => typeof name === "string")
              : [],
          ),
          language,
          code,
          timeoutSeconds: seconds,
          signal: gone.signal,
        });
        line({ type: "result", result });
      } finally {
        open.delete(runId);
        // Hold the drain until the final frame is flushed or the peer left.
        const flushed = finished(res, { cleanup: true }).catch(() => {});
        res.end();
        await flushed;
      }
      return true;
    });
    return (
      accepted ??
      reply(res, 503, {
        code: "not_available",
        reason: "machine_restarting",
        message: "The brand's machine is restarting. Nothing ran. Try again shortly.",
      })
    );
  }

  async function answer(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
    if (req.method !== "POST") {
      return reply(res, 405, { code: "validation_error", message: "Use POST." });
    }
    const body = await readObject(req, MAX_ANSWER_BYTES);
    const id = body?.id;
    const pending = typeof body?.run === "string" ? open.get(body.run) : undefined;
    const resolve = typeof id === "string" ? pending?.get(id) : undefined;
    if (!pending || typeof id !== "string" || !resolve) {
      return reply(res, 404, { code: "not_found", message: "No run is waiting for that answer." });
    }
    pending.delete(id);
    resolve(body?.answer);
    return reply(res, 200, { ok: true });
  }

  return { run, answer };
}

const RUN_DESCRIPTION =
  "Run Python or Node on this brand's machine to process many items or filter large results. " +
  "Print what you need. `magister.search(words)` lists actions and parameters. " +
  "Use `magister.call(action, **args)` or in Node `await magister.call(action, args)`. " +
  "For up to four independent GA4, Search Console or Google Ads reads, " +
  "Python `rows = magister.reports(jobs)` is synchronous. Node `const rows = await magister.reports(jobs)`. " +
  "Pass a list of " +
  "`{'tool': 'magister_integration_read', 'arguments': args}` for read-only POSTs. Check each result's `ok` in input order. " +
  "Keep successes and flag unavailable reports. Page sequentially. " +
  "An action needing approval waits. It returns {'approval_state': 'queued', 'step': n} " +
  "and the script continues. On success the person decides once for all queued steps. " +
  "See `approval` for their decision and each outcome. A failed script asks for nothing. " +
  "A later call that also needs approval may use a queued step's result before " +
  "it exists: read it as you would the real one (`post['receipt']['url']`) and pass it in, " +
  "alone or inside text. Magister fills it in when that step runs. Do not print, compare or " +
  "branch on it. Printing can show a placeholder and a JavaScript condition can treat it as true. " +
  "A call that runs at once cannot take it. If the script pauses, wait for approval and continue " +
  "with the real values. For list_ads or get_ad_breakdown, set timeout_seconds to 360 or " +
  "more and limit reports. Network access covers package registries, brand sites, configured " +
  "browser hosts and approved domains. No secrets. Use request_network_access for other hosts. " +
  "Read-only workspace. Write to /tmp. Python needs `import magister`. No pip. Use " +
  "`uv pip install --target /tmp/p <name>` then `sys.path.insert(0, '/tmp/p')`. " +
  "Node defines `magister` for you (do not import it). Use `npm install --prefix /tmp/n <name>`.";

export function createRunCodeTool(params: {
  context: OpenClawPluginToolContext;
  runner: Runner;
  /** Serve (or find) the bridge; false when this machine has none. */
  bridge: () => Promise<boolean>;
  /** False when the machine's tool policy is not one run_code can honour exactly. */
  policyPlain?: () => boolean;
  launcher?: string;
}) {
  return {
    name: RUN_CODE_TOOL_NAME,
    label: "Run code",
    description: RUN_DESCRIPTION,
    parameters: Type.Object({
      language: Type.Union([Type.Literal("python"), Type.Literal("node")]),
      code: Type.String({ minLength: 1, maxLength: MAX_CODE_BYTES }),
      timeout_seconds: Type.Optional(Type.Integer({ minimum: 5, maximum: MAX_TIMEOUT_SECONDS })),
    }),
    async execute(
      _callId: string,
      args: { language: "python" | "node"; code: string; timeout_seconds?: number },
      signal?: AbortSignal,
      onUpdate?: StepsRequest["onUpdate"],
    ) {
      const launcher = params.launcher ?? process.env.MAGISTER_TOOL_SANDBOX_LAUNCHER;
      const workspace = params.context.workspaceDir;
      if (
        launcher !== SANDBOX_LAUNCHER ||
        !workspace ||
        params.policyPlain?.() === false ||
        !(await params.bridge())
      ) {
        return jsonResult({
          ok: false,
          error: { code: "not_available", message: "run_code is not available on this machine." },
        });
      }
      return jsonResult(
        await runScript({
          launcher,
          workspace,
          runner: params.runner,
          language: args.language,
          code: args.code,
          timeoutSeconds: args.timeout_seconds,
          signal,
          onUpdate,
        }),
      );
    },
  };
}

/** For tests: the grants a run holds while it runs. */
export function activeGrantCountForTest(): number {
  return grants.size;
}

/** For tests: a grant as a run makes one. */
export function grantForTest(runner: Runner, ttlMs = 60_000): string {
  const grant = randomBytes(24).toString("base64url");
  grants.set(grant, {
    expiresAt: Date.now() + ttlMs,
    runner,
    calls: [],
    steps: [],
    approvals: [],
    approvalTools: new Set(),
    asking: 0,
    admitted: 0,
    inFlight: 0,
    dispatched: new Map(),
    waiting: [],
  });
  return grant;
}

/** For tests: what a run has recorded so far. */
export function grantRecordForTest(grant: string) {
  return grants.get(grant);
}
