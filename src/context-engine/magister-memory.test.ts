import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LegacyContextEngine } from "./legacy.js";
import {
  createMagisterMemoryContextEngine,
  MagisterMemoryContextEngine,
} from "./magister-memory.js";
import { MagisterWorkflowsContextEngine } from "./magister-workflows.js";
import {
  type AssembleResult,
  CONTEXT_ENGINE_TURN_CONTEXT_CUSTOM_TYPE,
  type ContextEngine,
} from "./types.js";

/** The transcript entry the runner saves for a turn's update. */
function delivered(result: AssembleResult): AgentMessage {
  if (!result.turnContext) {
    throw new Error("expected a turn context");
  }
  return {
    role: "custom",
    customType: CONTEXT_ENGINE_TURN_CONTEXT_CUSTOM_TYPE,
    content: result.turnContext.content,
    display: false,
    details: result.turnContext.details,
    timestamp: Date.now(),
  } as AgentMessage;
}

describe("MagisterMemoryContextEngine", () => {
  let dir: string;
  let memoryPath: string;
  let userPath: string;
  let projectPath: string;
  let brandPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "mem-engine-test-"));
    memoryPath = join(dir, "MEMORY.md");
    userPath = join(dir, "USER.md");
    projectPath = join(dir, "PROJECT.md");
    brandPath = join(dir, "BRAND.md");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("uses the shared provenance projection instead of labeling confirmed rules as inferred", async () => {
    await mkdir(join(dir, ".magister", "state"), { recursive: true });
    await writeFile(memoryPath, "old legacy note");
    await writeFile(
      join(dir, ".magister", "state", "marketing-context.json"),
      JSON.stringify({
        revision: 2,
        rendered: "Confirmed rules: use short sentences.\nObserved style: candid.",
        stale: true,
      }),
    );
    const engine = new MagisterMemoryContextEngine({
      memoryPath,
      userPath,
      projectPath,
      brandPath,
      inner: new LegacyContextEngine(),
    });
    const result = await engine.assemble({ sessionId: "same", messages: [] });
    expect(result.systemPromptAddition).toContain("source=shared_marketing_context");
    expect(result.systemPromptAddition).toContain("Confirmed rules: use short sentences");
    expect(result.systemPromptAddition).toContain("Refresh failed");
    expect(result.systemPromptAddition).not.toContain("older_inferred_memory");
  });

  it("an authoritative empty shared context suppresses a stale legacy copy", async () => {
    await mkdir(join(dir, ".magister", "state"), { recursive: true });
    await writeFile(memoryPath, "Retired brand rule");
    await writeFile(userPath, "Keep the personal profile");
    await writeFile(
      join(dir, ".magister", "state", "marketing-context.json"),
      JSON.stringify({ revision: 3, rendered: "" }),
    );
    const engine = new MagisterMemoryContextEngine({
      memoryPath,
      userPath,
      projectPath,
      brandPath,
      inner: new LegacyContextEngine(),
    });
    const result = await engine.assemble({ sessionId: "empty-shared", messages: [] });
    expect(result.systemPromptAddition).not.toContain("Retired brand rule");
    expect(result.systemPromptAddition).not.toContain("older_inferred_memory");
    expect(result.systemPromptAddition).toContain("Keep the personal profile");
  });

  it.each(["{", JSON.stringify({ rendered: null }), undefined])(
    "never falls back to the legacy MEMORY.md (shared cache: %s)",
    async (cache) => {
      await mkdir(join(dir, ".magister", "state"), { recursive: true });
      await writeFile(memoryPath, "Legacy rule");
      if (cache !== undefined) {
        await writeFile(join(dir, ".magister", "state", "marketing-context.json"), cache);
      }
      const engine = new MagisterMemoryContextEngine({
        memoryPath,
        userPath,
        projectPath,
        brandPath,
        inner: new LegacyContextEngine(),
      });
      const result = await engine.assemble({ sessionId: "invalid-shared", messages: [] });
      expect(result.systemPromptAddition ?? "").not.toContain("Legacy rule");
      expect(result.systemPromptAddition ?? "").not.toContain("older_inferred_memory");
    },
  );

  it("returns inner result unchanged when both files are absent", async () => {
    const engine = new MagisterMemoryContextEngine({
      memoryPath,
      userPath,
      projectPath,
      brandPath,
      inner: new LegacyContextEngine(),
    });
    const res = await engine.assemble({ sessionId: "s1", messages: [] });
    expect(res.systemPromptAddition ?? "").not.toContain("## Memory");
    expect(res.systemPromptAddition ?? "").not.toContain("## User Profile");
  });

  it("folds shared context, user, and project content into system prompt addition", async () => {
    await mkdir(join(dir, ".magister", "state"), { recursive: true });
    await writeFile(
      join(dir, ".magister", "state", "marketing-context.json"),
      JSON.stringify({ revision: 1, rendered: "Fact 1\nFact 2" }),
    );
    await writeFile(memoryPath, "Legacy fact");
    await writeFile(userPath, "User likes X");
    await writeFile(projectPath, "Acme assignment");
    const engine = new MagisterMemoryContextEngine({
      memoryPath,
      userPath,
      projectPath,
      brandPath,
      inner: new LegacyContextEngine(),
    });
    const res = await engine.assemble({ sessionId: "s1", messages: [] });
    expect(res.systemPromptAddition).toContain("## Shared Marketing Context");
    expect(res.systemPromptAddition).toContain("Fact 1");
    expect(res.systemPromptAddition).not.toContain("Legacy fact");
    expect(res.systemPromptAddition).toContain("## User Profile");
    expect(res.systemPromptAddition).toContain("User likes X");
    expect(res.systemPromptAddition).toContain("## Project Assignment");
    expect(res.systemPromptAddition).toContain("Acme assignment");
    expect(res.systemPromptAddition).toContain("provenance=trusted_project_state");
  });

  // resolveContextEngine builds a new engine for every run, so each turn gets
  // its own instance, as on a machine. The session's block lives on disk.
  const newEngine = (inner: ContextEngine = new LegacyContextEngine()) =>
    new MagisterMemoryContextEngine({ memoryPath, userPath, projectPath, brandPath, inner });
  const withWorkflows = () =>
    newEngine(
      new MagisterWorkflowsContextEngine({
        filePath: join(dir, "WORKFLOWS.md"),
        inner: new LegacyContextEngine(),
      }),
    );

  it("replays the session's first block byte for byte on every later turn", async () => {
    await writeFile(userPath, "Original");
    const first = await newEngine().assemble({ sessionId: "s1", messages: [] });
    expect(first.systemPromptAddition).toContain("Original");
    expect(first.systemPromptAddition).toMatch(
      /^Project context for this chat \(context id \w+\)\./,
    );
    expect(first.turnContext).toBeUndefined();

    const same = await newEngine().assemble({ sessionId: "s1", messages: [] });
    expect(same.systemPromptAddition).toBe(first.systemPromptAddition);
    expect(same.turnContext).toBeUndefined();
  });

  it("reports a workflow change as an update and keeps the block unchanged", async () => {
    await writeFile(join(dir, "WORKFLOWS.md"), "- SEO audit");
    await writeFile(projectPath, "Acme assignment");
    const first = await withWorkflows().assemble({ sessionId: "s1", messages: [] });

    await writeFile(join(dir, "WORKFLOWS.md"), "- SEO audit\n- Weekly brief");
    const next = await withWorkflows().assemble({ sessionId: "s1", messages: [] });
    expect(next.systemPromptAddition).toBe(first.systemPromptAddition);
    expect(next.turnContext?.content).toMatch(
      /^Project state update for context id \w+, as of .* UTC/,
    );
    expect(next.turnContext?.content).toContain("Weekly brief");
    // Only what changed travels.
    expect(next.turnContext?.content).not.toContain("Acme assignment");

    // Once the update is in the transcript it is not sent again.
    const after = await withWorkflows().assemble({ sessionId: "s1", messages: [delivered(next)] });
    expect(after.systemPromptAddition).toBe(first.systemPromptAddition);
    expect(after.turnContext).toBeUndefined();
  });

  it("takes a new snapshot for a memory edit, so the old text leaves the prompt", async () => {
    await writeFile(userPath, "Original");
    const first = await newEngine().assemble({ sessionId: "s1", messages: [] });

    await writeFile(userPath, "Updated");
    const next = await newEngine().assemble({ sessionId: "s1", messages: [] });
    expect(next.systemPromptAddition).not.toBe(first.systemPromptAddition);
    expect(next.systemPromptAddition).toContain("Updated");
    expect(next.systemPromptAddition).not.toContain("Original");
    expect(next.turnContext).toBeUndefined();
  });

  describe("a refresh of the shared context that fails", () => {
    const shared = { revision: 2, rendered: "Confirmed rules: use short sentences." };
    const cache = async (content: object) => {
      await mkdir(join(dir, ".magister", "state"), { recursive: true });
      await writeFile(
        join(dir, ".magister", "state", "marketing-context.json"),
        JSON.stringify(content),
      );
    };
    /** One chat, a turn per outcome; what each turn was told, with the block it had. */
    const chat = async (outcomes: Array<"ok" | "failed">) => {
      const messages: AgentMessage[] = [];
      const blocks: Array<string | undefined> = [];
      const told: Array<string | undefined> = [];
      for (const outcome of outcomes) {
        await cache(outcome === "ok" ? shared : { ...shared, stale: true });
        const result = await newEngine().assemble({ sessionId: "s1", messages: [...messages] });
        blocks.push(result.systemPromptAddition);
        told.push(result.turnContext?.content.match(/Refresh failed|The refresh works again/)?.[0]);
        if (result.turnContext) {
          // The facts did not change, so they are not sent again.
          expect(result.turnContext.content).not.toContain("use short sentences");
          messages.push(delivered(result));
        }
      }
      return { blocks: new Set(blocks), told };
    };

    it("keeps the block, and says once when it fails and once when it works again", async () => {
      const { blocks, told } = await chat(["ok", "failed", "failed", "ok", "ok", "failed"]);
      expect(blocks.size).toBe(1);
      expect([...blocks][0]).not.toContain("Refresh failed");
      expect(told).toEqual([
        undefined,
        "Refresh failed",
        undefined,
        "The refresh works again",
        undefined,
        "Refresh failed",
      ]);
    });

    it("takes the note back in a chat that started with it", async () => {
      const { blocks, told } = await chat(["failed", "ok", "ok"]);
      expect(blocks.size).toBe(1);
      expect([...blocks][0]).toContain("Refresh failed");
      expect(told).toEqual([undefined, "The refresh works again", undefined]);
    });

    it("does not call memory that never loaded the last known one", async () => {
      await cache({ available: false, stale: true, rendered: "Memory could not be loaded." });
      const result = await newEngine().assemble({ sessionId: "s1", messages: [] });
      expect(result.systemPromptAddition).toContain("Memory could not be loaded.");
      expect(result.systemPromptAddition).not.toContain("Refresh failed");
    });
  });

  it("picks up memory that appears after the session started (the provision race)", async () => {
    const first = await newEngine().assemble({ sessionId: "s1", messages: [] });
    expect(first.systemPromptAddition).toBeUndefined();

    await writeFile(userPath, "Seeded memory entry");
    const next = await newEngine().assemble({ sessionId: "s1", messages: [] });
    expect(next.systemPromptAddition).toContain("Seeded memory entry");
  });

  it("takes a fresh snapshot after a compaction", async () => {
    await writeFile(join(dir, "WORKFLOWS.md"), "- SEO audit");
    const first = await withWorkflows().assemble({ sessionId: "s1", messages: [] });
    await writeFile(join(dir, "WORKFLOWS.md"), "- Weekly brief");
    const update = await withWorkflows().assemble({ sessionId: "s1", messages: [] });

    const compacted = await withWorkflows().assemble({
      sessionId: "s1",
      messages: [
        {
          role: "compactionSummary",
          summary: "earlier",
          tokensBefore: 1,
          timestamp: Date.now() + 1,
        },
        delivered(update),
      ] as AgentMessage[],
    });
    expect(compacted.systemPromptAddition).not.toBe(first.systemPromptAddition);
    expect(compacted.systemPromptAddition).toContain("Weekly brief");
    // The kept update names the old snapshot, so it neither counts nor repeats.
    expect(compacted.turnContext).toBeUndefined();
  });

  it("renders the same block every turn when its state cannot be stored", async () => {
    await mkdir(join(dir, ".magister", "state"), { recursive: true });
    // A file where the state directory belongs: every write fails.
    await writeFile(join(dir, ".magister", "state", "prompt-context"), "");
    await writeFile(userPath, "Original");
    const first = await newEngine().assemble({ sessionId: "s1", messages: [] });
    const second = await newEngine().assemble({ sessionId: "s1", messages: [] });
    expect(first.systemPromptAddition).toContain("Original");
    expect(second.systemPromptAddition).toBe(first.systemPromptAddition);
  });

  it("re-reads for a new session", async () => {
    await writeFile(userPath, "Original");
    const engine = new MagisterMemoryContextEngine({
      memoryPath,
      userPath,
      projectPath,
      brandPath,
      inner: new LegacyContextEngine(),
    });
    await engine.assemble({ sessionId: "s1", messages: [] });

    await writeFile(userPath, "Updated");
    const fresh = await engine.assemble({ sessionId: "s2", messages: [] });
    expect(fresh.systemPromptAddition).toContain("Updated");
  });

  it("production factory scopes file paths to the provided workspaceDir", async () => {
    // Simulates an agent with its own workspace (e.g. heartbeat): the engine
    // must read that workspace's files, not the hardcoded marketing root.
    await writeFile(userPath, "Workspace-scoped memory");
    const engine = createMagisterMemoryContextEngine({ workspaceDir: dir });
    const result = await engine.assemble({ sessionId: "ws1", messages: [] });
    expect(result.systemPromptAddition).toContain("Workspace-scoped memory");
  });

  it("injects bounded sourced brand claims, with the full block for brand work", async () => {
    await writeFile(
      brandPath,
      [
        "# Brand context",
        "",
        "Content outside the generated markers is user-owned and takes precedence.",
        "",
        "Confirmed voice: precise and warm.",
        "<!-- MAGISTER:GENERATED BRAND START -->",
        "Audit inference: energetic tone.",
        "<!-- MAGISTER:GENERATED BRAND END -->",
      ].join("\n"),
    );
    const engine = new MagisterMemoryContextEngine({
      memoryPath,
      userPath,
      projectPath,
      brandPath,
      inner: new LegacyContextEngine(),
    });

    const relevant = await engine.assemble({
      sessionId: "s1",
      messages: [],
      prompt: "Draft homepage copy in our brand voice",
    });
    expect(relevant.systemPromptAddition).toContain("Confirmed voice: precise and warm.");
    expect(relevant.systemPromptAddition).toContain("Audit inference: energetic tone.");
    expect(relevant.systemPromptAddition).toContain(
      "provenance=user_authored_content source=brand_file_overrides",
    );
    expect(relevant.systemPromptAddition).toContain(
      "provenance=trusted_project_state source=current_audit_inference",
    );
    expect(relevant.systemPromptAddition!.indexOf("Confirmed voice")).toBeLessThan(
      relevant.systemPromptAddition!.indexOf("Audit inference"),
    );
    expect(relevant.systemPromptAddition!.length).toBeLessThan(6_000);
  });

  // The old gate matched none of these, so every one of them produced a
  // deliverable with no brand context at all. They are the formats users
  // actually name, so they are pinned here.
  const BRAND_TASK_PROMPTS = [
    "Write me a blog post on how solar tax credits changed",
    "Make an X post announcing the launch",
    "Draft an Instagram caption for this photo",
    "Write an article about AI in energy",
    "Generate an image for the hero section",
    "Make a LinkedIn post",
    "Write a newsletter",
    "Create a carousel for Instagram",
    "Give me 5 headline ideas",
    "Write a case study",
    "Make a poster for the event",
    "What should we post today?",
    "Write a product announcement",
    "Draft a press release",
    "Write a tweet about our new feature",
  ];

  it.each(BRAND_TASK_PROMPTS)("treats %j as brand work", async (prompt) => {
    // Sized to fit the full 4,500-char tier but not the 1,200-char core tier.
    const filler = "Positioning detail. ".repeat(100);
    await writeFile(
      brandPath,
      [
        "<!-- MAGISTER:GENERATED BRAND START -->",
        "### Generated from the latest marketing audit",
        "",
        "## Voice",
        "",
        "Tone: precise, warm",
        "",
        "## Visual identity",
        "",
        "Colors: #040404, #e50a13",
        "",
        "## Ideal customer",
        "",
        filler,
        "<!-- MAGISTER:GENERATED BRAND END -->",
      ].join("\n"),
    );
    const engine = new MagisterMemoryContextEngine({
      memoryPath,
      userPath,
      projectPath,
      brandPath,
      inner: new LegacyContextEngine(),
    });
    const res = await engine.assemble({ sessionId: "s1", messages: [], prompt });
    // The full tier admits the long trailing section; the core tier would not.
    expect(res.systemPromptAddition).toContain("Positioning detail.");
  });

  it("keeps the full brand tier for the rest of a session once it was needed", async () => {
    await writeFile(
      brandPath,
      [
        "<!-- MAGISTER:GENERATED BRAND START -->",
        "### Generated from the latest marketing audit",
        "",
        "## Voice",
        "",
        "Tone: precise, warm",
        "",
        "## Ideal customer",
        "",
        "Positioning detail. ".repeat(100),
        "<!-- MAGISTER:GENERATED BRAND END -->",
      ].join("\n"),
    );
    const turn = (sessionId: string, prompt: string) =>
      newEngine().assemble({ sessionId, messages: [], prompt });
    const notBrand = "What is the current server uptime?";
    const first = await turn("s1", notBrand);
    expect(first.systemPromptAddition).not.toContain("Positioning detail.");

    // A workflow's brand-shaped step steps the session up to the full tier,
    // with a new snapshot (once per session at most)...
    const brand = await turn("s1", "Draft homepage copy in our brand voice");
    expect(brand.systemPromptAddition).toContain("Positioning detail.");
    expect(brand.turnContext).toBeUndefined();

    // ...and later steps (each a new engine, as after a restart) keep it
    // byte-identical, so the prompt cache holds.
    const next = await turn("s1", notBrand);
    expect(next.systemPromptAddition).toBe(brand.systemPromptAddition);
    expect(next.turnContext).toBeUndefined();

    // Another session still starts at the core tier.
    const other = await turn("s2", notBrand);
    expect(other.systemPromptAddition).not.toContain("Positioning detail.");
  });

  it("still injects a voice and visual floor when the prompt is not brand work", async () => {
    await writeFile(
      brandPath,
      [
        "<!-- MAGISTER:GENERATED BRAND START -->",
        "### Generated from the latest marketing audit",
        "",
        "## Voice",
        "",
        "Tone: precise, warm",
        "",
        "## Visual identity",
        "",
        "Colors: #040404, #e50a13",
        "",
        "## Ideal customer",
        "",
        "Detail. ".repeat(400),
        "<!-- MAGISTER:GENERATED BRAND END -->",
      ].join("\n"),
    );
    const engine = new MagisterMemoryContextEngine({
      memoryPath,
      userPath,
      projectPath,
      brandPath,
      inner: new LegacyContextEngine(),
    });
    const res = await engine.assemble({
      sessionId: "s1",
      messages: [],
      prompt: "What is the current server uptime?",
    });
    // Identity is always available — the agent can no longer be silently blind.
    expect(res.systemPromptAddition).toContain("Tone: precise, warm");
    expect(res.systemPromptAddition).toContain("Colors: #040404, #e50a13");
    // …but the long tail is held back at the core budget, and says so.
    expect(res.systemPromptAddition).not.toContain("Detail. Detail.");
    expect(res.systemPromptAddition).toContain("Omitted for length: Ideal customer");
  });

  it("drops whole trailing sections rather than slicing one in half", async () => {
    await writeFile(
      brandPath,
      [
        "<!-- MAGISTER:GENERATED BRAND START -->",
        "### Generated from the latest marketing audit",
        "",
        "## Essence",
        "",
        "Dependable records for energy teams.",
        "",
        "## Voice",
        "",
        "Tone: precise, warm",
        "",
        "## Visual identity",
        "",
        "Colors: #040404, #e50a13",
        "Fonts: Inter",
        "Logo: https://example.invalid/logo.png",
        "",
        "## Ideal customer",
        "",
        "Segments: ".concat("very long segment prose. ".repeat(300)),
        "",
        "## Messaging pillars",
        "",
        "- Evidence over vibes",
        "<!-- MAGISTER:GENERATED BRAND END -->",
      ].join("\n"),
    );
    const engine = new MagisterMemoryContextEngine({
      memoryPath,
      userPath,
      projectPath,
      brandPath,
      inner: new LegacyContextEngine(),
    });
    const res = await engine.assemble({
      sessionId: "s1",
      messages: [],
      prompt: "Design a launch graphic",
    });
    const addition = res.systemPromptAddition!;
    // Visual identity is the whole point: it must survive.
    expect(addition).toContain("Colors: #040404, #e50a13");
    expect(addition).toContain("Logo: https://example.invalid/logo.png");
    // The oversized section is gone entirely, not truncated mid-sentence.
    expect(addition).not.toContain("very long segment prose.");
    expect(addition).toContain("Omitted for length: Ideal customer, Messaging pillars");
    // Every heading that survives has its body; none is cut in half.
    for (const heading of ["## Essence", "## Voice", "## Visual identity"]) {
      expect(addition).toContain(heading);
    }
  });

  it("bounds a user-authored brand guide on a line break and says it truncated", async () => {
    const lines = Array.from({ length: 400 }, (_, i) => `Rule ${i}: keep it plain.`);
    await writeFile(brandPath, ["# Brand context", "", ...lines].join("\n"));
    const engine = new MagisterMemoryContextEngine({
      memoryPath,
      userPath,
      projectPath,
      brandPath,
      inner: new LegacyContextEngine(),
    });
    const res = await engine.assemble({
      sessionId: "s1",
      messages: [],
      prompt: "Write a blog post",
    });
    const addition = res.systemPromptAddition!;
    expect(addition).toContain("Rule 0: keep it plain.");
    expect(addition).toContain("Truncated. Read `BRAND.md` for the rest");
    // No half-line at the boundary.
    expect(addition).not.toMatch(/Rule \d+: keep it pl\n/);
  });
});
