import { afterEach, describe, expect, it, vi } from "vitest";
import {
  actionNameOf,
  createFindTool,
  createUseTool,
  rankActions,
  rankByKeywords,
} from "./found-tools.js";
import { gatewayActionRanker } from "./index.js";

const ENTRIES = [
  { action: "create_blog_post", description: "Drafts a blog post on the brand's site." },
  { action: "search_ad_library", description: "Searches competitors' ads in the ad library." },
  { action: "send_email", description: "Sends one email from the brand's agent address." },
];

function catalogTool(name: string, execute = vi.fn(async () => ({ content: [], details: {} }))) {
  return {
    name,
    description: `${name} description. Second sentence.`,
    parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    execute,
  };
}

function textOf(result: { content?: unknown[] }): unknown {
  const first = result.content?.[0] as { text?: string } | undefined;
  return JSON.parse(first?.text ?? "null");
}

afterEach(() => {
  delete process.env.GATEWAY_TOKEN;
});

describe("rankActions", () => {
  it("answers an exact action or tool name alone, without asking the Gateway", async () => {
    const rank = vi.fn();
    await expect(rankActions(ENTRIES, "magister_send_email", 4, rank)).resolves.toEqual([
      "send_email",
    ]);
    await expect(rankActions(ENTRIES, " Send_Email ", 4, rank)).resolves.toEqual(["send_email"]);
    expect(rank).not.toHaveBeenCalled();
  });

  it("keeps the Gateway's order, drops names it was not offered, and caps at the limit", async () => {
    const rank = vi.fn(async () => ["send_email", "delete_everything", "create_blog_post"]);
    await expect(rankActions(ENTRIES, "write to customers", 1, rank)).resolves.toEqual([
      "send_email",
    ]);
    expect(rank).toHaveBeenCalledWith(
      "write to customers",
      ["create_blog_post", "search_ad_library", "send_email"],
      1,
    );
  });

  it.each([
    ["no answer", async () => null],
    ["an empty answer", async () => []],
    ["a failure", async () => Promise.reject(new Error("down"))],
  ])("ranks by keywords after %s", async (_case, answer) => {
    await expect(rankActions(ENTRIES, "competitor ads", 4, vi.fn(answer))).resolves.toEqual([
      "search_ad_library",
    ]);
  });

  it("counts a word in the name double, and finds nothing for unrelated words", () => {
    expect(rankByKeywords(ENTRIES, "blog email", 4)).toEqual(["create_blog_post", "send_email"]);
    expect(rankByKeywords(ENTRIES, "zz", 4)).toEqual([]);
    expect(actionNameOf("magister_send_email")).toBe("send_email");
  });
});

describe("magister_find", () => {
  it("returns the ranked found actions with their descriptions and input schemas", async () => {
    const find = createFindTool({ rank: async () => ["send_email", "create_blog_post"] });
    for (const name of ["magister_create_blog_post", "magister_send_email"]) {
      find.foundToolCatalog.set(name, catalogTool(name));
    }

    const answer = textOf(await find.execute("call", { query: "email customers", limit: 2 })) as {
      tools: Array<{ tool: string; input_schema: unknown }>;
      next: string;
    };

    expect(answer.tools.map((tool) => tool.tool)).toEqual([
      "magister_send_email",
      "magister_create_blog_post",
    ]);
    expect(answer.tools[0]?.input_schema).toMatchObject({ required: ["id"] });
    expect(answer.next).toContain("magister_use");
  });

  it("sends the best match's schema only, compactly; an exact name sends that one's", async () => {
    // Every find result is new, uncached input on the next model call. Four
    // full schemas per find made chats that needed a found action dearer than
    // tool_describe's one (lane A/B on GPT-6.2 Sol, 2026-12-21).
    const find = createFindTool({ rank: async () => ["send_email", "create_blog_post"] });
    for (const name of ["magister_create_blog_post", "magister_send_email"]) {
      find.foundToolCatalog.set(name, catalogTool(name));
    }

    const result = await find.execute("call", { query: "email customers" });
    const text = (result.content[0] as { text: string }).text;
    const answer = JSON.parse(text) as {
      tools: Array<{ tool: string; description: string; input_schema?: unknown }>;
      next: string;
    };

    expect(text).not.toContain("\n");
    expect(answer.tools[0]).toMatchObject({
      tool: "magister_send_email",
      input_schema: { required: ["id"] },
    });
    expect(answer.tools[1]).toEqual({
      tool: "magister_create_blog_post",
      description: "magister_create_blog_post description. Second sentence.",
    });
    expect(answer.next).toContain("magister_use");
    expect(answer.next).toContain("exact tool name");

    const exact = createFindTool({ rank: async () => ["send_email", "create_blog_post"] });
    for (const name of ["magister_create_blog_post", "magister_send_email"]) {
      exact.foundToolCatalog.set(name, catalogTool(name));
    }
    const second = textOf(await exact.execute("call", { query: "magister_create_blog_post" })) as {
      tools: Array<{ tool: string; input_schema?: unknown }>;
    };
    expect(second.tools[0]).toMatchObject({
      tool: "magister_create_blog_post",
      input_schema: { required: ["id"] },
    });
  });

  it("says so when this chat has nothing to find, and when nothing matched", async () => {
    const empty = createFindTool({});
    expect(textOf(await empty.execute("call", { query: "ads" }))).toMatchObject({ tools: [] });

    const find = createFindTool({ rank: async () => null });
    find.foundToolCatalog.set("magister_send_email", catalogTool("magister_send_email"));
    expect(textOf(await find.execute("call", { query: "zz" }))).toMatchObject({
      tools: [],
      message: expect.stringContaining("No Magister action matched"),
    });
  });

  it("refuses an empty query", async () => {
    await expect(createFindTool({}).execute("call", { query: "  " })).rejects.toThrow(
      "magister_find needs a query",
    );
  });
});

describe("magister_use", () => {
  it("runs the found action's own tool with the arguments, signal and update callback", async () => {
    const execute = vi.fn(async () => ({ content: [{ type: "text", text: "sent" }], details: {} }));
    const use = createUseTool({ sharedPromptGuidance: "Shared permission instructions." });
    use.foundToolCatalog.set("magister_send_email", catalogTool("magister_send_email", execute));
    const signal = new AbortController().signal;
    const onUpdate = vi.fn();

    const result = await use.execute(
      "call_7",
      { tool: "send_email", arguments: { id: "a" } },
      signal,
      onUpdate,
    );

    expect(result).toEqual({ content: [{ type: "text", text: "sent" }], details: {} });
    expect(execute).toHaveBeenCalledWith("call_7", { id: "a" }, signal, onUpdate);
    expect(use.foundToolInvoker).toBe(true);
    expect(use.sharedPromptGuidance).toBe("Shared permission instructions.");
  });

  it("refuses an action outside its catalog: an eager tool, a denied one or a made-up one", async () => {
    const use = createUseTool({});
    await expect(use.execute("call", { tool: "magister_get_brand" })).rejects.toThrow(
      "Find one with magister_find",
    );
  });

  it("gives the schema back when the Gateway refused the arguments", async () => {
    const refused = {
      content: [{ type: "text", text: '{"ok":false}' }],
      details: { ok: false, error: { code: "validation_error", message: "id is required" } },
    };
    const use = createUseTool({});
    use.foundToolCatalog.set(
      "magister_send_email",
      catalogTool(
        "magister_send_email",
        vi.fn(async () => refused),
      ),
    );

    const result = (await use.execute("call", { tool: "magister_send_email" })) as {
      content: Array<{ text: string }>;
      details: unknown;
    };

    expect(result.details).toBe(refused.details);
    expect(result.content).toHaveLength(2);
    expect(result.content[1]?.text).toContain(
      `magister_send_email's input schema: {"type":"object"`,
    );
  });
});

describe("gatewayActionRanker", () => {
  const api = { pluginConfig: {} } as never;

  it("posts the query and candidates to the Gateway's find route with the machine token", async () => {
    process.env.GATEWAY_TOKEN = "secret-machine-token";
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ actions: ["send_email", 7] }), { status: 200 }),
    );

    await expect(
      gatewayActionRanker(api, fetchImpl)("email customers", ["send_email"], 3),
    ).resolves.toEqual(["send_email"]);

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://magister-gateway.internal:8081/api/agent/actions/find");
    expect(init.headers).toMatchObject({ authorization: "Bearer secret-machine-token" });
    expect(JSON.parse(String(init.body))).toEqual({
      query: "email customers",
      actions: ["send_email"],
      limit: 3,
    });
  });

  it("answers null without a credential, on a refusal or a dropped request", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 404 }));
    await expect(gatewayActionRanker(api, fetchImpl)("q", ["a"], 1)).resolves.toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();

    process.env.GATEWAY_TOKEN = "secret-machine-token";
    await expect(gatewayActionRanker(api, fetchImpl)("q", ["a"], 1)).resolves.toBeNull();
    const dropped = vi.fn(async () => Promise.reject(new Error("reset")));
    await expect(gatewayActionRanker(api, dropped)("q", ["a"], 1)).resolves.toBeNull();
  });
});
