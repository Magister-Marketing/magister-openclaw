import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createReadTool, createWriteTool, createEditTool } from "@mariozechner/pi-coding-agent";
import type {
  AnyAgentTool,
  WorkspaceFileAuthorityContext,
  WorkspacePatchPlan,
} from "openclaw/plugin-sdk/core";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LibraryHttpError } from "./library-bridge.js";
import { withLibraryLock } from "./library-lock.js";
import { LibraryRuntime } from "./library-runtime.js";
import { digest } from "./library-store.js";
import type {
  LibraryBridge,
  LibraryCommit,
  LibraryFile,
  LibraryReceipt,
  LibraryState,
} from "./library-types.js";

class Gateway implements LibraryBridge {
  state: LibraryState = {
    project_id: "project",
    mode: "active",
    epoch: 1,
    sequence: 0,
    publication: { pending: 0, failed: 0 },
    coverage: { complete: true, pending_sources: [] },
  };
  revisions: Array<LibraryFile & { text: string; sequence: number }> = [];
  receipts = new Map<string, LibraryReceipt>();
  commits: LibraryCommit[] = [];
  uploads = new Map<string, { text?: string; verified: boolean }>();
  unavailable = false;
  loseCommitReply = false;
  leases: Record<string, unknown>[] = [];
  completions: Record<string, unknown>[] = [];
  counter = 0;
  put(name: string, text: string, ownership: "user" | "managed" = "user"): LibraryFile {
    const old = this.heads().find((file) => file.path === name);
    const file = {
      file_id: old?.file_id ?? `file-${++this.counter}`,
      revision_id: `revision-${++this.counter}`,
      project_id: "project",
      path: name,
      entry_type: "file" as const,
      ownership,
      lifecycle: "active" as const,
      size: Buffer.byteLength(text),
      sha256: digest(text),
      text,
      sequence: ++this.state.sequence,
    };
    this.revisions.push(file);
    return file;
  }
  heads(through = this.state.sequence) {
    const map = new Map<string, (typeof this.revisions)[number]>();
    for (const file of this.revisions) if (file.sequence <= through) map.set(file.file_id, file);
    return [...map.values()];
  }
  request = async <T>(
    method: "GET" | "POST",
    endpoint: string,
    values: Record<string, unknown> = {},
  ): Promise<T> => {
    if (this.unavailable) throw new LibraryHttpError(503, {});
    if (endpoint === "/state" || endpoint === "/context-ready")
      return structuredClone(this.state) as T;
    if (endpoint === "/capabilities") return {} as T;
    if (endpoint === "/legacy-writes") {
      this.leases.push(values);
      return { lease_id: "legacy-lease" } as T;
    }
    if (endpoint === "/legacy-writes/legacy-lease/complete") {
      this.completions.push(values);
      return { completed: true } as T;
    }
    if (endpoint === "/uploads") {
      const id = String(values.operation_id);
      const upload = this.uploads.get(id) ?? { verified: false };
      this.uploads.set(id, upload);
      return { upload_id: id, upload_url: id, verified: upload.verified } as T;
    }
    if (endpoint.startsWith("/uploads/") && endpoint.endsWith("/finalize")) {
      this.uploads.get(endpoint.slice(9, -9))!.verified = true;
      return { verified: true } as T;
    }
    if (endpoint === "/manifest") {
      // Mirrors library_manifest_v1: a snapshot (no since) is one head per file;
      // an incremental page is every revision in (since, through] in order.
      const through = Number(values.through_sequence);
      const invalid = new LibraryHttpError(500, { message: "invalid_sequence" });
      if (through > this.state.sequence) throw invalid;
      if (values.since_sequence === undefined)
        return { files: this.heads(through), sequence: through, complete: true } as T;
      const since = Number(values.since_sequence);
      if (since > through) throw invalid;
      return {
        files: this.revisions
          .filter((file) => file.sequence > since && file.sequence <= through)
          .sort((a, b) => a.sequence - b.sequence),
        sequence: through,
        complete: true,
      } as T;
    }
    if (endpoint === "/read") {
      const file = this.revisions.find((file) => file.revision_id === values.revision_id);
      if (!file) throw new Error("missing revision");
      return { file, text: file.text, truncated: false } as T;
    }
    if (method !== "POST" || endpoint !== "/commit")
      throw new Error(`Unexpected endpoint: ${endpoint}`);
    const request = structuredClone(values) as LibraryCommit;
    const saved = this.receipts.get(request.operation_id);
    if (saved) return saved as T;
    this.commits.push(request);
    const heads = new Map(this.heads().map((file) => [file.file_id, { ...file }]));
    for (const change of request.changes) {
      if (
        change.kind !== "create" &&
        heads.get(change.file_id)?.revision_id !== change.expected_revision
      )
        throw new Error("CAS mismatch");
    }
    const changed = new Set<string>();
    const sequence = ++this.state.sequence;
    for (const change of request.changes) {
      if (change.kind === "create") {
        const text = change.text ?? this.uploads.get(change.upload_id ?? "")?.text ?? "";
        const file = {
          file_id: `file-${++this.counter}`,
          revision_id: `revision-${++this.counter}`,
          project_id: "project",
          path: change.path,
          entry_type: "file" as const,
          ownership: "user" as const,
          lifecycle: "active" as const,
          size: Buffer.byteLength(text),
          sha256: digest(text),
          text,
          sequence,
        };
        heads.set(file.file_id, file);
        changed.add(file.file_id);
      } else {
        const file = heads.get(change.file_id)!;
        if (change.kind === "replace") {
          file.text = change.text ?? this.uploads.get(change.upload_id ?? "")?.text ?? "";
          file.sha256 = digest(file.text);
          file.size = Buffer.byteLength(file.text);
        }
        if (change.kind === "trash") file.lifecycle = "trashed" as "active";
        if (change.kind === "move") file.path = change.path;
        changed.add(file.file_id);
      }
    }
    const files = [...changed].map((id) => ({
      ...heads.get(id)!,
      revision_id: `revision-${++this.counter}`,
      sequence,
    }));
    this.revisions.push(...files);
    const receipt: LibraryReceipt = {
      operation_id: request.operation_id,
      status: "committed",
      project_id: "project",
      epoch: 1,
      sequence,
      files,
      cloud_saved: true,
      materialization: "pending",
    };
    this.receipts.set(request.operation_id, receipt);
    if (this.loseCommitReply) {
      this.loseCommitReply = false;
      throw new Error("connection lost after commit");
    }
    return receipt as T;
  };
  download = async () => Buffer.alloc(0);
  upload = async (url: string, bytes: Buffer) => {
    this.uploads.get(url)!.text = bytes.toString();
  };
}

let workspace: string;
let gateway: Gateway;
let runtime: LibraryRuntime;
const identity = {
  machine_id: "fixture-machine",
  runtime_release: "fixture-release",
  process_generation: "1",
};
const localCalls = vi.fn();
function context(plan?: WorkspacePatchPlan): WorkspaceFileAuthorityContext {
  return {
    workspaceDir: workspace,
    sessionId: "session",
    planPatch: () => {
      if (!plan) throw new Error("patch fixture missing");
      return plan;
    },
  };
}
function tool(name: string, plan?: WorkspacePatchPlan, instance = runtime): AnyAgentTool {
  return instance.wrap(
    {
      name,
      label: name,
      description: name,
      parameters: Type.Object({}),
      execute: async (_id, raw) => {
        const args = raw as { path: string; content?: string };
        localCalls(name);
        if (name === "write")
          await fs.writeFile(path.join(workspace, args.path), args.content ?? "");
        const text =
          name === "read" ? await fs.readFile(path.join(workspace, args.path), "utf8") : "done";
        return { content: [{ type: "text", text }], details: {} };
      },
    },
    context(plan),
  );
}
const read = (name: string, instance = runtime) =>
  tool("read", undefined, instance).execute(`read-${Math.random()}`, { path: name });
const write = (name: string, content: string, id = "write", instance = runtime) =>
  tool("write", undefined, instance).execute(id, { path: name, content });

/** A volume that has never been activated: the brand is still on legacy storage. */
async function freshVolume(): Promise<LibraryRuntime> {
  await fs.rm(path.join(workspace, ".magister"), { recursive: true, force: true });
  runtime = new LibraryRuntime(workspace, gateway, identity);
  return runtime;
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const hostedTools = ["read", "write", "edit", "apply_patch", "exec", "grep", "find", "ls"];

beforeEach(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), "library-runtime-"));
  gateway = new Gateway();
  runtime = new LibraryRuntime(workspace, gateway, identity);
  // Activation is learned at turn admission (the Gateway's reconcile call or
  // the runner's per-turn admit), never from an individual tool call.
  await runtime.admit();
  localCalls.mockClear();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(workspace, { recursive: true, force: true });
});

describe("the Gateway's turn barrier", () => {
  function contextReadyCalls() {
    const calls: string[] = [];
    const original = gateway.request;
    gateway.request = (async (
      method: "GET" | "POST",
      endpoint: string,
      values?: Record<string, unknown>,
    ) => {
      calls.push(endpoint);
      return original(method, endpoint, values);
    }) as typeof gateway.request;
    return () => calls.filter((endpoint) => endpoint === "/context-ready").length;
  }

  it("lets run setup reuse the barrier the Gateway crossed for the same turn", async () => {
    const count = contextReadyCalls();
    await expect(runtime.admit({ fromGateway: true, turnId: "turn-1" })).resolves.toBe(true);
    await expect(runtime.admit({ turnId: "turn-1" })).resolves.toBe(true);
    expect(count()).toBe(1);
  });

  it("crosses it again for another turn, after a commit, or with no turn", async () => {
    const count = contextReadyCalls();
    await runtime.admit({ fromGateway: true, turnId: "turn-1" });
    await runtime.admit({ turnId: "turn-2" }); // another turn
    expect(count()).toBe(2);
    gateway.put("resources/new.md", "a commit moves the sequence");
    await runtime.admit({ turnId: "turn-1" }); // same turn, the Library moved
    expect(count()).toBe(3);
    await runtime.admit({ fromGateway: true, turnId: "turn-3" });
    await runtime.admit(); // a run the Gateway did not admit (cron, workflow)
    expect(count()).toBe(5);
  });

  it("records no barrier when the Gateway sends no turn id", async () => {
    const count = contextReadyCalls();
    await runtime.admit({ fromGateway: true });
    await runtime.admit({ turnId: "turn-1" });
    expect(count()).toBe(2);
  });

  it("records no barrier while publication is pending", async () => {
    const count = contextReadyCalls();
    gateway.state.coverage.complete = false;
    await expect(runtime.admit({ fromGateway: true, turnId: "turn-1" })).rejects.toThrow(
      "publication_pending",
    );
    gateway.state.coverage.complete = true;
    await expect(runtime.admit({ turnId: "turn-1" })).resolves.toBe(true);
    expect(count()).toBe(2);
  });
});

describe("activated", () => {
  it("reads the activation marker, with no Library call", async () => {
    // beforeEach admitted an active brand, which wrote the marker.
    const calls: string[] = [];
    const original = gateway.request;
    gateway.request = (async (
      method: "GET" | "POST",
      endpoint: string,
      values?: Record<string, unknown>,
    ) => {
      calls.push(endpoint);
      return original(method, endpoint, values);
    }) as typeof gateway.request;
    await expect(runtime.activated()).resolves.toBe(true);
    await expect((await freshVolume()).activated()).resolves.toBe(false);
    expect(calls).toEqual([]);
  });
});

describe("hosted Library tool authority", () => {
  it("fences direct legacy projections against cutover and keeps unknown outcomes open", async () => {
    const writeProjection = vi.fn(async () => {});
    await runtime.writeLegacyProjection(writeProjection);
    expect(writeProjection).not.toHaveBeenCalled();
    // Use a fresh volume because activation itself is deliberately irreversible.
    const legacy = await freshVolume();
    gateway.state.mode = "shadow";
    await legacy.admit();
    const original = gateway.request;
    const request = vi
      .spyOn(gateway, "request")
      .mockImplementation(async (method, endpoint, values) => {
        if (endpoint === "/legacy-writes") return { mode: "active", epoch: 2 };
        return original(method, endpoint, values);
      });
    await legacy.writeLegacyProjection(writeProjection);
    expect(writeProjection).not.toHaveBeenCalled();
    request.mockImplementation(original);
    await expect(
      legacy.writeLegacyProjection(async () => {
        throw new Error("unknown write outcome");
      }),
    ).rejects.toThrow("unknown write outcome");
    // An opaque writer that throws has an unknown outcome: its lease stays open.
    expect(gateway.leases).toHaveLength(1);
    expect(gateway.completions).toHaveLength(0);
  });
  it("replays a durable promotion after staging cleanup without reuploading or regressing files", async () => {
    const bytes = Buffer.from("# Reviewable report\n");
    const input = {
      attempt_id: "attempt-1",
      destination_path: "resources/report.md",
      sha256: digest(bytes),
    };
    const upload = vi.spyOn(gateway, "upload");
    const request = vi.spyOn(gateway, "request");
    gateway.loseCommitReply = true;
    await expect(runtime.promote(input, bytes)).rejects.toThrow("connection lost");
    gateway.put("resources/report.md", "newer report");
    const restarted = new LibraryRuntime(workspace, gateway, identity);
    const replay = await restarted.replayPromotion(input);
    expect(replay).toMatchObject({ status: "committed", cloud_saved: true, sequence: 1 });
    expect(gateway.commits).toHaveLength(1);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(request.mock.calls.find((call) => call[1] === "/uploads")?.[2]?.content_type).toBe(
      "text/markdown",
    );
    expect(await fs.readFile(path.join(workspace, input.destination_path), "utf8")).toBe(
      "newer report",
    );
    await expect(
      restarted.replayPromotion({ ...input, sha256: digest("changed retry") }),
    ).rejects.toThrow("operation_key_reused");
  });
  it("answers already_current for the same bytes promoted again, committing nothing", async () => {
    // Before: a promotion onto a Library file with no replace_sha256 failed as
    // precondition_required even when the bytes were identical (MAGISTER-MACHINES-X).
    const bytes = Buffer.from("# Weekly report\n");
    const input = { destination_path: "resources/report.md", sha256: digest(bytes) };
    await expect(runtime.promote({ ...input, attempt_id: "first" }, bytes)).resolves.toMatchObject({
      status: "committed",
    });
    const upload = vi.spyOn(gateway, "upload");

    await expect(runtime.promote({ ...input, attempt_id: "second" }, bytes)).resolves.toEqual({
      status: "already_current",
    });
    expect(gateway.commits).toHaveLength(1);
    expect(upload).not.toHaveBeenCalled();
    // A different file there still needs the hash the agent read.
    const changed = Buffer.from("# Weekly report, revised\n");
    await expect(
      runtime.promote(
        { destination_path: input.destination_path, sha256: digest(changed), attempt_id: "third" },
        changed,
      ),
    ).rejects.toThrow(/precondition_required: .*pass replace_sha256/);
  });
  it("replays a prepared promotion's own receipt, not already_current", async () => {
    const bytes = Buffer.from("# Reviewable report\n");
    const input = {
      attempt_id: "attempt-1",
      destination_path: "resources/r.md",
      sha256: digest(bytes),
    };
    gateway.loseCommitReply = true;
    await expect(runtime.promote(input, bytes)).rejects.toThrow("connection lost");
    // The commit landed, so the file is current, but this attempt's receipt is owed.
    await runtime.admit();
    await expect(runtime.promote(input, bytes)).resolves.toMatchObject({ status: "committed" });
    expect(gateway.commits).toHaveLength(1);
  });
  it("keeps exact Unicode filenames and routes native @ paths through cloud authority", async () => {
    gateway.put("resources/a b.md", "ASCII path");
    gateway.put("resources/a\u00a0b.md", "Unicode path");
    const readTool = runtime.wrap(createReadTool(workspace) as unknown as AnyAgentTool, context());
    const writeTool = runtime.wrap(
      createWriteTool(workspace) as unknown as AnyAgentTool,
      context(),
    );
    const result = await readTool.execute("unicode-read", { path: "resources/a\u00a0b.md" });
    expect(result.content).toContainEqual(
      expect.objectContaining({ type: "text", text: "Unicode path" }),
    );
    await writeTool.execute("at-write", { path: "@resources/new.md", content: "cloud" });
    expect(gateway.heads().find((file) => file.path === "resources/new.md")?.text).toBe("cloud");
    await writeTool.execute("dot-write", { path: "./resources/dot.md", content: "relative cloud" });
    expect(gateway.heads().find((file) => file.path === "resources/dot.md")?.text).toBe(
      "relative cloud",
    );
    await tool("ls").execute("list-root", { path: "." });
    await expect(
      readTool.execute("private", { path: "@.magister/library-v1/cache.json" }),
    ).rejects.toThrow("private runtime state");
  });
  it("holds one context snapshot while a newer materialization waits", async () => {
    gateway.put("resources/a.md", "old-a");
    gateway.put("resources/b.md", "old-b");
    await runtime.admit();
    let release!: () => void;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const snapshot = runtime.readSnapshot(async () => {
      const first = await fs.readFile(path.join(workspace, "resources/a.md"), "utf8");
      started();
      await held;
      return [first, await fs.readFile(path.join(workspace, "resources/b.md"), "utf8")];
    });
    await ready;
    gateway.put("resources/a.md", "new-a");
    gateway.put("resources/b.md", "new-b");
    let installed = false;
    const install = new LibraryRuntime(workspace, gateway, identity).admit().then(() => {
      installed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(installed).toBe(false);
    release();
    expect(await snapshot).toEqual(["old-a", "old-b"]);
    await install;
    expect(await fs.readFile(path.join(workspace, "resources/b.md"), "utf8")).toBe("new-b");
  });
  it("persists activation even when the first capability acknowledgement fails", async () => {
    await freshVolume();
    const request = gateway.request;
    vi.spyOn(gateway, "request").mockImplementation(async (method, endpoint, values) => {
      if (endpoint === "/capabilities") throw new LibraryHttpError(503, {});
      return request(method, endpoint, values);
    });
    // The acknowledgement is only a cutover precondition; it never fails a turn.
    await expect(runtime.admit()).resolves.toBe(true);
    vi.spyOn(gateway, "request").mockRejectedValue(new LibraryHttpError(404, {}));
    await expect(
      read("unrelated.txt", new LibraryRuntime(workspace, gateway, identity)),
    ).rejects.toThrow("404");
    expect(localCalls).not.toHaveBeenCalled();
  });
  it("uses the real ordinary read/write/edit tools without a model export step", async () => {
    const writeTool = runtime.wrap(
      createWriteTool(workspace) as unknown as AnyAgentTool,
      context(),
    );
    const readTool = runtime.wrap(createReadTool(workspace) as unknown as AnyAgentTool, context());
    const editTool = runtime.wrap(createEditTool(workspace) as unknown as AnyAgentTool, context());
    await writeTool.execute("native-write", {
      path: "resources/native.md",
      content: "native text",
    });
    const result = await readTool.execute("native-read", { path: "resources/native.md" });
    expect(result.content).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "text", text: "native text" })]),
    );
    await editTool.execute("native-edit", {
      path: "resources/native.md",
      oldText: "native",
      newText: "cloud",
    });
    expect(gateway.heads()[0].text).toBe("cloud text");
    expect((await fs.stat(path.join(workspace, "resources"))).mode & 0o050).toBe(0o050);
  });
  it("leases shadow mutations and settles a failure that changed nothing", async () => {
    await freshVolume();
    gateway.state.mode = "shadow";
    await runtime.admit();
    const request = vi.spyOn(gateway, "request");
    await write("legacy.txt", "ok", "known-local");
    expect(
      request.mock.calls.some((call) => call[1] === "/legacy-writes/legacy-lease/complete"),
    ).toBe(true);
    request.mockClear();
    const broken = runtime.wrap(
      {
        name: "write",
        label: "write",
        description: "",
        parameters: Type.Object({}),
        execute: async () => {
          throw new Error("uncertain partial mutation");
        },
      },
      context(),
    );
    await expect(broken.execute("uncertain-local", { path: "legacy.txt" })).rejects.toThrow(
      "uncertain partial",
    );
    expect(request.mock.calls.some((call) => call[1] === "/legacy-writes")).toBe(true);
    // Bytes unchanged by a thrown tool: nothing happened, so the lease settles.
    expect(gateway.completions.at(-1)).toMatchObject({ outcome: "no_effect" });
  });
  it("binds capability acknowledgements to machine, release and epoch", async () => {
    runtime = new LibraryRuntime(workspace, gateway, identity);
    const request = vi.spyOn(gateway, "request");
    await runtime.admit();
    expect(request.mock.calls.find((call) => call[1] === "/capabilities")?.[2]).toMatchObject({
      ...identity,
      epoch: 1,
      capabilities: ["library_files_v1"],
    });
    gateway.state.epoch = 2;
    await runtime.admit();
    expect(request.mock.calls.filter((call) => call[1] === "/capabilities")).toHaveLength(2);
  });
  it("preserves legacy local tools", async () => {
    await freshVolume();
    gateway.state.mode = "legacy";
    await write("draft.txt", "local");
    expect(await fs.readFile(path.join(workspace, "draft.txt"), "utf8")).toBe("local");
    expect(gateway.commits).toHaveLength(0);
  });
  it("commits normal writes and exact edits through cloud, requiring the revision actually read", async () => {
    await write("resources/draft.md", "hello");
    expect(localCalls).not.toHaveBeenCalled();
    await expect(write("resources/draft.md", "blind", "blind")).rejects.toThrow(
      "precondition_required",
    );
    await read("resources/draft.md");
    await tool("edit").execute("edit", {
      path: "resources/draft.md",
      oldText: "hello",
      newText: "world",
    });
    expect(await fs.readFile(path.join(workspace, "resources/draft.md"), "utf8")).toBe("world");
    expect(gateway.commits).toHaveLength(2);
    expect(gateway.commits[1].changes[0]).toMatchObject({
      kind: "replace",
      expected_revision: gateway.commits.length ? gateway.revisions[0].revision_id : "",
    });
  });
  it("saves a new folder an agent names to the Library, at that path", async () => {
    await write("competitor-profiles/acme.md", "profile", "new-folder");
    expect(localCalls).not.toHaveBeenCalled();
    expect(gateway.commits[0].changes[0]).toMatchObject({
      kind: "create",
      path: "competitor-profiles/acme.md",
      expected_absent: true,
    });
    expect(gateway.heads().map((file) => file.path)).toContain("competitor-profiles/acme.md");
    // The skill reads back what it saved, from where it saved it.
    expect(await fs.readFile(path.join(workspace, "competitor-profiles/acme.md"), "utf8")).toBe(
      "profile",
    );
    await read("competitor-profiles/acme.md");
    await tool("edit").execute("edit-new-folder", {
      path: "competitor-profiles/acme.md",
      oldText: "profile",
      newText: "updated",
    });
    expect(gateway.commits[1].changes[0]).toMatchObject({ kind: "replace" });
    expect(await fs.readFile(path.join(workspace, "competitor-profiles/acme.md"), "utf8")).toBe(
      "updated",
    );
    await write("notes.md", "at the root", "new-root-file");
    expect(gateway.heads().map((file) => file.path)).toContain("notes.md");
  });
  it.each([
    "tmp/scratch.txt",
    "temp/scratch.txt",
    "node_modules/pkg/index.js",
    "campaign/__pycache__/x.pyc",
    "campaign/venv/bin/x",
    "campaign/tmp/draft.txt",
    ".agents/product-marketing.md",
    "campaign/.cache/x",
    "USER.md",
    "PROJECT.md",
    "HEARTBEAT.md",
    "product-marketing-context.md",
    "memory.archive/USER.md",
    "memory/2026-11-04.md",
    "skills/mine/SKILL.md",
    "hooks/mine/handler.js",
  ])("keeps %s on the machine, with no Library commit", async (target) => {
    await fs.mkdir(path.dirname(path.join(workspace, target)), { recursive: true });
    await write(target, "local", `local-${target}`);
    expect(localCalls).toHaveBeenCalledWith("write");
    expect(await fs.readFile(path.join(workspace, target), "utf8")).toBe("local");
    expect(gateway.commits).toHaveLength(0);
  });
  it.each(["INTEGRATIONS.md", "WORKFLOWS.md"])(
    "refuses a write to %s, which its Gateway writer keeps current on the volume",
    async (target) => {
      await fs.writeFile(path.join(workspace, target), "from the Gateway");
      await expect(write(target, "from the agent", `refused-${target}`)).rejects.toThrow(
        `managed_file: ${target}`,
      );
      expect(await fs.readFile(path.join(workspace, target), "utf8")).toBe("from the Gateway");
      expect(gateway.commits).toHaveLength(0);
      // Reading it is ordinary, and no Library entry stands behind it.
      expect((await read(target)).content[0]).toMatchObject({ text: "from the Gateway" });
    },
  );
  it("does not let a patch mix a new Library folder with a machine-local path", async () => {
    const stage = vi.fn(async () => []);
    await expect(
      tool("apply_patch", { paths: ["competitor-profiles/a.md", "USER.md"], stage }).execute(
        "patch-mixed-new",
        { input: "mixed" },
      ),
    ).rejects.toThrow("mix");
    expect(stage).not.toHaveBeenCalled();
    expect(gateway.commits).toHaveLength(0);
  });
  it("cannot write through a symlink into a new Library folder", async () => {
    await fs.mkdir(path.join(workspace, "competitor-profiles"));
    await fs.symlink(path.join(workspace, "competitor-profiles"), path.join(workspace, "alias"));
    const native = runtime.wrap(createWriteTool(workspace) as unknown as AnyAgentTool, context());
    await expect(
      native.execute("alias-new-folder", { path: "alias/x.md", content: "bad" }),
    ).rejects.toThrow("aliases");
    await expect(fs.stat(path.join(workspace, "competitor-profiles/x.md"))).rejects.toThrow();
    expect(gateway.commits).toHaveLength(0);
  });
  it("moves and trashes a read Library file through hosted tools", async () => {
    // Hosted models have no apply_patch and exec cannot write the workspace,
    // so these are the only way an agent renames or removes a Library file.
    await write("resources/brief.md", "body");
    const move = runtime.fileTool("move_file", { sessionId: "session" });
    await expect(
      move.execute("move-unread", {
        path: "resources/brief.md",
        destination: "resources/approved.md",
      }),
    ).rejects.toThrow("precondition_required");
    await read("resources/brief.md");
    await move.execute("move", {
      path: "resources/brief.md",
      destination: "resources/approved.md",
    });
    expect(gateway.commits.at(-1)?.changes[0]).toMatchObject({
      kind: "move",
      path: "resources/approved.md",
    });
    expect(await fs.readFile(path.join(workspace, "resources/approved.md"), "utf8")).toBe("body");
    await expect(fs.access(path.join(workspace, "resources/brief.md"))).rejects.toThrow();
    await read("resources/approved.md");
    for (const destination of ["../outside.md", "PLAN.md", "resources/approved.md"])
      await expect(
        move.execute(`bad-${destination}`, { path: "resources/approved.md", destination }),
      ).rejects.toThrow("invalid_path");
    // Unregistered local bytes and a trashed entry both keep their path.
    await fs.writeFile(path.join(workspace, "resources/local.md"), "unregistered");
    await expect(
      move.execute("onto-local", {
        path: "resources/approved.md",
        destination: "resources/local.md",
      }),
    ).rejects.toThrow("unregistered local bytes");
    gateway.put("resources/old.md", "old");
    await read("resources/old.md");
    await runtime
      .fileTool("trash_file", { sessionId: "session" })
      .execute("trash-old", { path: "resources/old.md" });
    await expect(
      move.execute("onto-trashed", {
        path: "resources/approved.md",
        destination: "resources/old.md",
      }),
    ).rejects.toThrow("already exists");
    await read("resources/approved.md");
    await runtime
      .fileTool("trash_file", { sessionId: "session" })
      .execute("trash", { path: "resources/approved.md" });
    expect(gateway.commits.at(-1)?.changes[0]).toMatchObject({ kind: "trash" });
    await expect(fs.access(path.join(workspace, "resources/approved.md"))).rejects.toThrow();
  });
  it("applies the edit tool's edits array against the revision read", async () => {
    // Lane hazelib, 2026-10-29: the agent's edit in this form failed with
    // "Exact oldText and newText are required" and it overwrote the file.
    await write("resources/brief.md", "TOKEN=two\nkeep\nend");
    await read("resources/brief.md");
    await tool("edit").execute("edit-array", {
      path: "resources/brief.md",
      edits: [
        { oldText: "end", newText: "END" },
        { oldText: "TOKEN=two", newText: "TOKEN=three" },
      ],
    });
    expect(gateway.heads()[0].text).toBe("TOKEN=three\nkeep\nEND");
    await read("resources/brief.md");
    await expect(
      tool("edit").execute("edit-overlap", {
        path: "resources/brief.md",
        edits: [
          { oldText: "TOKEN=three", newText: "a" },
          { oldText: "three\nkeep", newText: "b" },
        ],
      }),
    ).rejects.toThrow("overlap");
  });
  it("edits a file again after the session's own write or edit, without a reread", async () => {
    const edit = (id: string, oldText: string, newText: string) =>
      tool("edit").execute(id, { path: "resources/script.md", oldText, newText });
    await write("resources/script.md", "one two three");
    await edit("own-write", "one", "1");
    await edit("own-edit", "two", "2");
    expect(gateway.heads()[0].text).toBe("1 2 three");
    // Knowing its own edit is not a read of the whole file: replacing it still needs one.
    await expect(write("resources/script.md", "blind", "blind")).rejects.toThrow(
      "precondition_required",
    );
    // Another writer's change still has to be read first.
    gateway.put("resources/script.md", "1 2 three four");
    await expect(edit("other-writer", "three", "3")).rejects.toThrow("precondition_required");
    expect(gateway.heads()[0].text).toBe("1 2 three four");
    await read("resources/script.md");
    await edit("after-read", "three", "3");
    await edit("after-read-again", "four", "4");
    expect(gateway.heads()[0].text).toBe("1 2 3 4");
    gateway.put("resources/script.md", "1 2 3 4 five");
    await expect(edit("other-writer-2", "five", "5")).rejects.toThrow("conflict");
    await expect(write("resources/script.md", "blind", "blind-2")).rejects.toThrow("conflict");
  });
  it("does not advance observations when another writer refreshes the cache", async () => {
    gateway.put("resources/draft.md", "one");
    await read("resources/draft.md");
    gateway.put("resources/draft.md", "two");
    await expect(write("resources/draft.md", "overwrite")).rejects.toThrow("conflict");
    expect(await fs.readFile(path.join(workspace, "resources/draft.md"), "utf8")).toBe("two");
    await read("resources/draft.md");
    await write("resources/draft.md", "three", "new-call");
    expect(gateway.heads()[0].text).toBe("three");
  });
  it("replays the persisted request after a lost reply and never installs an old receipt over a newer revision", async () => {
    gateway.loseCommitReply = true;
    await expect(write("resources/draft.md", "first")).rejects.toThrow("connection lost");
    gateway.put("resources/draft.md", "newer");
    const restarted = new LibraryRuntime(workspace, gateway, identity);
    const result = await write("resources/draft.md", "first", "write", restarted);
    expect(result.details).toMatchObject({ status: "committed", sequence: 1 });
    expect(gateway.commits).toHaveLength(1);
    expect(await fs.readFile(path.join(workspace, "resources/draft.md"), "utf8")).toBe("newer");
    await expect(write("resources/draft.md", "changed retry", "write", restarted)).rejects.toThrow(
      "operation_key_reused",
    );
  });
  it("rejects a whole mixed-root or source-owned patch before any local or cloud mutation", async () => {
    gateway.put("resources/draft.md", "old");
    gateway.put("BRAND.md", "brand", "managed");
    const stage = vi.fn(async () => []);
    await expect(
      tool("apply_patch", { paths: ["tmp/scratch.txt", "resources/draft.md"], stage }).execute(
        "patch",
        { input: "mixed" },
      ),
    ).rejects.toThrow("mix");
    expect(stage).not.toHaveBeenCalled();
    await read("resources/draft.md");
    await expect(
      tool("apply_patch", { paths: ["resources/draft.md", "BRAND.md"], stage }).execute("patch2", {
        input: "managed",
      }),
    ).rejects.toThrow("managed_file");
    expect(gateway.commits).toHaveLength(0);
    expect(localCalls.mock.calls.filter(([name]) => name !== "read")).toHaveLength(0);
  });
  it("stages a complete multi-file patch before committing and supports atomic move plus replace", async () => {
    gateway.put("resources/a.md", "one\n");
    gateway.put("resources/b.md", "two\n");
    await read("resources/a.md");
    await read("resources/b.md");
    const failing: WorkspacePatchPlan = {
      paths: ["resources/a.md", "resources/b.md"],
      stage: async (reader) => {
        await reader("resources/a.md");
        throw new Error("second hunk mismatch");
      },
    };
    await expect(
      tool("apply_patch", failing).execute("bad-patch", { input: "bad" }),
    ).rejects.toThrow("second hunk");
    expect(gateway.commits).toHaveLength(0);
    const plan: WorkspacePatchPlan = {
      paths: ["resources/a.md", "resources/new.md", "resources/b.md"],
      stage: async () => [
        { kind: "update", path: "resources/a.md", text: "edited\n", movePath: "resources/new.md" },
        { kind: "delete", path: "resources/b.md" },
      ],
    };
    await tool("apply_patch", plan).execute("good-patch", { input: "good" });
    expect(gateway.commits).toHaveLength(1);
    expect(gateway.commits[0].changes.map((change) => change.kind)).toEqual([
      "replace",
      "move",
      "trash",
    ]);
    expect(await fs.readFile(path.join(workspace, "resources/new.md"), "utf8")).toBe("edited\n");
    await expect(fs.stat(path.join(workspace, "resources/a.md"))).rejects.toThrow();
    await expect(fs.stat(path.join(workspace, "resources/b.md"))).rejects.toThrow();
  });
  it("fails closed on unavailable, regressed or pending state after activation", async () => {
    gateway.put("resources/a.md", "current");
    await read("resources/a.md");
    localCalls.mockClear();
    gateway.unavailable = true;
    await expect(
      read("resources/a.md", new LibraryRuntime(workspace, gateway, identity)),
    ).rejects.toThrow("503");
    gateway.unavailable = false;
    gateway.state.mode = "legacy";
    await expect(read("resources/a.md")).rejects.toThrow("cannot fall back");
    gateway.state.mode = "active";
    gateway.state.coverage.complete = false;
    await expect(runtime.admit()).rejects.toThrow("publication_pending");
    gateway.state.coverage.complete = true;
    // A background view publishing (a plan re-render) no longer fails turns:
    // /context-ready already publishes the required context or fails closed.
    gateway.state.publication.pending = 1;
    await expect(runtime.admit()).resolves.toBe(true);
    expect(localCalls).not.toHaveBeenCalled();
  });
  it("rejects symlink targets without touching the destination", async () => {
    await fs.mkdir(path.join(workspace, "resources"));
    await fs.symlink(os.tmpdir(), path.join(workspace, "resources", "escape"));
    await expect(write("resources/escape/owned.txt", "bad")).rejects.toThrow("symlink");
    expect(gateway.commits).toHaveLength(0);
  });
  it("rejects local aliases into managed roots, including nonexistent leaves", async () => {
    gateway.put("resources/a.md", "original");
    await runtime.admit();
    await fs.symlink(path.join(workspace, "resources"), path.join(workspace, "alias"));
    const native = runtime.wrap(createWriteTool(workspace) as unknown as AnyAgentTool, context());
    await expect(
      native.execute("alias-old", { path: "alias/a.md", content: "bad" }),
    ).rejects.toThrow("aliases");
    await expect(
      native.execute("alias-new", { path: "alias/new.md", content: "bad" }),
    ).rejects.toThrow("aliases");
    expect(await fs.readFile(path.join(workspace, "resources/a.md"), "utf8")).toBe("original");
    await expect(fs.stat(path.join(workspace, "resources/new.md"))).rejects.toThrow();
    expect(gateway.commits).toHaveLength(0);
  });
  it("recovers a partially installed changeset before admitting a read", async () => {
    gateway.put("resources/a.md", "old-a");
    gateway.put("resources/b.md", "old-b");
    await runtime.admit();
    gateway.put("resources/a.md", "new-a");
    gateway.put("resources/b.md", "new-b");
    const rename = fs.rename.bind(fs);
    let fail = true;
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (String(to).endsWith("resources/b.md") && fail) {
        fail = false;
        throw new Error("simulated crash during install");
      }
      return rename(from, to);
    });
    await expect(runtime.admit()).rejects.toThrow("simulated crash");
    const persisted = await runtime.store.cache();
    expect(persisted?.sequence).toBe(2);
    gateway.put("resources/a.md", "newest-a");
    await new LibraryRuntime(workspace, gateway, identity).admit();
    expect((await runtime.store.cache())?.sequence).toBe(5);
    expect(await fs.readFile(path.join(workspace, "resources/a.md"), "utf8")).toBe("newest-a");
    expect(await fs.readFile(path.join(workspace, "resources/b.md"), "utf8")).toBe("new-b");
  });
  it("allows shared readers while excluding a writer, and releases a crashed process lock", async () => {
    const directory = path.join(workspace, "lock-proof");
    await withLibraryLock(directory, "exclusive", async () => {});
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    let readStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      readStarted = resolve;
    });
    const reader = withLibraryLock(directory, "shared", async () => {
      readStarted();
      await barrier;
    });
    await started;
    await withLibraryLock(directory, "shared", async () => {});
    let writerEntered = false;
    const writer = withLibraryLock(directory, "exclusive", async () => {
      writerEntered = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(writerEntered).toBe(false);
    release();
    await reader;
    await writer;
    const child = spawn(
      process.execPath,
      [
        "-e",
        "const {DatabaseSync}=require('node:sqlite'); const db=new DatabaseSync(process.argv[1]); db.exec('BEGIN EXCLUSIVE'); console.log('locked'); setInterval(()=>{},1000)",
        path.join(directory, "lock.sqlite"),
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    try {
      await once(child.stdout!, "data");
      let admitted = false;
      const waiting = withLibraryLock(directory, "shared", async () => {
        admitted = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(admitted).toBe(false);
      child.kill("SIGKILL");
      await once(child, "exit");
      await waiting;
      expect(admitted).toBe(true);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  });
});

describe("review fixes (PR 2210)", () => {
  it("L1: a never-activated brand runs every hosted tool locally whatever the Library routes answer", async () => {
    await freshVolume();
    gateway.state.mode = "legacy";
    await fs.writeFile(path.join(workspace, "notes.txt"), "local");
    const plan: WorkspacePatchPlan = { paths: ["notes.txt"], stage: async () => [] };
    const failures = [
      new LibraryHttpError(500, {}),
      new LibraryHttpError(401, {}),
      new LibraryHttpError(409, {}),
      new Error("The operation was aborted due to timeout"),
    ];
    for (const failure of failures) {
      const fresh = new LibraryRuntime(workspace, gateway, identity);
      const request = vi.spyOn(gateway, "request").mockRejectedValue(failure);
      await expect(fresh.admit()).resolves.toBe(false);
      await expect(fresh.readSnapshot(async () => "context")).resolves.toBe("context");
      await fresh.writeLegacyProjection(async () => {});
      localCalls.mockClear();
      request.mockClear();
      for (const name of hostedTools)
        await tool(name, plan, fresh).execute(`${name}-call`, {
          path: "notes.txt",
          content: "local",
          input: "patch",
        });
      expect(localCalls.mock.calls.map((call) => call[0])).toEqual(hostedTools);
      expect(request).not.toHaveBeenCalled();
      request.mockRestore();
    }
    // Nothing of the new runtime is created on a legacy brand's volume.
    await expect(fs.stat(path.join(workspace, ".magister"))).rejects.toThrow("ENOENT");
  });
  it("L1: tool calls on a never-enrolled brand make no Library calls and acknowledge nothing", async () => {
    await freshVolume();
    gateway.state.mode = "legacy";
    const request = vi.spyOn(gateway, "request");
    await expect(runtime.admit()).resolves.toBe(false);
    expect(request.mock.calls.map((call) => call[1])).toEqual(["/state"]);
    request.mockClear();
    await write("draft.txt", "x", "legacy-write");
    await read("draft.txt");
    await tool("edit").execute("legacy-edit", { path: "draft.txt" });
    expect(request).not.toHaveBeenCalled();
    expect(gateway.leases).toHaveLength(0);
  });
  it("L1: a hung discovery is bounded and the turn proceeds on legacy storage", async () => {
    await freshVolume();
    runtime.discoveryTimeoutMs = 50;
    const request = vi.spyOn(gateway, "request").mockImplementation(() => new Promise(() => {}));
    await expect(runtime.admit()).resolves.toBe(false);
    // Backed off: the next turns do not wait again...
    request.mockClear();
    await expect(runtime.admit()).resolves.toBe(false);
    expect(request).not.toHaveBeenCalled();
    // ...but the Gateway's own reconcile call (after a cutover) is never refused.
    request.mockRestore();
    await expect(runtime.admit({ fromGateway: true })).resolves.toBe(true);
  }, 2_000);
  it("L1: a refused capability acknowledgement never fails an enrolled turn", async () => {
    for (const mode of ["active", "shadow"] as const) {
      await freshVolume();
      gateway.state.mode = mode;
      const original = gateway.request;
      const request = vi
        .spyOn(gateway, "request")
        .mockImplementation(async (method, endpoint, values) => {
          if (endpoint === "/capabilities")
            throw new LibraryHttpError(409, { detail: { code: "conflict" } });
          return original(method, endpoint, values);
        });
      await expect(runtime.admit()).resolves.toBe(mode === "active");
      await expect(read("unrelated.txt").catch(() => "local-miss")).resolves.toBeDefined();
      request.mockRestore();
    }
  });

  it("L2: settles every shadow write lease with its real outcome, including a failed edit", async () => {
    await freshVolume();
    gateway.state.mode = "shadow";
    await expect(runtime.admit()).resolves.toBe(false);
    await fs.writeFile(path.join(workspace, "brief.md"), "hello world\n");
    const editTool = runtime.wrap(createEditTool(workspace) as unknown as AnyAgentTool, context());
    await expect(
      editTool.execute("bad-edit", {
        path: "brief.md",
        edits: [{ oldText: "absent", newText: "x" }],
      }),
    ).rejects.toThrow();
    await editTool.execute("good-edit", {
      path: "brief.md",
      edits: [{ oldText: "hello", newText: "hi" }],
    });
    await write("brief.md", "hi world\n", "same-bytes");
    const partial = runtime.wrap(
      {
        name: "write",
        label: "write",
        description: "",
        parameters: Type.Object({}),
        execute: async () => {
          await fs.writeFile(path.join(workspace, "brief.md"), "half");
          throw new Error("disk full");
        },
      },
      context(),
    );
    await expect(partial.execute("partial", { path: "brief.md" })).rejects.toThrow("disk full");
    // Changed bytes then a throw is unknown: that fourth lease stays open.
    expect(gateway.leases).toHaveLength(4);
    expect(gateway.completions.map((call) => call.outcome)).toEqual([
      "no_effect",
      "completed",
      "no_effect",
    ]);
    // Every attempt uses a fresh operation id, even a retry of one tool call.
    await write("brief.md", "retry\n", "same-bytes");
    const ids = gateway.leases.map((lease) => lease.operation_id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("C4: catch-up installs only each file's newest revision", async () => {
    gateway.put("resources/a.md", "v1");
    await runtime.admit();
    for (let version = 2; version <= 6; version++) gateway.put("resources/a.md", `v${version}`);
    const request = vi.spyOn(gateway, "request");
    await runtime.admit();
    expect(request.mock.calls.filter((call) => call[1] === "/read")).toHaveLength(1);
    expect(await fs.readFile(path.join(workspace, "resources/a.md"), "utf8")).toBe("v6");
  });
  it("C4: a new epoch forces a full resync from a snapshot", async () => {
    gateway.put("resources/old.md", "old");
    gateway.put("resources/kept.md", "kept");
    await runtime.admit();
    // A reset/restore starts a new epoch whose history restarts below our cursor.
    gateway.revisions = [];
    gateway.state.sequence = 0;
    gateway.state.epoch = 2;
    gateway.put("resources/new.md", "new");
    await expect(runtime.admit()).resolves.toBe(true);
    expect(await fs.readFile(path.join(workspace, "resources/new.md"), "utf8")).toBe("new");
    await expect(fs.stat(path.join(workspace, "resources/old.md"))).rejects.toThrow("ENOENT");
    await expect(fs.stat(path.join(workspace, "resources/kept.md"))).rejects.toThrow("ENOENT");
  });
  it("C4: an invalid_sequence cursor falls back to a full resync", async () => {
    gateway.put("resources/a.md", "one");
    await runtime.admit();
    gateway.put("resources/a.md", "two");
    const original = gateway.request;
    const request = vi
      .spyOn(gateway, "request")
      .mockImplementation(async (method, endpoint, values) => {
        if (endpoint === "/manifest" && values?.since_sequence !== undefined)
          throw new LibraryHttpError(500, { message: "invalid_sequence" });
        return original(method, endpoint, values);
      });
    await expect(runtime.admit()).resolves.toBe(true);
    expect(
      request.mock.calls.some(
        (call) => call[1] === "/manifest" && call[2]?.since_sequence === undefined,
      ),
    ).toBe(true);
    expect(await fs.readFile(path.join(workspace, "resources/a.md"), "utf8")).toBe("two");
  });
  it("C4: bounds the exclusive lock during a large catch-up and keeps downloaded progress", async () => {
    for (let index = 0; index < 24; index++) gateway.put(`resources/f${index}.md`, `file ${index}`);
    const original = gateway.request;
    let inFlight = 0;
    let peak = 0;
    let reads = 0;
    vi.spyOn(gateway, "request").mockImplementation(async (method, endpoint, values) => {
      if (endpoint === "/read") {
        reads++;
        peak = Math.max(peak, ++inFlight);
        await sleep(60);
        inFlight--;
      }
      return original(method, endpoint, values);
    });
    runtime.store.catchUpBudgetMs = 100;
    const started = Date.now();
    await expect(runtime.admit()).rejects.toThrow("publication_pending");
    expect(Date.now() - started).toBeLessThan(500);
    await sleep(150); // downloads already in flight land as immutable objects
    runtime.store.catchUpBudgetMs = 10_000;
    await expect(runtime.admit()).resolves.toBe(true);
    expect(reads).toBe(24);
    expect(peak).toBeGreaterThan(1);
    expect(await fs.readFile(path.join(workspace, "resources/f23.md"), "utf8")).toBe("file 23");
  });

  it("C5: recovery keeps unrelated turns working and refuses only Library files", async () => {
    gateway.put("resources/a.md", "cloud");
    await runtime.admit();
    await fs.writeFile(path.join(workspace, "notes.txt"), "local");
    gateway.state.mode = "recovery";
    await expect(runtime.admit()).resolves.toBe(false);
    // The Gateway admits a recovery turn only on this explicit answer.
    await expect(runtime.admissionMode({ fromGateway: true })).resolves.toBe("recovery");
    await expect(runtime.readSnapshot(async () => "context")).resolves.toBe("context");
    expect((await read("notes.txt")).content[0]).toMatchObject({ text: "local" });
    await expect(read("resources/a.md")).rejects.toThrow("temporarily_unavailable");
    await expect(write("resources/a.md", "x", "recovery-write")).rejects.toThrow(
      "temporarily_unavailable",
    );
    await expect(write("MEMORY.md", "x", "recovery-memory")).rejects.toThrow(
      "temporarily_unavailable",
    );
    await expect(
      runtime.fileTool("trash_file", { sessionId: "session" }).execute("trash", {
        path: "resources/a.md",
      }),
    ).rejects.toThrow("temporarily_unavailable");
    await expect(
      runtime.promote({ attempt_id: "a", destination_path: "resources/x.md", sha256: digest("x") }),
    ).rejects.toThrow("temporarily_unavailable");
    expect(gateway.commits).toHaveLength(0);
  });

  it("C5: a replaced volume in recovery refuses writes to every Library path, whatever its cache says", async () => {
    // Backfilled Library file outside resources/: an empty local cache cannot know it.
    gateway.put("campaigns/launch.md", "cloud copy");
    const replaced = await freshVolume();
    await fs.mkdir(path.join(workspace, "campaigns"));
    await fs.writeFile(path.join(workspace, "campaigns/launch.md"), "legacy bytes");
    gateway.state.mode = "recovery";
    await expect(replaced.admit()).resolves.toBe(false);
    await expect(write("campaigns/launch.md", "lost edit", "recovery-backfilled")).rejects.toThrow(
      "temporarily_unavailable",
    );
    await expect(
      tool("edit").execute("recovery-edit", { path: "campaigns/launch.md" }),
    ).rejects.toThrow("temporarily_unavailable");
    expect(await fs.readFile(path.join(workspace, "campaigns/launch.md"), "utf8")).toBe(
      "legacy bytes",
    );
    expect(localCalls).not.toHaveBeenCalledWith("write");
    // Paths outside the Library keep working.
    await fs.mkdir(path.join(workspace, "tmp"));
    await write("tmp/scratch.txt", "local", "recovery-local");
    expect(await fs.readFile(path.join(workspace, "tmp/scratch.txt"), "utf8")).toBe("local");
    // If the Library's paths cannot be listed, recovery refuses every write.
    replaced.recoveryListingTtlMs = 0;
    const original = gateway.request;
    vi.spyOn(gateway, "request").mockImplementation(async (method, endpoint, values) => {
      if (endpoint === "/manifest") throw new LibraryHttpError(503, {});
      return original(method, endpoint, values);
    });
    await expect(write("tmp/scratch.txt", "x", "recovery-unlisted")).rejects.toThrow(
      "temporarily_unavailable",
    );
    expect(gateway.commits).toHaveLength(0);
  });
  it("C5: recovery refuses a write through a local link that lands on a Library path", async () => {
    gateway.put("resources/report.md", "cloud copy");
    const replaced = await freshVolume();
    await fs.mkdir(path.join(workspace, "resources"), { recursive: true });
    await fs.writeFile(path.join(workspace, "resources/report.md"), "legacy bytes");
    await fs.mkdir(path.join(workspace, "tmp"));
    await fs.symlink(path.join(workspace, "resources"), path.join(workspace, "tmp/alias"));
    gateway.state.mode = "recovery";
    await expect(replaced.admit()).resolves.toBe(false);
    await expect(write("tmp/alias/report.md", "lost edit", "recovery-alias")).rejects.toThrow(
      "temporarily_unavailable",
    );
    expect(await fs.readFile(path.join(workspace, "resources/report.md"), "utf8")).toBe(
      "legacy bytes",
    );
    expect(localCalls).not.toHaveBeenCalledWith("write");
  });
  it("refuses a link reached through a space the tool reads as a plain one, in recovery and active", async () => {
    gateway.put("resources/report.md", "cloud copy");
    const replaced = await freshVolume();
    await fs.mkdir(path.join(workspace, "resources"), { recursive: true });
    await fs.writeFile(path.join(workspace, "resources/report.md"), "legacy bytes");
    await fs.mkdir(path.join(workspace, "tmp"));
    await fs.symlink(path.join(workspace, "resources"), path.join(workspace, "tmp/my alias"));
    gateway.state.mode = "recovery";
    await expect(replaced.admit()).resolves.toBe(false);
    await expect(write("tmp/my\u00a0alias/report.md", "x", "recovery-space")).rejects.toThrow(
      "temporarily_unavailable",
    );
    gateway.state.mode = "active";
    await replaced.admit();
    await expect(write("tmp/my\u00a0alias/report.md", "x", "active-space")).rejects.toThrow(
      "invalid_path",
    );
    expect(localCalls).not.toHaveBeenCalledWith("write");
  });
  it("C5: recovery refuses a Library file named through a space the tool reads as a plain one", async () => {
    gateway.put("campaigns/my launch.md", "cloud copy");
    const replaced = await freshVolume();
    await fs.mkdir(path.join(workspace, "campaigns"));
    await fs.writeFile(path.join(workspace, "campaigns/my launch.md"), "stale local bytes");
    gateway.state.mode = "recovery";
    await expect(replaced.admit()).resolves.toBe(false);
    await expect(
      tool("read").execute("recovery-read-space", { path: "campaigns/my\u00a0launch.md" }),
    ).rejects.toThrow("temporarily_unavailable");
  });
  it("C5: recovery refuses local writes under publication roots before the path exists", async () => {
    const replaced = await freshVolume();
    gateway.state.mode = "recovery";
    await expect(replaced.admit()).resolves.toBe(false);
    // A publication may create these while recovery runs; a local copy would be
    // overwritten without notice when the brand returns to active.
    for (const target of [
      "audits/2026-10-audit.md",
      "data/ga4/sessions.csv",
      "data/pages/x/y.md",
      "plans/history/old-plan.md",
    ])
      await expect(write(target, "local", `recovery-${target}`)).rejects.toThrow(
        "temporarily_unavailable",
      );
    await expect(fs.stat(path.join(workspace, "audits"))).rejects.toThrow("ENOENT");
    await expect(fs.stat(path.join(workspace, "data"))).rejects.toThrow("ENOENT");
    await expect(fs.stat(path.join(workspace, "plans"))).rejects.toThrow("ENOENT");
    // A root that only resembles a publication folder is still not Library content to read.
    await fs.writeFile(path.join(workspace, "database-notes.txt"), "local");
    expect((await read("database-notes.txt")).content[0]).toMatchObject({ text: "local" });
  });
  it("C5: recovery refuses an agent's new file, which active would save to the Library", async () => {
    const replaced = await freshVolume();
    gateway.state.mode = "recovery";
    await expect(replaced.admit()).resolves.toBe(false);
    // Left on the volume it would be in no listing once the brand returns to active.
    await expect(write("competitor-profiles/acme.md", "local", "recovery-new")).rejects.toThrow(
      "temporarily_unavailable",
    );
    await fs.mkdir(path.join(workspace, "tmp"));
    await write("tmp/scratch.txt", "local", "recovery-scratch");
    expect(await fs.readFile(path.join(workspace, "tmp/scratch.txt"), "utf8")).toBe("local");
    expect(gateway.commits).toHaveLength(0);
  });
  it("C5: recovery reuses its Library path list for 30 s and never caches a failure", async () => {
    const replaced = await freshVolume();
    gateway.state.mode = "recovery";
    await replaced.admit();
    const original = gateway.request;
    let failManifest = false;
    const request = vi
      .spyOn(gateway, "request")
      .mockImplementation(async (method, endpoint, values) => {
        if (endpoint === "/manifest" && failManifest) throw new LibraryHttpError(503, {});
        return original(method, endpoint, values);
      });
    const listings = () => request.mock.calls.filter((call) => call[1] === "/manifest").length;
    await fs.mkdir(path.join(workspace, "tmp"));
    for (const id of ["one", "two", "three"]) await write("tmp/scratch.txt", id, `cached-${id}`);
    expect(listings()).toBe(1);
    replaced.recoveryListingTtlMs = 0;
    failManifest = true;
    await expect(write("tmp/scratch.txt", "x", "cached-failed")).rejects.toThrow(
      "temporarily_unavailable",
    );
    failManifest = false;
    replaced.recoveryListingTtlMs = 30_000;
    await write("tmp/scratch.txt", "four", "cached-retry");
    expect(listings()).toBe(3);
    await write("tmp/scratch.txt", "five", "cached-again");
    expect(listings()).toBe(3);
  });
  it("L1: caches a legacy answer for 60 s and a Gateway reconcile refreshes it", async () => {
    await freshVolume();
    gateway.state.mode = "legacy";
    const request = vi.spyOn(gateway, "request");
    const stateCalls = () => request.mock.calls.filter((call) => call[1] === "/state").length;
    await expect(runtime.admit()).resolves.toBe(false);
    await expect(runtime.admit()).resolves.toBe(false);
    expect(stateCalls()).toBe(1);
    // The Gateway calls when a brand enters shadow: enrollment is never delayed.
    gateway.state.mode = "shadow";
    await expect(runtime.admit({ fromGateway: true })).resolves.toBe(false);
    expect(stateCalls()).toBeGreaterThan(1);
    await expect(
      fs.stat(path.join(workspace, ".magister/library-v1/shadow.json")),
    ).resolves.toBeTruthy();
  });
  it("C6: matches edits through a BOM and CRLF and keeps the file's own encoding", async () => {
    gateway.put("resources/win.md", "﻿line one\r\nline two\r\n");
    await read("resources/win.md");
    await tool("edit").execute("crlf-edit", {
      path: "resources/win.md",
      edits: [{ oldText: "line one\nline two", newText: "first\nsecond" }],
    });
    expect(gateway.heads().find((file) => file.path === "resources/win.md")?.text).toBe(
      "﻿first\r\nsecond\r\n",
    );
  });
  it("C6: matches a mixed-line-ending file exactly", async () => {
    gateway.put("resources/mixed.md", "one\r\ntwo\nthree\r\n");
    await read("resources/mixed.md");
    await expect(
      tool("edit").execute("mixed-normalized", {
        path: "resources/mixed.md",
        edits: [{ oldText: "one\ntwo", newText: "x" }],
      }),
    ).rejects.toThrow("edit_text_not_found");
    await tool("edit").execute("mixed-exact", {
      path: "resources/mixed.md",
      edits: [{ oldText: "one\r\ntwo", newText: "1\r\n2" }],
    });
    expect(gateway.heads().find((file) => file.path === "resources/mixed.md")?.text).toBe(
      "1\r\n2\nthree\r\n",
    );
  });
  it("C6: reports text matching more than once as edit_text_ambiguous", async () => {
    gateway.put("resources/twice.md", "same\nsame\n");
    await read("resources/twice.md");
    await expect(
      tool("edit").execute("twice", { path: "resources/twice.md", oldText: "same", newText: "x" }),
    ).rejects.toThrow("edit_text_ambiguous");
  });
  it("C6: reports oldText missing from the file as not_found, not conflict", async () => {
    gateway.put("resources/plain.md", "alpha\n");
    await read("resources/plain.md");
    const attempt = tool("edit").execute("missing-edit", {
      path: "resources/plain.md",
      oldText: "omega",
      newText: "x",
    });
    await expect(attempt).rejects.toThrow(/^edit_text_not_found: /);
    expect(gateway.commits).toHaveLength(0);
  });
});

describe("the lock's queue (2026-11-22: sixteen tasks started at once)", () => {
  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  it("lets a waiting writer in before readers that came after it", async () => {
    const directory = path.join(workspace, "lock-order");
    const order: string[] = [];
    const firstIn = deferred();
    const releaseFirst = deferred();
    const first = withLibraryLock(directory, "shared", async () => {
      order.push("reader-1");
      firstIn.resolve();
      await releaseFirst.promise;
    });
    await firstIn.promise;
    const writer = withLibraryLock(directory, "exclusive", async () => {
      order.push("writer");
    });
    await sleep(20);
    // Overlapping readers used to keep a polling writer out for good.
    const second = withLibraryLock(directory, "shared", async () => {
      order.push("reader-2");
    });
    await sleep(20);
    expect(order).toEqual(["reader-1"]);
    releaseFirst.resolve();
    await Promise.all([first, writer, second]);
    expect(order).toEqual(["reader-1", "writer", "reader-2"]);
  });

  it("drops a writer that gave up, and lets the readers behind it in", async () => {
    const directory = path.join(workspace, "lock-timeout");
    const firstIn = deferred();
    const releaseFirst = deferred();
    const first = withLibraryLock(directory, "shared", async () => {
      firstIn.resolve();
      await releaseFirst.promise;
    });
    await firstIn.promise;
    const writer = withLibraryLock(directory, "exclusive", async () => {}, 50);
    const reader = withLibraryLock(directory, "shared", async () => "read");
    await expect(writer).rejects.toThrow("Library lock timed out");
    await expect(reader).resolves.toBe("read");
    releaseFirst.resolve();
    await first;
  });

  it("runs a holder's nested read under its own lock, and refuses an upgrade at once", async () => {
    const directory = path.join(workspace, "lock-nest");
    const inside = deferred();
    const proceed = deferred();
    const reader = withLibraryLock(directory, "shared", async () => {
      inside.resolve();
      await proceed.promise;
      // A writer is waiting now: a nested read must not queue behind it.
      const nested = await withLibraryLock(directory, "shared", async () => "nested", 200);
      await expect(withLibraryLock(directory, "exclusive", async () => {}, 200)).rejects.toThrow(
        "held for reading by this task",
      );
      return nested;
    });
    await inside.promise;
    const writer = withLibraryLock(directory, "exclusive", async () => "wrote");
    await sleep(20);
    proceed.resolve();
    await expect(reader).resolves.toBe("nested");
    await expect(writer).resolves.toBe("wrote");
  });

  it("queues work its holder left running after it returned", async () => {
    const directory = path.join(workspace, "lock-late");
    const order: string[] = [];
    let late!: Promise<void>;
    await withLibraryLock(directory, "exclusive", async () => {
      late = new Promise<void>((resolve, reject) => {
        setTimeout(() => {
          withLibraryLock(directory, "exclusive", async () => {
            order.push("late");
          }).then(resolve, reject);
        }, 30);
      });
    });
    const other = withLibraryLock(directory, "exclusive", async () => {
      order.push("other-start");
      await sleep(60);
      order.push("other-end");
    });
    await Promise.all([late, other]);
    expect(order).toEqual(["other-start", "other-end", "late"]);
  });
});

describe("a burst of turns (2026-11-22)", () => {
  function contextReadyCalls(gate?: Promise<void>) {
    let calls = 0;
    const original = gateway.request;
    gateway.request = (async (
      method: "GET" | "POST",
      endpoint: string,
      values?: Record<string, unknown>,
    ) => {
      if (endpoint === "/context-ready") {
        calls += 1;
        await gate;
      }
      return original(method, endpoint, values);
    }) as typeof gateway.request;
    return () => calls;
  }

  it("admits sixteen turns with at most two crossings, and each run setup reuses its own", async () => {
    const count = contextReadyCalls();
    const turns = Array.from({ length: 16 }, (_, index) => `turn-${index}`);
    const admitted = await Promise.all(
      turns.map((turnId) => runtime.admit({ fromGateway: true, turnId })),
    );
    expect(admitted.every(Boolean)).toBe(true);
    expect(count()).toBeLessThanOrEqual(2);
    const crossings = count();
    await Promise.all(turns.map((turnId) => runtime.admit({ turnId })));
    expect(count()).toBe(crossings);
  });

  it("serves turns that ask during a crossing with one crossing that starts after them", async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const count = contextReadyCalls(gate);
    const early = runtime.admit({ fromGateway: true, turnId: "early" });
    await vi.waitFor(() => expect(count()).toBe(1));
    const late = Promise.all([
      runtime.admit({ fromGateway: true, turnId: "late-1" }),
      runtime.admit({ fromGateway: true, turnId: "late-2" }),
    ]);
    await sleep(20);
    expect(count()).toBe(1);
    open();
    await expect(early).resolves.toBe(true);
    await expect(late).resolves.toEqual([true, true]);
    expect(count()).toBe(2);
  });

  it("does not fail a file read when a turn's publication fails", async () => {
    gateway.put("resources/a.md", "hello");
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const original = gateway.request;
    gateway.request = (async (
      method: "GET" | "POST",
      endpoint: string,
      values?: Record<string, unknown>,
    ) => {
      if (endpoint === "/context-ready") {
        await gate;
        throw new LibraryHttpError(503, { detail: { code: "publication_pending" } });
      }
      return original(method, endpoint, values);
    }) as typeof gateway.request;
    const turn = runtime.admit({ fromGateway: true, turnId: "turn-1" });
    const reading = read("resources/a.md");
    await sleep(20);
    open();
    await expect(turn).rejects.toThrow();
    const result = await reading;
    expect(JSON.stringify(result.content)).toContain("hello");
  });
});

describe("the burst fix, reviewed", () => {
  function gatedContextReady(fail: () => boolean) {
    let calls = 0;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const original = gateway.request;
    gateway.request = (async (
      method: "GET" | "POST",
      endpoint: string,
      values?: Record<string, unknown>,
    ) => {
      if (endpoint === "/context-ready") {
        calls += 1;
        await gate;
        if (fail()) {
          throw new LibraryHttpError(503, { detail: { code: "publication_pending" } });
        }
      }
      return original(method, endpoint, values);
    }) as typeof gateway.request;
    return { count: () => calls, open };
  }

  it("serves a run setup whose turn already crossed when another turn's crossing fails", async () => {
    await runtime.admit({ fromGateway: true, turnId: "crossed" });
    const crossing = gatedContextReady(() => true);
    const running = runtime.admit({ fromGateway: true, turnId: "other" });
    await vi.waitFor(() => expect(crossing.count()).toBe(1));
    // Both join the next pass: one needs a crossing, the other already has its own.
    const setup = runtime.admit({ turnId: "crossed" });
    const later = runtime.admit({ fromGateway: true, turnId: "later" });
    await sleep(20);
    crossing.open();
    await expect(running).rejects.toThrow();
    await expect(later).rejects.toThrow();
    await expect(setup).resolves.toBe(true);
  });

  it("runs a pass started inside a read hold outside that hold", async () => {
    let inside!: Promise<boolean>;
    await withLibraryLock(path.join(runtime.store.directory, "lock"), "shared", async () => {
      inside = runtime.admit({ turnId: "started-under-a-read" });
      await sleep(20);
    });
    await expect(inside).resolves.toBe(true);
  });

  it("stops a caller waiting after its own deadline, however long the pass ahead runs", async () => {
    runtime.admissionWaitMs = 50;
    const crossing = gatedContextReady(() => false);
    const first = runtime.admit({ fromGateway: true, turnId: "slow" });
    await vi.waitFor(() => expect(crossing.count()).toBe(1));
    await expect(runtime.admit({ fromGateway: true, turnId: "patient" })).rejects.toThrow(
      "Library lock timed out",
    );
    crossing.open();
    await expect(first).resolves.toBe(true);
  });

  it("ends a hold only after nested work started under it", async () => {
    const directory = path.join(workspace, "lock-drain");
    const order: string[] = [];
    await withLibraryLock(directory, "exclusive", async () => {
      void withLibraryLock(directory, "exclusive", async () => {
        order.push("nested-start");
        await sleep(50);
        order.push("nested-end");
      });
    });
    await withLibraryLock(directory, "exclusive", async () => {
      order.push("next");
    });
    expect(order).toEqual(["nested-start", "nested-end", "next"]);
  });

  it("frees its place in the queue when SQLite cannot roll back", async () => {
    const directory = path.join(workspace, "lock-rollback");
    const exec = DatabaseSync.prototype.exec;
    let failed = false;
    vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      if (sql === "ROLLBACK" && !failed) {
        failed = true;
        throw new Error("disk I/O error");
      }
      return exec.call(this, sql);
    });
    await expect(withLibraryLock(directory, "exclusive", async () => "first")).rejects.toThrow(
      "disk I/O error",
    );
    vi.restoreAllMocks();
    await expect(withLibraryLock(directory, "exclusive", async () => "next", 200)).resolves.toBe(
      "next",
    );
  });
});

describe("the burst fix, reviewed again", () => {
  it("takes a pass out of the lock's queue once every caller stopped waiting", async () => {
    runtime.admissionWaitMs = 50;
    const lockDir = path.join(runtime.store.directory, "lock");
    let states = 0;
    const original = gateway.request;
    gateway.request = (async (
      method: "GET" | "POST",
      endpoint: string,
      values?: Record<string, unknown>,
    ) => {
      if (endpoint === "/state") {
        states += 1;
      }
      return original(method, endpoint, values);
    }) as typeof gateway.request;
    let release!: () => void;
    const releaseHolder = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const holderIn = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const holder = withLibraryLock(lockDir, "shared", async () => {
      entered();
      await releaseHolder;
    });
    await holderIn;
    await expect(runtime.readSnapshot(async () => "read")).rejects.toThrow(
      "Library lock timed out",
    );
    await sleep(20);
    // Nobody waits for that pass: it no longer stands between a read and the holder.
    let readerIn = false;
    const reader = withLibraryLock(lockDir, "shared", async () => {
      readerIn = true;
    });
    await sleep(20);
    expect(readerIn).toBe(true);
    release();
    await Promise.all([holder, reader]);
    await sleep(20);
    expect(states).toBe(0);
  });

  it("does not serve a crossed run setup as active once its pass saw the Library leave active", async () => {
    await runtime.admit({ fromGateway: true, turnId: "crossed" });
    let calls = 0;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const original = gateway.request;
    gateway.request = (async (
      method: "GET" | "POST",
      endpoint: string,
      values?: Record<string, unknown>,
    ) => {
      if (endpoint === "/context-ready") {
        calls += 1;
        const call = calls;
        await gate;
        const answer = await original(method, endpoint, values);
        // The second crossing publishes as the brand goes into recovery.
        if (call === 2) {
          gateway.state.mode = "recovery";
        }
        return answer;
      }
      return original(method, endpoint, values);
    }) as typeof gateway.request;
    const running = runtime.admit({ fromGateway: true, turnId: "other" });
    await vi.waitFor(() => expect(calls).toBe(1));
    const setup = runtime.admit({ turnId: "crossed" });
    const later = runtime.admit({ fromGateway: true, turnId: "later" });
    await sleep(20);
    open();
    await expect(running).resolves.toBe(true);
    await expect(later).rejects.toThrow("Library state changed");
    await expect(setup).resolves.toBe(false);
  });
});

describe("the burst fix, reviewed a third time", () => {
  it("serves a crossed run setup when the read after another turn's crossing fails", async () => {
    await runtime.admit({ fromGateway: true, turnId: "crossed" });
    let crossings = 0;
    let failNextState = false;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const original = gateway.request;
    gateway.request = (async (
      method: "GET" | "POST",
      endpoint: string,
      values?: Record<string, unknown>,
    ) => {
      if (endpoint === "/context-ready") {
        crossings += 1;
        const call = crossings;
        await gate;
        const answer = await original(method, endpoint, values);
        // The read right after the second crossing fails once.
        if (call === 2) {
          failNextState = true;
        }
        return answer;
      }
      if (endpoint === "/state" && failNextState) {
        failNextState = false;
        throw new LibraryHttpError(502, {});
      }
      return original(method, endpoint, values);
    }) as typeof gateway.request;
    const running = runtime.admit({ fromGateway: true, turnId: "other" });
    await vi.waitFor(() => expect(crossings).toBe(1));
    const setup = runtime.admit({ turnId: "crossed" });
    const later = runtime.admit({ fromGateway: true, turnId: "later" });
    await sleep(20);
    open();
    await expect(running).resolves.toBe(true);
    await expect(later).rejects.toThrow();
    await expect(setup).resolves.toBe(true);
  });
});
