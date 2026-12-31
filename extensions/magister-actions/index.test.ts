import { createHash, createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { validateToolArguments } from "@mariozechner/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canonicalCorpusJson,
  putCorpusReadCache,
  recordFetchedCorpusSource,
} from "./corpus-index.js";
import {
  actionTimeoutMs,
  createContextualMagisterActionTool,
  createMagisterActionTool,
  gatewayIsDrainingForRestart,
  holdForApprovalDecision,
  isQueuedForApproval,
  magisterStandaloneToolNames,
  nativeActionContract,
  parseActionEnvelope,
  requestStepsApproval,
} from "./index.js";
import { STEPS_UNANSWERED } from "./run-code.js";

const dir = dirname(fileURLToPath(import.meta.url));
const action = nativeActionContract.actions.find((row) => row.action === "get_brand");
if (!action) {
  throw new Error("get_brand contract missing");
}
const writeAction = nativeActionContract.actions.find((row) => row.action === "send_email");
if (!writeAction) {
  throw new Error("send_email contract missing");
}
const socialDraftAction = nativeActionContract.actions.find(
  (row) => row.action === "create_social_draft",
);
if (!socialDraftAction) {
  throw new Error("create_social_draft contract missing");
}
const completionAction = nativeActionContract.actions.find(
  (row) => row.action === "submit_workflow_completion",
);
if (!completionAction) {
  throw new Error("submit_workflow_completion contract missing");
}
const skillsAction = nativeActionContract.actions.find((row) => row.action === "list_skills");
if (!skillsAction) {
  throw new Error("list_skills contract missing");
}
const temporaryDirectories: string[] = [];

function api(config: Record<string, unknown> = {}) {
  return { pluginConfig: config } as unknown as Parameters<typeof createMagisterActionTool>[0];
}

function envelope(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    operation_id: "op_12345678",
    resource_id: null,
    status: {
      state: "succeeded",
      terminal: true,
      poll_after_seconds: 0,
      stale_seconds: 0,
    },
    side_effect: "none",
    idempotency_key: null,
    receipt: { brand: null },
    artifacts: [],
    error: null,
    ...overrides,
  };
}

function resultJson(
  result: Awaited<ReturnType<ReturnType<typeof createMagisterActionTool>["execute"]>>,
) {
  const content = result.content?.[0] as { type: string; text: string } | undefined;
  return JSON.parse(content?.text ?? "null") as Record<string, unknown>;
}

function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
}

function requestBody(init?: RequestInit): Record<string, unknown> {
  if (typeof init?.body !== "string") {
    throw new Error("expected a string request body");
  }
  return JSON.parse(init.body) as Record<string, unknown>;
}

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.GATEWAY_TOKEN;
  delete process.env.GATEWAY_INTERNAL_URL;
  delete process.env.MAGISTER_BROKER_BASE_URL;
  delete process.env.MAGISTER_LOCAL_MUTATION_ENFORCEMENT;
  delete process.env.OPENCLAW_STATE_DIR;
  delete process.env.OPENCLAW_WORKSPACE_DIR;
  delete process.env.FLY_APP_NAME;
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("Magister action manifest contract", () => {
  it("declares every registered tool exactly once", () => {
    const manifest = JSON.parse(readFileSync(join(dir, "openclaw.plugin.json"), "utf8")) as {
      contracts: { tools: string[] };
    };
    const tools = [
      ...magisterStandaloneToolNames,
      ...nativeActionContract.actions.map((row) => row.tool_name),
    ];
    expect(new Set(tools).size).toBe(tools.length);
    expect(manifest.contracts.tools).toEqual(tools);
  });

  it("accepts a measures continuation at the hosted tool boundary", () => {
    const action = nativeActionContract.actions.find((row) => row.action === "list_measures")!;
    const tool = {
      name: action.tool_name,
      description: action.description,
      parameters: action.input_schema,
    } as unknown as Parameters<typeof validateToolArguments>[0];
    const check = (args: Record<string, unknown>) =>
      validateToolArguments(tool, {
        type: "toolCall",
        id: "next-page",
        name: action.tool_name,
        arguments: args,
      });
    const page = { limit: 20, cursor: "WyJ0YXNrIiwgIm9mZmVyIl0" };
    expect(check(page)).toMatchObject(page);
    expect(() => check({})).not.toThrow();
    expect(() => check({ limit: 101 })).toThrow();
    expect(() => check({ limit: 0 })).toThrow();
    expect(() => check({ cursor: "x".repeat(601) })).toThrow();
  });

  it("accepts one to five exact plan task IDs at the hosted tool boundary", () => {
    const action = nativeActionContract.actions.find((row) => row.action === "get_marketing_plan")!;
    const tool = {
      name: action.tool_name,
      description: action.description,
      parameters: action.input_schema,
    } as unknown as Parameters<typeof validateToolArguments>[0];
    const check = (args: Record<string, unknown>) =>
      validateToolArguments(tool, {
        type: "toolCall",
        id: "plan-lookup",
        name: action.tool_name,
        arguments: args,
      });
    const ids = Array.from({ length: 6 }, (_, i) => `00000000-0000-4000-8000-00000000000${i}`);
    for (const count of [1, 5]) {
      const args = { plan_item_ids: ids.slice(0, count), full_items: true };
      expect(check(args)).toMatchObject(args);
    }
    expect(() => check({})).not.toThrow();
    for (const invalid of [[], ["not-a-task"], ids]) {
      expect(() => check({ plan_item_ids: invalid })).toThrow();
    }
  });

  it("accepts both generations of signed fal receipts at the native tool boundary", () => {
    const action = nativeActionContract.actions.find((row) => row.action === "get_fal_generation")!;
    const tool = {
      name: action.tool_name,
      description: "",
      parameters: action.input_schema,
    } as unknown as Parameters<typeof validateToolArguments>[0];
    const check = (job_handle: string) =>
      validateToolArguments(tool, {
        type: "toolCall",
        id: "poll-job",
        name: action.tool_name,
        arguments: { model_id: "fal-ai/flux/schnell", job_handle },
      });
    const id = "r".repeat(128);
    const signature = "a".repeat(64);
    for (const epoch of ["", ".0", ".1", ".9223372036854775807"]) {
      const handle = id + epoch + "." + signature;
      expect(check(handle)).toMatchObject({ job_handle: handle });
    }
    for (const epoch of ["-1", "1.5", "00", "x", "1".repeat(20)]) {
      expect(() => check(id + "." + epoch + "." + signature)).toThrow();
    }
  });

  it("uses strict schemas and never exposes project_id", () => {
    for (const row of nativeActionContract.actions) {
      expect(row.input_schema.additionalProperties).toBe(false);
      const properties = new Set(Object.keys(row.input_schema.properties ?? {}));
      const requiredFields = (row.input_schema.required ?? []) as string[];
      for (const required of requiredFields) {
        expect(properties.has(required)).toBe(true);
      }
      expect(JSON.stringify(row.input_schema)).not.toContain("project_id");
      // Prompt composition reviewed Gateway-side; the runtime only reads it.
      expect(["eager", "deferred"]).toContain(row.schema_delivery);
    }
    expect(nativeActionContract.actions.some((row) => row.schema_delivery === "deferred")).toBe(
      true,
    );
  });

  it("routes exact inline permissions through the trusted server-owned card", () => {
    const tool = createMagisterActionTool(api(), writeAction, async () => {
      throw new Error("not called");
    });

    expect(tool.sharedPromptGuidance).toContain('receipt.approval_presentation is "inline_web"');
    expect(tool.sharedPromptGuidance).toContain("do not print receipt.approval_url");
    expect(tool.sharedPromptGuidance).toContain(
      'receipt.approval_presentation is "slack_card_scheduled"',
    );
    expect(tool.sharedPromptGuidance).toContain("never call message(action=send)");
    expect(tool.sharedPromptGuidance).toContain('receipt.approval_presentation is "link_only"');
    expect(tool.sharedPromptGuidance).toContain("show receipt.approval_url once");
    expect(tool.sharedPromptGuidance).toContain("when the runtime holds this call open");
    expect(tool.sharedPromptGuidance).toContain(
      "never re-request a denied action or pursue its outcome through another tool",
    );
    expect(tool.description).toContain("Exact-action permission");
    expect(tool.description).not.toContain("receipt.approval_presentation");
    expect(tool.sideEffect).toBe("external_write");
  });

  it("shares permission instructions without changing action schemas or tool availability", () => {
    const tools = nativeActionContract.actions.map((row) => createMagisterActionTool(api(), row));
    const approvalTools = tools.filter((tool) => tool.sharedPromptGuidance);
    expect(approvalTools).toHaveLength(
      nativeActionContract.actions.filter((row) => row.approval_policy === "exact_payload").length,
    );
    expect(new Set(approvalTools.map((tool) => tool.sharedPromptGuidance)).size).toBe(1);
    tools.forEach((tool, i) => {
      const row = nativeActionContract.actions[i];
      expect(tool.name).toBe(row.tool_name);
      expect(tool.parameters).toEqual(row.input_schema);
      expect(tool.description).toContain(row.description);
      expect(tool.sideEffect).toBe(row.side_effect);
      expect(tool.schemaDelivery).toBe(row.schema_delivery);
      if (row.approval_policy === "none") {
        expect(tool.sharedPromptGuidance).toBeUndefined();
      }
    });
  });
});

describe("typed gateway execution", () => {
  it("sends the machine token only to the fixed internal action endpoint", async () => {
    process.env.GATEWAY_TOKEN = "secret-machine-token";
    let request: { input: string; init?: RequestInit } | undefined;
    const tool = createMagisterActionTool(api(), action, async (input, init) => {
      request = { input: requestUrl(input), init };
      return new Response(JSON.stringify(envelope()), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const output = resultJson(await tool.execute("call-1", {}));
    expect(output.ok).toBe(true);
    expect(request?.input).toBe(
      "http://magister-gateway.internal:8081/api/agent/actions/get_brand",
    );
    expect(request?.init?.headers).toMatchObject({
      authorization: "Bearer secret-machine-token",
    });
    expect(requestBody(request?.init)).toEqual({ arguments: {} });
  });

  it("forwards trusted workflow context without exposing it in tool arguments", async () => {
    process.env.GATEWAY_TOKEN = "secret-machine-token";
    let request: { init?: RequestInit } | undefined;
    const tool = createMagisterActionTool(
      api(),
      action,
      async (_input, init) => {
        request = { init };
        return new Response(JSON.stringify(envelope()), { status: 200 });
      },
      { sessionKey: "workflow_run:00000000-0000-4000-8000-000000000001" },
    );

    await tool.execute("call-workflow", {});
    expect(request?.init?.headers).toMatchObject({
      "x-magister-session-key": "workflow_run:00000000-0000-4000-8000-000000000001",
    });
    expect(requestBody(request?.init)).toEqual({ arguments: {} });
  });

  it("forwards only canonical web chat session keys", async () => {
    process.env.GATEWAY_TOKEN = "secret-machine-token";
    let request: { init?: RequestInit } | undefined;
    const tool = createMagisterActionTool(
      api(),
      action,
      async (_input, init) => {
        request = { init };
        return new Response(JSON.stringify(envelope()), { status: 200 });
      },
      {
        sessionKey: "agent:main:webchat:00000000-0000-4000-8000-000000000001",
        sessionId: "11111111-1111-4111-8111-111111111111",
      },
    );

    await tool.execute("call-chat", {});
    expect(request?.init?.headers).toMatchObject({
      "x-magister-session-key": "agent:main:webchat:00000000-0000-4000-8000-000000000001",
      "x-magister-session-id": "11111111-1111-4111-8111-111111111111",
    });
  });

  it("does not forward a malformed web chat session key", async () => {
    process.env.GATEWAY_TOKEN = "secret-machine-token";
    let request: { init?: RequestInit } | undefined;
    const tool = createMagisterActionTool(
      api(),
      action,
      async (_input, init) => {
        request = { init };
        return new Response(JSON.stringify(envelope()), { status: 200 });
      },
      { sessionKey: "agent:main:webchat:session-1" },
    );

    await tool.execute("call-malformed-chat", {});
    expect(request?.init?.headers).not.toHaveProperty("x-magister-session-key");
    expect(request?.init?.headers).not.toHaveProperty("x-magister-session-id");
  });

  it("forwards the Getting Started chat's kickoff session with its id", async () => {
    process.env.GATEWAY_TOKEN = "secret-machine-token";
    let request: { init?: RequestInit } | undefined;
    const tool = createMagisterActionTool(
      api(),
      action,
      async (_input, init) => {
        request = { init };
        return new Response(JSON.stringify(envelope()), { status: 200 });
      },
      {
        sessionKey: "audit_kickoff:dd2c2cfe-ad21-4d92-8958-08f1e9dba32d",
        sessionId: "11111111-1111-4111-8111-111111111111",
      },
    );

    await tool.execute("call-getting-started", {});
    expect(request?.init?.headers).toMatchObject({
      "x-magister-session-key": "audit_kickoff:dd2c2cfe-ad21-4d92-8958-08f1e9dba32d",
      "x-magister-session-id": "11111111-1111-4111-8111-111111111111",
    });
  });

  it("does not forward a malformed kickoff session key", async () => {
    process.env.GATEWAY_TOKEN = "secret-machine-token";
    let request: { init?: RequestInit } | undefined;
    const tool = createMagisterActionTool(
      api(),
      action,
      async (_input, init) => {
        request = { init };
        return new Response(JSON.stringify(envelope()), { status: 200 });
      },
      { sessionKey: "audit_kickoff:plan-1" },
    );

    await tool.execute("call-malformed-kickoff", {});
    expect(request?.init?.headers).not.toHaveProperty("x-magister-session-key");
  });

  it("forwards a trusted Slack thread session outside tool arguments", async () => {
    process.env.GATEWAY_TOKEN = "secret-machine-token";
    let request: { init?: RequestInit } | undefined;
    const sessionKey = "agent:main:slack:channel:c123:thread:1784596943.935399";
    const tool = createMagisterActionTool(
      api(),
      action,
      async (_input, init) => {
        request = { init };
        return new Response(JSON.stringify(envelope()), { status: 200 });
      },
      { sessionKey },
    );

    await tool.execute("call-slack", {});
    expect(request?.init?.headers).toMatchObject({ "x-magister-session-key": sessionKey });
    expect(requestBody(request?.init)).toEqual({ arguments: {} });
  });

  it("does not forward a malformed Slack session key", async () => {
    process.env.GATEWAY_TOKEN = "secret-machine-token";
    let request: { init?: RequestInit } | undefined;
    const tool = createMagisterActionTool(
      api(),
      action,
      async (_input, init) => {
        request = { init };
        return new Response(JSON.stringify(envelope()), { status: 200 });
      },
      { sessionKey: "agent:main:slack:channel:c123:thread:not-a-timestamp" },
    );

    await tool.execute("call-malformed-slack", {});
    expect(request?.init?.headers).not.toHaveProperty("x-magister-session-key");
  });

  it("fails closed without a machine token", async () => {
    const tool = createMagisterActionTool(api(), action, async () => {
      throw new Error("fetch must not run");
    });
    const output = resultJson(await tool.execute("call-2", {}));
    expect(output.ok).toBe(false);
    expect((output.error as { code: string }).code).toBe("transport_unavailable");
  });

  it("uses the fixed local broker without exposing a gateway credential", async () => {
    process.env.MAGISTER_BROKER_BASE_URL = "http://127.0.0.1:18796";
    let request: { input: string; init?: RequestInit } | undefined;
    const tool = createMagisterActionTool(api(), action, async (input, init) => {
      request = { input: requestUrl(input), init };
      return new Response(JSON.stringify(envelope()), { status: 200 });
    });

    const output = resultJson(await tool.execute("call-broker", {}));

    expect(output.ok).toBe(true);
    expect(request?.input).toBe("http://127.0.0.1:18796/api/agent/actions/get_brand");
    expect(request?.init?.headers).toMatchObject({ authorization: "Bearer broker-local" });
  });

  it.each([
    ["image", "exact.jpg", "image/jpeg", Buffer.from("exact-jpeg-bytes")],
    ["video", "exact.mp4", "video/mp4", Buffer.from("exact-mp4-bytes")],
  ])(
    "uploads exact local %s bytes before creating a social draft",
    async (_kind, filename, expectedContentType, exactBytes) => {
      process.env.GATEWAY_TOKEN = "secret-machine-token";
      const workspace = await mkdtemp(join(tmpdir(), "magister-social-media-"));
      try {
        await mkdir(join(workspace, "resources"));
        const localPath = join(workspace, "resources", filename);
        await writeFile(localPath, exactBytes);
        const publicUrl = `https://media.zernio.com/${filename}`;
        const calls: Array<{ url: string; init?: RequestInit }> = [];
        const tool = createMagisterActionTool(
          api({ workspaceDir: workspace }),
          socialDraftAction,
          async (input, init) => {
            const url = requestUrl(input);
            calls.push({ url, init });
            if (
              url ===
              "http://magister-gateway.internal:8081/api/agent/actions/social_media_upload_ticket"
            ) {
              const ticketRequest = requestBody(init);
              expect(ticketRequest.content_type).toBe(expectedContentType);
              expect(ticketRequest.account_ids).toEqual(["account-1"]);
              expect(ticketRequest.filename).toMatch(
                new RegExp(`^[a-f0-9]{64}\\.${filename.split(".").at(-1)}$`),
              );
              return new Response(
                JSON.stringify({
                  uploadUrl: "https://uploads.example/exact-signed-target",
                  publicUrl,
                }),
                { status: 200 },
              );
            }
            if (url === "https://uploads.example/exact-signed-target") {
              const headers = new Headers(init?.headers);
              expect(headers.get("authorization")).toBeNull();
              expect(headers.get("content-type")).toBe(expectedContentType);
              expect(Buffer.isBuffer(init?.body)).toBe(true);
              expect(Buffer.from(init?.body as Buffer)).toEqual(exactBytes);
              return new Response(null, { status: 200 });
            }
            expect(url).toBe(
              "http://magister-gateway.internal:8081/api/agent/actions/create_social_draft",
            );
            expect(requestBody(init)).toMatchObject({
              arguments: { media_urls: [publicUrl] },
            });
            return new Response(
              JSON.stringify(envelope({ side_effect: "draft", receipt: { post_id: "post-1" } })),
              { status: 200 },
            );
          },
        );

        const output = resultJson(
          await tool.execute("social-local-media", {
            content: "Exact media",
            platforms: [{ platform: "instagram", account_id: "account-1" }],
            media_urls: [localPath],
            idempotency_key: "social-local-media-1",
          }),
        );

        expect(output.ok).toBe(true);
        expect(calls.map((call) => call.url)).toEqual([
          "http://magister-gateway.internal:8081/api/agent/actions/social_media_upload_ticket",
          "https://uploads.example/exact-signed-target",
          "http://magister-gateway.internal:8081/api/agent/actions/create_social_draft",
        ]);
      } finally {
        await rm(workspace, { recursive: true, force: true });
      }
    },
  );

  it("keeps an Instagram Story or Trial Reel format when it uploads local media", async () => {
    // The contract names format/graduation on a platforms entry; the upload
    // rewrite replaces media_urls only, so the Gateway gets the format asked for.
    const platforms = [
      { platform: "instagram", account_id: "account-1", format: "story" },
      {
        platform: "instagram",
        account_id: "account-2",
        format: "trial_reel",
        graduation: "automatic",
      },
    ];
    // The check the agent loop runs on every tool call before execute: on the
    // contract without the fields it refused "must not have additional properties".
    const toolCall = (rows: unknown[]) => ({
      type: "toolCall" as const,
      id: "call-format",
      name: socialDraftAction.tool_name,
      arguments: {
        content: "Story",
        platforms: rows,
        media_urls: ["https://media.zernio.com/story.jpg"],
        idempotency_key: "social-story-format-1",
      },
    });
    const schemaTool = {
      name: socialDraftAction.tool_name,
      description: "",
      parameters: socialDraftAction.input_schema,
    } as unknown as Parameters<typeof validateToolArguments>[0];
    expect(validateToolArguments(schemaTool, toolCall(platforms))).toMatchObject({ platforms });
    expect(() =>
      validateToolArguments(
        schemaTool,
        toolCall([{ platform: "instagram", account_id: "account-1", format: "carousel" }]),
      ),
    ).toThrow();

    process.env.GATEWAY_TOKEN = "secret-machine-token";
    const workspace = await mkdtemp(join(tmpdir(), "magister-social-format-"));
    try {
      await mkdir(join(workspace, "resources"));
      const localPath = join(workspace, "resources", "story.jpg");
      await writeFile(localPath, Buffer.from("story-jpeg-bytes"));
      const publicUrl = "https://media.zernio.com/story.jpg";
      let drafted: Record<string, unknown> | undefined;
      const tool = createMagisterActionTool(
        api({ workspaceDir: workspace }),
        socialDraftAction,
        async (input, init) => {
          const url = requestUrl(input);
          if (url.endsWith("/api/agent/actions/social_media_upload_ticket")) {
            return new Response(
              JSON.stringify({ uploadUrl: "https://uploads.example/story", publicUrl }),
              { status: 200 },
            );
          }
          if (url === "https://uploads.example/story") {
            return new Response(null, { status: 200 });
          }
          drafted = requestBody(init);
          return new Response(
            JSON.stringify(envelope({ side_effect: "draft", receipt: { post_id: "post-1" } })),
            { status: 200 },
          );
        },
      );

      const output = resultJson(
        await tool.execute("social-story", {
          content: "Story",
          platforms,
          media_urls: [localPath],
          idempotency_key: "social-story-format-1",
        }),
      );

      expect(output.ok).toBe(true);
      expect(drafted).toMatchObject({ arguments: { platforms, media_urls: [publicUrl] } });
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("rejects local social media that escapes generated media and resources", async () => {
    process.env.GATEWAY_TOKEN = "secret-machine-token";
    const workspace = await mkdtemp(join(tmpdir(), "magister-social-escape-"));
    try {
      await mkdir(join(workspace, "resources"));
      const outside = join(workspace, "outside.jpg");
      await writeFile(outside, "not approved local media");
      let fetched = false;
      const tool = createMagisterActionTool(
        api({ workspaceDir: workspace }),
        socialDraftAction,
        async () => {
          fetched = true;
          return new Response(JSON.stringify(envelope()), { status: 200 });
        },
      );

      const output = resultJson(
        await tool.execute("social-media-escape", {
          content: "No escape",
          platforms: [{ platform: "instagram", account_id: "account-1" }],
          media_urls: [outside],
          idempotency_key: "social-media-escape-1",
        }),
      );

      expect(output.ok).toBe(false);
      expect((output.error as { code: string }).code).toBe("validation_error");
      expect((output.error as { message: string }).message).toContain("generated media");
      expect(fetched).toBe(false);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("uploads exact local media through the enforced credential broker", async () => {
    process.env.MAGISTER_BROKER_BASE_URL = "http://127.0.0.1:18796";
    const workspace = await mkdtemp(join(tmpdir(), "magister-social-broker-"));
    try {
      await mkdir(join(workspace, "resources"));
      const localPath = join(workspace, "resources", "brokered.png");
      const exactBytes = Buffer.from("exact-brokered-png-bytes");
      await writeFile(localPath, exactBytes);
      const calls: Array<{ url: string; init?: RequestInit }> = [];
      const tool = createMagisterActionTool(
        api({ workspaceDir: workspace }),
        socialDraftAction,
        async (input, init) => {
          const url = requestUrl(input);
          calls.push({ url, init });
          if (url.endsWith("/social_media_upload_ticket")) {
            expect(init?.headers).toMatchObject({ authorization: "Bearer broker-local" });
            return new Response(
              JSON.stringify({
                uploadUrl: "https://uploads.example/brokered-signed-target",
                publicUrl: "https://media.zernio.com/brokered.png",
              }),
              { status: 200 },
            );
          }
          if (url === "https://uploads.example/brokered-signed-target") {
            expect(new Headers(init?.headers).get("authorization")).toBeNull();
            expect(Buffer.from(init?.body as Buffer)).toEqual(exactBytes);
            return new Response(null, { status: 200 });
          }
          expect(init?.headers).toMatchObject({ authorization: "Bearer broker-local" });
          expect(requestBody(init)).toMatchObject({
            arguments: { media_urls: ["https://media.zernio.com/brokered.png"] },
          });
          return new Response(JSON.stringify(envelope({ side_effect: "draft" })), {
            status: 200,
          });
        },
      );

      const output = resultJson(
        await tool.execute("social-brokered-media", {
          content: "Exact brokered media",
          platforms: [{ platform: "instagram", account_id: "account-1" }],
          media_urls: [localPath],
          idempotency_key: "social-brokered-media-1",
        }),
      );

      expect(output.ok).toBe(true);
      expect(calls.map((call) => call.url)).toEqual([
        "http://127.0.0.1:18796/api/agent/actions/social_media_upload_ticket",
        "https://uploads.example/brokered-signed-target",
        "http://127.0.0.1:18796/api/agent/actions/create_social_draft",
      ]);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("reuses only freshness-valid cached catalog reads", async () => {
    process.env.GATEWAY_TOKEN = "token";
    const workspace = mkdtempSync(join(tmpdir(), "magister-read-cache-"));
    temporaryDirectories.push(workspace);
    process.env.OPENCLAW_WORKSPACE_DIR = workspace;
    process.env.FLY_APP_NAME = "project-app-1";
    let fetches = 0;
    const tool = createMagisterActionTool(api(), skillsAction, async () => {
      fetches += 1;
      return new Response(
        JSON.stringify(envelope({ receipt: { skills: [{ name: "seo-audit" }] } })),
        { status: 200 },
      );
    });

    const first = resultJson(await tool.execute("call-cache-1", {}));
    const second = resultJson(await tool.execute("call-cache-2", {}));

    expect(fetches).toBe(1);
    expect((first.receipt as Record<string, unknown>).cache_freshness).toMatchObject({
      cached: false,
    });
    expect((second.receipt as Record<string, unknown>).cache_freshness).toMatchObject({
      cached: true,
    });
  });

  it("reuses a cached read that showed a result card only in that card's chat", async () => {
    process.env.GATEWAY_TOKEN = "token";
    const workspace = mkdtempSync(join(tmpdir(), "magister-card-cache-"));
    temporaryDirectories.push(workspace);
    process.env.OPENCLAW_WORKSPACE_DIR = workspace;
    process.env.FLY_APP_NAME = "project-app-card";
    const chatA = "agent:marketing:webchat:11111111-1111-4111-8111-111111111111";
    const chatB = "agent:marketing:webchat:22222222-2222-4222-8222-222222222222";
    const sessions: Array<string | undefined> = [];
    const gateway = async (_url: string | URL | Request, init?: RequestInit) => {
      const sessionKey = (init?.headers as Record<string, string>)["x-magister-session-key"];
      sessions.push(sessionKey);
      return new Response(
        JSON.stringify(
          envelope({
            receipt: {
              skills: [{ name: "seo-audit" }],
              result_card: { card_key: "influencers:run-1", session_key: sessionKey },
            },
          }),
        ),
        { status: 200 },
      );
    };
    const inChatA = createMagisterActionTool(api(), skillsAction, gateway, {
      sessionKey: chatA,
    });
    const inChatB = createMagisterActionTool(api(), skillsAction, gateway, {
      sessionKey: chatB,
    });

    const first = resultJson(await inChatA.execute("call-card-a1", {}));
    const again = resultJson(await inChatA.execute("call-card-a2", {}));
    const otherChat = resultJson(await inChatB.execute("call-card-b1", {}));

    // Chat B reached the Gateway, which shows the card in chat B.
    expect(sessions).toEqual([chatA, chatB]);
    expect((first.receipt as Record<string, unknown>).cache_freshness).toMatchObject({
      cached: false,
    });
    expect((again.receipt as Record<string, unknown>).cache_freshness).toMatchObject({
      cached: true,
    });
    expect((otherChat.receipt as Record<string, unknown>).cache_freshness).toMatchObject({
      cached: false,
    });
  });

  it.each(["list_ads", "get_ad_breakdown"])(
    "checks the selected ad account again on every %s",
    async (action) => {
      process.env.GATEWAY_TOKEN = "token";
      const workspace = mkdtempSync(join(tmpdir(), "magister-ad-breakdown-cache-"));
      temporaryDirectories.push(workspace);
      process.env.OPENCLAW_WORKSPACE_DIR = workspace;
      process.env.FLY_APP_NAME = "project-app-ad-breakdown";
      const contract = nativeActionContract.actions.find((row) => row.action === action);
      if (!contract) {
        throw new Error(`${action} contract missing`);
      }
      let selected = true;
      const fetcher = vi.fn(async () => {
        const receipt = selected
          ? { rows: [{ ad_id: "ad-1", name: "Spring sale" }] }
          : { rows: [] };
        return new Response(JSON.stringify(envelope({ receipt })), { status: 200 });
      });
      const tool = createMagisterActionTool(api(), contract, fetcher);
      const params = action === "list_ads" ? {} : { id: "ad-1" };

      const before = resultJson(await tool.execute("breakdown-1", params));
      expect(before.receipt).toMatchObject({ rows: [{ ad_id: "ad-1" }] });
      selected = false;
      const after = resultJson(await tool.execute("breakdown-2", params));

      expect(after.receipt).toEqual({ rows: [] });
      expect(fetcher).toHaveBeenCalledTimes(2);
    },
  );

  it("rechecks ad account access on every read, including in the same chat", async () => {
    process.env.GATEWAY_TOKEN = "token";
    const workspace = mkdtempSync(join(tmpdir(), "magister-ads-cache-"));
    temporaryDirectories.push(workspace);
    process.env.OPENCLAW_WORKSPACE_DIR = workspace;
    process.env.FLY_APP_NAME = "project-app-ads";
    const analytics = nativeActionContract.actions.find(
      (row) => row.action === "get_ad_analytics",
    )!;
    let selected = true;
    const fetcher = vi.fn(async () => {
      const receipt = selected ? { creatives: [{ id: "ad-1" }] } : { creatives: [] };
      return new Response(JSON.stringify(envelope({ receipt })), { status: 200 });
    });
    const tool = createMagisterActionTool(api(), analytics, fetcher);
    const params = { ad_id: "campaign-1" };
    const first = resultJson(await tool.execute("before", params));
    expect(first.receipt).toMatchObject({ creatives: [{ id: "ad-1" }] });
    selected = false;
    const after = resultJson(await tool.execute("after", params));
    expect(after.receipt).toEqual({ creatives: [] });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("reads the audit afresh every time, since a channel rescore rewrites it", async () => {
    process.env.GATEWAY_TOKEN = "token";
    const workspace = mkdtempSync(join(tmpdir(), "magister-audit-cache-"));
    temporaryDirectories.push(workspace);
    process.env.OPENCLAW_WORKSPACE_DIR = workspace;
    process.env.FLY_APP_NAME = "project-app-audit";
    const auditHealthAction = nativeActionContract.actions.find(
      (row) => row.action === "get_audit_health",
    );
    if (!auditHealthAction) {
      throw new Error("get_audit_health contract missing");
    }
    const scores = [18, 31];
    let fetches = 0;
    const tool = createMagisterActionTool(api(), auditHealthAction, async () => {
      const score = scores[Math.min(fetches, scores.length - 1)];
      fetches += 1;
      return new Response(
        JSON.stringify(envelope({ receipt: { plan_id: "plan-1", seo: score } })),
        { status: 200 },
      );
    });

    const before = resultJson(await tool.execute("call-audit-1", { plan_id: "plan-1" }));
    const after = resultJson(await tool.execute("call-audit-2", { plan_id: "plan-1" }));

    expect(fetches).toBe(2);
    expect((before.receipt as Record<string, unknown>).seo).toBe(18);
    expect((after.receipt as Record<string, unknown>).seo).toBe(31);
    expect((after.receipt as Record<string, unknown>).cache_freshness).toBeUndefined();
  });

  it("reads Magister state afresh after the write that changes it", async () => {
    process.env.GATEWAY_TOKEN = "token";
    const workspace = mkdtempSync(join(tmpdir(), "magister-write-cache-"));
    temporaryDirectories.push(workspace);
    process.env.OPENCLAW_WORKSPACE_DIR = workspace;
    process.env.FLY_APP_NAME = "project-app-writes";
    const contractAction = (name: string) => {
      const row = nativeActionContract.actions.find((candidate) => candidate.action === name);
      if (!row) {
        throw new Error(`${name} contract missing`);
      }
      return row;
    };
    let tiles = 1;
    let rules = ["rule-1", "rule-2"];
    const reads: string[] = [];
    const gateway = async (input: string | URL | Request, init?: RequestInit) => {
      const name = requestUrl(input).split("/").at(-1) ?? "";
      if (name === "add_analytics_tile") {
        tiles += 1;
      } else if (name === "delete_firehose_rule") {
        const ruleId = (requestBody(init).arguments as Record<string, unknown>).rule_id;
        rules = rules.filter((rule) => rule !== ruleId);
      } else {
        reads.push(name);
      }
      return new Response(JSON.stringify(envelope({ receipt: { tiles, rules } })), {
        status: 200,
      });
    };
    const tool = (name: string) => createMagisterActionTool(api(), contractAction(name), gateway);
    const view = { view: "seo", detail: true };

    const pageBefore = resultJson(await tool("get_analytics_view").execute("view-1", view));
    await tool("add_analytics_tile").execute("tile-1", { view: "seo" });
    const pageAfter = resultJson(await tool("get_analytics_view").execute("view-2", view));
    const rulesBefore = resultJson(await tool("list_firehose_rules").execute("rules-1", {}));
    await tool("delete_firehose_rule").execute("delete-1", {
      rule_id: "rule-1",
      confirmed: true,
    });
    const rulesAfter = resultJson(await tool("list_firehose_rules").execute("rules-2", {}));

    expect((pageBefore.receipt as Record<string, unknown>).tiles).toBe(1);
    expect((pageAfter.receipt as Record<string, unknown>).tiles).toBe(2);
    expect((rulesBefore.receipt as Record<string, unknown>).rules).toEqual(["rule-1", "rule-2"]);
    expect((rulesAfter.receipt as Record<string, unknown>).rules).toEqual(["rule-2"]);
    expect((pageAfter.receipt as Record<string, unknown>).cache_freshness).toBeUndefined();
    expect((rulesAfter.receipt as Record<string, unknown>).cache_freshness).toBeUndefined();

    // The other reads a Magister write rewrites reach the Gateway every time.
    const writtenStateReads = [
      "list_analytics_views",
      "describe_analytics_chart",
      "list_analytics_metrics",
      "list_analytics_properties",
      "read_analytics_snapshots",
      "read_analytics_breakdown",
      "list_firehose_matches",
      "list_aeo_audits",
      "list_integrations",
    ];
    reads.length = 0;
    for (const name of writtenStateReads) {
      await tool(name).execute(`${name}-1`, {});
      await tool(name).execute(`${name}-2`, {});
    }
    expect(reads).toEqual(writtenStateReads.flatMap((name) => [name, name]));
  });

  it("caches a provider read that no Magister write changes", async () => {
    process.env.GATEWAY_TOKEN = "token";
    const workspace = mkdtempSync(join(tmpdir(), "magister-keyword-cache-"));
    temporaryDirectories.push(workspace);
    process.env.OPENCLAW_WORKSPACE_DIR = workspace;
    process.env.FLY_APP_NAME = "project-app-keywords";
    const keywordAction = nativeActionContract.actions.find(
      (row) => row.action === "keyword_research",
    );
    if (!keywordAction) {
      throw new Error("keyword_research contract missing");
    }
    let fetches = 0;
    const tool = createMagisterActionTool(api(), keywordAction, async () => {
      fetches += 1;
      return new Response(JSON.stringify(envelope({ receipt: { keywords: ["crm"] } })), {
        status: 200,
      });
    });

    await tool.execute("keyword-1", { seed: "crm software" });
    const again = resultJson(await tool.execute("keyword-2", { seed: "crm software" }));

    expect(fetches).toBe(1);
    expect((again.receipt as Record<string, unknown>).cache_freshness).toMatchObject({
      cached: true,
    });
  });

  it("never caches a non-terminal read result", async () => {
    process.env.GATEWAY_TOKEN = "token";
    const workspace = mkdtempSync(join(tmpdir(), "magister-running-cache-"));
    temporaryDirectories.push(workspace);
    process.env.OPENCLAW_WORKSPACE_DIR = workspace;
    process.env.FLY_APP_NAME = "project-app-running";
    let fetches = 0;
    const tool = createMagisterActionTool(api(), skillsAction, async () => {
      fetches += 1;
      return new Response(
        JSON.stringify(
          fetches === 1
            ? envelope({
                status: {
                  state: "running",
                  terminal: false,
                  poll_after_seconds: 3,
                  stale_seconds: 0,
                },
                receipt: { stage: "running" },
              })
            : envelope({ receipt: { skills: [{ name: "seo-audit" }] } }),
        ),
        { status: 200 },
      );
    });

    const running = resultJson(await tool.execute("call-running-1", {}));
    const terminal = resultJson(await tool.execute("call-running-2", {}));
    const cached = resultJson(await tool.execute("call-running-3", {}));

    expect(fetches).toBe(2);
    expect((running.receipt as Record<string, unknown>).cache_freshness).toBeUndefined();
    expect((terminal.receipt as Record<string, unknown>).cache_freshness).toMatchObject({
      cached: false,
    });
    expect((cached.receipt as Record<string, unknown>).cache_freshness).toMatchObject({
      cached: true,
    });
  });

  it("ignores a non-terminal envelope written by an older cache policy", async () => {
    process.env.GATEWAY_TOKEN = "token";
    const workspace = mkdtempSync(join(tmpdir(), "magister-legacy-running-cache-"));
    temporaryDirectories.push(workspace);
    process.env.OPENCLAW_WORKSPACE_DIR = workspace;
    process.env.FLY_APP_NAME = "project-app-legacy-running";
    const inputHash = createHash("sha256").update(canonicalCorpusJson({})).digest("hex");
    const fetchedAt = Date.now();
    const source = recordFetchedCorpusSource({
      workspace,
      projectScope: "project-app-legacy-running",
      url: `magister-action:list_skills:${inputHash}`,
      contentHash: "a".repeat(64),
      provenance: "integration_discovery",
      fetchedAt,
      freshnessTtlSeconds: 300,
    });
    putCorpusReadCache(
      workspace,
      {
        projectScope: "project-app-legacy-running",
        inputHash,
        sourceRevision: source.sourceRevision,
        fetchedAt,
        freshnessTtlSeconds: 300,
      },
      envelope({
        status: {
          state: "running",
          terminal: false,
          poll_after_seconds: 3,
          stale_seconds: 0,
        },
        receipt: { stage: "stale-running" },
      }),
    );
    let fetches = 0;
    const tool = createMagisterActionTool(api(), skillsAction, async () => {
      fetches += 1;
      return new Response(JSON.stringify(envelope({ receipt: { skills: [] } })), {
        status: 200,
      });
    });

    const result = resultJson(await tool.execute("call-legacy-running", {}));

    expect(fetches).toBe(1);
    expect((result.receipt as Record<string, unknown>).cache_freshness).toMatchObject({
      cached: false,
    });
  });

  it("exposes workflow-only tools only in their trusted runtime contexts", () => {
    expect(
      createContextualMagisterActionTool(api(), completionAction, fetch, {
        sessionKey: "agent:main:webchat:session-1",
      }),
    ).toBeNull();
    expect(
      createContextualMagisterActionTool(api(), completionAction, fetch, {
        sessionKey: "workflow_run:00000000-0000-4000-8000-000000000001",
      }),
    ).not.toBeNull();
  });

  it("gives artifact promotion an outer timeout above the broker budget", () => {
    expect(actionTimeoutMs("get_brand", 45_000)).toBe(45_000);
    expect(actionTimeoutMs("promote_artifact", 45_000)).toBe(90_000);
    expect(actionTimeoutMs("promote_artifact", 120_000)).toBe(120_000);
    expect(actionTimeoutMs("create_social_draft", 45_000)).toBe(300_000);
    expect(actionTimeoutMs("create_social_draft", 360_000)).toBe(360_000);
    // Above the broker's 170s, which is above PageSpeed's 120s on the Gateway.
    expect(actionTimeoutMs("integration_read", 45_000)).toBe(180_000);
    expect(actionTimeoutMs("integration_change", 45_000)).toBe(180_000);
    expect(actionTimeoutMs("set_own_goal", 45_000)).toBe(180_000);
    // Above the broker's 315s, which is above the Gateway's 300s per read.
    expect(actionTimeoutMs("top_social_posts", 45_000)).toBe(330_000);
    expect(actionTimeoutMs("competitor_paid_search", 45_000)).toBe(330_000);
    expect(actionTimeoutMs("customer_language", 45_000)).toBe(330_000);
    for (const action of ["list_ads", "get_ad_breakdown"]) {
      expect(actionTimeoutMs(action, 45_000)).toBe(330_000);
      expect(actionTimeoutMs(action, 360_000)).toBe(360_000);
    }
    expect(actionTimeoutMs("search_ad_library", 45_000)).toBe(330_000);
    expect(actionTimeoutMs("top_competitor_ads", 45_000)).toBe(330_000);
  });

  it.each(["list_ads", "get_ad_breakdown"])(
    "protects the search allowance on an ambiguous %s response and preserves rate limits",
    async (name) => {
      process.env.GATEWAY_TOKEN = "token";
      const contract = nativeActionContract.actions.find((row) => row.action === name)!;
      const params = name === "list_ads" ? {} : { id: "googleads-1234567890-g456-a789" };
      const rate = {
        code: "rate_limited",
        message: "Wait before reading this report.",
        retryable: true,
        retry_after_seconds: 45,
        user_action: null,
      };
      const limited = envelope({
        ok: false,
        status: { state: "failed", terminal: true, poll_after_seconds: 0, stale_seconds: 0 },
        error: rate,
      });
      const http = (status: number, body = "") =>
        createMagisterActionTool(
          api(),
          contract,
          async () => new Response(body, { status, headers: { "Retry-After": "45" } }),
        );
      expect(
        resultJson(await http(200, JSON.stringify(limited)).execute("rate", params)).error,
      ).toEqual(rate);
      expect(resultJson(await http(429).execute("limited", params)).error).toMatchObject({
        code: "rate_limited",
        retryable: true,
        retry_after_seconds: 45,
      });
      vi.useFakeTimers();
      try {
        const stalled = createMagisterActionTool(api(), contract, async (_url, init) => {
          await new Promise<void>((resolve) => setTimeout(resolve, 331_000));
          init?.signal?.throwIfAborted();
          return new Response();
        });
        const timeout = stalled.execute("timeout", params);
        await vi.advanceTimersByTimeAsync(331_001);
        for (const response of [
          await http(502).execute("proxy", params),
          await http(200, "{").execute("broken", params),
          await timeout,
        ]) {
          const result = resultJson(response);
          expect(parseActionEnvelope(result)).not.toBeNull();
          expect(result.error).toMatchObject({
            retryable: false,
            retry_after_seconds: null,
            user_action: expect.stringContaining("search allowance"),
          });
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("rejects a raw legacy result instead of inferring success", async () => {
    process.env.GATEWAY_TOKEN = "token";
    const tool = createMagisterActionTool(
      api(),
      action,
      async () => new Response(JSON.stringify({ brand: { voice: "warm" } }), { status: 200 }),
    );
    const output = resultJson(await tool.execute("call-3", {}));
    expect(output.ok).toBe(false);
    expect((output.error as { code: string }).code).toBe("transport_unavailable");
  });

  it("rejects an operator-configured non-internal endpoint before fetch", async () => {
    process.env.GATEWAY_TOKEN = "token";
    const tool = createMagisterActionTool(
      api({ endpoint: "https://attacker.example/api/agent/actions" }),
      action,
      async () => {
        throw new Error("fetch must not run");
      },
    );
    const output = resultJson(await tool.execute("call-4", {}));
    expect(output.ok).toBe(false);
    expect((output.error as { code: string }).code).toBe("transport_unavailable");
  });

  it("lets a four-photo read finish after 45s and avoids a second paid read after a lost result", async () => {
    process.env.GATEWAY_TOKEN = "token";
    const photo = nativeActionContract.actions.find((row) => row.action === "analyze_ad")!;
    const params = { asset_id: "a", compare_to: ["b", "c", "d"].map((asset_id) => ({ asset_id })) };
    vi.useFakeTimers();
    try {
      const delayed = (delay: number) =>
        createMagisterActionTool(api(), photo, async (_url, init) => {
          await new Promise<void>((resolve) => setTimeout(resolve, delay));
          init?.signal?.throwIfAborted();
          return new Response(JSON.stringify(envelope()), { status: 200 });
        });
      const read = delayed(48_000).execute("slow", params);
      await vi.advanceTimersByTimeAsync(48_001);
      expect(resultJson(await read).ok).toBe(true);
      const lost = delayed(331_000).execute("lost", params);
      await vi.advanceTimersByTimeAsync(331_001);
      expect(resultJson(await lost).error).toMatchObject({
        retryable: false,
        user_action: expect.stringContaining("credits"),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not encourage repeating a metered photo read after a proxy failure", async () => {
    process.env.GATEWAY_TOKEN = "token";
    for (const name of ["analyze_ad", "find_similar_ads"]) {
      const photo = nativeActionContract.actions.find((row) => row.action === name)!;
      expect(actionTimeoutMs(name, 45_000)).toBe(330_000);
      const tool = createMagisterActionTool(
        api(),
        photo,
        async () => new Response("", { status: 502 }),
      );
      const result = resultJson(await tool.execute("read", { asset_id: "a" }));
      expect(result.error).toMatchObject({
        retryable: false,
        user_action: expect.stringContaining("credits"),
      });
    }
  });

  it("keeps brand and example lookups safely retryable without a credit warning", async () => {
    process.env.GATEWAY_TOKEN = "token";
    const lookup = nativeActionContract.actions.find((row) => row.action === "find_similar_ads")!;
    const tool = createMagisterActionTool(
      api(),
      lookup,
      async () => new Response("", { status: 502 }),
    );
    for (const params of [{}, { example_id: "00000000-0000-4000-8000-000000000001" }]) {
      expect(resultJson(await tool.execute("lookup", params)).error).toMatchObject({
        retryable: true,
        user_action: null,
      });
    }
  });

  it("cannot certify the issuer of a picture link after losing the Gateway response", async () => {
    process.env.GATEWAY_TOKEN = "token";
    const lookup = nativeActionContract.actions.find((row) => row.action === "find_similar_ads")!;
    const tool = createMagisterActionTool(
      api(),
      lookup,
      async () => new Response("", { status: 502 }),
    );
    const id = "00000000-0000-4000-8000-000000000001";
    const path = `/api/ad-examples/media/${id}`;
    const issuer = "https://mcp.magistermarketing.com";
    for (const url of [
      issuer + path,
      issuer.toUpperCase() + path,
      `${issuer}${path}#preview`,
      `${issuer}${path}?`,
      `${issuer}${path}?#preview?size=small`,
      `https://mm-lane-creative-gw.fly.dev${path}`,
      `https://magister-gateway-canary.fly.dev${path}`,
    ]) {
      const output = resultJson(await tool.execute("example", { image_url: url }));
      expect(output.error).toMatchObject({
        retryable: false,
        user_action: expect.stringContaining("example_id"),
      });
    }
    for (const url of [
      `https://example.com${path}`,
      `${issuer}/api/ad-library/media/${id}/image`,
      `${issuer}${path}?size=small`,
      `${issuer}${path}?size=small#preview`,
      `${issuer}${path.toUpperCase()}`,
      `${issuer}/private/..${path}`,
      `${issuer}:443${path}`,
      `http://mcp.magistermarketing.com${path}`,
      `${issuer}@example.net${path}`,
      `${issuer}:8443${path}`,
      `${issuer}${path}/`,
      `${issuer}.example.com${path}`,
    ]) {
      const output = resultJson(await tool.execute("picture", { image_url: url }));
      expect(output.error).toMatchObject({
        retryable: false,
        user_action: expect.stringContaining("credits"),
      });
    }
  });

  it("keeps free example searches retryable on an older Gateway's photo deadline", async () => {
    process.env.GATEWAY_TOKEN = "token";
    const lookup = nativeActionContract.actions.find((row) => row.action === "find_similar_ads")!;
    const failed = envelope({
      ok: false,
      status: { state: "failed", terminal: true, poll_after_seconds: 0, stale_seconds: 0 },
      error: {
        code: "upstream_failed",
        message: "The photo review timed out. A new request may use additional credits.",
        retryable: false,
        retry_after_seconds: null,
        user_action: "Check credit usage first.",
      },
    });
    const tool = createMagisterActionTool(
      api(),
      lookup,
      async () => new Response(JSON.stringify(failed), { status: 200 }),
    );
    const id = "00000000-0000-4000-8000-000000000001";
    const url = "https://mcp.magistermarketing.com/api/ad-examples/media/" + id;
    for (const params of [{}, { example_id: id }]) {
      const result = resultJson(await tool.execute("lookup", params));
      expect(result.error).toMatchObject({
        message: "The example search timed out. Try again.",
        retryable: true,
        user_action: null,
      });
    }
    // The broker hides the active issuer. A production URL on a test lane
    // or a link from another lane is a public image and can incur charges.
    for (const image_url of [
      url,
      url.replace("mcp.magistermarketing.com", "mm-lane-other-gw.fly.dev"),
    ]) {
      const foreign = resultJson(await tool.execute("lookup", { image_url }));
      expect(foreign.error).toMatchObject({
        retryable: false,
        user_action: expect.stringContaining("credits"),
      });
    }
    const own = {
      ...failed,
      error: {
        code: "upstream_failed",
        retry_after_seconds: null,
        message: "The example search timed out. Try again.",
        retryable: true,
        user_action: null,
      },
    };
    const localTool = createMagisterActionTool(
      api(),
      lookup,
      async () => new Response(JSON.stringify(own), { status: 200 }),
    );
    const local = resultJson(await localTool.execute("lookup", { image_url: url }));
    expect(local.error).toEqual(own.error);
    const paid = resultJson(await tool.execute("lookup", { asset_id: "uploaded:image" }));
    expect(paid.error).toMatchObject({
      retryable: false,
      user_action: expect.stringContaining("credits"),
    });
  });

  it("keeps evidence of separately charged input steps when vision fails", async () => {
    process.env.GATEWAY_TOKEN = "token";
    const action = nativeActionContract.actions.find((row) => row.action === "analyze_ad")!;
    for (const [warning, diagnosis, params] of [
      [
        "The page screenshot may already have used credits. Check usage before another request.",
        "The picture could not be downloaded (timeout).",
        { ad_url: "https://example.org/a", compare_to: [{ image_url: "https://example.org/b" }] },
      ],
      [
        "The landing page lookup may already have used credits. Check usage before another request.",
        "The model provider could not be reached.",
        { asset_id: "uploaded:a", landing_url: "https://example.org/offer" },
      ],
    ] as const) {
      const error = {
        code: "upstream_failed",
        message: diagnosis + " " + warning,
        retryable: false,
        retry_after_seconds: null,
        user_action: warning,
      };
      const failed = envelope({
        ok: false,
        status: { state: "failed", terminal: true, poll_after_seconds: 0, stale_seconds: 0 },
        error,
      });
      const tool = createMagisterActionTool(
        api(),
        action,
        async () => new Response(JSON.stringify(failed), { status: 200 }),
      );
      expect(resultJson(await tool.execute("prior", params)).error).toEqual(error);
    }
  });

  it("preserves a known connection failure before sending the vision request", async () => {
    process.env.GATEWAY_TOKEN = "token";
    for (const name of ["find_similar_ads", "analyze_ad"]) {
      const action = nativeActionContract.actions.find((row) => row.action === name)!;
      const error = {
        code: "upstream_failed",
        message: "The model provider could not be reached.",
        retryable: true,
        retry_after_seconds: null,
        user_action: null,
      };
      const failed = envelope({
        ok: false,
        status: { state: "failed", terminal: true, poll_after_seconds: 0, stale_seconds: 0 },
        error,
      });
      const tool = createMagisterActionTool(
        api(),
        action,
        async () => new Response(JSON.stringify(failed), { status: 200 }),
      );
      const request = { asset_id: "uploaded:photo" };
      expect(resultJson(await tool.execute("connect", request)).error).toEqual(error);
      error.message = "The model reply was lost.";
      error.retryable = false;
      expect(resultJson(await tool.execute("lost", request)).error).toMatchObject({
        retryable: false,
        user_action: expect.stringContaining("credits"),
      });
    }
  });

  it("keeps the Gateway's download diagnosis before vision processing", async () => {
    process.env.GATEWAY_TOKEN = "token";
    for (const name of ["analyze_ad", "find_similar_ads"]) {
      const action = nativeActionContract.actions.find((row) => row.action === name)!;
      for (const retryable of [true, false]) {
        const error = {
          code: "upstream_failed",
          message: retryable
            ? "The picture could not be downloaded (timeout)."
            : "The picture could not be downloaded (http_status).",
          retryable,
          retry_after_seconds: null,
          user_action: "Check the picture source. The download failed before vision processing.",
        };
        const failed = envelope({
          ok: false,
          status: { state: "failed", terminal: true, poll_after_seconds: 0, stale_seconds: 0 },
          error,
        });
        const tool = createMagisterActionTool(
          api(),
          action,
          async () => new Response(JSON.stringify(failed), { status: 200 }),
        );
        const result = await tool.execute("download", { image_url: "https://example.org/photo" });
        expect(resultJson(result).error).toEqual(error);
      }
    }
  });

  it("keeps preflight diagnoses and removes old billed page retry instructions", async () => {
    process.env.GATEWAY_TOKEN = "token";
    const lookup = nativeActionContract.actions.find((row) => row.action === "find_similar_ads")!;
    const failure = async (message: string, suggestion: string, retryable: boolean) => {
      const failed = envelope({
        ok: false,
        status: { state: "failed", terminal: true, poll_after_seconds: 0, stale_seconds: 0 },
        error: {
          code: "upstream_failed",
          message,
          retryable,
          retry_after_seconds: retryable ? 1 : null,
          user_action: suggestion,
        },
      });
      const tool = createMagisterActionTool(
        api(),
        lookup,
        async () => new Response(JSON.stringify(failed), { status: 200 }),
      );
      return resultJson(await tool.execute("read", { page_url: "https://example.org/" })).error;
    };
    const preflight = "This action is not configured on the gateway.";
    const unavailable = "The ad inspiration library is not configured.";
    expect(await failure(preflight, unavailable, false)).toMatchObject({
      message: preflight,
      user_action: unavailable,
      retryable: false,
    });
    const empty = await failure(
      "That page could not be read; try its main address.",
      "Retry",
      true,
    );
    expect(empty).toMatchObject({
      retryable: false,
      retry_after_seconds: null,
      user_action: expect.stringContaining("credits"),
    });
    expect(JSON.stringify(empty)).not.toMatch(/try its main address|retry"/i);
  });

  it("clears a 503 retry timer only when it suppresses the paid read retry", async () => {
    process.env.GATEWAY_TOKEN = "token";
    const lookup = nativeActionContract.actions.find((row) => row.action === "find_similar_ads")!;
    const tool = createMagisterActionTool(
      api(),
      lookup,
      async () => new Response("", { status: 503, headers: { "Retry-After": "1" } }),
    );
    expect(resultJson(await tool.execute("paid", { asset_id: "a" })).error).toMatchObject({
      retryable: false,
      retry_after_seconds: null,
    });
    expect(resultJson(await tool.execute("free", {})).error).toMatchObject({
      retryable: true,
      retry_after_seconds: 1,
    });
  });

  it("protects a billed typed failure even when an older Gateway suggests retrying", async () => {
    process.env.GATEWAY_TOKEN = "token";
    for (const name of ["analyze_ad", "find_similar_ads"]) {
      const photo = nativeActionContract.actions.find((row) => row.action === name)!;
      const failed = envelope({
        ok: false,
        status: { state: "failed", terminal: true, poll_after_seconds: 0, stale_seconds: 0 },
        error: {
          code: "upstream_failed",
          message: "The model's answer could not be read; try again.",
          retryable: name === "find_similar_ads",
          retry_after_seconds: 5,
          user_action: "Try again",
        },
      });
      const tool = createMagisterActionTool(
        api(),
        photo,
        async () => new Response(JSON.stringify(failed), { status: 200 }),
      );
      const output = resultJson(await tool.execute("read", { asset_id: "picture" }));
      expect(output).toMatchObject({
        ok: false,
        operation_id: "op_12345678",
        error: {
          code: "upstream_failed",
          retryable: false,
          retry_after_seconds: null,
          user_action: expect.stringContaining("credits"),
        },
      });
      expect(JSON.stringify(output.error)).not.toMatch(/try again/i);
    }
  });

  it("waits for automatic ad generation and does not retry a lost paid batch", async () => {
    process.env.GATEWAY_TOKEN = "token";
    const action = nativeActionContract.actions.find(
      (row) => row.action === "create_ad_from_reference",
    )!;
    const params = { product_asset_id: "can", idempotency_key: "batch-01" };
    vi.useFakeTimers();
    try {
      const delayed = (delay: number) =>
        createMagisterActionTool(api(), action, async (_url, init) => {
          await new Promise<void>((resolve) => setTimeout(resolve, delay));
          init?.signal?.throwIfAborted();
          const saved = envelope({
            side_effect: "spend",
            idempotency_key: "batch-01",
            receipt: { assets: [{ asset_id: "saved" }] },
          });
          return new Response(JSON.stringify(saved), { status: 200 });
        });
      // A generation may complete just inside the broker's 480-second limit.
      const result = delayed(479_000).execute("slow", params);
      await vi.advanceTimersByTimeAsync(479_001);
      expect(resultJson(await result)).toMatchObject({
        ok: true,
        receipt: { assets: [{ asset_id: "saved" }] },
      });
      const lost = delayed(496_000).execute("lost", params);
      await vi.advanceTimersByTimeAsync(496_001);
      expect(resultJson(await lost).error).toMatchObject({
        retryable: false,
        user_action: expect.any(String),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds gateway response bytes", async () => {
    process.env.GATEWAY_TOKEN = "token";
    const tool = createMagisterActionTool(
      api({ maxResponseBytes: 1024 }),
      action,
      async () => new Response("x".repeat(1025), { status: 200 }),
    );
    const output = resultJson(await tool.execute("call-5", {}));
    expect(output.ok).toBe(false);
    expect((output.error as { message: string }).message).toContain("size limit");
  });

  it("retries read-only 5xx responses but never blindly retries a write", async () => {
    process.env.GATEWAY_TOKEN = "token";
    const readTool = createMagisterActionTool(
      api(),
      action,
      async () => new Response("unavailable", { status: 503 }),
    );
    const writeTool = createMagisterActionTool(
      api(),
      writeAction,
      async () => new Response("unavailable", { status: 503 }),
    );

    const read = resultJson(await readTool.execute("read-503", {}));
    const write = resultJson(await writeTool.execute("write-503", {}));

    expect((read.error as { retryable: boolean }).retryable).toBe(true);
    expect((read.error as { retry_after_seconds: number | null }).retry_after_seconds).toBeNull();
    expect((write.error as { retryable: boolean }).retryable).toBe(false);
    expect((write.error as { user_action: string }).user_action).toContain("Read back");
  });

  it("verifies and attests completion artifacts from the workspace", async () => {
    process.env.GATEWAY_TOKEN = "secret-machine-token";
    const workspace = await mkdtemp(join(tmpdir(), "magister-actions-"));
    try {
      await mkdir(join(workspace, "resources"));
      const content = "verified report line with real analysis in it\n".repeat(16);
      await writeFile(join(workspace, "resources", "report.md"), content);
      const sha256 = createHash("sha256").update(content).digest("hex");
      const sessionKey = "workflow_run:00000000-0000-4000-8000-000000000001";
      let request: { init?: RequestInit } | undefined;
      const tool = createMagisterActionTool(
        api({ workspaceDir: workspace }),
        completionAction,
        async (_input, init) => {
          request = { init };
          return new Response(JSON.stringify(envelope()), { status: 200 });
        },
        { sessionKey },
      );
      const argumentsPayload = {
        version: 1,
        idempotency_key: "plan-task-key-1",
        verification: [
          {
            requirement: "The report exists.",
            status: "passed",
            evidence_refs: [`artifact:${sha256}`],
          },
        ],
        artifacts: [{ path: "resources/report.md", sha256, kind: "file" }],
        blocker: null,
        finding_headline: "Report completed",
        key_metrics: {},
      };

      const output = resultJson(await tool.execute("completion-1", argumentsPayload));

      expect(output.ok).toBe(true);
      expect(requestBody(request?.init)).toEqual({ arguments: argumentsPayload });
      const manifest = [["resources/report.md", sha256, "file"]];
      const expected = createHmac("sha256", "secret-machine-token")
        .update(`${sessionKey}\n${JSON.stringify(manifest)}`)
        .digest("hex");
      expect(request?.init?.headers).toMatchObject({
        "x-magister-artifact-attestation": `v1=${expected}`,
      });
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("leaves completion attestation to the credential broker", async () => {
    process.env.MAGISTER_BROKER_BASE_URL = "http://127.0.0.1:18796";
    const workspace = await mkdtemp(join(tmpdir(), "magister-actions-broker-"));
    try {
      await mkdir(join(workspace, "resources"));
      const content = "brokered report line with real analysis in it\n".repeat(16);
      await writeFile(join(workspace, "resources", "report.md"), content);
      const sha256 = createHash("sha256").update(content).digest("hex");
      const sessionKey = "workflow_run:00000000-0000-4000-8000-000000000001";
      let request: { init?: RequestInit } | undefined;
      const tool = createMagisterActionTool(
        api({ workspaceDir: workspace }),
        completionAction,
        async (_input, init) => {
          request = { init };
          return new Response(JSON.stringify(envelope()), { status: 200 });
        },
        { sessionKey },
      );
      const artifacts = [{ path: "resources/report.md", sha256, kind: "file" }];

      const output = resultJson(await tool.execute("completion-broker", { artifacts }));

      expect(output.ok).toBe(true);
      expect(requestBody(request?.init)).toEqual({ arguments: { artifacts } });
      expect(request?.init?.headers).toMatchObject({
        authorization: "Bearer broker-local",
        "x-magister-session-key": sessionKey,
      });
      expect(request?.init?.headers).not.toHaveProperty("x-magister-artifact-attestation");
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("computes and attests the hash itself when sha256 is omitted", async () => {
    process.env.GATEWAY_TOKEN = "secret-machine-token";
    const workspace = await mkdtemp(join(tmpdir(), "magister-actions-"));
    try {
      await mkdir(join(workspace, "resources"));
      const content = "auto-hashed report line with real analysis in it\n".repeat(16);
      await writeFile(join(workspace, "resources", "report.md"), content);
      const expectedSha = createHash("sha256").update(content).digest("hex");
      const sessionKey = "workflow_run:00000000-0000-4000-8000-000000000001";
      let request: { init?: RequestInit } | undefined;
      const tool = createMagisterActionTool(
        api({ workspaceDir: workspace }),
        completionAction,
        async (_input, init) => {
          request = { init };
          return new Response(JSON.stringify(envelope()), { status: 200 });
        },
        { sessionKey },
      );

      const output = resultJson(
        await tool.execute("completion-auto-hash", {
          artifacts: [{ path: "resources/report.md" }],
        }),
      );

      expect(output.ok).toBe(true);
      // The forwarded body carries the plugin-computed hash, not the raw input.
      expect(requestBody(request?.init)).toEqual({
        arguments: {
          artifacts: [{ path: "resources/report.md", sha256: expectedSha, kind: "file" }],
        },
      });
      const manifest = [["resources/report.md", expectedSha, "file"]];
      const expected = createHmac("sha256", "secret-machine-token")
        .update(`${sessionKey}\n${JSON.stringify(manifest)}`)
        .digest("hex");
      expect(request?.init?.headers).toMatchObject({
        "x-magister-artifact-attestation": `v1=${expected}`,
      });
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("rejects a placeholder-sized completion artifact before any upstream call", async () => {
    process.env.GATEWAY_TOKEN = "secret-machine-token";
    const workspace = await mkdtemp(join(tmpdir(), "magister-actions-"));
    try {
      await mkdir(join(workspace, "resources"));
      // Run 6e06af15 shipped exactly this: a 3-byte test-vector file whose
      // hash the model knew from memory.
      await writeFile(join(workspace, "resources", "report.md"), "abc");
      let fetched = false;
      const tool = createMagisterActionTool(
        api({ workspaceDir: workspace }),
        completionAction,
        async () => {
          fetched = true;
          return new Response(JSON.stringify(envelope()), { status: 200 });
        },
        { sessionKey: "workflow_run:00000000-0000-4000-8000-000000000001" },
      );

      const output = resultJson(
        await tool.execute("completion-placeholder", {
          artifacts: [{ path: "resources/report.md" }],
        }),
      );

      expect(output.ok).toBe(false);
      expect((output.error as { code: string }).code).toBe("asset_invalid");
      expect((output.error as { message: string }).message).toContain("too small");
      expect(fetched).toBe(false);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("rejects a completion artifact whose bytes do not match its hash", async () => {
    process.env.GATEWAY_TOKEN = "secret-machine-token";
    const workspace = await mkdtemp(join(tmpdir(), "magister-actions-"));
    try {
      await mkdir(join(workspace, "resources"));
      await writeFile(
        join(workspace, "resources", "report.md"),
        "actual report bytes that differ from the supplied hash\n".repeat(10),
      );
      let fetched = false;
      const tool = createMagisterActionTool(
        api({ workspaceDir: workspace }),
        completionAction,
        async () => {
          fetched = true;
          return new Response(JSON.stringify(envelope()), { status: 200 });
        },
        { sessionKey: "workflow_run:00000000-0000-4000-8000-000000000001" },
      );

      const output = resultJson(
        await tool.execute("completion-2", {
          artifacts: [{ path: "resources/report.md", sha256: "a".repeat(64), kind: "file" }],
        }),
      );

      expect(output.ok).toBe(false);
      expect((output.error as { code: string }).code).toBe("asset_invalid");
      expect((output.error as { message: string }).message).toContain("hash mismatch");
      expect(fetched).toBe(false);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });
});

describe("envelope validator", () => {
  it("accepts the complete closed contract", () => {
    expect(parseActionEnvelope(envelope())).not.toBeNull();
  });

  it("rejects success with an error and unknown side effects", () => {
    expect(parseActionEnvelope(envelope({ error: { code: "conflict" } }))).toBeNull();
    expect(parseActionEnvelope(envelope({ side_effect: "root_shell" }))).toBeNull();
  });

  it("rejects unknown top-level, status, and error fields", () => {
    expect(parseActionEnvelope({ ...envelope(), injected: true })).toBeNull();
    expect(
      parseActionEnvelope(
        envelope({
          status: {
            state: "succeeded",
            terminal: true,
            poll_after_seconds: 0,
            stale_seconds: 0,
            started_at: "secret",
          },
        }),
      ),
    ).toBeNull();
    expect(
      parseActionEnvelope(
        envelope({
          ok: false,
          status: {
            state: "failed",
            terminal: true,
            poll_after_seconds: 0,
            stale_seconds: 0,
          },
          error: {
            code: "upstream_failed",
            message: "failed",
            retryable: true,
            retry_after_seconds: null,
            user_action: null,
            internal_detail: "secret",
          },
        }),
      ),
    ).toBeNull();
  });

  it("accepts a successful poll that observes a terminal operation failure", () => {
    expect(
      parseActionEnvelope(
        envelope({
          status: {
            state: "failed",
            terminal: true,
            poll_after_seconds: 0,
            stale_seconds: 0,
          },
        }),
      ),
    ).not.toBeNull();
  });

  it("rejects contradictory terminal state combinations", () => {
    expect(
      parseActionEnvelope(
        envelope({
          ok: false,
          status: {
            state: "succeeded",
            terminal: true,
            poll_after_seconds: 0,
            stale_seconds: 0,
          },
          error: {
            code: "upstream_failed",
            message: "failed",
            retryable: false,
            retry_after_seconds: null,
            user_action: null,
          },
        }),
      ),
    ).toBeNull();
    expect(
      parseActionEnvelope(
        envelope({
          status: {
            state: "running",
            terminal: true,
            poll_after_seconds: 0,
            stale_seconds: 0,
          },
        }),
      ),
    ).toBeNull();
    expect(
      parseActionEnvelope(
        envelope({
          status: {
            state: "succeeded",
            terminal: true,
            poll_after_seconds: 3,
            stale_seconds: 0,
          },
        }),
      ),
    ).toBeNull();
  });

  it("rejects retryable write envelopes that could trigger a blind redispatch", () => {
    expect(
      parseActionEnvelope(
        envelope({
          ok: false,
          status: {
            state: "failed",
            terminal: true,
            poll_after_seconds: 0,
            stale_seconds: 0,
          },
          side_effect: "draft",
          error: {
            code: "upstream_failed",
            message: "response lost",
            retryable: true,
            retry_after_seconds: null,
            user_action: "Read back the draft.",
          },
        }),
      ),
    ).toBeNull();
  });

  it("accepts a closed non-terminal approval envelope", () => {
    expect(
      parseActionEnvelope(
        envelope({
          ok: false,
          status: {
            state: "running",
            terminal: false,
            poll_after_seconds: 5,
            stale_seconds: 0,
          },
          side_effect: "external_write",
          error: {
            code: "not_authorized",
            message: "Human approval is required.",
            retryable: false,
            retry_after_seconds: null,
            user_action: "Open the approval page.",
          },
        }),
      ),
    ).not.toBeNull();
  });
});

describe("hold-the-turn approvals", () => {
  const pendingHoldEnvelope = () =>
    parseActionEnvelope(
      envelope({
        ok: false,
        operation_id: "op_hold_1",
        side_effect: "external_write",
        status: {
          state: "running",
          terminal: false,
          poll_after_seconds: 5,
          stale_seconds: 0,
        },
        receipt: {
          approval_id: "11111111-1111-4111-8111-111111111111",
          approval_state: "pending",
          approval_presentation: "inline_web",
          permission_continuation: "automatic",
          permission_hold: true,
          hold_deadline: new Date(Date.now() + 25 * 60 * 1000).toISOString(),
          hold_poll_seconds: 5,
        },
        error: {
          code: "approval_required",
          message: "User permission is required",
          retryable: false,
          retry_after_seconds: null,
          user_action: null,
        },
      }),
    );

  const terminalPollEnvelope = (state = "succeeded") =>
    envelope({
      operation_id: "op_poll_identity",
      side_effect: "none",
      status: {
        state: state === "succeeded" ? "succeeded" : "failed",
        terminal: true,
        poll_after_seconds: 0,
        stale_seconds: 0,
      },
      receipt: {
        approval: {
          operation_id: "op_hold_1",
          state,
          terminal: true,
          receipt: { state, action: "send_email" },
        },
      },
    });

  function holdOptions(fetchImpl: (input: unknown, init?: RequestInit) => Promise<Response>) {
    const held = pendingHoldEnvelope();
    if (!held) {
      throw new Error("pending hold envelope failed to parse");
    }
    return {
      envelope: held,
      endpoint: "http://magister-gateway.internal:8081/api/agent/actions",
      gatewayToken: "secret",
      fetchImpl: fetchImpl as never,
      maxResponseBytes: 512 * 1024,
      sleep: async () => {},
    };
  }

  it("publishes an inline approval update before entering the hold", async () => {
    process.env.GATEWAY_TOKEN = "secret-machine-token";
    const pending = pendingHoldEnvelope();
    if (!pending) {
      throw new Error("pending hold envelope failed to parse");
    }
    const tool = createMagisterActionTool(
      api(),
      writeAction,
      async () => new Response(JSON.stringify(pending), { status: 200 }),
    );
    const controller = new AbortController();
    controller.abort();
    const updates: unknown[] = [];

    const result = await tool.execute(
      "call-held-approval",
      {
        idempotency_key: "held-approval-test",
        to: ["member@example.com"],
        subject: "Approval test",
        body: "Test body",
      },
      controller.signal,
      (update) => updates.push(update),
    );

    expect(updates).toHaveLength(1);
    const updateContent = (updates[0] as { content?: Array<{ text?: string }> }).content?.[0];
    const updatePayload = JSON.parse(updateContent?.text ?? "null") as Record<string, unknown>;
    expect(updatePayload).toMatchObject({
      operation_id: "op_hold_1",
      receipt: {
        approval_id: "11111111-1111-4111-8111-111111111111",
        approval_state: "pending",
        approval_presentation: "inline_web",
        permission_hold: true,
      },
    });
    expect(resultJson(result)).toMatchObject({
      operation_id: "op_hold_1",
      status: { terminal: false },
    });
  });

  it("polls until terminal, acknowledges, and keeps the original identity", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const fetchImpl = async (input: unknown, init?: RequestInit) => {
      const url = requestUrl(input as string);
      calls.push({ url, body: init?.body == null ? null : requestBody(init) });
      if (url.endsWith("/approval_resolution_ack")) {
        return new Response(JSON.stringify({ delivered: true }), { status: 200 });
      }
      const body =
        calls.filter((c) => c.url.endsWith("/get_action_approval")).length < 2
          ? envelope({
              status: {
                state: "running",
                terminal: false,
                poll_after_seconds: 5,
                stale_seconds: 0,
              },
              receipt: { approval: { state: "pending", terminal: false } },
            })
          : terminalPollEnvelope("denied");
      return new Response(JSON.stringify(body), { status: 200 });
    };

    const result = await holdForApprovalDecision(holdOptions(fetchImpl));

    expect(result).not.toBeNull();
    expect(result?.status.terminal).toBe(true);
    // Original call identity survives: the model reads this as the gated
    // action's own outcome, not as a get_action_approval result.
    expect(result?.operation_id).toBe("op_hold_1");
    expect(result?.side_effect).toBe("external_write");
    const approval = result?.receipt["approval"] as Record<string, unknown>;
    expect(approval["state"]).toBe("denied");
    const ack = calls.find((c) => c.url.endsWith("/approval_resolution_ack"));
    expect(ack).toBeDefined();
    expect(ack?.body).toEqual({ operation_id: "op_hold_1" });
    const polls = calls.filter((c) => c.url.endsWith("/get_action_approval"));
    expect(polls.length).toBe(2);
    expect(polls[0]?.body).toEqual({ arguments: { operation_id: "op_hold_1" } });
  });

  it("retries transport failures within the hold instead of surrendering it", async () => {
    let attempts = 0;
    const fetchImpl = async (input: unknown) => {
      const url = requestUrl(input as string);
      if (url.endsWith("/approval_resolution_ack")) {
        return new Response("{}", { status: 200 });
      }
      attempts += 1;
      if (attempts === 1) {
        throw new Error("socket hang up");
      }
      return new Response(JSON.stringify(terminalPollEnvelope()), { status: 200 });
    };

    const result = await holdForApprovalDecision(holdOptions(fetchImpl));

    expect(result?.status.terminal).toBe(true);
    expect(attempts).toBe(2);
  });

  it("stands down when the user queues a message (release_requested)", async () => {
    const fetchImpl = async (input: unknown) => {
      const url = requestUrl(input as string);
      if (url.endsWith("/approval_resolution_ack")) {
        throw new Error("must not ack a released hold");
      }
      return new Response(
        JSON.stringify(
          envelope({
            status: {
              state: "running",
              terminal: false,
              poll_after_seconds: 5,
              stale_seconds: 0,
            },
            receipt: {
              approval: { state: "pending", terminal: false, release_requested: true },
            },
          }),
        ),
        { status: 200 },
      );
    };

    expect(await holdForApprovalDecision(holdOptions(fetchImpl))).toBeNull();
  });

  it("stands down when the machine starts draining for a restart, without another poll", async () => {
    let polls = 0;
    let draining = false;
    const fetchImpl = async (input: unknown) => {
      const url = requestUrl(input as string);
      if (url.endsWith("/approval_resolution_ack")) {
        throw new Error("must not ack a hold it stood down from");
      }
      polls += 1;
      draining = true; // the restart is requested while the card is still pending
      return new Response(
        JSON.stringify(
          envelope({
            status: { state: "running", terminal: false, poll_after_seconds: 5, stale_seconds: 0 },
            receipt: { approval: { state: "pending", terminal: false } },
          }),
        ),
        { status: 200 },
      );
    };

    const result = await holdForApprovalDecision({
      ...holdOptions(fetchImpl),
      gatewayDraining: () => draining,
    });

    expect(result).toBeNull();
    expect(polls).toBe(1);
  });

  it("does not enter a hold while the machine is already draining", async () => {
    const fetchImpl = async () => {
      throw new Error("a draining machine must not poll");
    };

    expect(
      await holdForApprovalDecision({
        ...holdOptions(fetchImpl as never),
        gatewayDraining: () => true,
      }),
    ).toBeNull();
  });

  it("reads the core queue's draining flag from the process-global state", () => {
    const key = Symbol.for("openclaw.commandQueueState");
    const store = globalThis as Record<PropertyKey, unknown>;
    const before = store[key];
    try {
      store[key] = { gatewayDraining: false };
      expect(gatewayIsDrainingForRestart()).toBe(false);
      store[key] = { gatewayDraining: true };
      expect(gatewayIsDrainingForRestart()).toBe(true);
      delete store[key];
      expect(gatewayIsDrainingForRestart()).toBe(false);
    } finally {
      if (before === undefined) {
        delete store[key];
      } else {
        store[key] = before;
      }
    }
  });

  it("stands down when delivery belongs to the continuation", async () => {
    const fetchImpl = async () =>
      new Response(
        JSON.stringify(
          envelope({
            status: {
              state: "running",
              terminal: false,
              poll_after_seconds: 30,
              stale_seconds: 0,
            },
            receipt: {
              approval: { state: "pending", terminal: false, delivery: "continuation" },
            },
          }),
        ),
        { status: 200 },
      );

    expect(await holdForApprovalDecision(holdOptions(fetchImpl))).toBeNull();
  });

  it("never holds an envelope without the hold marker", async () => {
    const fetchImpl = async () => {
      throw new Error("must not poll a non-hold pending envelope");
    };
    const held = pendingHoldEnvelope();
    if (!held) {
      throw new Error("pending hold envelope failed to parse");
    }
    held.receipt = { approval_id: "x", permission_continuation: "automatic" };

    const result = await holdForApprovalDecision({
      ...holdOptions(fetchImpl as never),
      envelope: held,
    });

    expect(result).toBeNull();
  });

  it("respects the server deadline", async () => {
    let clock = Date.now();
    const fetchImpl = async () => {
      throw new Error("deadline in the past must not poll");
    };
    const held = pendingHoldEnvelope();
    if (!held) {
      throw new Error("pending hold envelope failed to parse");
    }
    held.receipt = {
      ...held.receipt,
      hold_deadline: new Date(clock - 1000).toISOString(),
    };

    const result = await holdForApprovalDecision({
      ...holdOptions(fetchImpl as never),
      envelope: held,
      now: () => clock,
    });

    expect(result).toBeNull();
  });

  it("an aborted run ends the hold immediately", async () => {
    const fetchImpl = async () => {
      throw new Error("aborted hold must not poll");
    };
    const controller = new AbortController();
    controller.abort();

    const result = await holdForApprovalDecision({
      ...holdOptions(fetchImpl as never),
      signal: controller.signal,
    });

    expect(result).toBeNull();
  });
});

describe("a script's calls and its one approval", () => {
  const SENT = {
    idempotency_key: "script-step-0001",
    to: ["member@example.com"],
    subject: "From a script",
    body: "Body",
  };

  const queuedEnvelope = () =>
    envelope({
      ok: false,
      operation_id: "op_queued_1",
      side_effect: "external_write",
      status: { state: "failed", terminal: true, poll_after_seconds: 0, stale_seconds: 0 },
      receipt: { approval_state: "deferred" },
      error: {
        code: "approval_required",
        message: "This step needs the person's approval.",
        retryable: false,
        retry_after_seconds: null,
        user_action: null,
      },
    });

  const pendingEnvelope = (receipt: Record<string, unknown> = {}) =>
    envelope({
      ok: false,
      operation_id: `op_${"b".repeat(32)}`,
      side_effect: "external_write",
      status: { state: "running", terminal: false, poll_after_seconds: 5, stale_seconds: 0 },
      receipt: {
        approval_id: "11111111-1111-4111-8111-111111111111",
        approval_url: "https://app.test/api/approvals/open?approval=1",
        approval_state: "pending",
        approval_presentation: "inline_web",
        permission_continuation: "automatic",
        ...receipt,
      },
      error: {
        code: "approval_required",
        message: "User permission is required",
        retryable: false,
        retry_after_seconds: null,
        user_action: null,
      },
    });

  it("marks a script's call for the Gateway and hands back what it sent when queued", async () => {
    process.env.GATEWAY_TOKEN = "secret-machine-token";
    const seen: Array<Record<string, string>> = [];
    const queued: Array<Record<string, unknown>> = [];
    const tool = createMagisterActionTool(
      api(),
      writeAction,
      async (_input, init) => {
        seen.push(init?.headers as Record<string, string>);
        return new Response(JSON.stringify(queuedEnvelope()), { status: 200 });
      },
      {},
      { fromScript: { onQueued: (sent) => queued.push(sent) } },
    );

    const result = await tool.execute("call-script-1", SENT);

    expect(seen[0]["x-magister-code-run"]).toBe("1");
    expect(queued).toEqual([SENT]);
    const answered = parseActionEnvelope(resultJson(result));
    expect(answered && isQueuedForApproval(answered)).toBe(true);
  });

  it("never marks a chat's own call, and never holds a script's", async () => {
    process.env.GATEWAY_TOKEN = "secret-machine-token";
    const seen: Array<Record<string, string>> = [];
    const chat = createMagisterActionTool(api(), action, async (_input, init) => {
      seen.push(init?.headers as Record<string, string>);
      return new Response(JSON.stringify(envelope()), { status: 200 });
    });
    await chat.execute("call-chat-1", {});
    expect(seen[0]["x-magister-code-run"]).toBeUndefined();

    // A Gateway that asked for the call alone and says to hold it: a script's
    // call still returns at once, and nothing is published or queued.
    const urls: string[] = [];
    const queued: unknown[] = [];
    const updates: unknown[] = [];
    const script = createMagisterActionTool(
      api(),
      writeAction,
      async (input) => {
        urls.push(requestUrl(input as string));
        return new Response(
          JSON.stringify(
            pendingEnvelope({
              permission_hold: true,
              hold_deadline: new Date(Date.now() + 60_000).toISOString(),
              hold_poll_seconds: 2,
            }),
          ),
          { status: 200 },
        );
      },
      {},
      { fromScript: { onQueued: (sent) => queued.push(sent) } },
    );
    const result = await script.execute("call-script-2", SENT, undefined, (update) =>
      updates.push(update),
    );
    expect(resultJson(result)).toMatchObject({ status: { terminal: false } });
    expect(urls).toHaveLength(1);
    expect(queued).toEqual([]);
    expect(updates).toEqual([]);
  });

  it("asks once for a run's steps, as the session that ran the script", async () => {
    process.env.GATEWAY_TOKEN = "secret-machine-token";
    const requests: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
    const updates: unknown[] = [];
    const steps = [
      { action: "send_email", arguments: SENT },
      { action: "publish_content", arguments: { idempotency_key: "script-step-0002" } },
    ];

    const answer = await requestStepsApproval(
      api(),
      {
        sessionKey: "agent:marketing:webchat:00000000-0000-4000-8000-000000000001",
        sessionId: "s-1",
      },
      { steps, idempotencyKey: "run-code-steps-1", onUpdate: (update) => updates.push(update) },
      async (input, init) => {
        requests.push({
          url: requestUrl(input as string),
          headers: init?.headers as Record<string, string>,
          body: requestBody(init),
        });
        return new Response(JSON.stringify(pendingEnvelope()), { status: 200 });
      },
    );

    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe(
      "http://magister-gateway.internal:8081/api/agent/actions/steps_approval",
    );
    expect(requests[0].body).toEqual({ steps, idempotency_key: "run-code-steps-1" });
    expect(requests[0].headers.authorization).toBe("Bearer secret-machine-token");
    // The trusted card is published for the web chat; nothing says to hold, so the answer is the pending one.
    expect(updates).toHaveLength(1);
    expect(answer).toMatchObject({
      status: { terminal: false },
      receipt: { approval_state: "pending", approval_presentation: "inline_web" },
    });
  });

  it("waits for the decision when the Gateway says to hold, and returns each step's outcome", async () => {
    process.env.GATEWAY_TOKEN = "secret-machine-token";
    const urls: string[] = [];
    const answer = await requestStepsApproval(
      api(),
      {},
      { steps: [{ action: "send_email", arguments: SENT }], idempotencyKey: "run-code-steps-2" },
      async (input) => {
        const url = requestUrl(input as string);
        urls.push(url);
        if (url.endsWith("/steps_approval")) {
          return new Response(
            JSON.stringify(
              pendingEnvelope({
                permission_hold: true,
                hold_deadline: new Date(Date.now() + 60_000).toISOString(),
                hold_poll_seconds: 2,
              }),
            ),
            { status: 200 },
          );
        }
        if (url.endsWith("/approval_resolution_ack")) {
          return new Response(JSON.stringify({ delivered: true }), { status: 200 });
        }
        return new Response(
          JSON.stringify(
            envelope({
              receipt: {
                approval: {
                  state: "succeeded",
                  terminal: true,
                  receipt: { steps: [{ step: 1, status: "success" }], completed: 1, total: 1 },
                },
              },
            }),
          ),
          { status: 200 },
        );
      },
    );

    expect(urls.map((url) => url.split("/").at(-1))).toEqual([
      "steps_approval",
      "get_action_approval",
      "approval_resolution_ack",
    ]);
    expect(answer).toMatchObject({
      operation_id: `op_${"b".repeat(32)}`,
      status: { terminal: true },
      receipt: { approval: { state: "succeeded", receipt: { completed: 1 } } },
    });
  }, 15_000);

  it("tells a request that was never sent from one that went unanswered", async () => {
    process.env.GATEWAY_TOKEN = "secret-machine-token";
    const request = {
      steps: [{ action: "send_email", arguments: SENT }],
      idempotencyKey: "run-code-steps-3",
    };
    const answered = (response: () => Response | Promise<Response>) =>
      requestStepsApproval(api(), {}, request, async () => response());
    // Sent, and no usable answer came back: the person may have been asked.
    expect(await answered(() => new Response("no", { status: 502 }))).toBe(STEPS_UNANSWERED);
    expect(await answered(() => new Response("{}", { status: 200 }))).toBe(STEPS_UNANSWERED);
    expect(
      await answered(() => {
        throw new Error("network");
      }),
    ).toBe(STEPS_UNANSWERED);
    // Turned away before the steps were read: nobody was asked.
    expect(await answered(() => new Response('{"detail":"bad"}', { status: 422 }))).toBeNull();
    expect(await answered(() => new Response("", { status: 401 }))).toBeNull();
    // Never sent at all.
    delete process.env.GATEWAY_TOKEN;
    expect(await answered(() => new Response("{}", { status: 200 }))).toBeNull();
  });
});
