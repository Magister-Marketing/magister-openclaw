// run_code: the agent writes a script, the brand's machine runs it in the tool
// sandbox, and the script calls Magister's actions through a socket this host
// serves, so one tool call can read, filter and loop over many actions.
//
// The machine's credentials never enter the sandbox. The supervisor binds this
// host's socket into the model's shell (sandbox_supervisor.py
// HOST_TOOLS_SOCKET_PATH) into a run_code run only; reaching it is not
// authority. Each run gets a one-time grant that names the chat it came from
// and dies when the run ends. The grant never rides on a command line: the
// launcher reads it from its own environment and sends it to the supervisor,
// which leaves it in an owner-only file inside the attempt for the SDK. A call through the socket is
// made by the same action tool the agent would call itself (same Gateway
// checks, envelope, activity log and per-chat availability), never one the
// machine's tool policy denies, and only for actions that need no person's
// say-so: reads, drafts and writes inside Magister. Tool-call hooks see the
// run_code call, not each call inside it: the turn budget counts a run as
// one call, which its own bounds (600 s, 200 calls, 4 at a time) cap. Anything that
// sends, spends, deletes or asks for approval is refused, so the agent calls
// that tool itself and the person sees the usual card.
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, unlinkSync } from "node:fs";
import http from "node:http";
import { jsonResult, type OpenClawPluginToolContext } from "openclaw/plugin-sdk/core";
import { Type } from "typebox";

export const RUN_CODE_TOOL_NAME = "run_code";
export const SANDBOX_LAUNCHER = "/usr/local/bin/magister-tool-sandbox";
export const SDK_DIR = "/usr/local/lib/magister/sdk";
export const GRANT_HEADER = "x-magister-run-grant";
const MAX_CODE_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = 32 * 1024;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_CALLS_PER_RUN = 200;
const MAX_CONCURRENT_CALLS = 4;
const DEFAULT_TIMEOUT_SECONDS = 120;
const MAX_TIMEOUT_SECONDS = 600;
/** What code may do without a person: read, draft, change Magister's own records. */
export const CODE_SIDE_EFFECTS = new Set(["none", "draft", "internal_write"]);

export type CodeAction = {
  action: string;
  tool_name: string;
  description: string;
  input_schema: Record<string, unknown>;
  side_effect: string;
  approval_policy: string;
};

type ActionTool = {
  execute: (callId: string, params: Record<string, unknown>) => Promise<{ details?: unknown }>;
};

type Grant = {
  expiresAt: number;
  toolFor: (action: CodeAction) => ActionTool | null;
  calls: Array<{ action: string; ok: boolean; error_code: string | null }>;
  /** Calls admitted so far: counted before any await, with those still running. */
  admitted: number;
  inFlight: number;
};

const grants = new Map<string, Grant>();

const TOOL_NAME_ALIASES: Record<string, string> = { bash: "exec", "apply-patch": "apply_patch" };

/**
 * `tools` keys that never change which tools a web chat gets: schema
 * delivery, exec and loop settings, draft checks, and `subagents` (a subagent
 * session never gets run_code, which is offered in web chat only).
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

/**
 * The machine's tool policy as a set of denied names, read only when it is
 * plain enough to match exactly as the runtime does: a global `tools.deny` of
 * exact names and nothing else that selects tools. Fail closed: any other
 * `tools` key (an allow list, a profile, a provider or sandbox rule, one this
 * code does not know), a per-agent or default `tools`, a sandbox that is not
 * off, or a deny entry that is a glob or a `group:` returns null, and run_code
 * stays off rather than guess how the runtime would match it. The names are
 * normalized as the runtime normalizes them (lowercase, aliases).
 */
export function plainToolDenyList(config: unknown): Set<string> | null {
  const root = (config ?? {}) as {
    tools?: Record<string, unknown>;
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

export function codeCallable(action: CodeAction): boolean {
  return action.approval_policy === "none" && CODE_SIDE_EFFECTS.has(action.side_effect);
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
      callable_from_code: codeCallable(action),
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

function readBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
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
  });
}

/** The host side of the socket: answers a run's calls, refuses everything else. */
export function createBridgeHandler(actions: CodeAction[], now: () => number = Date.now) {
  const byName = new Map<string, CodeAction>();
  for (const action of actions) {
    byName.set(action.action, action);
    byName.set(action.tool_name, action);
  }
  return async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const token = req.headers[GRANT_HEADER];
    const grant = typeof token === "string" ? grants.get(token) : undefined;
    if (!grant || grant.expiresAt <= now()) {
      send(res, 401, {
        code: "not_authorized",
        message: "Only code started by run_code can call Magister.",
      });
      return;
    }
    const url = new URL(req.url ?? "/", "http://magister");
    if (req.method === "GET" && url.pathname === "/v1/search") {
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 8, 1), 20);
      send(res, 200, { actions: searchActions(actions, url.searchParams.get("q") ?? "", limit) });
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
    const action = byName.get(match[1]);
    if (!action) {
      send(res, 404, {
        code: "not_found",
        message: `No action ${match[1]}; magister.search() finds one.`,
      });
      return;
    }
    if (!codeCallable(action)) {
      send(res, 403, {
        code: "not_from_code",
        message:
          `${action.action} needs the person's say-so (${action.side_effect}), so code cannot make it: ` +
          `finish the script, then call ${action.tool_name} yourself.`,
      });
      return;
    }
    if (grant.admitted >= MAX_CALLS_PER_RUN || grant.inFlight >= MAX_CONCURRENT_CALLS) {
      send(res, 429, {
        code: "rate_limited",
        message: `One run makes at most ${MAX_CALLS_PER_RUN} calls, ${MAX_CONCURRENT_CALLS} at a time.`,
      });
      return;
    }
    // Reserved before the first await, so parallel requests cannot pass the cap together.
    grant.admitted += 1;
    grant.inFlight += 1;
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
      const tool = grant.toolFor(action);
      if (!tool) {
        send(res, 403, {
          code: "not_available",
          message: `${action.action} is not available in this chat.`,
        });
        return;
      }
      const result = await tool.execute(
        `run-code-${randomUUID()}`,
        args as Record<string, unknown>,
      );
      const envelope = (result?.details ?? {}) as {
        ok?: boolean;
        error?: { code?: string } | null;
      };
      grant.calls.push({
        action: action.action,
        ok: envelope.ok === true,
        error_code: envelope.error?.code ?? null,
      });
      send(res, 200, envelope);
    } finally {
      grant.inFlight -= 1;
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
export function ensureToolsBridge(socketPath: string, actions: CodeAction[]): Promise<boolean> {
  if (bridge) {
    return bridge;
  }
  const handler = createBridgeHandler(actions);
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
}): string[] {
  if (params.language === "python") {
    return ["/usr/bin/env", `PYTHONPATH=${SDK_DIR}`, "python3", "-c", params.code];
  }
  const prelude = `import magister from ${JSON.stringify(`${SDK_DIR}/magister.mjs`)};\n`;
  return [params.nodePath, "--input-type=module", "-e", prelude + params.code];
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

function tail(text: string): string {
  const raw = Buffer.from(text, "utf8");
  return raw.length <= MAX_OUTPUT_BYTES
    ? text
    : `[first ${raw.length - MAX_OUTPUT_BYTES} bytes cut]\n` +
        raw.subarray(raw.length - MAX_OUTPUT_BYTES).toString("utf8");
}

export function createRunCodeTool(params: {
  context: OpenClawPluginToolContext;
  toolFor: (action: CodeAction) => ActionTool | null;
  /** Serve (or find) the bridge; false when this machine has none. */
  bridge: () => Promise<boolean>;
  /** False when the machine's tool policy is not one run_code can honour exactly. */
  policyPlain?: () => boolean;
  launcher?: string;
}) {
  return {
    name: RUN_CODE_TOOL_NAME,
    label: "Run code",
    description:
      "Run a Python or Node script on the brand's machine that calls Magister's actions in a loop, " +
      "instead of one tool call per item: `magister.call(action, **args)` (Node: " +
      "`await magister.call(action, {...})`) returns the action's result, `magister.search(words)` " +
      "lists matching actions with their parameters. Print what you need; stdout comes back. " +
      "Use it for work over many items (every blocked task, all drafts) or to filter a large " +
      "result. Reads, drafts and changes to Magister's own records only: an action that sends, " +
      "spends, deletes or asks for approval is refused, so call that tool yourself. No network, " +
      "no secrets; the workspace is read-only.",
    parameters: Type.Object({
      language: Type.Union([Type.Literal("python"), Type.Literal("node")]),
      code: Type.String({ minLength: 1, maxLength: MAX_CODE_BYTES }),
      timeout_seconds: Type.Optional(Type.Integer({ minimum: 5, maximum: MAX_TIMEOUT_SECONDS })),
    }),
    async execute(
      _callId: string,
      args: { language: "python" | "node"; code: string; timeout_seconds?: number },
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
      if (Buffer.byteLength(args.code, "utf8") > MAX_CODE_BYTES) {
        return jsonResult({
          ok: false,
          error: { code: "validation_error", message: "The code is over 64 KB." },
        });
      }
      const timeout = Math.min(
        args.timeout_seconds ?? DEFAULT_TIMEOUT_SECONDS,
        MAX_TIMEOUT_SECONDS,
      );
      const grant = randomBytes(24).toString("base64url");
      const record: Grant = {
        expiresAt: Date.now() + (timeout + 30) * 1000,
        toolFor: params.toolFor,
        calls: [],
        admitted: 0,
        inFlight: 0,
      };
      grants.set(grant, record);
      try {
        const argv = runCodeArgv({
          language: args.language,
          code: args.code,
          nodePath: process.execPath,
        });
        const outcome = await new Promise<{
          exit: number | null;
          stdout: string;
          stderr: string;
          killed: boolean;
        }>((resolve) => {
          execFile(
            launcher,
            launcherArgs({ workspace, attempt: `run-code-${randomUUID()}`, timeout, argv }),
            {
              // The launcher's own environment: the grant reaches the
              // supervisor in the request, never on a command line.
              env: {
                PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
                MAGISTER_RUN_GRANT: grant,
              },
              encoding: "utf8",
              maxBuffer: 8 * MAX_OUTPUT_BYTES,
              timeout: (timeout + 15) * 1000,
              killSignal: "SIGKILL",
            },
            (error, stdout, stderr) => {
              const code =
                error && typeof (error as { code?: unknown }).code === "number"
                  ? (error as { code: number }).code
                  : error
                    ? null
                    : 0;
              resolve({
                exit: code,
                stdout: stdout ?? "",
                stderr: stderr ?? "",
                killed: Boolean(error?.killed),
              });
            },
          );
        });
        return jsonResult({
          ok: outcome.exit === 0,
          exit_code: outcome.exit,
          timed_out: outcome.killed,
          stdout: tail(outcome.stdout),
          stderr: tail(outcome.stderr),
          calls: record.calls,
        });
      } finally {
        grants.delete(grant);
      }
    },
  };
}

/** For tests: the grants a run holds while it runs. */
export function activeGrantCountForTest(): number {
  return grants.size;
}

/** For tests: a grant as run_code makes one. */
export function grantForTest(toolFor: Grant["toolFor"], ttlMs = 60_000): string {
  const grant = randomBytes(24).toString("base64url");
  grants.set(grant, {
    expiresAt: Date.now() + ttlMs,
    toolFor,
    calls: [],
    admitted: 0,
    inFlight: 0,
  });
  return grant;
}
