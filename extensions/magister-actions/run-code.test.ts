import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  activeGrantCountForTest,
  answerFromEnvelope,
  answerFromToolPayload,
  type CodeAction,
  codeAllowed,
  createBridgeHandler,
  createRunCodeTool,
  GRANT_HEADER,
  grantForTest,
  grantRecordForTest,
  hostedRunner,
  launcherArgs,
  needsApproval,
  plainToolDenyList,
  runCodeArgv,
  type Runner,
  searchActions,
} from "./run-code.js";

function action(name: string, sideEffect: string, approval = "none", description = ""): CodeAction {
  return {
    action: name,
    tool_name: `magister_${name}`,
    description: description || `Does ${name.replaceAll("_", " ")}.`,
    input_schema: { type: "object", properties: { project_id: { type: "string" } } },
    side_effect: sideEffect,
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

const servers: http.Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.close();
  }
});

async function bridge(now?: () => number) {
  const handler = createBridgeHandler(now);
  const server = http.createServer((req, res) => void handler(req, res));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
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

/** A hosted runner whose action tools record their calls and answer `envelopes[name]`. */
function recording(envelopes: Record<string, unknown> = {}) {
  const calls: Array<{ action: string; params: Record<string, unknown> }> = [];
  const runner = hostedRunner(ACTIONS, (a) => ({
    async execute(_id: string, params: Record<string, unknown>) {
      calls.push({ action: a.action, params });
      return { details: envelopes[a.action] ?? { ok: true, receipt: { items: [] }, error: null } };
    },
  }));
  return { calls, runner };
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

  it("turns an action that needs approval into a pending request the run lists", async () => {
    const call = await bridge();
    const { calls, runner } = recording({ send_email: PENDING });
    const grant = grantForTest(runner);
    const res = await call("/v1/call/send_email", {
      grant,
      body: { arguments: { to: "a@b.test" } },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: false, approval: { operation_id: "op-1" } });
    expect(calls).toEqual([{ action: "send_email", params: { to: "a@b.test" } }]);
    expect(grantRecordForTest(grant)?.approvals).toEqual([
      {
        action: "send_email",
        operation_id: "op-1",
        approval_url: "https://magister.test/approve/op-1",
        message: "Approve the exact email.",
      },
    ]);
  });

  it("asks the person for at most 25 approvals in one run", async () => {
    const call = await bridge();
    const { calls, runner } = recording({ send_email: PENDING });
    const grant = grantForTest(runner);
    for (let i = 0; i < 25; i += 1) {
      expect((await call("/v1/call/send_email", { grant, body: {} })).status).toBe(200);
    }
    expect((await call("/v1/call/send_email", { grant, body: {} })).status).toBe(429);
    expect(calls).toHaveLength(25);
    // Calls that ask nobody still run.
    expect((await call("/v1/call/get_marketing_plan", { grant, body: {} })).status).toBe(200);
  });

  it("caps an unknown backend's approvals by the tools that asked", async () => {
    const call = await bridge();
    let asked = 0;
    const runner: Runner = {
      async call(name) {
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
      },
      async search() {
        return [];
      },
    };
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
    const grant = grantForTest(hostedRunner(ACTIONS, () => null));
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
  it("admits at most four calls at once, counted before any of them awaits", async () => {
    const call = await bridge();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let running = 0;
    const grant = grantForTest({
      async call() {
        running += 1;
        await gate;
        return { status: 200, answer: { ok: true, result: {} } };
      },
      async search() {
        return [];
      },
    });
    const pending = Array.from({ length: 6 }, () =>
      call("/v1/call/get_marketing_plan", { grant, body: { arguments: { project_id: "p1" } } }),
    );
    const settled = await Promise.race([
      Promise.all(pending.map((p) => p.then((r) => r.status))),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 300)),
    ]);
    expect(settled).toBeNull();
    release();
    const statuses = (await Promise.all(pending)).map((r) => r.status).toSorted();
    expect(statuses).toEqual([200, 200, 200, 200, 429, 429]);
    expect(running).toBe(4);
  });
});

describe("a run", () => {
  it("never puts the grant on a command line", () => {
    const python = runCodeArgv({ language: "python", code: "print(1)", nodePath: "/usr/bin/node" });
    expect(python).toEqual([
      "/usr/bin/env",
      "PYTHONPATH=/usr/local/lib/magister/sdk",
      "python3",
      "-c",
      "print(1)",
    ]);
    const node = runCodeArgv({
      language: "node",
      code: "console.log(1)",
      nodePath: "/usr/bin/node",
    });
    expect(node.slice(0, 3)).toEqual(["/usr/bin/node", "--input-type=module", "-e"]);
    expect(node[3]).toBe(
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

describe("deny by default", () => {
  it("refuses from code what acts outside Magister with no approval", async () => {
    const outside = action("send_brief", "external_write", "none", "Send the brief now.");
    expect(codeAllowed(outside)).toBe(false);
    expect(codeAllowed(action("future_delete", "delete"))).toBe(false);
    expect(codeAllowed(action("future_spend", "spend"))).toBe(false);
    expect(codeAllowed(action("approved_spend", "spend", "exact_payload"))).toBe(true);
    expect(ACTIONS.every(codeAllowed)).toBe(true);
    const ran: string[] = [];
    const runner = hostedRunner([...ACTIONS, outside], (a) => ({
      async execute() {
        ran.push(a.action);
        return { details: { ok: true, receipt: {} } };
      },
    }));
    const call = await bridge();
    const grant = grantForTest(runner);
    const res = await call("/v1/call/send_brief", { grant, body: {} });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "not_from_code" });
    expect(ran).toEqual([]);
  });
});
