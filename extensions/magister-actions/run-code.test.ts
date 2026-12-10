import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  activeGrantCountForTest,
  grantForTest,
  type CodeAction,
  codeCallable,
  createBridgeHandler,
  createRunCodeTool,
  GRANT_HEADER,
  launcherArgs,
  plainToolDenyList,
  runCodeArgv,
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
  action("create_ad_campaign", "spend", "exact_payload", "Create an ad campaign."),
];

const servers: http.Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.close();
  }
});

async function bridge(now?: () => number) {
  const handler = createBridgeHandler(ACTIONS, now);
  const server = http.createServer((req, res) => void handler(req, res));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return (path: string, init: { grant?: string; body?: unknown; method?: string } = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      headers: {
        "content-type": "application/json",
        ...(init.grant ? { [GRANT_HEADER]: init.grant } : {}),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
}

function recordingTool(envelope: unknown = { ok: true, receipt: { items: [] }, error: null }) {
  const calls: Array<{ action: string; params: Record<string, unknown> }> = [];
  return {
    calls,
    toolFor: (a: CodeAction) => ({
      async execute(_id: string, params: Record<string, unknown>) {
        calls.push({ action: a.action, params });
        return { details: envelope };
      },
    }),
  };
}

describe("which actions code may make", () => {
  it("allows reads, drafts and Magister's own writes, never what needs the person", () => {
    expect(ACTIONS.filter(codeCallable).map((a) => a.action)).toEqual([
      "get_marketing_plan",
      "add_plan_item_note",
    ]);
    expect(codeCallable(action("draft_post", "draft"))).toBe(true);
    expect(codeCallable(action("approved_write", "internal_write", "exact_payload"))).toBe(false);
    expect(codeCallable(action("remove_file", "delete"))).toBe(false);
  });

  it("ranks the actions a query names, name words first", () => {
    const hits = searchActions(ACTIONS, "plan note", 5);
    expect(hits.map((h) => h.name)).toEqual(["add_plan_item_note", "get_marketing_plan"]);
    expect(hits[0]).toMatchObject({ side_effect: "internal_write", callable_from_code: true });
    expect(hits[0].summary).toBe("Add a note to a plan item.");
    expect(searchActions(ACTIONS, "email", 5)[0]).toMatchObject({
      name: "send_email",
      callable_from_code: false,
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
    const grant = grantForTest(recordingTool().toolFor, 1_000);
    clock = Date.now() + 2_000;
    expect((await later("/v1/search?q=plan", { grant })).status).toBe(401);
  });

  it("runs an allowed action through the agent's own tool and records it", async () => {
    const call = await bridge();
    const tool = recordingTool({ ok: true, receipt: { items: [{ id: "a" }] }, error: null });
    const grant = grantForTest(tool.toolFor);
    const res = await call("/v1/call/get_marketing_plan", {
      grant,
      body: { arguments: { project_id: "p1" } },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, receipt: { items: [{ id: "a" }] } });
    expect(tool.calls).toEqual([{ action: "get_marketing_plan", params: { project_id: "p1" } }]);
    // The tool name works too, and bare arguments are accepted.
    await call("/v1/call/magister_add_plan_item_note", {
      grant,
      body: { project_id: "p1", note: "x" },
    });
    expect(tool.calls[1]).toEqual({
      action: "add_plan_item_note",
      params: { project_id: "p1", note: "x" },
    });
  });

  it("refuses what needs the person, so the agent calls that tool itself", async () => {
    const call = await bridge();
    const tool = recordingTool();
    const grant = grantForTest(tool.toolFor);
    for (const name of ["send_email", "create_ad_campaign"]) {
      const res = await call(`/v1/call/${name}`, { grant, body: { arguments: {} } });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: "not_from_code" });
    }
    expect(tool.calls).toEqual([]);
  });

  it("names unknown actions and bad bodies", async () => {
    const call = await bridge();
    const grant = grantForTest(recordingTool().toolFor);
    expect((await call("/v1/call/no_such_action", { grant, body: {} })).status).toBe(404);
    expect((await call("/v1/call/../etc", { grant, body: {} })).status).toBe(404);
    expect(
      (await call("/v1/call/get_marketing_plan", { grant, body: { arguments: [1] } })).status,
    ).toBe(400);
    expect((await call("/v1/search?q=plan", { grant })).status).toBe(200);
  });
});

describe("the machine's tool policy", () => {
  it("reads the machine's real policy as plain", () => {
    // openclaw-image/default-config/openclaw.json, as entrypoint.sh leaves it.
    const machine = {
      tools: {
        deny: ["cron", "nodes", "canvas", "gateway"],
        deferredSchemas: ["message"],
        exec: {},
        loopDetection: {},
        draftVerification: {},
        subagents: { tools: { allow: ["read"] } },
      },
      agents: {
        defaults: { sandbox: { mode: "off" }, subagents: {} },
        list: [{ id: "marketing", name: "Marketing", workspace: "/w" }],
      },
    };
    expect(plainToolDenyList(machine)).toEqual(new Set(["cron", "nodes", "canvas", "gateway"]));
  });

  it("reads a plain deny list as the runtime matches it", () => {
    const machine = {
      tools: { deny: ["cron", "nodes", "canvas", "gateway", "Magister_Send_Email", "bash"] },
    };
    expect(plainToolDenyList(machine)).toEqual(
      new Set(["cron", "nodes", "canvas", "gateway", "magister_send_email", "exec"]),
    );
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
      { agents: { list: [{ id: "marketing", tools: { deny: ["x"] } }] } },
      { tools: { sandbox: { tools: { deny: ["x"] } } } },
      { tools: { somethingNew: {} } },
      { agents: { defaults: { tools: { deny: ["x"] } } } },
      { agents: { defaults: { sandbox: { mode: "all" } } } },
      { agents: { defaults: { sandbox: { mode: "off", tools: { deny: ["x"] } } } } },
      { agents: { list: [{ id: "marketing", sandbox: { mode: "non-main" } }] } },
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
    const grant = grantForTest(() => ({
      async execute() {
        running += 1;
        await gate;
        return { details: { ok: true, receipt: {}, error: null } };
      },
    }));
    const pending = Array.from({ length: 6 }, () =>
      call("/v1/call/get_marketing_plan", { grant, body: { arguments: { project_id: "p1" } } }),
    );
    // The two over the cap are answered while the four still wait.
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

  it("is unavailable without the sandbox or the bridge, and holds no grant afterwards", async () => {
    const base = { context: { workspaceDir: "/w" }, toolFor: recordingTool().toolFor };
    const held = activeGrantCountForTest();
    for (const tool of [
      createRunCodeTool({ ...base, bridge: async () => true, launcher: "/bin/sh" }),
      createRunCodeTool({
        ...base,
        bridge: async () => false,
        launcher: "/usr/local/bin/magister-tool-sandbox",
      }),
    ]) {
      const result = await tool.execute("c1", { language: "python", code: "print(1)" });
      expect(result.details).toMatchObject({ ok: false, error: { code: "not_available" } });
    }
    expect(activeGrantCountForTest()).toBe(held);
  });
});
