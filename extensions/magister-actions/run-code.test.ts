import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { type AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as processRuntime from "openclaw/plugin-sdk/process-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import contract from "./action-contract.json" with { type: "json" };
import {
  activeGrantCountForTest,
  answerFromEnvelope,
  answerFromToolPayload,
  type CodeAction,
  createBridgeHandler,
  createOutsideRunHandlers,
  createRunCodeTool,
  GRANT_HEADER,
  grantForTest,
  grantRecordForTest,
  hostedRunner,
  latestStepUsed,
  launcherArgs,
  needsApproval,
  outsideRunner,
  PENDING_EXIT,
  plainToolDenyList,
  reportedCalls,
  type RunEvent,
  runCodeArgv,
  type Runner,
  runScript,
  SearchRefused,
  searchActions,
  type StepsRequest,
  STEPS_UNANSWERED,
  stepsKey,
  stepsOutcomeFromEnvelope,
} from "./run-code.js";

const markPause = `const id = process.argv.find(arg => arg.startsWith("MAGISTER_PAUSE_ID=")).split("=")[1];
console.error("\\n[magister-pause:" + id + "]");`;

function action(name: string, sideEffect: string, approval = "none", description = ""): CodeAction {
  return {
    action: name,
    tool_name: `magister_${name}`,
    description: description || `Does ${name.replaceAll("_", " ")}.`,
    input_schema: { type: "object", properties: { project_id: { type: "string" } } },
    side_effect: sideEffect,
    spend_limited: false,
    idempotency_policy: "safe_retry",
    retry_policy: "backoff",
    approval_policy: approval,
  };
}

const ACTIONS = [
  action(
    "get_marketing_plan",
    "none",
    "none",
    "Read the marketing plan. Every task with its status.",
  ),
  action("add_plan_item_note", "internal_write", "none", "Add a note to a plan item."),
  action("send_email", "external_write", "exact_payload", "Send an email."),
  action("create_ad_campaign", "draft", "none", "Create a paused ad campaign."),
];

const PENDING = {
  ok: false,
  operation_id: "op-1",
  receipt: { approval_url: "https://magister.test/approve/op-1", approval_state: "pending" },
  error: { code: "approval_required", message: "Approve the exact email." },
};

/** The Gateway queued the call: the person is asked when the script ends. */
const QUEUED = {
  ok: false,
  operation_id: "op-q",
  receipt: { approval_state: "deferred" },
  error: { code: "approval_required", message: "This step needs the person's approval." },
};

const servers: http.Server[] = [];
const folders: string[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.close();
  }
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
});

async function bridgePort(now?: () => number) {
  const handler = createBridgeHandler(now);
  const server = http.createServer((req, res) => void handler(req, res));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

async function bridge(now?: () => number) {
  const port = await bridgePort(now);
  return (path: string, init: { grant?: string; body?: unknown } = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method: init.body === undefined ? "GET" : "POST",
      headers: {
        "content-type": "application/json",
        ...(init.grant ? { [GRANT_HEADER]: init.grant } : {}),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
}

/**
 * A hosted runner whose action tools record their calls and answer
 * `envelopes[name]`, telling the run what they sent when the answer is
 * QUEUED, as the real tool does. `asked` holds every steps request, answered
 * with `stepsEnvelope`.
 */
function recording(envelopes: Record<string, unknown> = {}, stepsEnvelope: unknown = null) {
  const calls: Array<{ action: string; params: Record<string, unknown> }> = [];
  const asked: StepsRequest[] = [];
  const runner = hostedRunner(
    ACTIONS,
    (a, onQueued) => ({
      async execute(_id: string, params: Record<string, unknown>) {
        calls.push({ action: a.action, params });
        const envelope = envelopes[a.action] ?? { ok: true, receipt: { items: [] }, error: null };
        if (envelope === QUEUED) {
          onQueued({ ...params, sent: true });
        }
        return { details: envelope };
      },
    }),
    async (request) => {
      asked.push(request);
      return stepsEnvelope;
    },
  );
  return { calls, asked, runner };
}

/**
 * One call on its own connection, as the SDKs make them, which `drop` closes
 * as a script that gives up on the call does. `answered` is its status, or
 * null when it got none.
 */
function oneCall(
  port: number,
  grant: string,
  body: unknown = { arguments: { project_id: "p1" } },
  holdBody = false,
) {
  const raw = JSON.stringify(body);
  const request = http.request({
    host: "127.0.0.1",
    port,
    path: "/v1/call/get_marketing_plan",
    method: "POST",
    agent: false,
    headers: {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(raw),
      [GRANT_HEADER]: grant,
    },
  });
  const answered = new Promise<number | null>((resolve) => {
    request.on("response", (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? null));
    });
    request.on("error", () => resolve(null));
  });
  const finish = () => request.end(raw);
  if (holdBody) {
    request.flushHeaders();
  } else {
    finish();
  }
  return { answered, finish, drop: () => request.destroy() };
}

/** Whether `condition` holds within `ms`. */
async function holds(condition: () => boolean, ms = 2_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > until) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return true;
}

/** A runner that is not the hosted one: only what a test gives it. */
function bareRunner(call: Runner["call"]): Runner {
  return {
    call,
    async search() {
      return [];
    },
    async askForSteps() {
      return { state: "not_asked", message: "" };
    },
  };
}

describe("one answer shape for every backend", () => {
  it("reads the machine's action envelope", () => {
    expect(answerFromEnvelope({ ok: true, receipt: { items: [1] } })).toEqual({
      ok: true,
      result: { items: [1] },
    });
    expect(answerFromEnvelope(PENDING)).toEqual({
      ok: false,
      approval: {
        operation_id: "op-1",
        approval_url: "https://magister.test/approve/op-1",
        message: "Approve the exact email.",
      },
    });
    expect(
      answerFromEnvelope({ ok: false, error: { code: "validation_error", message: "bad" } }),
    ).toMatchObject({
      ok: false,
      error: { code: "validation_error", message: "bad" },
    });
  });

  it("reads an MCP tool's payload the same way", () => {
    expect(answerFromToolPayload({ items: [1] })).toEqual({ ok: true, result: { items: [1] } });
    expect(
      answerFromToolPayload({
        error: "needs_approval",
        message: "Approve it.",
        operation_id: "op-2",
        approval_url: "u",
      }),
    ).toEqual({
      ok: false,
      approval: { operation_id: "op-2", approval_url: "u", message: "Approve it." },
    });
    expect(
      answerFromToolPayload({ error: "limit_reached", message: "Out of credits." }),
    ).toMatchObject({
      ok: false,
      error: { code: "limit_reached", message: "Out of credits." },
    });
  });

  it("knows which hosted actions ask the person, and ranks a search", () => {
    expect(ACTIONS.filter(needsApproval).map((a) => a.action)).toEqual(["send_email"]);
    const hits = searchActions(ACTIONS, "plan note", 5);
    expect(hits.map((h) => h.name)).toEqual(["add_plan_item_note", "get_marketing_plan"]);
    expect(hits[0]).toMatchObject({ side_effect: "internal_write", needs_approval: false });
    expect(searchActions(ACTIONS, "email", 5)[0]).toMatchObject({
      name: "send_email",
      needs_approval: true,
    });
  });
});

describe("the tools socket", () => {
  it("answers no one without a live grant", async () => {
    const call = await bridge();
    expect((await call("/v1/search?q=plan")).status).toBe(401);
    expect((await call("/v1/search?q=plan", { grant: "made-up" })).status).toBe(401);
    let clock = 0;
    const later = await bridge(() => clock);
    const grant = grantForTest(recording().runner, 1_000);
    clock = Date.now() + 2_000;
    expect((await later("/v1/search?q=plan", { grant })).status).toBe(401);
  });

  it("runs an action through the agent's own tool and records it", async () => {
    const call = await bridge();
    const { calls, runner } = recording({
      get_marketing_plan: { ok: true, receipt: { items: [{ id: "a" }] } },
    });
    const grant = grantForTest(runner);
    const res = await call("/v1/call/get_marketing_plan", {
      grant,
      body: { arguments: { project_id: "p1" } },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, result: { items: [{ id: "a" }] } });
    await call("/v1/call/magister_add_plan_item_note", {
      grant,
      body: { project_id: "p1", note: "x" },
    });
    expect(calls).toEqual([
      { action: "get_marketing_plan", params: { project_id: "p1" } },
      { action: "add_plan_item_note", params: { project_id: "p1", note: "x" } },
    ]);
  });

  it("records a rejected report while letting the script read it and keep the other rows", async () => {
    const call = await bridge();
    const refused = {
      operation_class: "read",
      status_code: 400,
      ok: false,
      report_error_code: "validation_error",
      body: { error: { message: "private report detail" } },
    };
    const empty = { operation_class: "read", status_code: 200, ok: true, body: { rows: [] } };
    const rows = { ...empty, body: { rows: [{ clicks: 3 }] } };
    const cases = [
      ["run_ga4_report", refused, "validation_error"],
      [
        "query_google_ads",
        {
          ok: false,
          operation_class: "read",
          status: "needs_connection",
          report_error_code: "needs_connection",
          connect_url: "https://example.test/connect",
        },
        "needs_connection",
      ],
      ["get_sitemap_status", { status: "needs_connection" }, null],
      ["query_google_ads", { ...refused, status_code: undefined }, null],
      ["query_search_console", empty, null],
      ["query_google_ads", rows, null],
      [
        "query_google_ads",
        { ...refused, status_code: 429, report_error_code: "rate_limited" },
        "rate_limited",
      ],
      ["run_ga4_report", { ...refused, report_error_code: "private report detail" }, null],
      ["run_ga4_report", { ...empty, report_error_code: "not_found" }, null],
      ["save_draft", { ...refused, operation_class: "write" }, null],
    ] as const;
    const grant = grantForTest(
      bareRunner(async (_name, args) => ({
        status: 200,
        answer: answerFromToolPayload(args.value),
      })),
    );
    for (const [name, value] of cases) {
      const response = await call(`/v1/call/${name}`, { grant, body: { arguments: { value } } });
      expect(await response.json()).toEqual({ ok: true, result: value });
    }
    expect(grantRecordForTest(grant)?.calls).toEqual(
      cases.map(([action, , code]) => ({ action, ok: code === null, error_code: code })),
    );
  });

  it("queues a step the Gateway deferred and tells the script only its number", async () => {
    const call = await bridge();
    const { calls, runner } = recording({ send_email: QUEUED });
    const grant = grantForTest(runner);
    const first = await call("/v1/call/send_email", { grant, body: { to: "a@b.test" } });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({
      ok: false,
      approval: { queued: true, step: 1, message: "This step needs the person's approval." },
    });
    const second = await call("/v1/call/magister_send_email", { grant, body: { to: "c@d.test" } });
    expect(await second.json()).toMatchObject({ approval: { queued: true, step: 2 } });
    expect(calls).toHaveLength(2);
    // What the run asks with is what the tool sent, by the action's own name.
    expect(grantRecordForTest(grant)?.steps).toEqual([
      { action: "send_email", arguments: { to: "a@b.test", sent: true } },
      { action: "send_email", arguments: { to: "c@d.test", sent: true } },
    ]);
    expect(grantRecordForTest(grant)?.approvals).toEqual([]);
    expect(grantRecordForTest(grant)?.calls).toEqual([
      { action: "send_email", ok: false, error_code: "approval_required" },
      { action: "magister_send_email", ok: false, error_code: "approval_required" },
    ]);
  });

  it("lets a later step carry an earlier queued step's result as a marker", async () => {
    const call = await bridge();
    const { runner } = recording({ send_email: QUEUED });
    const grant = grantForTest(runner);
    // Nothing is queued yet, so there is no step 1 to use the result of.
    const early = await call("/v1/call/send_email", {
      grant,
      body: { body: "see [[step 1: receipt.url]]" },
    });
    expect(early.status).toBe(400);
    expect(await early.json()).toEqual({
      code: "validation_error",
      message: "This run has not queued a step 1 to use the result of.",
    });
    await call("/v1/call/send_email", { grant, body: { to: "a@b.test" } });
    const later = await call("/v1/call/send_email", {
      grant,
      body: { to: "c@d.test", links: [{ href: "[[step 1: receipt.url]]" }] },
    });
    expect(await later.json()).toMatchObject({ approval: { queued: true, step: 2 } });
    // The marker rides in the step as written: the Gateway fills it when the card runs.
    expect(grantRecordForTest(grant)?.steps[1]).toEqual({
      action: "send_email",
      arguments: { to: "c@d.test", links: [{ href: "[[step 1: receipt.url]]" }], sent: true },
    });
    expect(latestStepUsed({ a: ["[[step 2: receipt.id]] and [[step 11: status]]"], b: 3 })).toBe(
      11,
    );
    expect(latestStepUsed({ a: "[[step 0: x]] [[step 1: has space]] [[step 1:x]]" })).toBe(0);
  });

  it("ends the script at a call that needs a result nobody has approved yet", async () => {
    const call = await bridge();
    const { runner } = recording({
      send_email: QUEUED,
      add_plan_item_note: {
        ok: false,
        receipt: {},
        error: {
          code: "validation_error",
          message:
            "add_plan_item_note uses the result of step 1, which does not exist until the person approves it.",
          user_action: "Make this call after the approval, with the real value.",
        },
      },
    });
    const grant = grantForTest(runner);
    await call("/v1/call/send_email", { grant, body: { to: "a@b.test" } });
    const refused = await call("/v1/call/add_plan_item_note", {
      grant,
      body: { note: "sent: [[step 1: receipt.message_id]]" },
    });
    expect(refused.status).toBe(200);
    expect(await refused.json()).toEqual({
      ok: false,
      error: {
        code: "needs_earlier_step",
        message:
          "add_plan_item_note uses the result of step 1, which does not exist until the person approves it.",
        user_action:
          "Make this call after the person decides, with step 1's real result from the approval's outcome.",
      },
    });
    // The same failure with no marker in the call is an ordinary failure.
    const plain = await call("/v1/call/add_plan_item_note", { grant, body: { note: "x" } });
    expect(await plain.json()).toMatchObject({ error: { code: "validation_error" } });
    expect(grantRecordForTest(grant)?.calls.map((entry) => entry.error_code)).toEqual([
      "approval_required",
      "needs_earlier_step",
      "validation_error",
    ]);
  });

  it("lists by itself an approval a Gateway asked for alone", async () => {
    const call = await bridge();
    const { calls, runner } = recording({ send_email: PENDING });
    const grant = grantForTest(runner);
    const res = await call("/v1/call/send_email", {
      grant,
      body: { arguments: { to: "a@b.test" } },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ok: false,
      approval: { queued: false, operation_id: "op-1" },
    });
    expect(calls).toEqual([{ action: "send_email", params: { to: "a@b.test" } }]);
    expect(grantRecordForTest(grant)?.steps).toEqual([]);
    expect(grantRecordForTest(grant)?.approvals).toEqual([
      {
        action: "send_email",
        operation_id: "op-1",
        approval_url: "https://magister.test/approve/op-1",
        message: "Approve the exact email.",
      },
    ]);
  });

  it("asks the person to approve at most 25 steps in one run", async () => {
    const call = await bridge();
    const { calls, runner } = recording({ send_email: QUEUED });
    const grant = grantForTest(runner);
    for (let i = 0; i < 25; i += 1) {
      expect((await call("/v1/call/send_email", { grant, body: { n: i } })).status).toBe(200);
    }
    const over = await call("/v1/call/send_email", { grant, body: { n: 25 } });
    expect(over.status).toBe(429);
    expect(await over.json()).toMatchObject({
      message: "One run asks the person to approve at most 25 steps.",
    });
    expect(calls).toHaveLength(25);
    expect(grantRecordForTest(grant)?.steps).toHaveLength(25);
    // Calls that ask nobody still run.
    expect((await call("/v1/call/get_marketing_plan", { grant, body: {} })).status).toBe(200);
  });

  it("makes the same call made again the step it already is", async () => {
    const call = await bridge();
    const { calls, runner } = recording({ send_email: QUEUED });
    const grant = grantForTest(runner);
    const body = { to: "a@b.test", idempotency_key: "welcome-0001" };
    const first = await call("/v1/call/send_email", { grant, body });
    // The same arguments in another order: still the same call.
    const again = await call("/v1/call/send_email", {
      grant,
      body: { idempotency_key: "welcome-0001", to: "a@b.test" },
    });
    const other = await call("/v1/call/send_email", {
      grant,
      body: { to: "a@b.test", idempotency_key: "welcome-0002" },
    });
    expect(await first.json()).toMatchObject({ approval: { queued: true, step: 1 } });
    expect(await again.json()).toMatchObject({ approval: { queued: true, step: 1 } });
    expect(await other.json()).toMatchObject({ approval: { queued: true, step: 2 } });
    expect(calls).toHaveLength(3);
    // One approval for it, as the call made twice outside a script is one.
    expect(grantRecordForTest(grant)?.steps).toEqual([
      { action: "send_email", arguments: { ...body, sent: true } },
      {
        action: "send_email",
        arguments: { to: "a@b.test", idempotency_key: "welcome-0002", sent: true },
      },
    ]);
  });

  it("holds the cap for a tool that is first seen asking on the step past it", async () => {
    // Over MCP nothing says a tool asks until it has: 25 steps from one tool,
    // then a 26th from another, must not put 26 on a card the Gateway refuses whole.
    const call = await bridge();
    const runner = bareRunner(async (name, args) => ({
      status: 200,
      answer: {
        ok: false,
        approval: {
          operation_id: null,
          approval_url: null,
          message: "Queued.",
          queued: { action: name, arguments: args },
        },
      },
    }));
    const grant = grantForTest(runner);
    for (let i = 0; i < 25; i += 1) {
      expect((await call("/v1/call/send_email", { grant, body: { n: i } })).status).toBe(200);
    }
    const over = await call("/v1/call/publish_content", { grant, body: { n: 26 } });
    expect(over.status).toBe(429);
    expect(await over.json()).toMatchObject({
      message: "One run asks the person to approve at most 25 steps.",
    });
    expect(grantRecordForTest(grant)?.steps).toHaveLength(25);
  });

  it("caps an unknown backend's approvals by the tools that asked", async () => {
    const call = await bridge();
    let asked = 0;
    const runner = bareRunner(async (name) => {
      asked += 1;
      return name === "send_email"
        ? {
            status: 200,
            answer: {
              ok: false,
              approval: { operation_id: "x", approval_url: null, message: null },
            },
          }
        : { status: 200, answer: { ok: true, result: {} } };
    });
    const grant = grantForTest(runner);
    for (let i = 0; i < 26; i += 1) {
      await call("/v1/call/send_email", { grant, body: {} });
    }
    expect(asked).toBe(25);
  });

  it("names unknown actions and bad bodies", async () => {
    const call = await bridge();
    const grant = grantForTest(recording().runner);
    expect((await call("/v1/call/no_such_action", { grant, body: {} })).status).toBe(404);
    expect((await call("/v1/call/../etc", { grant, body: {} })).status).toBe(404);
    expect(
      (await call("/v1/call/get_marketing_plan", { grant, body: { arguments: [1] } })).status,
    ).toBe(400);
    expect((await call("/v1/search?q=plan", { grant })).status).toBe(200);
  });

  it("refuses an action not available to this chat", async () => {
    const call = await bridge();
    const grant = grantForTest(
      hostedRunner(
        ACTIONS,
        () => null,
        async () => null,
      ),
    );
    const res = await call("/v1/call/get_marketing_plan", { grant, body: {} });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "not_available" });
  });
});

describe("the machine's tool policy", () => {
  it("reads the machine's real policy as plain, Slack included", () => {
    // openclaw-image/default-config/openclaw.json and entrypoint.sh's Slack channel.
    const machine = {
      tools: {
        deny: ["cron", "nodes", "canvas", "gateway"],
        deferredSchemas: ["message"],
        exec: {},
        loopDetection: {},
        draftVerification: {},
        subagents: { tools: { allow: ["read"] } },
      },
      channels: {
        slack: {
          enabled: true,
          mode: "http",
          dmPolicy: "open",
          allowFrom: ["*"],
          groupPolicy: "open",
        },
      },
      agents: {
        defaults: { sandbox: { mode: "off" }, subagents: {} },
        list: [{ id: "marketing", name: "Marketing", workspace: "/w" }],
      },
    };
    expect(plainToolDenyList(machine)).toEqual(new Set(["cron", "nodes", "canvas", "gateway"]));
  });

  it("reads a plain deny list as the runtime matches it", () => {
    const config = { tools: { deny: ["cron", "Magister_Send_Email", "bash"] } };
    expect(plainToolDenyList(config)).toEqual(new Set(["cron", "magister_send_email", "exec"]));
    expect(plainToolDenyList({})).toEqual(new Set());
    expect(plainToolDenyList({ tools: { allow: [] } })).toEqual(new Set());
  });

  it("turns run_code off for any policy richer than exact names", () => {
    for (const config of [
      { tools: { deny: ["magister_*"] } },
      { tools: { deny: ["group:openclaw"] } },
      { tools: { allow: ["read"] } },
      { tools: { alsoAllow: ["x"] } },
      { tools: { profile: "minimal" } },
      { tools: { byProvider: {} } },
      { tools: { deny: "cron" } },
      { tools: { sandbox: { tools: { deny: ["x"] } } } },
      { tools: { somethingNew: {} } },
      { agents: { list: [{ id: "marketing", tools: { deny: ["x"] } }] } },
      { agents: { defaults: { tools: { deny: ["x"] } } } },
      { agents: { defaults: { sandbox: { mode: "all" } } } },
      { agents: { list: [{ id: "marketing", sandbox: { mode: "non-main" } }] } },
      { channels: { slack: { groups: { C1: { tools: { deny: ["x"] } } } } } },
      { channels: { slack: { groups: { C1: { toolsBySender: { U1: { deny: ["x"] } } } } } } },
    ]) {
      expect(plainToolDenyList(config)).toBeNull();
    }
  });
});

describe("the call cap", () => {
  it("makes four calls at once and the rest wait their turn, none refused", async () => {
    const call = await bridge();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let running = 0;
    const grant = grantForTest(
      bareRunner(async () => {
        running += 1;
        await gate;
        return { status: 200, answer: { ok: true, result: {} } };
      }),
    );
    const pending = Array.from({ length: 6 }, () =>
      call("/v1/call/get_marketing_plan", { grant, body: { arguments: { project_id: "p1" } } }),
    );
    const settled = await Promise.race([
      Promise.all(pending.map((p) => p.then((r) => r.status))),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 300)),
    ]);
    expect(settled).toBeNull();
    expect(running).toBe(4);
    release();
    const statuses = (await Promise.all(pending)).map((r) => r.status);
    expect(statuses).toEqual([200, 200, 200, 200, 200, 200]);
    expect(running).toBe(6);
  });

  it("never has more than four calls running, however many wait and however they end", async () => {
    const call = await bridge();
    const gates: Array<() => void> = [];
    let running = 0;
    let peak = 0;
    const grant = grantForTest(
      bareRunner(async () => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise<void>((resolve) => gates.push(resolve));
        running -= 1;
        return { status: 200, answer: { ok: true, result: {} } };
      }),
    );
    const pending = Array.from({ length: 12 }, () =>
      call("/v1/call/get_marketing_plan", { grant, body: { arguments: { project_id: "p1" } } }),
    );
    // End the calls one at a time; each end wakes every call still waiting.
    for (let ended = 0; ended < 12; ended += 1) {
      while (gates.length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      gates.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const statuses = (await Promise.all(pending)).map((r) => r.status);
    expect(statuses).toEqual(Array.from({ length: 12 }, () => 200));
    expect(peak).toBe(4);
  });

  it("does not make a call whose turn comes after its run ended", async () => {
    const call = await bridge();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let running = 0;
    const grant = grantForTest(
      bareRunner(async () => {
        running += 1;
        await gate;
        return { status: 200, answer: { ok: true, result: {} } };
      }),
      200,
    );
    const pending = Array.from({ length: 5 }, () =>
      call("/v1/call/get_marketing_plan", { grant, body: { arguments: { project_id: "p1" } } }),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    release();
    const statuses = (await Promise.all(pending)).map((r) => r.status);
    expect(statuses).toEqual([200, 200, 200, 200, 401]);
    expect(running).toBe(4);
  });

  it.each(["disconnect", "expire"])(
    "returns the slot when the call cannot start during a body read (%s)",
    async (reason) => {
      let now = Date.now();
      const port = await bridgePort(() => now);
      const grant = grantForTest({
        ...bareRunner(async () => {
          throw new Error("unexpected call after cancellation");
        }),
        needsApproval: () => true,
      });
      const record = grantRecordForTest(grant);
      if (!record) {
        throw new Error("no grant");
      }
      const request = oneCall(port, grant, {}, true);
      expect(await holds(() => record.inFlight === 1)).toBe(true);
      expect(record.asking).toBe(1);
      if (reason === "expire") {
        now = record.expiresAt;
        request.finish();
        expect(await request.answered).toBe(401);
      } else {
        request.drop();
        expect(await request.answered).toBeNull();
      }
      expect(await holds(() => record.inFlight === 0)).toBe(true);
      expect(record.asking).toBe(0);
      expect(record.calls).toEqual([]);
      if (reason === "disconnect") {
        expect(record.admitted).toBe(0);
      }
    },
  );

  it.each([128, 256, 960])(
    "abandons queued calls without holding a turn or dispatching a %i KiB body",
    async (kib) => {
      const port = await bridgePort();
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let made = 0;
      const grant = grantForTest(
        bareRunner(async () => {
          made += 1;
          await gate;
          return { status: 200, answer: { ok: true, result: {} } };
        }),
      );
      const record = grantRecordForTest(grant);
      if (!record) {
        throw new Error("no grant");
      }
      const running = Array.from({ length: 4 }, () => oneCall(port, grant));
      expect(await holds(() => made === 4)).toBe(true);
      // Four more wait their turn; one has a body larger than what the machine
      // reads ahead of a call's turn. Then their scripts give up on them.
      const quitters = [
        ...Array.from({ length: 3 }, () => oneCall(port, grant)),
        oneCall(port, grant, { arguments: { note: "x".repeat(kib * 1024) } }),
      ];
      expect(await holds(() => record.waiting.length === 4)).toBe(true);
      for (const quitter of quitters) {
        quitter.drop();
      }
      expect(await Promise.all(quitters.map((q) => q.answered))).toEqual([null, null, null, null]);
      // The three whose connections the machine reads leave the queue at once.
      // The large one's is not read until its turn, so it is seen leaving then.
      expect(await holds(() => record.waiting.length <= 1)).toBe(true);

      release();
      expect(await Promise.all(running.map((r) => r.answered))).toEqual([200, 200, 200, 200]);
      // No abandoned call was made or counted, including the large one.
      expect(await holds(() => record.inFlight === 0 && record.waiting.length === 0)).toBe(true);
      expect(made).toBe(4);
      expect(record.admitted).toBe(made);
      expect(record.asking).toBe(0);

      // A later call is not stuck behind them.
      const before = made;
      const later = oneCall(port, grant);
      const answer = await Promise.race([
        later.answered,
        new Promise<string>((resolve) => setTimeout(() => resolve("no answer"), 2_000)),
      ]);
      expect(answer).toBe(200);
      expect(made).toBe(before + 1);
      expect(record.admitted).toBe(made);
    },
  );

  it("counts a search as a call: four at once, the rest in turn, within the run's calls", async () => {
    const call = await bridge();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let searching = 0;
    const runner = bareRunner(async () => ({ status: 200, answer: { ok: true, result: {} } }));
    runner.search = async () => {
      searching += 1;
      await gate;
      return [];
    };
    const grant = grantForTest(runner);
    const pending = Array.from({ length: 6 }, () => call("/v1/search?q=post", { grant }));
    const settled = await Promise.race([
      Promise.all(pending.map((p) => p.then((r) => r.status))),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 300)),
    ]);
    expect(settled).toBeNull();
    expect(searching).toBe(4);
    release();
    const statuses = (await Promise.all(pending)).map((r) => r.status);
    expect(statuses).toEqual([200, 200, 200, 200, 200, 200]);
    expect(searching).toBe(6);

    // Six searches so far; calls and searches share the run's 1,000.
    for (let i = 0; i < 994; i += 1) {
      expect((await call("/v1/search?q=post", { grant })).status).toBe(200);
    }
    expect((await call("/v1/search?q=post", { grant })).status).toBe(429);
    const body = { arguments: { project_id: "p1" } };
    expect((await call("/v1/call/get_marketing_plan", { grant, body })).status).toBe(429);
  });

  it("lists a long run's failed calls and counts the rest, not every call", () => {
    const ok = { action: "get_brand", ok: true, error_code: null };
    const failed = { action: "update_post", ok: false, error_code: "validation_error" };
    expect(reportedCalls([ok, failed])).toEqual({ calls: [ok, failed] });
    const many = [
      ...Array.from({ length: 70 }, () => ok),
      failed,
      ...Array.from({ length: 9 }, () => ok),
    ];
    expect(reportedCalls(many)).toEqual({ calls: [failed], calls_made: 80, calls_failed: 1 });
    const allFailed = Array.from({ length: 60 }, () => failed);
    expect(reportedCalls(allFailed)).toEqual({
      calls: allFailed.slice(0, 50),
      calls_made: 60,
      calls_failed: 60,
    });
  });
});

describe("a run", () => {
  it("never puts the grant on a command line", () => {
    const python = runCodeArgv({
      language: "python",
      code: "print(1)",
      nodePath: "/usr/bin/node",
      pauseId: "example",
    });
    expect(python).toEqual([
      "/usr/bin/env",
      "MAGISTER_PAUSE_ID=example",
      "PYTHONPATH=/usr/local/lib/magister/sdk",
      "python3",
      "-P",
      "-c",
      "__import__('magister')._run()",
      "print(1)",
    ]);
    const node = runCodeArgv({
      language: "node",
      code: "console.log(1)",
      nodePath: "/usr/bin/node",
      pauseId: "example",
    });
    expect(node.slice(0, 5)).toEqual([
      "/usr/bin/env",
      "MAGISTER_PAUSE_ID=example",
      "/usr/bin/node",
      "--input-type=module",
      "-e",
    ]);
    expect(node[5]).toBe(
      'import magister from "/usr/local/lib/magister/sdk/magister.mjs";\nconsole.log(1)',
    );
    const args = launcherArgs({
      workspace: "/w",
      attempt: "run-code-1",
      timeout: 60,
      argv: python,
    });
    expect(args.slice(0, 9)).toEqual([
      "--workspace",
      "/w",
      "--attempt",
      "run-code-1",
      "--profile",
      "tool",
      "--timeout",
      "60",
      "--run-grant-from-env",
    ]);
    expect(args.slice(9)).toEqual(["--", ...python]);
  });

  it("shows the bounded parallel read helper and how to handle partial results", () => {
    const tool = createRunCodeTool({
      context: { workspaceDir: "/w" },
      runner: recording().runner,
      bridge: async () => true,
    });
    expect(tool.description).toContain("Python `rows = magister.reports(jobs)`");
    expect(tool.description).toContain("Node `const rows = await magister.reports(jobs)`");
    expect(tool.description).toContain("magister_integration_read");
    expect(tool.description).toContain("four independent");
    expect(tool.description).toContain("input order");
    expect(tool.description).toContain("each result's `ok`");
    expect(tool.description).toContain("Never repeat successful jobs.");
  });

  it("warns that a queued field can print or take a branch before approval", () => {
    const tool = createRunCodeTool({
      context: { workspaceDir: "/w" },
      runner: recording().runner,
      bridge: async () => true,
    });
    expect(tool.description).toContain("Printing can show a placeholder");
    expect(tool.description).toContain("a JavaScript condition can treat it as true");
    expect(tool.description).toContain("browser");
    expect(tool.description).toContain("timeout_seconds");
    expect(tool.description).toContain("get_ad_breakdown");
    expect(tool.description).not.toContain("cannot print");
  });

  it("is unavailable without the sandbox, the bridge or a plain policy, and holds no grant afterwards", async () => {
    const base = { context: { workspaceDir: "/w" }, runner: recording().runner };
    const held = activeGrantCountForTest();
    for (const tool of [
      createRunCodeTool({ ...base, bridge: async () => true, launcher: "/bin/sh" }),
      createRunCodeTool({
        ...base,
        bridge: async () => false,
        launcher: "/usr/local/bin/magister-tool-sandbox",
      }),
      createRunCodeTool({
        ...base,
        bridge: async () => true,
        policyPlain: () => false,
        launcher: "/usr/local/bin/magister-tool-sandbox",
      }),
    ]) {
      const result = await tool.execute("c1", { language: "python", code: "print(1)" });
      expect(result.details).toMatchObject({ ok: false, error: { code: "not_available" } });
    }
    expect(activeGrantCountForTest()).toBe(held);
  });
});

describe("the same rules as a chat", () => {
  it("lets code make an action the agent may make, approval or not", async () => {
    // The Gateway decides what asks the person; nothing is refused for being code.
    const outside = action("pause_ad_campaign", "external_write", "none", "Pause a campaign.");
    const ran: string[] = [];
    const runner = hostedRunner(
      [...ACTIONS, outside],
      (a) => ({
        async execute() {
          ran.push(a.action);
          return { details: { ok: true, receipt: { status: "paused" } } };
        },
      }),
      async () => null,
    );
    const call = await bridge();
    const grant = grantForTest(runner);
    const res = await call("/v1/call/pause_ad_campaign", { grant, body: {} });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, result: { status: "paused" } });
    expect(ran).toEqual(["pause_ad_campaign"]);
  });
});

describe("one approval for a run's steps", () => {
  const STEPS = [
    {
      step: 1,
      title: "Send email",
      action: "send_email",
      status: "success",
      receipt: { id: "m1" },
    },
    {
      step: 2,
      title: "Publish content",
      action: "publish_content",
      status: "success",
      receipt: {},
    },
  ];

  /** A decided approval as the hold reads it back (get_action_approval). */
  function decided(state: string, receipt: Record<string, unknown>, ok = true) {
    return {
      ok,
      status: { state: state === "succeeded" ? "succeeded" : "failed", terminal: true },
      receipt: { approval: { operation_id: "op-s", state, terminal: true, receipt } },
      error: null,
    };
  }

  it("reads what the person decided and how each step went", () => {
    expect(
      stepsOutcomeFromEnvelope(decided("succeeded", { steps: STEPS, completed: 2, total: 2 })),
    ).toEqual({
      state: "approved",
      message: "The person approved and every step ran.",
      steps: STEPS,
    });
    const stopped = [STEPS[0], { ...STEPS[1], status: "failed", message: "No such draft." }];
    expect(
      stepsOutcomeFromEnvelope(
        decided("failed", {
          steps: stopped,
          message: "1 of 2 steps done. Step 2 (Publish content) failed.",
        }),
      ),
    ).toEqual({
      state: "stopped",
      message: "1 of 2 steps done. Step 2 (Publish content) failed.",
      steps: stopped,
    });
    expect(
      stepsOutcomeFromEnvelope(
        decided("denied", { decision: "denied", decision_note: "Not this week." }),
      ),
    ).toMatchObject({ state: "denied", decision_note: "Not this week." });
    expect(stepsOutcomeFromEnvelope(decided("failed", { state: "expired" }))).toMatchObject({
      state: "failed",
    });
  });

  it("says what the person sees while a request waits, and never that anything ran", () => {
    const pending = (receipt: Record<string, unknown>) => ({
      ok: false,
      status: { state: "running", terminal: false },
      receipt: { approval_state: "pending", approval_url: "https://magister.test/a", ...receipt },
      error: { code: "approval_required", message: "User permission is required." },
    });
    const inline = stepsOutcomeFromEnvelope(
      pending({ approval_presentation: "inline_web", permission_continuation: "automatic" }),
    );
    expect(inline.state).toBe("pending");
    expect(inline.message).toMatch(/^These steps are waiting for approval\./);
    expect(inline.message).toContain("already in the conversation");
    expect(inline.message).toContain("resumes this chat");
    expect(inline.approval_url).toBe("https://magister.test/a");
    const link = stepsOutcomeFromEnvelope(pending({ approval_presentation: "link_only" }));
    expect(link.message).toContain("Show the person approval_url once");
    expect(link.message).toContain("come back after deciding");
  });

  it("never says nobody was asked about a request that was sent and went unanswered", () => {
    const outcome = stepsOutcomeFromEnvelope(STEPS_UNANSWERED);
    expect(outcome.state).toBe("unanswered");
    expect(outcome.message).toContain("may have been asked");
    // What a run again does, said as it is: a keyed call meets its approval,
    // one without a key is asked for again.
    expect(outcome.message).toContain("check what the person is already being asked");
    expect(outcome.message).toContain("without a key is asked for a second time");
    expect(outcome.message).not.toContain("Nobody was asked");
    expect(outcome.message).toContain("Other calls may have taken effect");
  });

  it("asks for the same steps under the same key, whatever order their arguments are in", () => {
    const steps = [
      { action: "send_email", arguments: { to: "a@b.test", idempotency_key: "k-1" } },
      { action: "publish_content", arguments: { ref: "draft-1", idempotency_key: "k-2" } },
    ];
    const key = stepsKey(steps);
    expect(key).toMatch(/^run-code-steps-[0-9a-f]{40}$/);
    // The script run again: the same card, never a second one.
    expect(
      stepsKey([
        { action: "send_email", arguments: { idempotency_key: "k-1", to: "a@b.test" } },
        { arguments: { idempotency_key: "k-2", ref: "draft-1" }, action: "publish_content" },
      ]),
    ).toBe(key);
    // Anything different is a different card.
    expect(stepsKey(steps.toReversed())).not.toBe(key);
    expect(stepsKey([steps[0]])).not.toBe(key);
    expect(
      stepsKey([
        { action: "send_email", arguments: { to: "a@b.test", idempotency_key: "k-9" } },
        steps[1],
      ]),
    ).not.toBe(key);
  });

  it("says nobody was asked when the request could not be made or was refused", () => {
    const refused = stepsOutcomeFromEnvelope(null);
    expect(refused.state).toBe("not_asked");
    expect(refused.message).toContain("Other calls may have taken effect");
    expect(refused.message).not.toContain("run the script again");
    expect(
      stepsOutcomeFromEnvelope({
        ok: false,
        status: { state: "failed", terminal: true },
        receipt: {},
        error: {
          code: "validation_error",
          message: "Step 2 (send_email) cannot be asked for: no recipient.",
        },
      }),
    ).toEqual({
      state: "not_asked",
      message:
        "Step 2 (send_email) cannot be asked for: no recipient. Nobody was asked for these steps. Other calls may have taken effect. Check their results before retrying.",
    });
  });

  /** A launcher that makes `calls` through the bridge as a script would, then exits `exit`. */
  function fakeLauncher(port: number, calls: string[], exit: number, noisy = false): string {
    const folder = mkdtempSync(join(tmpdir(), "run-code-"));
    folders.push(folder);
    const file = join(folder, "launcher.mjs");
    writeFileSync(
      file,
      `#!/usr/bin/env node
for (const name of ${JSON.stringify(calls)}) {
  const res = await fetch("http://127.0.0.1:${port}/v1/call/" + name, {
    method: "POST",
    headers: { "content-type": "application/json", "${GRANT_HEADER}": process.env.MAGISTER_RUN_GRANT },
    body: JSON.stringify({ arguments: { n: name } }),
  });
  console.log(JSON.stringify((await res.json()).approval ?? "ran"));
}
${
  noisy
    ? `
for (const stream of [process.stdout, process.stderr]) {
  for (const length of [310_000, 65_537, 11, 20]) {
    await new Promise(resolve => stream.write("x".repeat(length), resolve));
  }
  await new Promise(resolve => stream.write("done ✓", resolve));
}
`
    : ""
}
${exit === PENDING_EXIT ? markPause : ""}
process.exit(${exit});
`,
    );
    chmodSync(file, 0o755);
    return file;
  }

  it.each([
    {
      source: "hosted",
      calls: ["send_email", "get_marketing_plan", "create_ad_campaign"],
      covered: 1,
    },
    {
      source: "MCP",
      calls: ["create_ad_campaign", "get_marketing_plan", "send_email"],
      covered: 2,
    },
  ])(
    "does not request a partial card when step $covered is already pending ($source)",
    async ({ source, calls, covered }) => {
      const port = await bridgePort();
      const hosted = recording({ send_email: PENDING, create_ad_campaign: QUEUED });
      const requested: RunEvent[] = [];
      const external = outsideRunner(async (event) => {
        if (event.type !== "call") {
          requested.push(event);
          return { state: "pending" };
        }
        if (event.tool === "get_marketing_plan") {
          return { items: [] };
        }
        return {
          error: "needs_approval",
          deferred: event.tool !== "send_email",
          operation_id: "op-1",
        };
      });
      const result = await runScript({
        launcher: fakeLauncher(port, calls, 0),
        workspace: "/w",
        runner: source === "MCP" ? external : hosted.runner,
        language: "python",
        code: "",
      });
      expect(hosted.asked).toEqual([]);
      expect(requested).toEqual([]);
      expect(result.approval?.state).toBe("not_asked");
      expect(result.approval?.message).toContain(`Step ${covered} (send_email) is already covered`);
      expect(result.approvals_pending).toMatchObject([{ operation_id: "op-1" }]);
    },
  );

  it("asks once, when the script ends, for the steps it queued in order", async () => {
    const port = await bridgePort();
    const { asked, runner } = recording(
      { send_email: QUEUED, create_ad_campaign: QUEUED },
      decided("succeeded", { steps: STEPS, completed: 2, total: 2 }),
    );
    const updates: unknown[] = [];
    const held = activeGrantCountForTest();
    const result = await runScript({
      launcher: fakeLauncher(port, ["send_email", "get_marketing_plan", "create_ad_campaign"], 0),
      workspace: "/w",
      runner,
      language: "python",
      code: "print(1)",
      onUpdate: (update) => updates.push(update),
    });
    expect(result.ok).toBe(true);
    expect(result.stdout?.trim().split("\n")).toEqual([
      '{"queued":true,"step":1,"message":"This step needs the person\'s approval."}',
      '"ran"',
      '{"queued":true,"step":2,"message":"This step needs the person\'s approval."}',
    ]);
    expect(asked).toHaveLength(1);
    expect(asked[0].steps).toEqual([
      { action: "send_email", arguments: { n: "send_email", sent: true } },
      { action: "create_ad_campaign", arguments: { n: "create_ad_campaign", sent: true } },
    ]);
    // Keyed by the steps themselves: the same script run again asks for the same card.
    expect(asked[0].idempotencyKey).toBe(stepsKey(asked[0].steps));
    expect(asked[0].onUpdate).toBeTypeOf("function");
    expect(result.approval).toMatchObject({ state: "approved", steps: STEPS });
    expect(result.approvals_pending).toBeUndefined();
    // The run's grant is gone before the person is asked.
    expect(activeGrantCountForTest()).toBe(held);
  });

  it.each(["missing", "cancelled"])("releases the run on a %s launcher", async (failure) => {
    const controller = new AbortController();
    const { runner, asked } = recording();
    const held = activeGrantCountForTest();
    const file = fakeLauncher(0, [], 0);
    if (failure === "cancelled") {
      writeFileSync(file, "#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n");
    }
    const answer = runScript({
      launcher: failure === "missing" ? file + ".missing" : file,
      workspace: "/w",
      runner,
      language: "node",
      code: "",
      signal: controller.signal,
    });
    if (failure === "cancelled") {
      controller.abort();
    }
    const result = await answer;
    expect(result).toMatchObject({ ok: false, exit_code: null, timed_out: false });
    if (failure === "missing") {
      expect(result.stderr).toContain("launcher failed");
    }
    expect(activeGrantCountForTest()).toBe(held);
    expect(asked).toEqual([]);
  });

  it("never suggests repeating a metered or variable-cost read on either surface", () => {
    const actions = contract.actions;
    const hosted = hostedRunner(
      actions,
      () => null,
      async () => ({}),
    );
    const outside = outsideRunner(async () => ({}), actions);
    for (const runner of [hosted, outside]) {
      expect(runner.reads?.has("keyword_research")).toBe(false);
      expect(runner.meteredReads?.has("keyword_research")).toBe(true);
      expect(runner.meteredReads?.has("integration_read")).toBe(true);
      expect(runner.meteredReads?.has("sync_library")).toBe(false);
      expect(runner.reads?.has("integration_read")).toBe(false);
      for (const tool of actions.filter((item) => item.spend_limited)) {
        expect(runner.reads?.has(tool.action)).toBe(false);
        expect(runner.reads?.has(tool.tool_name)).toBe(false);
      }
      expect(runner.reads?.has("list_ads")).toBe(true);
      expect(runner.reads?.has("get_ad_breakdown")).toBe(true);
    }
    expect(hosted.reads?.has("magister_integration_read")).toBe(false);
  });

  it("uses only the Gateway's typed reads for extra names without overriding the native safety rules", () => {
    const runner = outsideRunner(
      async () => ({}),
      [...contract.actions, ...ACTIONS],
      ["query_google_ads", "run_ga4_report", "send_email", "sync_library", "add_plan_item_note"],
    );
    expect(runner.meteredReads?.has("query_google_ads")).toBe(true);
    expect(runner.meteredReads?.has("run_ga4_report")).toBe(true);
    expect(runner.reads?.has("run_ga4_report")).toBe(false);
    for (const name of ["send_email", "sync_library", "add_plan_item_note", "unknown"]) {
      expect(runner.meteredReads?.has(name)).toBe(false);
    }
  });

  it("recognizes only non-mutating, unmetered action names on an outside run", () => {
    const outside = outsideRunner(
      async () => ({}),
      [
        ...ACTIONS,
        action("list_ads", "none"),
        { ...action("unclassified", "none"), spend_limited: undefined },
        { ...action("no_retry", "none"), retry_policy: "none" },
        { ...action("new_paid_tool", "none"), spend_limited: true },
        action("gated", "none", "exact_payload"),
      ],
    );
    expect([...(outside.reads ?? [])]).toEqual(["get_marketing_plan", "list_ads"]);
    expect(outsideRunner(async () => ({})).reads?.size).toBe(0);
  });

  it("names a report still running at timeout without reporting success or late results", async () => {
    const port = await bridgePort();
    const launcher = fakeLauncher(port, [], 0);
    const started = launcher + ".started";
    writeFileSync(
      launcher,
      `#!/usr/bin/env node
import { existsSync, writeSync } from "node:fs";
void fetch("http://127.0.0.1:${port}/v1/call/list_ads", {
  method: "POST",
  headers: { "content-type": "application/json", "${GRANT_HEADER}": process.env.MAGISTER_RUN_GRANT },
  body: JSON.stringify({ arguments: { profile: "private account" } }),
});
setTimeout(() => process.exit(1), 5000);
setInterval(() => {
  if (existsSync(${JSON.stringify(started)})) {
    writeSync(3, "timeout");
    process.exit(124);
  }
}, 10);
`,
    );
    const { runner, asked } = recording();
    runner.reads = hostedRunner(
      contract.actions,
      () => null,
      async () => ({}),
    ).reads;
    let finish!: () => void;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const original = runner.call;
    runner.call = async (name, args) => {
      writeFileSync(started, "1");
      await done;
      return original(name, args);
    };
    try {
      const result = await runScript({
        launcher,
        workspace: "/w",
        runner,
        language: "node",
        code: "",
      });
      expect(result).toMatchObject({ ok: false, timed_out: true, calls: [] });
      expect(result.note).toContain("list_ads");
      expect(result.note).toContain("No result");
      expect(result.note).toContain("Wait at least 330 seconds");
      expect(result.note).toContain("search allowance");
      expect(result.note).not.toContain("Request only the missing reads");
      expect(result.note).not.toContain("Do not repeat");
      expect(result.note).not.toContain("private account");
      finish();
      await new Promise((resolve) => setImmediate(resolve));
      expect(result.calls).toEqual([]);
      expect(asked).toEqual([]);
    } finally {
      finish();
    }
  });

  it.each([
    { action: "get_marketing_plan", exit: PENDING_EXIT, pause: true },
    { action: "get_marketing_plan", exit: 0, pause: false },
    { action: "send_email", exit: PENDING_EXIT, pause: false },
    { action: "add_plan_item_note", exit: PENDING_EXIT, pause: false },
    { action: "keyword_research", exit: PENDING_EXIT, pause: true },
    { action: "keyword_research", exit: 0, pause: false },
    { action: "magister_keyword_research", exit: PENDING_EXIT, pause: true },
    { action: "integration_read", exit: PENDING_EXIT, pause: true },
    { action: "query_google_ads", exit: PENDING_EXIT, pause: true },
    { action: "run_ga4_report", exit: PENDING_EXIT, pause: true },
    { action: "run_ga4_report", exit: 0, pause: false },
    { action: "sync_library", exit: PENDING_EXIT, pause: false },
    { action: "unknown", exit: PENDING_EXIT, pause: false },
  ])("handles $action still running at exit $exit", async ({ action, exit, pause }) => {
    const port = await bridgePort();
    const launcher = fakeLauncher(port, ["send_email"], exit);
    const started = launcher + ".started";
    writeFileSync(
      launcher,
      readFileSync(launcher, "utf8").replace(
        `process.exit(${exit});`,
        `import { existsSync } from "node:fs";
void fetch("http://127.0.0.1:${port}/v1/call/${action}", {
  method: "POST",
  headers: { "content-type": "application/json", "${GRANT_HEADER}": process.env.MAGISTER_RUN_GRANT },
  body: JSON.stringify({ arguments: { private: "second call" } }),
});
setTimeout(() => process.exit(1), 5000);
setInterval(() => { if (existsSync(${JSON.stringify(started)})) process.exit(${exit}); }, 10);`,
      ),
    );
    const { runner, asked } = recording({ send_email: QUEUED });
    const hosted = hostedRunner(
      contract.actions,
      () => null,
      async () => ({}),
    );
    const typed = ["query_google_ads", "run_ga4_report"];
    const policy = typed.includes(action)
      ? outsideRunner(async () => ({}), contract.actions, typed)
      : hosted;
    runner.reads = policy.reads;
    runner.meteredReads = policy.meteredReads;
    let finish!: () => void;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const original = runner.call;
    runner.call = async (name, args) => {
      if (args.private) {
        writeFileSync(started, "1");
        await done;
      }
      return original(name, args);
    };
    try {
      const result = await runScript({
        launcher,
        workspace: "/w",
        runner,
        language: "node",
        code: "",
      });
      expect(result).toMatchObject({ ok: pause, exit_code: exit });
      expect(Boolean(result.paused)).toBe(pause);
      expect(result.note).toContain(action);
      expect(result.note).not.toContain("second call");
      if (action !== "get_marketing_plan") expect(result.note).toContain("Do not repeat");
      if (pause && action !== "get_marketing_plan") {
        expect(result.note).toContain("charges");
        expect(result.note).not.toContain("before repeating");
      }
      expect(asked).toHaveLength(pause ? 1 : 0);
      if (pause) expect(asked[0].steps).toHaveLength(1);
      else expect(result.approval?.state).toBe("not_asked");
    } finally {
      finish();
    }
  });

  it.each([false, true])(
    "only treats exit 124 as a supervisor timeout with its signal (%s)",
    async (timedOut) => {
      const launcher = fakeLauncher(0, [], 124);
      writeFileSync(
        launcher,
        `#!/usr/bin/env node
import { writeSync } from "node:fs";
process.stderr.write("timeout");
if (${timedOut} && process.env.MAGISTER_RUN_STATUS_FD === "3") writeSync(3, "timeout");
process.exit(124);
`,
      );
      const { runner } = recording({}, decided("succeeded", {}));
      const result = await runScript({
        launcher,
        workspace: "/w",
        runner,
        language: "python",
        code: "pass",
      });
      expect(result).toMatchObject({
        ok: false,
        exit_code: 124,
        timed_out: timedOut,
        stderr: "timeout",
      });
    },
  );

  it("keeps the real end of each output without interrupting the script or losing its card", async () => {
    const port = await bridgePort();
    const { asked, runner } = recording({ send_email: QUEUED }, decided("succeeded", {}));
    const result = await runScript({
      launcher: fakeLauncher(port, ["send_email"], 0, true),
      workspace: "/w",
      runner,
      language: "node",
      code: "print",
    });
    expect(result).toMatchObject({ ok: true, exit_code: 0, timed_out: false });
    for (const output of [result.stdout, result.stderr]) {
      expect(output).toMatch(/^\[first \d+ bytes cut\]\nx+done ✓$/);
      expect(Buffer.byteLength(output?.split("\n")[1] ?? "")).toBe(32 * 1024);
    }
    expect(result.stderr).toMatch(/^\[first 342808 bytes cut\]/);
    expect(asked).toHaveLength(1);
  });

  it("does not suggest repeating direct calls after a script failed with pending steps", async () => {
    const port = await bridgePort();
    const { asked, runner } = recording({ send_email: QUEUED });
    const result = await runScript({
      launcher: fakeLauncher(port, ["add_plan_item_note", "send_email"], 3),
      workspace: "/w",
      runner,
      language: "python",
      code: "print(1)",
    });
    expect(result.ok).toBe(false);
    expect(result.exit_code).toBe(3);
    expect(asked).toEqual([]);
    expect(result.approval).toEqual({
      state: "not_asked",
      message:
        "The script stopped before it could request approval for 1 queued step. " +
        "Other calls may have taken effect. Check their results before retrying.",
    });
  });

  it.each(["python", "node"] as const)(
    "does not ask when %s exits 75 without the SDK pause",
    async (language) => {
      const port = await bridgePort();
      const { asked, runner } = recording({ send_email: QUEUED });
      const launcher = fakeLauncher(port, ["send_email"], PENDING_EXIT);
      writeFileSync(
        launcher,
        readFileSync(launcher, "utf8")
          .replace(markPause, "")
          .replace(
            "process.exit(75);",
            'console.error("Stopped until the person decides: stale"); console.error("[magister-pause:old]"); process.exit(75);',
          ),
      );
      const result = await runScript({ launcher, workspace: "/w", runner, language, code: "" });
      expect(result).toMatchObject({ ok: false, exit_code: 75, approval: { state: "not_asked" } });
      expect(result.paused).toBeUndefined();
      expect(result.stderr).toContain("stale");
      expect(asked).toEqual([]);
    },
  );

  it.each([0, 32750, 40000])(
    "recognizes an SDK pause before %d bytes of shutdown output",
    async (size) => {
      const port = await bridgePort();
      const { asked, runner } = recording({ send_email: QUEUED }, decided("succeeded", {}));
      const launcher = fakeLauncher(port, ["send_email"], PENDING_EXIT);
      writeFileSync(
        launcher,
        readFileSync(launcher, "utf8").replace(
          markPause,
          `const id = process.argv.find(arg => arg.startsWith("MAGISTER_PAUSE_ID=")).split("=")[1];
          console.error("Before shutdown");
          await new Promise(resolve => process.stderr.write("\\n[magister-pause:", resolve));
          await new Promise(resolve => setTimeout(resolve, 10));
          console.error(id + "]");
          await new Promise(resolve => process.stderr.write("x".repeat(${size}) + "Finished\\n", resolve));`,
        ),
      );
      const result = await runScript({
        launcher,
        workspace: "/w",
        runner,
        language: "node",
        code: "",
      });
      expect(result).toMatchObject({ ok: true, exit_code: 75, paused: true });
      expect(result.stderr).not.toContain("magister-pause");
      expect(result.stderr).toMatch(/Finished\n$/);
      if (!size) {
        expect(result.stderr).toBe("Before shutdown\nFinished\n");
      }
      expect(asked).toHaveLength(1);
    },
  );

  it("asks for the steps queued so far when the script stopped to wait for one of them", async () => {
    const port = await bridgePort();
    const { asked, runner } = recording(
      { send_email: QUEUED, create_ad_campaign: QUEUED },
      decided("succeeded", { steps: STEPS, completed: 2, total: 2 }),
    );
    const result = await runScript({
      launcher: fakeLauncher(port, ["send_email", "create_ad_campaign"], PENDING_EXIT),
      workspace: "/w",
      runner,
      language: "python",
      code: "print(1)",
    });
    // A stop, not a failure: the person is asked, and the agent is told to finish by hand.
    expect(result).toMatchObject({ ok: true, exit_code: 75, paused: true });
    expect(result.stderr).not.toContain("magister-pause");
    expect(result.note).toContain("do the rest with the real values in approval.steps");
    expect(result.note).toContain("do not run this script again");
    expect(asked).toHaveLength(1);
    expect(asked[0].steps).toHaveLength(2);
    expect(result.approval).toMatchObject({ state: "approved", steps: STEPS });
  });

  it("treats that exit status as a failure when nothing was queued to wait for", async () => {
    const port = await bridgePort();
    const { asked, runner } = recording();
    const result = await runScript({
      launcher: fakeLauncher(port, ["get_marketing_plan"], PENDING_EXIT),
      workspace: "/w",
      runner,
      language: "python",
      code: "print(1)",
    });
    expect(result.ok).toBe(false);
    expect(result.paused).toBeUndefined();
    expect(result.note).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it("asks nobody when the script queued nothing", async () => {
    const port = await bridgePort();
    const { asked, runner } = recording();
    const result = await runScript({
      launcher: fakeLauncher(port, ["get_marketing_plan"], 0),
      workspace: "/w",
      runner,
      language: "node",
      code: "1",
    });
    expect(result.ok).toBe(true);
    expect(asked).toEqual([]);
    expect(result.approval).toBeUndefined();
  });
});

describe("an outside agent's run", () => {
  it("asks the Gateway for every call and queues what it deferred", async () => {
    const asked: RunEvent[] = [];
    const runner = outsideRunner(async (event) => {
      asked.push(event);
      if (event.type === "search") {
        return { actions: [{ name: "send_email" }] };
      }
      if (event.type === "steps") {
        return {
          state: "pending",
          message: "Show the person the approval.",
          approval_url: "https://m.test/a/1",
        };
      }
      return event.tool === "send_email"
        ? {
            error: "needs_approval",
            deferred: true,
            message: "This step needs the person's approval.",
          }
        : event.tool === "publish_content"
          ? { error: "needs_approval", approval_url: "https://m.test/a/2", message: "Approve it." }
          : event.tool === "nope"
            ? { error: "unsupported_operation", message: "Not one of this connection's tools." }
            : { items: [1, 2] };
    });
    // A tool's payload comes back as the script reads it.
    expect(await runner.call("list_trackers", { project_id: "p1" })).toEqual({
      status: 200,
      answer: { ok: true, result: { items: [1, 2] } },
    });
    // Deferred by the Gateway: queued for the run's one approval, with what was asked.
    expect((await runner.call("send_email", { to: "a@b.test" })).answer.approval).toEqual({
      queued: { action: "send_email", arguments: { to: "a@b.test" } },
      operation_id: null,
      approval_url: null,
      message: "This step needs the person's approval.",
    });
    // Asked for by itself (a Gateway that does not queue): listed alone, never queued.
    expect((await runner.call("publish_content", {})).answer.approval?.queued).toBeUndefined();
    expect((await runner.call("nope", {})).answer.error?.code).toBe("unsupported_operation");
    expect(await runner.search("email", 3)).toEqual([{ name: "send_email" }]);
    expect(
      await runner.askForSteps({
        steps: [{ action: "send_email", arguments: {} }],
        idempotencyKey: "k-1",
      }),
    ).toEqual({
      state: "pending",
      message: "Show the person the approval.",
      approval_url: "https://m.test/a/1",
    });
    expect(asked.map((event) => event.type)).toEqual([
      "call",
      "call",
      "call",
      "call",
      "search",
      "steps",
    ]);
    expect(asked.at(-1)).toEqual({
      type: "steps",
      steps: [{ action: "send_email", arguments: {} }],
      idempotency_key: "k-1",
    });
    // No answer over the open request: the Gateway may have asked already.
    const silent = outsideRunner(async () => null);
    expect((await silent.askForSteps({ steps: [], idempotencyKey: "k" })).state).toBe("unanswered");
    // A search that did not answer, or that the Gateway turned away (the
    // connection's rate limit), is that failure, never "no tools".
    await expect(silent.search("x", 1)).rejects.toBeInstanceOf(SearchRefused);
    const limited = outsideRunner(async () => ({
      error: "rate_limited",
      message: "Too many calls.",
    }));
    await expect(limited.search("x", 1)).rejects.toMatchObject({
      code: "rate_limited",
      message: "Too many calls.",
    });
  });

  it("answers a refused search with its error, as a refused call is answered", async () => {
    const call = await bridge();
    const runner = bareRunner(async () => ({ status: 200, answer: { ok: true, result: {} } }));
    runner.search = async () => {
      throw new SearchRefused("rate_limited", "Too many calls.");
    };
    const grant = grantForTest(runner);
    const refused = await call("/v1/search?q=post", { grant });
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ code: "rate_limited", message: "Too many calls." });
    runner.search = async () => {
      throw new SearchRefused("upstream_failed", "The search failed.");
    };
    expect((await call("/v1/search?q=post", { grant })).status).toBe(502);
  });

  /** The two routes on one port, with a launcher that makes `calls` through the bridge. */
  async function outsideRun(calls: string[], exit = 0) {
    const bridge = await bridgePort();
    const folder = mkdtempSync(join(tmpdir(), "outside-run-"));
    folders.push(folder);
    const launcher = join(folder, "launcher.mjs");
    writeFileSync(
      launcher,
      `#!/usr/bin/env node
for (const name of ${JSON.stringify(calls)}) {
  const res = await fetch("http://127.0.0.1:${bridge}/v1/call/" + name, {
    method: "POST",
    headers: { "content-type": "application/json", "${GRANT_HEADER}": process.env.MAGISTER_RUN_GRANT },
    body: JSON.stringify({ arguments: { n: name } }),
  });
  console.log(JSON.stringify(await res.json()));
}
${exit === PENDING_EXIT ? markPause : ""}
process.exit(${exit});
`,
    );
    chmodSync(launcher, 0o755);
    const handlers = createOutsideRunHandlers({
      actions: contract.actions,
      workspace: () => "/w",
      bridge: async () => true,
      launcher,
    });
    const server = http.createServer((req, res) => {
      void (req.url === "/v1/code-run/answer" ? handlers.answer(req, res) : handlers.run(req, res));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (path: string, body: unknown) =>
      fetch(base + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    return { post, launcher, bridge };
  }

  const noAnswer = Symbol("hold bridge request open");

  /** Read a run's lines, answering each thing it asks with `answer(event)`. */
  async function follow(
    response: Response,
    post: (path: string, body: unknown) => Promise<Response>,
    answer: (event: Record<string, unknown>) => unknown,
  ) {
    const events: Array<Record<string, unknown>> = [];
    let run = "";
    let buffer = "";
    const decoder = new TextDecoder();
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const event = JSON.parse(buffer.slice(0, end)) as Record<string, unknown>;
        buffer = buffer.slice(end + 1);
        events.push(event);
        if (event.type === "run") {
          run = event.run as string;
        } else if (event.type !== "result") {
          const value = answer(event);
          if (value === noAnswer) continue;
          const sent = await post("/v1/code-run/answer", {
            run,
            id: event.id,
            answer: value,
          });
          expect(sent.status).toBe(200);
        }
      }
    }
    return { events, run };
  }

  it.each([
    ["get_new_advertiser_ads", true, 1],
    ["get_new_advertiser_ads", false, 0],
    ["query_google_ads", true, 1],
    ["sync_library", true, 0],
  ] as const)(
    "keeps a queued approval only during a declared outside read of %s (%s)",
    async (name, declared, count) => {
      const { post, launcher, bridge } = await outsideRun(["send_email"], PENDING_EXIT);
      const started = launcher + ".started";
      writeFileSync(
        launcher,
        readFileSync(launcher, "utf8").replace(
          `process.exit(${PENDING_EXIT});`,
          `import { existsSync } from "node:fs";
void fetch("http://127.0.0.1:${bridge}/v1/call/${name}", {
  method: "POST",
  headers: { "content-type": "application/json", "${GRANT_HEADER}": process.env.MAGISTER_RUN_GRANT },
  body: JSON.stringify({ arguments: {} }),
});
setTimeout(() => process.exit(1), 5000);
setInterval(() => { if (existsSync(${JSON.stringify(started)})) process.exit(${PENDING_EXIT}); }, 10);`,
        ),
      );
      const response = await post("/v1/code-run", {
        language: "node",
        code: "test()",
        read_tools: declared ? [null, 3, name] : undefined,
      });
      const { events } = await follow(response, post, (event) => {
        if (event.type === "steps") return { state: "pending", message: "Asked." };
        if (event.tool === "send_email")
          return { error: "needs_approval", deferred: true, message: "Queued." };
        expect(event.tool).toBe(name);
        writeFileSync(started, "");
        return noAnswer;
      });
      expect(events.at(-1)?.result).toMatchObject({ exit_code: PENDING_EXIT });
      expect(events.filter((event) => event.type === "steps")).toHaveLength(count);
    },
  );

  it("refuses new scripts during a restart but still accepts answers for the in-flight run", async () => {
    const { post } = await outsideRun(["list_trackers"]);
    const body = { language: "python", code: "print(1)" };
    const guard = vi.spyOn(processRuntime, "runWithGatewayDrain");
    try {
      const first = await post("/v1/code-run", body);
      expect(first.status).toBe(200);
      expect(guard).toHaveBeenCalledTimes(1);
      guard.mockReturnValue(undefined);
      const late = await post("/v1/code-run", body);
      expect(late.status).toBe(503);
      expect(await late.json()).toMatchObject({
        code: "not_available",
        reason: "machine_restarting",
      });
      const { events } = await follow(first, post, () => ({ items: [] }));
      expect(events.map((event) => event.type)).toEqual(["run", "call", "result"]);
      expect(events.at(-1)?.result).toMatchObject({ ok: true });
      expect(guard).toHaveBeenCalledTimes(2);
    } finally {
      guard.mockRestore();
    }
  });

  it("runs the script over one open request: each call out as a line, each answer posted back", async () => {
    const { post } = await outsideRun(["list_trackers", "send_email"]);
    const started = await post("/v1/code-run", { language: "python", code: "print(1)" });
    expect(started.status).toBe(200);
    const { events, run } = await follow(started, post, (event) =>
      event.type === "steps"
        ? { state: "pending", message: "Show the person the approval." }
        : event.tool === "send_email"
          ? { error: "needs_approval", deferred: true, message: "Queued." }
          : { items: [] },
    );
    expect(events.map((event) => event.type)).toEqual(["run", "call", "call", "steps", "result"]);
    expect(events[1]).toMatchObject({ tool: "list_trackers", arguments: { n: "list_trackers" } });
    expect(events[3]).toMatchObject({
      steps: [{ action: "send_email", arguments: { n: "send_email" } }],
    });
    const result = events[4].result as { ok: boolean; stdout: string; approval: unknown };
    expect(result.ok).toBe(true);
    expect(result.stdout.trim().split("\n")).toEqual([
      '{"ok":true,"result":{"items":[]}}',
      '{"ok":false,"approval":{"queued":true,"step":1,"message":"Queued."}}',
    ]);
    expect(result.approval).toEqual({ state: "pending", message: "Show the person the approval." });
    // The run is over: its id answers nothing any more.
    const late = await post("/v1/code-run/answer", { run, id: events[1].id, answer: {} });
    expect(late.status).toBe(404);
  });

  it("refuses a body that is not a script, an answer nobody waits for, and a machine with no sandbox", async () => {
    const { post } = await outsideRun([]);
    for (const body of [
      {},
      { language: "ruby", code: "x" },
      { language: "python", code: "" },
      { language: "python", code: "x", timeout_seconds: 1 },
    ]) {
      expect((await post("/v1/code-run", body)).status).toBe(400);
    }
    expect(
      (await post("/v1/code-run/answer", { run: "nope", id: "nope", answer: {} })).status,
    ).toBe(404);
    const none = createOutsideRunHandlers({
      workspace: () => "/w",
      bridge: async () => false,
      launcher: "/x",
    });
    const server = http.createServer((req, res) => void none.run(req, res));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const unavailable = await fetch(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/code-run`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ language: "python", code: "print(1)" }),
      },
    );
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toMatchObject({ code: "not_available" });
  });

  it("reads a request that closed before its body was read as no body, and never waits on it", async () => {
    const { answer } = createOutsideRunHandlers({
      workspace: () => "/w",
      bridge: async () => true,
      launcher: "/x",
    });
    // Its client left while it waited: closed, and nothing more will come.
    const req = new http.IncomingMessage(new Socket());
    req.method = "POST";
    const closed = new Promise((resolve) => req.once("close", resolve));
    req.destroy();
    await closed;
    const res = new http.ServerResponse(req);
    const status = await Promise.race([
      answer(req, res).then(() => res.statusCode),
      new Promise<string>((resolve) => setTimeout(() => resolve("still reading"), 1_000)),
    ]);
    expect(status).toBe(404);
  });
});
