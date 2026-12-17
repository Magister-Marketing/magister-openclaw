import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import {
  onInternalDiagnosticEvent,
  resetDiagnosticEventsForTest,
  type DiagnosticEventPayload,
} from "openclaw/plugin-sdk/diagnostic-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import magisterActions, { createMagisterActionTool, nativeActionContract } from "./index.js";
import {
  CHECKOUT_HOLD_MS,
  CHECKOUT_TTL_MS,
  CheckoutError,
  COMMIT_AUTHOR_EMAIL,
  awaitRepositoryIdle,
  checkoutRepository,
  CI_DEFINITION_PATHS,
  EVICT_IDLE_MS,
  evictIdleCheckouts,
  setCheckoutLimitsForTests,
  setRemoteUrlForTests,
  detectPackageManager,
  findPackageProjects,
  ensureRepoRoot,
  handleRepoCheckout,
  INSTALL_POLL_SECONDS,
  installRepoDependencies,
  isCiDefinition,
  actionManifestReferences,
  pipelineIncludes,
  workflowActionDirs,
  MAX_MANIFEST_PATH_CHARS,
  MAX_PREPARED_FILES,
  makeReadableByTools,
  measureTree,
  normalizeRepoPath,
  parseBranch,
  parseInstallRequest,
  parseProvider,
  parsePushRequest,
  parseRef,
  parseRepo,
  parseRequest,
  prepareRepoCommit,
  pushRepoBranch,
  resolveRepoDir,
  repoSessionTag,
  reviewUrls,
  scrubToken,
  sweepExpiredCheckouts,
  takingLastBytes,
  trackRepoCall,
  VOLUME_BYTE_FLOOR,
  VOLUME_BYTE_RESERVE,
  workLayer,
} from "./repo-checkout.js";

const temporary: string[] = [];

afterEach(() => {
  delete process.env.MAGISTER_REPO_ROOT;
  delete process.env.MAGISTER_TOOL_SANDBOX_LAUNCHER;
  delete process.env.MAGISTER_CHECKOUT_LOCK_WAIT_MS;
  for (const root of temporary.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function scratch(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporary.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.email=test@example.com", "-c", "user.name=Test", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
}

/** A real upstream repository plus a real shallow checkout of it, so the
 *  refresh, dirty-refusal, and idempotency paths run against actual git. */
function upstreamAndCheckout(): { origin: string; repoDir: string; root: string } {
  const origin = scratch("magister-origin-");
  git(origin, "init", "--quiet", "--initial-branch=main");
  fs.writeFileSync(path.join(origin, "README.md"), "first\n");
  git(origin, "add", "README.md");
  git(origin, "commit", "--quiet", "-m", "first");

  const root = scratch("magister-repos-");
  process.env.MAGISTER_REPO_ROOT = root;
  const repoDir = path.join(root, "acme", "site");
  fs.mkdirSync(path.dirname(repoDir), { recursive: true });
  git(root, "clone", "--quiet", "--depth", "1", `file://${origin}`, repoDir);
  return { origin, repoDir, root };
}

/** A *bare* upstream, which is what push needs: git refuses to update the
 *  checked-out branch of a repository that has a working tree. */
function bareUpstreamAndCheckout(): {
  origin: string;
  seed: string;
  repoDir: string;
  root: string;
} {
  const seed = scratch("magister-seed-");
  git(seed, "init", "--quiet", "--initial-branch=main");
  fs.writeFileSync(path.join(seed, "README.md"), "first\n");
  git(seed, "add", "README.md");
  git(seed, "commit", "--quiet", "-m", "first");

  const origin = scratch("magister-bare-");
  git(origin, "init", "--quiet", "--bare", "--initial-branch=main");
  git(seed, "push", "--quiet", `file://${origin}`, "main");

  const root = scratch("magister-repos-");
  process.env.MAGISTER_REPO_ROOT = root;
  const repoDir = path.join(root, "acme", "site");
  fs.mkdirSync(path.dirname(repoDir), { recursive: true });
  git(root, "clone", "--quiet", "--depth", "1", `file://${origin}`, repoDir);
  git(repoDir, "checkout", "--quiet", "--detach", "HEAD");
  return { origin, seed, repoDir, root };
}

function request(overrides: Record<string, unknown> = {}) {
  return {
    repo: "acme/site",
    provider: "github",
    discard_local_changes: false,
    token: "ghu_test_token",
    ...overrides,
  } as Parameters<typeof checkoutRepository>[0];
}

function prepare(overrides: Record<string, unknown> = {}) {
  return {
    repo: "acme/site",
    provider: "github",
    message: "Update the readme",
    ...overrides,
  } as Parameters<typeof prepareRepoCommit>[0];
}

function push(overrides: Record<string, unknown> = {}) {
  return {
    repo: "acme/site",
    provider: "github",
    branch: "magister/readme",
    token: "ghu_test_token",
    ...overrides,
  } as Parameters<typeof pushRepoBranch>[0];
}

function remoteTip(origin: string, branch: string): string | null {
  const listed = git(origin, "for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`);
  return listed.trim() || null;
}

describe("repository identity validation", () => {
  it("accepts a plain owner/name pair", () => {
    expect(parseRepo("acme/site").full).toBe("acme/site");
    expect(parseRepo("a-b/e.f-g_h").full).toBe("a-b/e.f-g_h");
    expect(parseRepo("acme/site").provider).toBe("github");
  });

  it("rejects traversal segments that a naive owner/name pattern would allow", () => {
    // `^[^/\s]+/[^/\s]+$` matches all of these; each resolves outside the root.
    for (const value of ["../etc", "../..", "acme/..", "./x", "acme/."]) {
      expect(() => parseRepo(value)).toThrow(CheckoutError);
      expect(() => parseRepo(value, "gitlab")).toThrow(CheckoutError);
    }
  });

  it("rejects GitHub shapes that are not exactly two segments", () => {
    for (const value of ["acme", "acme/site/extra", "/site", "acme/", "acme site", 7, null]) {
      expect(() => parseRepo(value)).toThrow(CheckoutError);
    }
  });

  it("holds a GitHub owner to GitHub's own rule, which is what keeps it from ever spelling a hostname", () => {
    // A GitLab checkout lives under `gitlab.com/…`; an owner with a dot could
    // collide with that directory, and GitHub forbids the dot anyway.
    for (const owner of ["gitlab.com", "a.b", "a_b", "-lead", "x".repeat(40)]) {
      expect(() => parseRepo(`${owner}/site`)).toThrow(CheckoutError);
    }
    expect(parseRepo("a-b/site").full).toBe("a-b/site");
  });

  it("accepts nested GitLab groups up to the provider's depth and no further", () => {
    expect(parseRepo("group/project", "gitlab").full).toBe("group/project");
    expect(parseRepo("group/sub/deeper/project", "gitlab").segments).toEqual([
      "group",
      "sub",
      "deeper",
      "project",
    ]);
    expect(parseRepo("g.roup/sub_1/project", "gitlab").provider).toBe("gitlab");
    expect(() => parseRepo("a/b/c/d/e/f/g", "gitlab")).toThrow(CheckoutError);
    expect(() => parseRepo("lonely", "gitlab")).toThrow(CheckoutError);
  });

  it("reads an absent provider as GitHub and refuses one it does not know", () => {
    expect(parseProvider(undefined)).toBe("github");
    expect(parseProvider(null)).toBe("github");
    expect(parseProvider("gitlab")).toBe("gitlab");
    for (const value of ["bitbucket", "", "GITHUB", 1, {}]) {
      expect(() => parseProvider(value)).toThrow(CheckoutError);
    }
  });

  it("keeps a resolved checkout directory inside the repository root", () => {
    const root = scratch("magister-repos-");
    process.env.MAGISTER_REPO_ROOT = root;
    expect(resolveRepoDir(parseRepo("acme/site"))).toBe(path.join(root, "acme", "site"));
  });

  it("gives every host but GitHub its own directory, so the same path on two hosts never collides", () => {
    const root = scratch("magister-repos-");
    process.env.MAGISTER_REPO_ROOT = root;
    expect(resolveRepoDir(parseRepo("acme/site", "gitlab"))).toBe(
      path.join(root, "gitlab.com", "acme", "site"),
    );
    expect(resolveRepoDir(parseRepo("group/sub/project", "gitlab"))).toBe(
      path.join(root, "gitlab.com", "group", "sub", "project"),
    );
    // GitHub keeps the original layout, so nothing already on disk is orphaned.
    expect(resolveRepoDir(parseRepo("acme/site", "github"))).toBe(path.join(root, "acme", "site"));
  });

  it("renders review links in each host's own URL grammar", () => {
    expect(reviewUrls("github", "acme/site", "main", "magister/x")).toEqual({
      branch_url: "https://github.com/acme/site/tree/magister/x",
      pull_request_url: "https://github.com/acme/site/compare/main...magister/x?expand=1",
    });
    const gitlab = reviewUrls("gitlab", "group/sub/project", "main", "magister/x");
    expect(gitlab.branch_url).toBe("https://gitlab.com/group/sub/project/-/tree/magister/x");
    expect(gitlab.pull_request_url).toBe(
      "https://gitlab.com/group/sub/project/-/merge_requests/new?merge_request%5Bsource_branch%5D=magister%2Fx&merge_request%5Btarget_branch%5D=main",
    );
  });
});

describe("ref validation", () => {
  it("accepts branches, tags, and full commit SHAs", () => {
    expect(parseRef("main")).toEqual({ ref: "main", isSha: false });
    expect(parseRef("release/2026.8")).toEqual({ ref: "release/2026.8", isSha: false });
    expect(parseRef("v1.2.3")).toEqual({ ref: "v1.2.3", isSha: false });
    const sha = "a".repeat(40);
    expect(parseRef(sha)).toEqual({ ref: sha, isSha: true });
  });

  it("treats an absent ref as the default branch", () => {
    expect(parseRef(undefined)).toBeNull();
    expect(parseRef("")).toBeNull();
  });

  it("rejects a leading dash, which would be argv injection into git", () => {
    expect(() => parseRef("--upload-pack=touch /tmp/pwned")).toThrow(CheckoutError);
    expect(() => parseRef("-x")).toThrow(CheckoutError);
  });

  it("rejects traversal and malformed ref punctuation", () => {
    for (const value of ["a..b", "a//b", "trailing/", "with space", "tab\there"]) {
      expect(() => parseRef(value)).toThrow(CheckoutError);
    }
  });
});

describe("request parsing", () => {
  it("rejects unknown fields and a missing credential", () => {
    expect(() => parseRequest({ repo: "acme/site", token: "t", surprise: 1 })).toThrow(
      /unknown fields/,
    );
    expect(() => parseRequest({ repo: "acme/site" })).toThrow(/credential/);
    expect(() => parseRequest("nope")).toThrow(CheckoutError);
  });

  it("defaults the discard flag to false so dirty work is never dropped by omission", () => {
    expect(parseRequest({ repo: "acme/site", token: "t" }).discard_local_changes).toBe(false);
    expect(
      parseRequest({ repo: "acme/site", token: "t", discard_local_changes: true })
        .discard_local_changes,
    ).toBe(true);
  });

  it("carries the provider through every request shape, defaulting to GitHub", () => {
    expect(parseRequest({ repo: "acme/site", token: "t" }).provider).toBe("github");
    expect(
      parseRequest({ repo: "group/sub/project", provider: "gitlab", token: "t" }).provider,
    ).toBe("gitlab");
    // A three-segment path is only a repository on a host that nests groups.
    expect(() => parseRequest({ repo: "group/sub/project", token: "t" })).toThrow(CheckoutError);
    expect(() => parseRequest({ repo: "acme/site", provider: "svn", token: "t" })).toThrow(
      /provider/,
    );
    expect(
      parsePushRequest({ ...push(), commit_sha: "a".repeat(40), provider: "gitlab" }).provider,
    ).toBe("gitlab");
  });
});

describe("token scrubbing", () => {
  it("removes every occurrence of the credential from text", () => {
    expect(scrubToken("fatal: ghu_secret rejected ghu_secret", "ghu_secret")).toBe(
      "fatal: *** rejected ***",
    );
    expect(scrubToken("clean output", "")).toBe("clean output");
  });
});

describe("tree measurement", () => {
  it("counts a hard-linked file once, as the disk does", async () => {
    // pnpm links every package file between its store and its virtual store;
    // counting names read one project as twice its size and refused new checkouts.
    const root = scratch("magister-links-");
    fs.writeFileSync(path.join(root, "store"), "x".repeat(100));
    fs.linkSync(path.join(root, "store"), path.join(root, "virtual-store"));
    fs.writeFileSync(path.join(root, "other"), "y".repeat(10));

    const stats = await measureTree(root, { maxFiles: 100, maxBytes: 1_000 });

    expect(stats.bytes).toBe(110);
    expect(stats.files).toBe(3);
  });

  it("counts files and bytes without following symlinks", async () => {
    const root = scratch("magister-measure-");
    fs.mkdirSync(path.join(root, "nested"), { recursive: true });
    fs.writeFileSync(path.join(root, "a.txt"), "12345");
    fs.writeFileSync(path.join(root, "nested", "b.txt"), "678");
    fs.symlinkSync("/etc/passwd", path.join(root, "link"));

    const stats = await measureTree(root, { maxFiles: 100, maxBytes: 1_000 });
    expect(stats.exceeded).toBe(false);
    expect(stats.files).toBe(3);
    expect(stats.bytes).toBe(8);
  });

  it("stops early once a limit is passed", async () => {
    const root = scratch("magister-measure-");
    for (let index = 0; index < 20; index += 1) {
      fs.writeFileSync(path.join(root, `f${index}.txt`), "x");
    }
    const stats = await measureTree(root, { maxFiles: 5, maxBytes: 1_000 });
    expect(stats.exceeded).toBe(true);
    expect(stats.files).toBeLessThan(20);
  });
});

describe("sandbox readability", () => {
  it("mirrors owner read/execute onto other without granting any write bit", async () => {
    const root = scratch("magister-perms-");
    fs.mkdirSync(path.join(root, "bin"), { recursive: true });
    const plain = path.join(root, "README.md");
    const script = path.join(root, "bin", "build.sh");
    fs.writeFileSync(plain, "text");
    fs.writeFileSync(script, "#!/bin/sh\n");
    // What a clone under the host's 0027 umask actually produces.
    fs.chmodSync(root, 0o750);
    fs.chmodSync(path.join(root, "bin"), 0o750);
    fs.chmodSync(plain, 0o640);
    fs.chmodSync(script, 0o750);

    await makeReadableByTools(root);

    const mode = (target: string) => fs.statSync(target).mode & 0o777;
    expect(mode(root)).toBe(0o755);
    expect(mode(path.join(root, "bin"))).toBe(0o755);
    expect(mode(plain)).toBe(0o644);
    // An executable stays executable; the sandbox runs build scripts it reads.
    expect(mode(script)).toBe(0o755);
    for (const target of [root, path.join(root, "bin"), plain, script]) {
      expect(mode(target) & 0o022).toBe(0);
    }
  });

  it("leaves a checked-out tree readable by a non-owner", async () => {
    const { repoDir } = upstreamAndCheckout();
    await checkoutRepository(request());
    expect(fs.statSync(path.join(repoDir, "README.md")).mode & 0o004).toBe(0o004);
    expect(fs.statSync(repoDir).mode & 0o005).toBe(0o005);
  });

  it("creates a missing repository root traversable, not 0700", async () => {
    // Every other mkdir here is `recursive: true` with mode 0700 for the
    // staging directory, and a recursive mkdir applies its mode to every
    // directory it creates. If one of those created the root, it would land
    // 0700 and the tool user could not traverse it — the bind would mount
    // fine and every checkout would be silently unreadable.
    const root = path.join(scratch("magister-parent-"), "repos");
    process.env.MAGISTER_REPO_ROOT = root;
    expect(fs.existsSync(root)).toBe(false);

    await ensureRepoRoot();

    expect(fs.statSync(root).mode & 0o777).toBe(0o755);
  });

  it("repairs a root that is already too restrictive", async () => {
    const root = scratch("magister-repos-");
    process.env.MAGISTER_REPO_ROOT = root;
    fs.chmodSync(root, 0o700);

    await ensureRepoRoot();

    expect(fs.statSync(root).mode & 0o777).toBe(0o755);
  });
});

describe("brokered checkout against a real repository", () => {
  it("reports an unchanged checkout as already_current", async () => {
    upstreamAndCheckout();
    const receipt = await checkoutRepository(request());
    expect(receipt.status).toBe("already_current");
    expect(receipt.repo).toBe("acme/site");
    expect(receipt.commit_sha).toMatch(/^[0-9a-f]{40}$/);
    expect(receipt.file_count).toBeGreaterThan(0);
  });

  it("fast-forwards to a new upstream commit", async () => {
    const { origin, repoDir } = upstreamAndCheckout();
    fs.writeFileSync(path.join(origin, "README.md"), "second\n");
    git(origin, "commit", "--quiet", "-am", "second");

    const receipt = await checkoutRepository(request());
    expect(receipt.status).toBe("refreshed");
    expect(fs.readFileSync(path.join(repoDir, "README.md"), "utf8")).toBe("second\n");
  });

  it("refuses to overwrite dirty work and never discards it implicitly", async () => {
    const { repoDir } = upstreamAndCheckout();
    fs.writeFileSync(path.join(repoDir, "README.md"), "local edit\n");

    await expect(checkoutRepository(request())).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining("uncommitted changes"),
    });
    // The refusal must leave the user's work exactly as it was.
    expect(fs.readFileSync(path.join(repoDir, "README.md"), "utf8")).toBe("local edit\n");
  });

  it("lists the changes in a checkout the caller holds for it to check against its own", async () => {
    const { repoDir } = upstreamAndCheckout();
    await checkoutRepository(request({ session: "chat-a" }));
    const page = path.join(repoDir, "pages", "automation");
    fs.mkdirSync(page, { recursive: true });
    fs.writeFileSync(path.join(page, "page.tsx"), "export default 1;\n");
    fs.writeFileSync(path.join(repoDir, "README.md"), "edited\n");

    // A later turn of the same chat (an approved plan task) checks out again.
    // A file edit names no chat, so the refusal never says whose these are:
    // it lists every path, and the chat carries on only if all are its own.
    const refusal = await checkoutRepository(request({ session: "chat-a" })).then(
      () => null,
      (err: unknown) => err as CheckoutError,
    );
    expect(refusal).toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/uncommitted changes in 2 paths, and this chat holds it/),
    });
    expect(refusal?.message).not.toMatch(/own edits/);
    expect(refusal?.userAction).toMatch(
      /^Changed \(2 paths\): "README\.md", "pages\/automation\/page\.tsx"\. .*If every one of the 2 paths listed is one this chat created or edited.*do not ask the user.*magister_prepare_repo_commit/s,
    );
    expect(refusal?.userAction).toMatch(/If any is not, or fewer are listed, ask the user/);
    // Whole, as the Gateway passes it on (it cuts the rest silently).
    expect(refusal?.message.length).toBeLessThanOrEqual(300);
    expect(refusal?.userAction?.length).toBeLessThanOrEqual(1000);
    expect(fs.readFileSync(path.join(page, "page.tsx"), "utf8")).toBe("export default 1;\n");

    // A name with ", " in it stays one quoted path, never two.
    fs.writeFileSync(path.join(repoDir, "README.md, pages"), "x\n");
    const tricky = await checkoutRepository(request({ session: "chat-a" })).then(
      () => null,
      (err: unknown) => err as CheckoutError,
    );
    expect(tricky?.userAction).toContain(
      'Changed (3 paths): "README.md", "README.md, pages", "pages/automation/page.tsx".',
    );
    fs.rmSync(path.join(repoDir, "README.md, pages"));

    // A list the Gateway could not pass on whole is never offered: a commit
    // takes every change, so the chat must have seen each one.
    for (let i = 0; i < 30; i += 1) {
      fs.writeFileSync(path.join(repoDir, `generated-report-section-${i}.md`), "x\n");
    }
    await expect(checkoutRepository(request({ session: "chat-a" }))).rejects.toMatchObject({
      statusCode: 409,
      userAction: expect.stringMatching(/^Ask the user whether to keep or discard/),
    });

    // A call that names no chat cannot be placed: the person decides.
    await expect(checkoutRepository(request())).rejects.toMatchObject({
      statusCode: 409,
      userAction: expect.stringMatching(/^Ask the user whether to keep or discard/),
    });
  });

  it("discards dirty work only when the caller asks explicitly", async () => {
    const { repoDir } = upstreamAndCheckout();
    fs.writeFileSync(path.join(repoDir, "README.md"), "local edit\n");
    fs.writeFileSync(path.join(repoDir, "untracked.txt"), "scratch\n");

    const receipt = await checkoutRepository(request({ discard_local_changes: true }));
    expect(receipt.status).toBe("already_current");
    expect(fs.readFileSync(path.join(repoDir, "README.md"), "utf8")).toBe("first\n");
    expect(fs.existsSync(path.join(repoDir, "untracked.txt"))).toBe(false);
  });

  it("keeps its bookkeeping out of the working tree", async () => {
    const { repoDir } = upstreamAndCheckout();
    await checkoutRepository(request());
    // A marker written beside the source would make git status non-empty, and
    // the dirty-work refusal would then reject every subsequent refresh.
    expect(git(repoDir, "status", "--porcelain").trim()).toBe("");
    expect(fs.existsSync(path.join(repoDir, ".git", "magister-checkout.json"))).toBe(true);
  });

  it("serialises concurrent checkouts of the same repository", async () => {
    upstreamAndCheckout();
    const first = checkoutRepository(request());
    await expect(checkoutRepository(request())).rejects.toMatchObject({ statusCode: 409 });
    await first;
    // The slot must clear so later work is not latched out.
    await expect(checkoutRepository(request())).resolves.toMatchObject({
      status: "already_current",
    });
  });
});

describe("TTL sweeping", () => {
  it("removes a checkout past its TTL and prunes the empty owner directory", async () => {
    const { repoDir, root } = upstreamAndCheckout();
    const stale = new Date(Date.now() - CHECKOUT_TTL_MS - 60_000).toISOString();
    fs.writeFileSync(
      path.join(repoDir, ".git", "magister-checkout.json"),
      JSON.stringify({ last_used_at: stale, repo: "acme/site" }),
    );

    const swept = await sweepExpiredCheckouts();
    expect(swept.removed).toContain(repoDir);
    expect(fs.existsSync(repoDir)).toBe(false);
    expect(fs.existsSync(path.join(root, "acme"))).toBe(false);
  });

  it("frees a full volume: an expired checkout goes even when its lock cannot be written", async () => {
    // Before: the lock's folder failed with ENOSPC, the sweep skipped the
    // checkout as busy, and the volume it would have freed stayed full.
    const { repoDir } = upstreamAndCheckout();
    fs.writeFileSync(
      path.join(repoDir, ".git", "magister-checkout.json"),
      JSON.stringify({
        last_used_at: new Date(Date.now() - CHECKOUT_TTL_MS - 60_000).toISOString(),
        repo: "acme/site",
      }),
    );
    const layer = workLayer(repoDir);
    fs.mkdirSync(path.join(layer.upper, "node_modules"), { recursive: true });
    fs.writeFileSync(path.join(layer.upper, "node_modules", "index.js"), "installed\n");
    const mkdir = fs.promises.mkdir;
    // Full until the layer's installs are gone.
    const full = vi.spyOn(fs.promises, "mkdir").mockImplementation((async (
      target: fs.PathLike,
      options?: fs.MakeDirectoryOptions,
    ) => {
      if (String(target) === layer.lock && fs.existsSync(layer.upper)) {
        throw Object.assign(new Error("ENOSPC: no space left on device, mkdir"), {
          code: "ENOSPC",
        });
      }
      return mkdir(target, options);
    }) as typeof fs.promises.mkdir);
    try {
      const swept = await sweepExpiredCheckouts();

      expect(swept.removed).toContain(repoDir);
      expect(fs.existsSync(repoDir)).toBe(false);
      expect(fs.existsSync(layer.root)).toBe(false);
    } finally {
      full.mockRestore();
    }
  });

  it("keeps a checkout that is still inside its TTL", async () => {
    const { repoDir } = upstreamAndCheckout();
    await checkoutRepository(request());
    const swept = await sweepExpiredCheckouts();
    expect(swept.removed).not.toContain(repoDir);
    expect(fs.existsSync(repoDir)).toBe(true);
  });

  it("never deletes a checkout an operation is standing in", async () => {
    const { repoDir } = bareUpstreamAndCheckout();
    fs.writeFileSync(path.join(repoDir, "README.md"), "edited\n");
    // The marker is only stamped when an operation *finishes*, and the sweeper
    // also runs on its own hourly timer — so a prepare against a day-old
    // checkout is exactly when the two collide.
    const pending = prepareRepoCommit(prepare());

    const swept = await sweepExpiredCheckouts(Date.now() + CHECKOUT_TTL_MS * 2);

    expect(swept.removed).toEqual([]);
    await expect(pending).resolves.toMatchObject({ status: "prepared" });
    expect(fs.existsSync(repoDir)).toBe(true);
    // Once it is idle again the same sweep does collect it.
    const after = await sweepExpiredCheckouts(Date.now() + CHECKOUT_TTL_MS * 2);
    expect(after.removed).toContain(repoDir);
  });

  /** The supervisor makes `.work/<owner>` root-owned 0755 the first time a
   *  command runs in any of that owner's checkouts; read-only stands in for
   *  it here. Returns the sibling checkout that has no layer of its own. */
  function staleSiblingUnderRootOwnedWork(): { repoDir: string; sibling: string; owner: string } {
    const { origin, repoDir, root } = upstreamAndCheckout();
    const sibling = path.join(root, "acme", "other");
    git(root, "clone", "--quiet", "--depth", "1", `file://${origin}`, sibling);
    const stale = new Date(Date.now() - CHECKOUT_TTL_MS - 60_000).toISOString();
    fs.writeFileSync(
      path.join(sibling, ".git", "magister-checkout.json"),
      JSON.stringify({ last_used_at: stale, repo: "acme/other" }),
    );
    fs.mkdirSync(workLayer(repoDir).root, { recursive: true });
    const owner = path.dirname(workLayer(repoDir).root);
    fs.chmodSync(owner, 0o555);
    return { repoDir, sibling, owner };
  }

  it("an idle sibling it cannot lock never fails another repository's checkout", async () => {
    const { repoDir, sibling, owner } = staleSiblingUnderRootOwnedWork();
    try {
      await expect(checkoutRepository(request())).resolves.toMatchObject({
        status: "already_current",
      });
      expect(fs.existsSync(repoDir)).toBe(true);
      // Not removable by the host alone; a later sweep gets another try.
      expect(fs.existsSync(sibling)).toBe(true);
    } finally {
      fs.chmodSync(owner, 0o755);
    }
  });

  it("asks the supervisor for a layer the host cannot create, then sweeps", async () => {
    const { sibling, owner, repoDir } = staleSiblingUnderRootOwnedWork();
    const log = fakeLauncher(path.dirname(path.dirname(repoDir)), { rootOwnedWork: true });
    try {
      const swept = await sweepExpiredCheckouts();

      expect(swept.removed).toContain(sibling);
      expect(fs.existsSync(sibling)).toBe(false);
      expect(fs.readFileSync(log, "utf8")).toContain("maintenance reset-work-layer");
    } finally {
      fs.chmodSync(owner, 0o755);
    }
  });

  it("removes a staging tree orphaned by a crashed clone", async () => {
    const root = scratch("magister-repos-");
    process.env.MAGISTER_REPO_ROOT = root;
    const orphan = path.join(root, ".staging", "clone-1-1");
    fs.mkdirSync(orphan, { recursive: true });
    fs.writeFileSync(path.join(orphan, "partial"), "x");
    const old = new Date(Date.now() - 10 * 60_000);
    fs.utimesSync(orphan, old, old);

    const swept = await sweepExpiredCheckouts();
    expect(swept.removed).toContain(orphan);
    expect(fs.existsSync(orphan)).toBe(false);
  });
});

describe("a GitLab checkout in the host-named layout", () => {
  /** A real upstream cloned into where a GitLab checkout lives, so the refresh
   *  path runs against actual git under a nested group path. */
  function gitlabUpstreamAndCheckout(): { origin: string; repoDir: string; root: string } {
    const origin = scratch("magister-origin-");
    git(origin, "init", "--quiet", "--initial-branch=main");
    fs.writeFileSync(path.join(origin, "README.md"), "first\n");
    git(origin, "add", "README.md");
    git(origin, "commit", "--quiet", "-m", "first");

    const root = scratch("magister-repos-");
    process.env.MAGISTER_REPO_ROOT = root;
    const repoDir = path.join(root, "gitlab.com", "group", "sub", "project");
    fs.mkdirSync(path.dirname(repoDir), { recursive: true });
    git(root, "clone", "--quiet", "--depth", "1", `file://${origin}`, repoDir);
    return { origin, repoDir, root };
  }

  const gitlab = (overrides: Record<string, unknown> = {}) =>
    request({ repo: "group/sub/project", provider: "gitlab", token: "glpat_test", ...overrides });

  it("refreshes in place and reports its host and nested path", async () => {
    const { origin, repoDir } = gitlabUpstreamAndCheckout();
    fs.writeFileSync(path.join(origin, "README.md"), "second\n");
    git(origin, "commit", "--quiet", "-am", "second");

    const receipt = await checkoutRepository(gitlab());
    expect(receipt.status).toBe("refreshed");
    expect(receipt.provider).toBe("gitlab");
    expect(receipt.repo).toBe("group/sub/project");
    expect(receipt.path).toBe(repoDir);
    expect(fs.readFileSync(path.join(repoDir, "README.md"), "utf8")).toBe("second\n");
  });

  it("authenticates as the host's own fixed username, not GitHub's", async () => {
    const { root } = gitlabUpstreamAndCheckout();
    await checkoutRepository(gitlab());
    const helper = fs.readFileSync(path.join(root, ".staging", "askpass-oauth2.sh"), "utf8");
    expect(helper).toContain("'oauth2'");
    expect(helper).not.toContain("x-access-token");
    // The credential itself is never written into the helper.
    expect(helper).not.toContain("glpat_test");
    expect(fs.existsSync(path.join(root, ".staging", "askpass-x-access-token.sh"))).toBe(false);
  });

  it("is found by the sweeper under its nested path and leaves no empty group directories behind", async () => {
    const { repoDir, root } = gitlabUpstreamAndCheckout();
    const stale = new Date(Date.now() - CHECKOUT_TTL_MS - 60_000).toISOString();
    fs.writeFileSync(
      path.join(repoDir, ".git", "magister-checkout.json"),
      JSON.stringify({ last_used_at: stale, repo: "group/sub/project" }),
    );

    const swept = await sweepExpiredCheckouts();
    expect(swept.removed).toContain(repoDir);
    expect(fs.existsSync(path.join(root, "gitlab.com"))).toBe(false);
    expect(fs.existsSync(root)).toBe(true);
  });

  it("is never swept while an operation on it is in flight", async () => {
    const { repoDir } = gitlabUpstreamAndCheckout();
    git(repoDir, "checkout", "--quiet", "--detach", "HEAD");
    fs.writeFileSync(path.join(repoDir, "README.md"), "edited\n");
    // The lock key and the sweeper's key must agree on a nested GitLab path,
    // or the sweeper would delete the tree a prepare is standing in.
    const pending = prepareRepoCommit(prepare({ repo: "group/sub/project", provider: "gitlab" }));

    const swept = await sweepExpiredCheckouts(Date.now() + CHECKOUT_TTL_MS * 2);

    expect(swept.removed).toEqual([]);
    await expect(pending).resolves.toMatchObject({ status: "prepared" });
    expect(fs.existsSync(repoDir)).toBe(true);
  });

  it("keeps the two layouts apart: the same path on GitHub is a different checkout", async () => {
    const { root } = gitlabUpstreamAndCheckout();
    await expect(
      prepareRepoCommit(prepare({ repo: "group/sub", provider: "github", message: "x" })),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining("not checked out"),
    });
    expect(fs.existsSync(path.join(root, "group"))).toBe(false);
  });
});

describe("branch validation", () => {
  it("accepts ordinary branch names", () => {
    expect(parseBranch("magister/readme")).toBe("magister/readme");
    expect(parseBranch("fix-1.2")).toBe("fix-1.2");
  });

  it("rejects a value that would nest inside refs/heads twice", () => {
    // `refs/heads/x` becomes `refs/heads/refs/heads/x` when interpolated.
    expect(() => parseBranch("refs/heads/main")).toThrow(CheckoutError);
  });

  it("rejects git's own reserved ref shapes and argv injection", () => {
    for (const value of ["-x", "a..b", "feature.lock", "feature/.hidden", "a//b", ""]) {
      expect(() => parseBranch(value)).toThrow(CheckoutError);
    }
  });

  it("rejects a commit SHA, which is a ref but never a branch to create", () => {
    expect(() => parseBranch("a".repeat(40))).toThrow(CheckoutError);
  });
});

describe("push request parsing", () => {
  it("requires a full SHA and a credential, and rejects unknown fields", () => {
    expect(() => parsePushRequest({ ...push(), commit_sha: "abc123" })).toThrow(/40-character/);
    expect(() =>
      parsePushRequest({ repo: "acme/site", branch: "b", commit_sha: "a".repeat(40) }),
    ).toThrow(/credential/);
    expect(() => parsePushRequest({ ...push(), commit_sha: "a".repeat(40), extra: 1 })).toThrow(
      /unknown fields/,
    );
  });

  it("treats an absent expected_remote_sha as 'this branch must not exist'", () => {
    const parsed = parsePushRequest({ ...push(), commit_sha: "a".repeat(40) });
    expect(parsed.expected_remote_sha).toBeUndefined();
  });
});

describe("preparing a commit", () => {
  it("freezes the working tree and reports the change against the checkout base", async () => {
    const { repoDir } = bareUpstreamAndCheckout();
    const base = git(repoDir, "rev-parse", "HEAD").trim();
    fs.writeFileSync(path.join(repoDir, "README.md"), "edited\n");
    fs.writeFileSync(path.join(repoDir, "NEW.md"), "new\n");

    const receipt = await prepareRepoCommit(prepare());

    expect(receipt.status).toBe("prepared");
    expect(receipt.base_sha).toBe(base);
    expect(receipt.commit_sha).toMatch(/^[0-9a-f]{40}$/);
    expect(receipt.commit_sha).not.toBe(base);
    expect(receipt.changed_file_count).toBe(2);
    expect(receipt.changed_files).toEqual(
      expect.arrayContaining([
        { path: "README.md", change: "modified" },
        { path: "NEW.md", change: "added" },
      ]),
    );
    expect(git(repoDir, "status", "--porcelain").trim()).toBe("");
  });

  it("attributes the commit to the agent, never to the connected user", async () => {
    const { repoDir } = bareUpstreamAndCheckout();
    fs.writeFileSync(path.join(repoDir, "README.md"), "edited\n");
    await prepareRepoCommit(prepare());
    expect(git(repoDir, "log", "-1", "--format=%ae").trim()).toBe(COMMIT_AUTHOR_EMAIL);
    expect(git(repoDir, "log", "-1", "--format=%ce").trim()).toBe(COMMIT_AUTHOR_EMAIL);
  });

  it("refuses when the agent has not changed anything", async () => {
    bareUpstreamAndCheckout();
    await expect(prepareRepoCommit(prepare())).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining("nothing to commit"),
    });
  });

  it("repeats as already_prepared instead of creating an empty second commit", async () => {
    const { repoDir } = bareUpstreamAndCheckout();
    fs.writeFileSync(path.join(repoDir, "README.md"), "edited\n");
    const first = await prepareRepoCommit(prepare());

    const again = await prepareRepoCommit(prepare());

    expect(again.status).toBe("already_prepared");
    expect(again.commit_sha).toBe(first.commit_sha);
    expect(again.changed_file_count).toBe(1);
    expect(git(repoDir, "rev-list", "--count", "HEAD").trim()).toBe("2");
  });

  it("never commits what the repository's own .gitignore excludes", async () => {
    const { repoDir } = bareUpstreamAndCheckout();
    fs.writeFileSync(path.join(repoDir, ".gitignore"), ".env\n");
    fs.writeFileSync(path.join(repoDir, ".env"), "SECRET=1\n");

    const receipt = await prepareRepoCommit(prepare());

    expect(receipt.changed_files.map((entry) => entry.path)).toEqual([".gitignore"]);
  });

  it("stacks a second commit and still reports the whole change set", async () => {
    const { repoDir } = bareUpstreamAndCheckout();
    const base = git(repoDir, "rev-parse", "HEAD").trim();
    fs.writeFileSync(path.join(repoDir, "one.md"), "1\n");
    await prepareRepoCommit(prepare({ message: "first pass" }));
    fs.writeFileSync(path.join(repoDir, "two.md"), "2\n");

    const receipt = await prepareRepoCommit(prepare({ message: "second pass" }));

    expect(receipt.base_sha).toBe(base);
    expect(receipt.changed_file_count).toBe(2);
  });

  it("refuses to prepare a repository that is not checked out", async () => {
    const root = scratch("magister-repos-");
    process.env.MAGISTER_REPO_ROOT = root;
    await expect(prepareRepoCommit(prepare())).rejects.toMatchObject({ statusCode: 409 });
  });
});

describe("manifest paths address real files", () => {
  it("keeps a non-ASCII path verbatim, sizes it, and widens its read bits", async () => {
    const { repoDir } = bareUpstreamAndCheckout();
    const name = "docs/café — ⚙.md";
    fs.mkdirSync(path.join(repoDir, "docs"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, name), "hello\n");
    fs.chmodSync(path.join(repoDir, "docs"), 0o750);
    fs.chmodSync(path.join(repoDir, name), 0o640);

    const receipt = await prepareRepoCommit(prepare());

    // git's default --name-status would have reported this as
    // `"docs/caf\303\251 ..."`, which matches no file on disk — so the byte
    // budget would have skipped it and its permissions would never have moved.
    expect(receipt.changed_files).toEqual([{ path: name, change: "added" }]);
    expect(receipt.byte_size).toBe(6);
    expect(fs.statSync(path.join(repoDir, name)).mode & 0o777).toBe(0o644);
    expect(fs.statSync(path.join(repoDir, "docs")).mode & 0o777).toBe(0o755);
  });

  it("widens every directory it created, not only the file inside them", async () => {
    const { repoDir } = bareUpstreamAndCheckout();
    fs.mkdirSync(path.join(repoDir, "src", "deep"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "src", "deep", "index.ts"), "export {};\n");
    fs.chmodSync(path.join(repoDir, "src", "deep", "index.ts"), 0o640);
    fs.chmodSync(path.join(repoDir, "src", "deep"), 0o750);
    fs.chmodSync(path.join(repoDir, "src"), 0o750);

    await prepareRepoCommit(prepare());

    // A 0750 folder is untraversable for the sandbox user, so a correctly
    // permissioned file inside one is still unreachable.
    expect(fs.statSync(path.join(repoDir, "src")).mode & 0o777).toBe(0o755);
    expect(fs.statSync(path.join(repoDir, "src", "deep")).mode & 0o777).toBe(0o755);
    expect(fs.statSync(path.join(repoDir, "src", "deep", "index.ts")).mode & 0o777).toBe(0o644);
  });

  it("shortens a long path in the receipt only, keeping the file name", async () => {
    const { repoDir } = bareUpstreamAndCheckout();
    const segment = "d".repeat(60);
    const relative = path.join(segment, segment, segment, segment, "config.json");
    expect(relative.length).toBeGreaterThan(MAX_MANIFEST_PATH_CHARS);
    fs.mkdirSync(path.dirname(path.join(repoDir, relative)), { recursive: true });
    fs.writeFileSync(path.join(repoDir, relative), "{}\n");
    fs.chmodSync(path.join(repoDir, relative), 0o600);

    const receipt = await prepareRepoCommit(prepare());

    const entry = receipt.changed_files[0];
    expect(entry?.path).toHaveLength(MAX_MANIFEST_PATH_CHARS);
    expect(entry?.path.startsWith("…")).toBe(true);
    expect(entry?.path.endsWith("config.json")).toBe(true);
    // Cosmetic only: the whole path was still measured and widened.
    expect(receipt.byte_size).toBe(3);
    expect(fs.statSync(path.join(repoDir, relative)).mode & 0o777).toBe(0o644);
  });
});

describe("refreshing a checkout that holds frozen work", () => {
  it("refuses, because a prepared commit leaves the tree clean", async () => {
    const { repoDir } = bareUpstreamAndCheckout();
    fs.writeFileSync(path.join(repoDir, "README.md"), "edited\n");
    const prepared = await prepareRepoCommit(prepare());

    await expect(checkoutRepository(request())).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining("never pushed"),
    });
    expect(git(repoDir, "rev-parse", "HEAD").trim()).toBe(prepared.commit_sha);
  });

  it("discards it only on an explicit request from the chat that prepared it, and resets the base", async () => {
    const { repoDir } = bareUpstreamAndCheckout();
    const base = git(repoDir, "rev-parse", "HEAD").trim();
    fs.writeFileSync(path.join(repoDir, "README.md"), "edited\n");
    const prepared = await prepareRepoCommit(prepare({ session: "chat-a" }));

    await checkoutRepository(request({ discard_local_changes: true, session: "chat-a" }));

    expect(git(repoDir, "rev-parse", "HEAD").trim()).toBe(base);
    await expect(pushRepoBranch(push({ commit_sha: prepared.commit_sha }))).rejects.toMatchObject({
      statusCode: 400,
    });
  });

  it("lets an explicit discard reach a commit no chat is recorded for, as it always has", async () => {
    // Every commit already on a machine when chat attribution shipped has no
    // chat, and so does one from a call the host could not place. Refusing
    // those would leave them undiscardable by anyone, their own chat included.
    const { repoDir } = bareUpstreamAndCheckout();
    const base = git(repoDir, "rev-parse", "HEAD").trim();
    fs.writeFileSync(path.join(repoDir, "README.md"), "edited\n");
    await prepareRepoCommit(prepare());

    await checkoutRepository(request({ discard_local_changes: true, session: "chat-b" }));
    expect(git(repoDir, "rev-parse", "HEAD").trim()).toBe(base);

    fs.writeFileSync(path.join(repoDir, "README.md"), "edited again\n");
    await prepareRepoCommit(prepare());
    await checkoutRepository(request({ discard_local_changes: true }));
    expect(git(repoDir, "rev-parse", "HEAD").trim()).toBe(base);
  });

  it("keeps a caller it cannot place from discarding a working chat's commit", async () => {
    const { repoDir } = bareUpstreamAndCheckout();
    fs.writeFileSync(path.join(repoDir, "README.md"), "edited\n");
    const prepared = await prepareRepoCommit(prepare({ session: "chat-a" }));

    await expect(
      checkoutRepository(request({ discard_local_changes: true })),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining(prepared.commit_sha.slice(0, 12)),
    });
    expect(git(repoDir, "rev-parse", "HEAD").trim()).toBe(prepared.commit_sha);
  });
});

describe("two chats sharing one checkout", () => {
  // Production, 2026-11-10: two chats of one project worked on the same
  // repository at once. The machine keeps one working tree per repository, so
  // chat B's freeze swept chat A's edit into B's commit; A's own freeze then
  // found nothing to commit and was told to discard, and that discard
  // destroyed B's prepared, never-pushed commit. B's push failed with "was not
  // prepared from this checkout".
  async function chatBPreparedOverChatAEdit() {
    const context = bareUpstreamAndCheckout();
    const { repoDir } = context;
    fs.writeFileSync(path.join(repoDir, "blog.md"), "chat A's post\n");
    fs.writeFileSync(path.join(repoDir, "README.md"), "chat B's change\n");
    // A formatter one of them ran in the sandbox, which is what made A's
    // freeze answer "changed by a command in the sandbox" with a discard hint.
    fs.mkdirSync(workLayer(repoDir).upper, { recursive: true });
    fs.writeFileSync(path.join(workLayer(repoDir).upper, "README.md"), "formatted\n");
    const frozen = await prepareRepoCommit(prepare({ message: "Chat B", session: "chat-b" }));
    return { ...context, frozen };
  }

  it("refuses chat A's freeze by naming chat B's unpushed commit, and never offers a discard", async () => {
    const { frozen } = await chatBPreparedOverChatAEdit();

    const refusal = await prepareRepoCommit(prepare({ message: "Chat A", session: "chat-a" })).then(
      () => null,
      (error: unknown) => error as CheckoutError,
    );

    expect(refusal).toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/another chat/i),
    });
    expect(refusal?.message).toContain(frozen.commit_sha.slice(0, 12));
    expect(refusal?.userAction).not.toContain("discard_local_changes=true");
    // Chat B is still at work between preparing and pushing: a plan task
    // waits for it, as for any chat at work there.
    expect(refusal?.userAction).toMatch(/plan task.*waiting_for_repository true/s);
  });

  it("refuses chat A's discard, so chat B's prepared commit survives and still pushes", async () => {
    const { origin, repoDir, frozen } = await chatBPreparedOverChatAEdit();

    await expect(
      checkoutRepository(request({ discard_local_changes: true, session: "chat-a" })),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/another chat/i),
    });
    expect(git(repoDir, "rev-parse", "HEAD").trim()).toBe(frozen.commit_sha);

    const pushed = await pushRepoBranch(push({ commit_sha: frozen.commit_sha, session: "chat-b" }));
    expect(pushed.status).toBe("pushed");
    expect(remoteTip(origin, "magister/readme")).toBe(frozen.commit_sha);
  });

  it("keeps a second chat out of a checkout another chat is working in", async () => {
    const { repoDir } = upstreamAndCheckout();
    await checkoutRepository(request({ session: "chat-a" }));

    // Clean, but chat A checked it out moments ago and is about to edit it.
    // A plan task waits for it, and Magister continues the task later: nobody
    // is asked to say when chat A is done.
    const waits = expect.stringMatching(
      /plan task.*waiting_for_repository true.*Magister continues the task/s,
    );
    await expect(checkoutRepository(request({ session: "chat-b" }))).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/another chat/i),
      userAction: waits,
    });

    fs.writeFileSync(path.join(repoDir, "README.md"), "chat A's edit\n");
    // Now there is chat A's uncommitted work, which neither a freeze nor an
    // explicit discard from chat B may take.
    await expect(
      prepareRepoCommit(prepare({ message: "Chat B", session: "chat-b" })),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/another chat/i),
      userAction: waits,
    });
    await expect(
      checkoutRepository(request({ discard_local_changes: true, session: "chat-b" })),
    ).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/another chat/i) });
    expect(fs.readFileSync(path.join(repoDir, "README.md"), "utf8")).toBe("chat A's edit\n");
    expect(git(repoDir, "rev-list", "--count", "HEAD").trim()).toBe("1");

    // Chat A itself is never in its own way.
    await expect(
      prepareRepoCommit(prepare({ message: "Chat A", session: "chat-a" })),
    ).resolves.toMatchObject({ status: "prepared" });
  });

  it("lets the user hand a clean checkout over to another chat, since nothing is lost", async () => {
    upstreamAndCheckout();
    await checkoutRepository(request({ session: "chat-a" }));

    await expect(
      checkoutRepository(request({ discard_local_changes: true, session: "chat-b" })),
    ).resolves.toMatchObject({ status: "already_current" });
    // The checkout is chat B's now.
    await expect(checkoutRepository(request({ session: "chat-a" }))).rejects.toMatchObject({
      statusCode: 409,
    });
  });

  it("frees the checkout once its chat has pushed everything, or has gone quiet", async () => {
    const { repoDir } = bareUpstreamAndCheckout();
    await checkoutRepository(request({ session: "chat-a" }));
    fs.writeFileSync(path.join(repoDir, "README.md"), "chat A's edit\n");
    const frozen = await prepareRepoCommit(prepare({ session: "chat-a" }));
    await pushRepoBranch(push({ commit_sha: frozen.commit_sha, session: "chat-a" }));

    await expect(checkoutRepository(request({ session: "chat-b" }))).resolves.toMatchObject({
      repo: "acme/site",
    });

    // Chat B checked out and then went quiet; past the hold, chat A may return.
    const marker = readMarkerFile(repoDir);
    const holder = marker.holder as { session: string; at: string };
    expect(holder.session).toBe("chat-b");
    fs.writeFileSync(
      path.join(repoDir, ".git", "magister-checkout.json"),
      JSON.stringify({
        ...marker,
        holder: { ...holder, at: new Date(Date.now() - CHECKOUT_HOLD_MS - 60_000).toISOString() },
      }),
    );
    await expect(checkoutRepository(request({ session: "chat-a" }))).resolves.toMatchObject({
      repo: "acme/site",
    });
  });

  it("learns which chat is calling from the action tool that is waiting on the host", async () => {
    // The Gateway calls the host back while the chat's own tool call is still
    // waiting on the Gateway, so the host can tell whose request it is serving.
    process.env.GATEWAY_TOKEN = "secret-machine-token";
    const { repoDir } = bareUpstreamAndCheckout();
    fs.writeFileSync(path.join(repoDir, "README.md"), "edited\n");
    const contract = nativeActionContract.actions.find(
      (row) => row.action === "prepare_repo_commit",
    );
    if (!contract) {
      throw new Error("prepare_repo_commit contract missing");
    }
    const sessionKey = "agent:marketing:webchat:00000000-0000-4000-8000-00000000000a";
    const tool = createMagisterActionTool(
      { pluginConfig: {} } as unknown as Parameters<typeof createMagisterActionTool>[0],
      contract,
      async () => {
        await prepareRepoCommit(prepare({ message: "From the tool" }));
        return new Response(
          JSON.stringify({
            ok: true,
            operation_id: "op_12345678",
            resource_id: null,
            status: { state: "succeeded", terminal: true, poll_after_seconds: 0, stale_seconds: 0 },
            side_effect: "internal_write",
            idempotency_key: null,
            receipt: {},
            artifacts: [],
            error: null,
          }),
          { status: 200 },
        );
      },
      { sessionKey },
    );

    try {
      await tool.execute("call-prepare", { repo: "Acme/Site", message: " From the tool " });
    } finally {
      delete process.env.GATEWAY_TOKEN;
    }

    const prepared = readMarkerFile(repoDir).prepared as Array<{ session?: string }>;
    expect(prepared.at(-1)?.session).toBe(repoSessionTag(sessionKey));
    // Once the call is over, nothing is attributed to it.
    fs.writeFileSync(path.join(repoDir, "second.md"), "more\n");
    await prepareRepoCommit(prepare({ message: "From the tool" }));
    const after = readMarkerFile(repoDir).prepared as Array<{ session?: string }>;
    expect(after.at(-1)?.session).toBeUndefined();
  });

  it("attributes nothing when two chats make the same call at once", async () => {
    const { repoDir } = bareUpstreamAndCheckout();
    fs.writeFileSync(path.join(repoDir, "README.md"), "edited\n");
    const releaseA = trackRepoCall(
      "prepare_repo_commit",
      { repo: "acme/site", message: "Same" },
      "a",
    );
    const releaseB = trackRepoCall(
      "prepare_repo_commit",
      { repo: "acme/site", message: "Same" },
      "b",
    );
    try {
      await prepareRepoCommit(prepare({ message: "Same" }));
    } finally {
      releaseA();
      releaseB();
    }
    const prepared = readMarkerFile(repoDir).prepared as Array<{ session?: string }>;
    expect(prepared.at(-1)?.session).toBeUndefined();
  });

  /** Age every trace a chat's repository steps left in the marker past the hold. */
  function goQuiet(repoDir: string): void {
    const marker = readMarkerFile(repoDir);
    const old = new Date(Date.now() - CHECKOUT_HOLD_MS - 60_000).toISOString();
    for (const commit of (marker.prepared ?? []) as Array<Record<string, unknown>>) {
      commit.prepared_at = old;
    }
    if (marker.holder) {
      (marker.holder as Record<string, unknown>).at = old;
    }
    writeMarkerFile(repoDir, marker);
  }

  it("counts a commit as pushed once a later commit stacked on it is pushed", async () => {
    const { origin, repoDir } = bareUpstreamAndCheckout();
    await checkoutRepository(request({ session: "chat-a" }));
    fs.writeFileSync(path.join(repoDir, "README.md"), "v1\n");
    const first = await prepareRepoCommit(prepare({ message: "v1", session: "chat-a" }));
    fs.writeFileSync(path.join(repoDir, "README.md"), "v2\n");
    const second = await prepareRepoCommit(prepare({ message: "v2", session: "chat-a" }));
    await pushRepoBranch(push({ commit_sha: second.commit_sha, session: "chat-a" }));

    // A push sends the commit and its ancestors, so the branch carries both.
    expect(() =>
      git(origin, "merge-base", "--is-ancestor", first.commit_sha, "magister/readme"),
    ).not.toThrow();
    // Nothing is left unpushed, so chat A has finished and chat B may start.
    await expect(checkoutRepository(request({ session: "chat-b" }))).resolves.toMatchObject({
      repo: "acme/site",
    });
  });

  it("counts an earlier push to a branch as pushed after the branch moves on", async () => {
    const { repoDir } = bareUpstreamAndCheckout();
    await checkoutRepository(request({ session: "chat-a" }));
    fs.writeFileSync(path.join(repoDir, "README.md"), "v1\n");
    const first = await prepareRepoCommit(prepare({ message: "v1", session: "chat-a" }));
    await pushRepoBranch(push({ commit_sha: first.commit_sha, session: "chat-a" }));
    fs.writeFileSync(path.join(repoDir, "README.md"), "v2\n");
    const second = await prepareRepoCommit(prepare({ message: "v2", session: "chat-a" }));
    await pushRepoBranch(
      push({
        commit_sha: second.commit_sha,
        expected_remote_sha: first.commit_sha,
        session: "chat-a",
      }),
    );

    // The marker keeps one entry per branch, which now names only the second.
    await expect(checkoutRepository(request({ session: "chat-a" }))).resolves.toMatchObject({
      repo: "acme/site",
    });
  });

  it("lets another chat discard a quiet chat's unpushed work once the user agrees", async () => {
    // A workflow run gets a new chat every run, a commit the Gateway refuses
    // never hands its SHA back, and an abandoned chat never returns: without
    // this, such a commit locked every other chat out until the 24-hour sweep.
    const { repoDir } = bareUpstreamAndCheckout();
    const base = git(repoDir, "rev-parse", "HEAD").trim();
    await checkoutRepository(request({ session: "chat-a" }));
    fs.writeFileSync(path.join(repoDir, "README.md"), "abandoned\n");
    await prepareRepoCommit(prepare({ session: "chat-a" }));
    goQuiet(repoDir);

    const refusal = await checkoutRepository(request({ session: "chat-b" })).then(
      () => null,
      (error: unknown) => error as CheckoutError,
    );
    expect(refusal).toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/another chat.*has not worked there/i),
    });
    expect(refusal?.userAction).toContain("discard_local_changes=true");
    // Abandoned work is the user's to decide: a plan task does not just wait.
    expect(refusal?.userAction).not.toContain("waiting_for_repository");

    await expect(
      checkoutRepository(request({ discard_local_changes: true, session: "chat-b" })),
    ).resolves.toMatchObject({ status: "refreshed" });
    expect(git(repoDir, "rev-parse", "HEAD").trim()).toBe(base);
  });

  it("keeps the hold while the holder runs sandbox commands", async () => {
    const { repoDir } = upstreamAndCheckout();
    await checkoutRepository(request({ session: "chat-a" }));
    goQuiet(repoDir);
    fs.writeFileSync(
      workLayer(repoDir).runsLog,
      `${JSON.stringify({
        at: new Date(Date.now() - 60_000).toISOString(),
        cwd: ".",
        command: "npm test",
        exit_code: 0,
        duration_ms: 5_000,
      })}\n`,
    );

    await expect(checkoutRepository(request({ session: "chat-b" }))).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/another chat/i),
    });
  });

  it("keeps the hold while the holder's dependency install is recent", async () => {
    const { repoDir } = upstreamAndCheckout();
    await checkoutRepository(request({ session: "chat-a" }));
    goQuiet(repoDir);
    const recent = new Date(Date.now() - 60_000).toISOString();
    writeMarkerFile(repoDir, {
      ...readMarkerFile(repoDir),
      deps: {
        manager: "npm",
        lockfile: "package-lock.json",
        sha256: "x",
        state: "installed",
        started_at: recent,
        finished_at: recent,
      },
    });

    await expect(checkoutRepository(request({ session: "chat-b" }))).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/another chat/i),
    });
  });

  it("keeps the hold while the holder is editing files, so another chat's freeze cannot sweep them", async () => {
    const { repoDir } = upstreamAndCheckout();
    await checkoutRepository(request({ session: "chat-a" }));
    goQuiet(repoDir);
    // Thirty-odd minutes of editing without a repository step: incident step 1.
    fs.writeFileSync(path.join(repoDir, "README.md"), "chat A, still editing\n");

    await expect(
      prepareRepoCommit(prepare({ message: "Chat B", session: "chat-b" })),
    ).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/another chat/i) });
    expect(git(repoDir, "rev-list", "--count", "HEAD").trim()).toBe("1");

    // Once the edits are old too, the hold is over.
    const old = new Date(Date.now() - CHECKOUT_HOLD_MS - 60_000);
    fs.utimesSync(path.join(repoDir, "README.md"), old, old);
    await expect(
      checkoutRepository(request({ discard_local_changes: true, session: "chat-b" })),
    ).resolves.toMatchObject({ repo: "acme/site" });
  });

  it("never gives the hold back to a chat that pushes again after another chat checked out", async () => {
    const { repoDir } = bareUpstreamAndCheckout();
    const holder = () =>
      JSON.parse(fs.readFileSync(path.join(repoDir, ".git", "magister-checkout.json"), "utf8"))
        .holder?.session;
    await checkoutRepository(request({ session: "chat-a" }));
    fs.writeFileSync(path.join(repoDir, "a.md"), "chat A's edit\n");
    const frozen = await prepareRepoCommit(prepare({ message: "Chat A", session: "chat-a" }));
    const pushA = push({
      commit_sha: frozen.commit_sha,
      branch: "magister/feat",
      session: "chat-a",
    });
    await pushRepoBranch(pushA);

    // Pushed and clean, so chat B may take the checkout at once.
    await checkoutRepository(request({ session: "chat-b", ref: "magister/feat" }));
    expect(holder()).toBe("chat-b");
    fs.writeFileSync(path.join(repoDir, "b.md"), "chat B's edit\n");

    // A retry of chat A's push finds its commit there: it keeps no hold it
    // lost, so chat B's edit never reads as chat A's.
    await expect(pushRepoBranch(pushA)).resolves.toMatchObject({ status: "already_pushed" });
    expect(holder()).toBe("chat-b");
    await expect(checkoutRepository(request({ session: "chat-a" }))).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/another chat/i),
    });
  });

  it("takes no hold with an install over work no chat is recorded for", async () => {
    const { repoDir, root } = upstreamAndCheckout();
    fakeLauncher(root);
    const holder = () =>
      JSON.parse(fs.readFileSync(path.join(repoDir, ".git", "magister-checkout.json"), "utf8"))
        .holder?.session;
    fs.writeFileSync(path.join(repoDir, "package-lock.json"), '{"lockfileVersion":3}');
    git(repoDir, "add", "package-lock.json");
    git(repoDir, "commit", "--quiet", "-m", "lockfile");
    // An edit made by a call the host could not place: nobody holds the checkout.
    fs.writeFileSync(path.join(repoDir, "unplaced.md"), "whose?\n");

    try {
      await expect(
        installRepoDependencies({ ...install(), session: "chat-a" } as Parameters<
          typeof installRepoDependencies
        >[0]),
      ).resolves.toMatchObject({ status: "installing" });
    } finally {
      await awaitRepositoryIdle("github", "acme/site");
    }
    expect(holder()).toBeUndefined();
    // So chat A's refresh is not told the edit may be its own: the person decides.
    await expect(checkoutRepository(request({ session: "chat-a" }))).rejects.toMatchObject({
      statusCode: 409,
      userAction: expect.stringMatching(/^Ask the user whether to keep or discard/),
    });

    // Over a clean tree an install takes the hold as before (a new lockfile,
    // so it is not answered from the finished one).
    fs.rmSync(path.join(repoDir, "unplaced.md"));
    fs.writeFileSync(path.join(repoDir, "package-lock.json"), '{"lockfileVersion":3,"v":2}');
    git(repoDir, "commit", "--quiet", "-am", "lockfile 2");
    try {
      await installRepoDependencies({ ...install(), session: "chat-a" } as Parameters<
        typeof installRepoDependencies
      >[0]);
    } finally {
      await awaitRepositoryIdle("github", "acme/site");
    }
    expect(holder()).toBe("chat-a");
  });

  it("keeps another chat's dependency install out while the holder works", async () => {
    const { repoDir, root } = upstreamAndCheckout();
    fakeLauncher(root);
    await checkoutRepository(request({ session: "chat-a" }));
    fs.writeFileSync(path.join(repoDir, "package-lock.json"), '{"lockfileVersion":3}');

    try {
      // It would take the repository lock for up to ten minutes.
      await expect(
        installRepoDependencies({ ...install(), session: "chat-b" } as Parameters<
          typeof installRepoDependencies
        >[0]),
      ).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/another chat/i) });
      await awaitRepositoryIdle("github", "acme/site");

      await expect(
        installRepoDependencies({ ...install(), session: "chat-a" } as Parameters<
          typeof installRepoDependencies
        >[0]),
      ).resolves.toMatchObject({ status: "installing" });
    } finally {
      await awaitRepositoryIdle("github", "acme/site");
    }
  });

  it("counts a long sandbox command by when it ended, which is when it is logged", async () => {
    // The supervisor stamps `at` after the command ends, so `at` plus its
    // duration lies in the future and a 25-minute suite counted for nothing.
    const { repoDir } = upstreamAndCheckout();
    await checkoutRepository(request({ session: "chat-a" }));
    goQuiet(repoDir);
    fs.writeFileSync(
      workLayer(repoDir).runsLog,
      `${JSON.stringify({
        at: new Date(Date.now() - 6 * 60_000).toISOString(),
        cwd: ".",
        command: "npm test",
        exit_code: 0,
        duration_ms: 25 * 60_000,
      })}\n`,
    );

    await expect(checkoutRepository(request({ session: "chat-b" }))).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/another chat/i),
    });
  });

  it("sees an edit to a file inside a folder the holder created", async () => {
    // A new folder is one `?? blog/` line by default, and rewriting a file in
    // place does not change its folder's time.
    const { repoDir } = upstreamAndCheckout();
    await checkoutRepository(request({ session: "chat-a" }));
    const folder = path.join(repoDir, "blog", "2026");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "post.md"), "draft\n");
    goQuiet(repoDir);
    const old = new Date(Date.now() - CHECKOUT_HOLD_MS - 60_000);
    fs.writeFileSync(path.join(folder, "post.md"), "draft, still being written\n");
    fs.utimesSync(folder, old, old);
    fs.utimesSync(path.join(repoDir, "blog"), old, old);

    await expect(
      checkoutRepository(request({ discard_local_changes: true, session: "chat-b" })),
    ).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/another chat/i) });
    expect(fs.readFileSync(path.join(folder, "post.md"), "utf8")).toBe(
      "draft, still being written\n",
    );
  });

  /** More changed paths than one commit may hold, all edited long ago. */
  function manyOldChanges(repoDir: string): void {
    const old = new Date(Date.now() - CHECKOUT_HOLD_MS - 60_000);
    for (let index = 0; index <= MAX_PREPARED_FILES; index += 1) {
      const file = path.join(repoDir, `a${String(index).padStart(4, "0")}.md`);
      fs.writeFileSync(file, "x\n");
      fs.utimesSync(file, old, old);
    }
  }

  it("reads every changed path, however many, so one fresh edit among them keeps the hold", async () => {
    const { repoDir } = upstreamAndCheckout();
    await checkoutRepository(request({ session: "chat-a" }));
    manyOldChanges(repoDir);
    goQuiet(repoDir);
    // A fresh edit that sorts after every other changed path.
    fs.writeFileSync(path.join(repoDir, "zz.md"), "chat A, editing now\n");

    await expect(
      checkoutRepository(request({ discard_local_changes: true, session: "chat-b" })),
    ).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/another chat/i) });
    expect(fs.existsSync(path.join(repoDir, "zz.md"))).toBe(true);
  });

  it("lets the user drop a quiet chat's work however many paths it changed", async () => {
    // Treating "too many to read" as "working now" kept the hold for ever,
    // refusing even the consented discard.
    const { repoDir } = upstreamAndCheckout();
    await checkoutRepository(request({ session: "chat-a" }));
    manyOldChanges(repoDir);
    goQuiet(repoDir);

    await expect(
      checkoutRepository(request({ discard_local_changes: true, session: "chat-b" })),
    ).resolves.toMatchObject({ repo: "acme/site" });
    expect(fs.existsSync(path.join(repoDir, "a0000.md"))).toBe(false);
  });

  it("never says changes it cannot attribute are the other chat's, nor sends them there", async () => {
    // Chat B edited without checking out first, so nothing says the edit is
    // B's. Telling the user to commit or discard it from chat A would make A
    // sweep in or destroy B's work: the very thing this guards against.
    const { repoDir } = upstreamAndCheckout();
    await checkoutRepository(request({ session: "chat-a" }));
    fs.writeFileSync(path.join(repoDir, "b.md"), "chat B, editing without a checkout\n");

    const refusals: CheckoutError[] = [];
    await prepareRepoCommit(prepare({ message: "B", session: "chat-b" })).catch((error: unknown) =>
      refusals.push(error as CheckoutError),
    );
    // And once chat A has been quiet for the whole hold.
    goQuiet(repoDir);
    const old = new Date(Date.now() - CHECKOUT_HOLD_MS - 60_000);
    fs.utimesSync(path.join(repoDir, "b.md"), old, old);
    await prepareRepoCommit(prepare({ message: "B", session: "chat-b" })).catch((error: unknown) =>
      refusals.push(error as CheckoutError),
    );

    expect(refusals).toHaveLength(2);
    for (const refusal of refusals) {
      expect(refusal.message).toMatch(/another chat/i);
      const said = `${refusal.message} ${refusal.userAction ?? ""}`;
      expect(said).not.toMatch(
        /that chat's|left uncommitted|discard it there|prepare and push it/i,
      );
    }
    expect(fs.existsSync(path.join(repoDir, "b.md"))).toBe(true);
  });

  type ToolHook = (event: unknown, context: unknown) => unknown;
  let toolHooks: ToolHook[] | undefined;

  /** The plugin's `after_tool_call` hooks, from registering it once with a
   *  stand-in host. */
  function afterToolCallHooks(): ToolHook[] {
    if (!toolHooks) {
      const hooks: ToolHook[] = [];
      magisterActions.register({
        pluginConfig: {},
        on: (name: string, handler: ToolHook) => {
          if (name === "after_tool_call") {
            hooks.push(handler);
          }
        },
        registerHttpRoute: () => undefined,
        registerTool: () => undefined,
      } as unknown as Parameters<typeof magisterActions.register>[0]);
      toolHooks = hooks;
    }
    return toolHooks;
  }

  /** A file-tool write as the runtime makes one: the file changes, then every
   *  `after_tool_call` hook the plugin installed hears of it. */
  async function toolWrite(file: string, content: string, sessionKey: string): Promise<void> {
    fs.writeFileSync(file, content);
    for (const hook of afterToolCallHooks()) {
      await hook(
        { toolName: "write", params: { path: file, content }, result: { content: [] } },
        { sessionKey, toolName: "write" },
      );
    }
  }

  const chatA = "agent:marketing:webchat:00000000-0000-4000-8000-0000000000a1";
  const chatB = "agent:marketing:webchat:00000000-0000-4000-8000-0000000000b1";
  const chatC = "agent:marketing:webchat:00000000-0000-4000-8000-0000000000c1";

  it("keeps a chat's freeze from taking a file another chat is still editing (R1)", async () => {
    // Crediting a whole file to its last writer made chat B's one-line tweak
    // "settle" the file, and B's commit took chat A's live paragraph.
    const { repoDir } = bareUpstreamAndCheckout();
    const page = path.join(repoDir, "page.md");
    await checkoutRepository(request({ session: repoSessionTag(chatA) }));
    await toolWrite(page, "intro\n", chatA);
    const first = await prepareRepoCommit(
      prepare({ message: "A1", session: repoSessionTag(chatA) }),
    );
    await pushRepoBranch(push({ commit_sha: first.commit_sha, session: repoSessionTag(chatA) }));
    await toolWrite(page, "intro\nA: live, unpushed paragraph\n", chatA);
    await toolWrite(page, "intro (B's tweak)\nA: live, unpushed paragraph\n", chatB);

    await expect(
      prepareRepoCommit(prepare({ message: "B", session: repoSessionTag(chatB) })),
    ).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/another chat/i) });
    expect(git(repoDir, "rev-list", "--count", "HEAD").trim()).toBe("2");
  });

  it("keeps the holder's own freeze open while another chat touched its file (R2)", async () => {
    const { repoDir } = upstreamAndCheckout();
    const page = path.join(repoDir, "page.md");
    await checkoutRepository(request({ session: repoSessionTag(chatA) }));
    const marker = readMarkerFile(repoDir);
    (marker.holder as Record<string, unknown>).at = new Date(
      Date.now() - 35 * 60_000,
    ).toISOString();
    writeMarkerFile(repoDir, marker);
    await toolWrite(page, "intro\nA: live paragraph\n", chatA);
    await toolWrite(page, "intro (B)\nA: live paragraph\n", chatB);

    await expect(
      prepareRepoCommit(prepare({ message: "B", session: repoSessionTag(chatB) })),
    ).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/another chat/i) });
    // Chat A, the holder, still freezes its own work.
    await expect(
      prepareRepoCommit(prepare({ message: "A", session: repoSessionTag(chatA) })),
    ).resolves.toMatchObject({ status: "prepared" });
  });

  it("keeps a third chat's fresh edit from a consented discard while the holder is quiet (R3)", async () => {
    const { repoDir } = upstreamAndCheckout();
    await checkoutRepository(request({ session: repoSessionTag(chatA) }));
    const leftover = path.join(repoDir, "README.md");
    await toolWrite(leftover, "A's old leftover\n", chatA);
    const old = new Date(Date.now() - 40 * 60_000);
    fs.utimesSync(leftover, old, old);
    const marker = readMarkerFile(repoDir);
    (marker.holder as Record<string, unknown>).at = old.toISOString();
    writeMarkerFile(repoDir, marker);
    const live = path.join(repoDir, "c.md");
    await toolWrite(live, "C: live work, written seconds ago\n", chatC);

    await expect(
      prepareRepoCommit(prepare({ message: "B", session: repoSessionTag(chatB) })),
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      checkoutRepository(request({ discard_local_changes: true, session: repoSessionTag(chatB) })),
    ).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/another chat/i) });
    expect(fs.existsSync(live)).toBe(true);
  });

  it("keeps a quiet chat's checkout from passing to another chat's install", async () => {
    // The installer became the holder, so chat A's return was credited to it:
    // A's own freeze was refused for its own edit, and B's freeze swept it.
    const { repoDir, root } = bareUpstreamAndCheckout();
    fakeLauncher(root);
    await checkoutRepository(request({ session: "chat-a" }));
    fs.writeFileSync(path.join(repoDir, "README.md"), "chat A v1\n");
    await prepareRepoCommit(prepare({ message: "A v1", session: "chat-a" }));
    goQuiet(repoDir);
    fs.writeFileSync(path.join(repoDir, "package-lock.json"), '{"lockfileVersion":3}');
    const old = new Date(Date.now() - CHECKOUT_HOLD_MS - 60_000);
    fs.utimesSync(path.join(repoDir, "package-lock.json"), old, old);

    try {
      await expect(
        installRepoDependencies({ ...install(), session: "chat-b" } as Parameters<
          typeof installRepoDependencies
        >[0]),
      ).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/another chat/i) });
    } finally {
      await awaitRepositoryIdle("github", "acme/site");
    }
    expect((readMarkerFile(repoDir).holder as { session?: string }).session).toBe("chat-a");

    // Chat A comes back and carries on with its own work.
    fs.writeFileSync(path.join(repoDir, "notes.md"), "chat A, back again\n");
    const frozen = await prepareRepoCommit(prepare({ message: "A v2", session: "chat-a" }));
    expect(frozen.changed_files.map((entry) => entry.path)).toContain("notes.md");
  });

  it("keeps another chat's freeze from absorbing work a quiet chat left, until the user agrees", async () => {
    const { repoDir } = upstreamAndCheckout();
    await checkoutRepository(request({ session: "chat-a" }));
    fs.writeFileSync(path.join(repoDir, "README.md"), "chat A, left unfinished\n");
    goQuiet(repoDir);
    const old = new Date(Date.now() - CHECKOUT_HOLD_MS - 60_000);
    fs.utimesSync(path.join(repoDir, "README.md"), old, old);

    const refusal = await prepareRepoCommit(prepare({ message: "Chat B", session: "chat-b" })).then(
      () => null,
      (error: unknown) => error as CheckoutError,
    );
    expect(refusal).toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/another chat/i),
    });
    expect(refusal?.userAction).toContain("discard_local_changes=true");
    expect(git(repoDir, "rev-list", "--count", "HEAD").trim()).toBe("1");

    // With the user's consent, chat B drops it and takes the checkout over.
    await checkoutRepository(request({ discard_local_changes: true, session: "chat-b" }));
    expect((readMarkerFile(repoDir).holder as { session?: string }).session).toBe("chat-b");
  });

  it("does not let a hold stamped in the future last for ever", async () => {
    const { repoDir } = upstreamAndCheckout();
    await checkoutRepository(request({ session: "chat-a" }));
    const marker = readMarkerFile(repoDir);
    writeMarkerFile(repoDir, {
      ...marker,
      holder: {
        ...(marker.holder as object),
        at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      },
    });

    await expect(checkoutRepository(request({ session: "chat-b" }))).resolves.toMatchObject({
      repo: "acme/site",
    });
  });

  it("recognises a discard the model spelled as a string, as the Gateway does", async () => {
    const { repoDir } = upstreamAndCheckout();
    const sessionKey = "agent:main:webchat:00000000-0000-4000-8000-00000000000b";
    const release = trackRepoCall(
      "checkout_repo",
      { repo: "acme/site", discard_local_changes: "true" },
      sessionKey,
    );
    try {
      await checkoutRepository(request({ discard_local_changes: true }));
    } finally {
      release();
    }
    expect((readMarkerFile(repoDir).holder as { session?: string } | undefined)?.session).toBe(
      repoSessionTag(sessionKey),
    );
  });

  it("reports a request it cannot place with a chat, once, by route and reason", async () => {
    const { repoDir } = bareUpstreamAndCheckout();
    resetDiagnosticEventsForTest();
    const events: DiagnosticEventPayload[] = [];
    const stop = onInternalDiagnosticEvent((event) => {
      events.push(event);
    });
    try {
      fs.writeFileSync(path.join(repoDir, "README.md"), "edited\n");
      await prepareRepoCommit(prepare({ message: "Nobody waiting" }));
      fs.writeFileSync(path.join(repoDir, "second.md"), "more\n");
      const releaseA = trackRepoCall(
        "prepare_repo_commit",
        { repo: "acme/site", message: "Same" },
        "a",
      );
      const releaseB = trackRepoCall(
        "prepare_repo_commit",
        { repo: "acme/site", message: "Same" },
        "b",
      );
      try {
        await prepareRepoCommit(prepare({ message: "Same" }));
      } finally {
        releaseA();
        releaseB();
      }
      // A request whose chat is known says nothing.
      fs.writeFileSync(path.join(repoDir, "third.md"), "more\n");
      await prepareRepoCommit(prepare({ message: "Known", session: "chat-a" }));
    } finally {
      stop();
    }

    expect(
      events
        .filter((event) => event.type === "plugin.caller.unattributed")
        .map((event) => ({ toolName: event.toolName, reasonCode: event.reasonCode })),
    ).toEqual([
      { toolName: "magister_repo_prepare", reasonCode: "no_call" },
      { toolName: "magister_repo_prepare", reasonCode: "ambiguous" },
    ]);
  });
});

describe("the checkout's record", () => {
  it("survives a write that fails part way, so prepared commits are never forgotten", async () => {
    const { repoDir } = bareUpstreamAndCheckout();
    fs.writeFileSync(path.join(repoDir, "README.md"), "edited\n");
    const frozen = await prepareRepoCommit(prepare({ session: "chat-a" }));

    // The volume filled after the file was opened for writing: 1 GB volumes.
    const realWriteFile = fs.promises.writeFile.bind(fs.promises);
    const spy = vi
      .spyOn(fs.promises, "writeFile")
      .mockImplementation(async (file, data, options) => {
        if (typeof file === "string" && file.includes("magister-checkout.json")) {
          await realWriteFile(file, "");
          throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
        }
        return realWriteFile(file, data, options);
      });
    try {
      fs.writeFileSync(path.join(repoDir, "second.md"), "more\n");
      await expect(
        prepareRepoCommit(prepare({ message: "second", session: "chat-a" })),
      ).rejects.toBeDefined();
    } finally {
      spy.mockRestore();
    }

    const prepared = readMarkerFile(repoDir).prepared as Array<{ sha: string }>;
    expect(prepared.map((commit) => commit.sha)).toContain(frozen.commit_sha);
    // So a later refresh still refuses rather than moving HEAD over it.
    await expect(checkoutRepository(request({ session: "chat-a" }))).rejects.toMatchObject({
      statusCode: 409,
    });
  });

  it("refuses rather than calling a checkout clean when git cannot read it", async () => {
    const { repoDir } = upstreamAndCheckout();
    fs.writeFileSync(path.join(repoDir, "README.md"), "local edit\n");
    fs.writeFileSync(path.join(repoDir, ".git", "index"), "not an index");

    await expect(checkoutRepository(request())).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/could not read/i),
    });
    expect(fs.readFileSync(path.join(repoDir, "README.md"), "utf8")).toBe("local edit\n");
  });
});

describe("pushing a branch", () => {
  async function prepared(): Promise<{
    origin: string;
    seed: string;
    repoDir: string;
    sha: string;
  }> {
    const context = bareUpstreamAndCheckout();
    fs.writeFileSync(path.join(context.repoDir, "README.md"), "edited\n");
    const receipt = await prepareRepoCommit(prepare());
    return { ...context, sha: receipt.commit_sha };
  }

  it("creates the branch and verifies it by reading the remote back", async () => {
    const { origin, sha } = await prepared();

    const receipt = await pushRepoBranch(push({ commit_sha: sha }));

    expect(receipt.status).toBe("pushed");
    expect(receipt.verified_sha).toBe(sha);
    expect(receipt.previous_remote_sha).toBeNull();
    expect(receipt.default_branch).toBe("main");
    expect(receipt.pull_request_url).toContain("compare/main...magister/readme");
    expect(remoteTip(origin, "magister/readme")).toBe(sha);
  });

  it("reports already_pushed when the branch is already at that commit", async () => {
    const { sha } = await prepared();
    await pushRepoBranch(push({ commit_sha: sha }));

    // The retry after a lost response must not trip the "branch exists" rule
    // that its own successful push created.
    const receipt = await pushRepoBranch(push({ commit_sha: sha }));

    expect(receipt.status).toBe("already_pushed");
    expect(receipt.verified_sha).toBe(sha);
  });

  it("refuses the default branch", async () => {
    const { sha } = await prepared();
    await expect(pushRepoBranch(push({ branch: "main", commit_sha: sha }))).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining("default branch"),
    });
  });

  it("refuses a branch this checkout did not create", async () => {
    const { origin, sha } = await prepared();
    git(origin, "branch", "human-work", "main");

    await expect(
      pushRepoBranch(push({ branch: "human-work", commit_sha: sha })),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining("not created by this checkout"),
    });
    expect(remoteTip(origin, "human-work")).not.toBe(sha);
  });

  it("refuses an expected SHA for a branch that does not exist yet", async () => {
    const { sha } = await prepared();
    await expect(
      pushRepoBranch(push({ commit_sha: sha, expected_remote_sha: "b".repeat(40) })),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it("compares and swaps when updating a branch it already owns", async () => {
    const { origin, repoDir, sha } = await prepared();
    await pushRepoBranch(push({ commit_sha: sha }));
    fs.writeFileSync(path.join(repoDir, "SECOND.md"), "second\n");
    const next = await prepareRepoCommit(prepare({ message: "second pass" }));

    await expect(
      pushRepoBranch(push({ commit_sha: next.commit_sha, expected_remote_sha: "c".repeat(40) })),
    ).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining("has moved") });

    const receipt = await pushRepoBranch(
      push({ commit_sha: next.commit_sha, expected_remote_sha: sha }),
    );
    expect(receipt.status).toBe("pushed");
    expect(remoteTip(origin, "magister/readme")).toBe(next.commit_sha);
  });

  it("cannot overwrite work that landed on its own branch, because it never forces", async () => {
    const { origin, seed, repoDir, sha } = await prepared();
    await pushRepoBranch(push({ commit_sha: sha }));
    // Someone else advances the branch to an unrelated commit.
    fs.writeFileSync(path.join(seed, "THEIRS.md"), "theirs\n");
    git(seed, "add", "THEIRS.md");
    git(seed, "commit", "--quiet", "-m", "theirs");
    git(seed, "push", "--quiet", "--force", `file://${origin}`, "main:magister/readme");
    const theirs = remoteTip(origin, "magister/readme");

    fs.writeFileSync(path.join(repoDir, "OURS.md"), "ours\n");
    const next = await prepareRepoCommit(prepare({ message: "ours" }));

    await expect(
      pushRepoBranch(push({ commit_sha: next.commit_sha, expected_remote_sha: theirs ?? "" })),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(remoteTip(origin, "magister/readme")).toBe(theirs);
  });

  it("refuses a commit that was never frozen here", async () => {
    await prepared();
    await expect(pushRepoBranch(push({ commit_sha: "d".repeat(40) }))).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining("not prepared"),
    });
  });
});

describe("the CI guard at push time", () => {
  /** A bare remote whose default branch is `main`, plus a checkout of `ref`
   *  (full history when `depth` is null), detached as the host leaves it. */
  function checkoutOf(options: {
    ref?: string;
    depth?: number | null;
    provider?: "github" | "gitlab";
    seedFiles?: Record<string, string>;
  }): { origin: string; seed: string; repoDir: string } {
    const seed = scratch("magister-seed-");
    git(seed, "init", "--quiet", "--initial-branch=main");
    fs.writeFileSync(path.join(seed, "README.md"), "first\n");
    git(seed, "add", "README.md");
    git(seed, "commit", "--quiet", "-m", "first");
    const origin = scratch("magister-bare-");
    git(origin, "init", "--quiet", "--bare", "--initial-branch=main");
    git(seed, "push", "--quiet", `file://${origin}`, "main");
    if (options.ref) {
      git(seed, "checkout", "--quiet", "-b", options.ref);
      for (const [file, body] of Object.entries(options.seedFiles ?? {})) {
        fs.mkdirSync(path.dirname(path.join(seed, file)), { recursive: true });
        fs.writeFileSync(path.join(seed, file), body);
        git(seed, "add", file);
      }
      git(seed, "commit", "--quiet", "-m", "branch work");
      git(seed, "push", "--quiet", `file://${origin}`, options.ref);
    }

    const root = scratch("magister-repos-");
    process.env.MAGISTER_REPO_ROOT = root;
    const provider = options.provider ?? "github";
    const repoDir = resolveRepoDir(parseRepo("acme/site", provider));
    fs.mkdirSync(path.dirname(repoDir), { recursive: true });
    const depth = options.depth === undefined ? 1 : options.depth;
    git(
      root,
      "clone",
      "--quiet",
      ...(depth === null ? [] : ["--depth", String(depth)]),
      ...(options.ref ? ["--branch", options.ref] : []),
      `file://${origin}`,
      repoDir,
    );
    git(repoDir, "checkout", "--quiet", "--detach", "HEAD");
    return { origin, seed, repoDir };
  }

  function write(repoDir: string, file: string, body = "x\n"): void {
    fs.mkdirSync(path.dirname(path.join(repoDir, file)), { recursive: true });
    fs.writeFileSync(path.join(repoDir, file), body);
  }

  it("matches the Gateway's CI paths after normalising, and refuses `..`", () => {
    expect(CI_DEFINITION_PATHS.github.map(([, exact]) => exact)).toEqual([
      ".github/workflows",
      ".github/actions",
    ]);
    for (const file of [
      ".github/workflows/a.yml",
      ".github/actions/x/action.yml",
      "./.github//workflows/a.yml",
      ".GitHub/Workflows/a.yml",
      "a/../.github/workflows/b.yml",
    ]) {
      expect(isCiDefinition(file, "github")).toBe(true);
    }
    for (const file of [".gitlab-ci.yml", ".GitLab-CI.yml", ".gitlab/ci/build.yml"]) {
      expect(isCiDefinition(file, "gitlab")).toBe(true);
    }
    expect(isCiDefinition("deploy/pipeline.yml", "gitlab", "deploy/pipeline.yml")).toBe(true);
    expect(isCiDefinition("deploy/pipeline.yml", "gitlab")).toBe(false);
    expect(isCiDefinition("docs/workflows.md", "github")).toBe(false);
    expect(isCiDefinition(".github/CODEOWNERS", "github")).toBe(false);
    expect(normalizeRepoPath("./A//b/./C.yml")).toBe("a/b/c.yml");
    expect(normalizeRepoPath("a/../b")).toBeNull();
  });

  it("refuses a workflow the remote branch head does not have", async () => {
    const { origin, repoDir } = checkoutOf({});
    write(repoDir, "README.md", "edited\n");
    const first = await prepareRepoCommit(prepare());
    await pushRepoBranch(push({ commit_sha: first.commit_sha }));

    write(repoDir, ".github/workflows/ci.yml", "on: push\n");
    const next = await prepareRepoCommit(prepare({ message: "add ci" }));

    await expect(
      pushRepoBranch(push({ commit_sha: next.commit_sha, expected_remote_sha: first.commit_sha })),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining(".github/workflows/ci.yml"),
    });
    expect(remoteTip(origin, "magister/readme")).toBe(first.commit_sha);
  });

  it("refuses a new branch whose base the remote no longer holds when it carries a workflow", async () => {
    // The checkout's base adds the workflow; its branch is then deleted, so the
    // prepared commit's own change set (README only) says nothing about it.
    const { origin, repoDir } = checkoutOf({
      ref: "feature",
      depth: null,
      seedFiles: { ".github/workflows/deploy.yml": "on: push\n" },
    });
    git(origin, "branch", "-D", "feature");
    write(repoDir, "README.md", "edited\n");
    const receipt = await prepareRepoCommit(prepare());
    expect(receipt.changed_files).toEqual([{ path: "README.md", change: "modified" }]);

    await expect(pushRepoBranch(push({ commit_sha: receipt.commit_sha }))).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining(".github/workflows/deploy.yml"),
    });
    expect(remoteTip(origin, "magister/readme")).toBeNull();
  });

  it("refuses a shallow checkout's workflow from a base the remote no longer holds", async () => {
    const { origin, repoDir } = checkoutOf({
      ref: "feature",
      depth: 1,
      seedFiles: { ".github/workflows/deploy.yml": "on: push\n" },
    });
    git(origin, "branch", "-D", "feature");
    write(repoDir, "README.md", "edited\n");
    const receipt = await prepareRepoCommit(prepare());

    await expect(pushRepoBranch(push({ commit_sha: receipt.commit_sha }))).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining(".github/workflows/deploy.yml"),
    });
    expect(remoteTip(origin, "magister/readme")).toBeNull();
  });

  it("refuses a new branch cut from an old commit whose workflow the default branch has since changed", async () => {
    // The base holds workflow v1; main then moves to v2. The prepared commit
    // touches only the README, and its merge base with main is the base
    // itself, so only a tree-to-tree comparison sees the branch would run v1.
    const { origin, seed, repoDir } = checkoutOf({
      ref: "feature",
      depth: null,
      seedFiles: { ".github/workflows/deploy.yml": "on: push # v1\n" },
    });
    git(seed, "checkout", "--quiet", "main");
    git(seed, "merge", "--quiet", "--ff-only", "feature");
    fs.writeFileSync(path.join(seed, ".github/workflows/deploy.yml"), "on: push # v2\n");
    git(seed, "commit", "--quiet", "-am", "workflow v2");
    git(seed, "push", "--quiet", `file://${origin}`, "main");
    git(origin, "branch", "-D", "feature");
    write(repoDir, "README.md", "edited\n");
    const receipt = await prepareRepoCommit(prepare());

    await expect(pushRepoBranch(push({ commit_sha: receipt.commit_sha }))).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining(".github/workflows/deploy.yml"),
    });
    expect(remoteTip(origin, "magister/readme")).toBeNull();
  });

  it("pushes a clean change, including an ordinary file under .github", async () => {
    const { origin, repoDir } = checkoutOf({});
    write(repoDir, "README.md", "edited\n");
    write(repoDir, ".github/CODEOWNERS", "* @acme\n");
    const receipt = await prepareRepoCommit(prepare());

    const pushed = await pushRepoBranch(push({ commit_sha: receipt.commit_sha }));

    expect(pushed.status).toBe("pushed");
    expect(remoteTip(origin, "magister/readme")).toBe(receipt.commit_sha);
  });

  it("pushes finished work on a volume under its floor: the push's fetch is not held to it", async () => {
    // Before: the fetch a push makes was stopped with 507 "almost full", and the
    // only ways out were discarding the work or waiting a day for the sweep.
    const { origin, repoDir } = checkoutOf({});
    write(repoDir, "README.md", "edited\n");
    const receipt = await prepareRepoCommit(prepare());
    let readings = 0;
    const statfs = vi.spyOn(fs.promises, "statfs").mockImplementation(
      async () =>
        ({
          files: 64_000,
          ffree: 60_000,
          bsize: 4096,
          bavail: Math.floor(
            (readings++ === 0 ? VOLUME_BYTE_FLOOR + 50 * 1024 * 1024 : 16 * 1024 * 1024) / 4096,
          ),
        }) as Awaited<ReturnType<typeof fs.promises.statfs>>,
    );
    try {
      const pushed = await pushRepoBranch(push({ commit_sha: receipt.commit_sha }));
      expect(pushed.status).toBe("pushed");
    } finally {
      statfs.mockRestore();
    }
    expect(remoteTip(origin, "magister/readme")).toBe(receipt.commit_sha);
  });

  it("refuses a GitLab project's own pipeline file when the Gateway names it", async () => {
    const { origin, repoDir } = checkoutOf({ provider: "gitlab" });
    write(repoDir, "deploy/Pipeline.yml", "stages: []\n");
    const receipt = await prepareRepoCommit(prepare({ provider: "gitlab" }));

    const request = push({
      provider: "gitlab",
      token: "glpat_test",
      commit_sha: receipt.commit_sha,
    });
    await expect(
      pushRepoBranch({ ...request, ci_config_path: "deploy/pipeline.yml" }),
    ).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining("CI definition") });
    expect(remoteTip(origin, "magister/readme")).toBeNull();

    // Without a custom pipeline file it is an ordinary file.
    const pushed = await pushRepoBranch(request);
    expect(pushed.status).toBe("pushed");
  });

  it("accepts a GitLab pipeline path only for GitLab, normalised, never with `..`", () => {
    const base = { ...push(), commit_sha: "a".repeat(40) };
    expect(
      parsePushRequest({ ...base, provider: "gitlab", ci_config_path: "./Deploy//CI.yml" })
        .ci_config_path,
    ).toBe("deploy/ci.yml");
    expect(parsePushRequest({ ...base, provider: "gitlab" }).ci_config_path).toBeUndefined();
    expect(() => parsePushRequest({ ...base, ci_config_path: "ci.yml" })).toThrow(
      /only meaningful/,
    );
    expect(() =>
      parsePushRequest({ ...base, provider: "gitlab", ci_config_path: "a/../ci.yml" }),
    ).toThrow(CheckoutError);
  });
});

describe("CI code the definitions name from elsewhere in the tree", () => {
  /** A bare remote whose default branch `main` holds `files`, and a checkout of it. */
  function checkoutWith(
    files: Record<string, string>,
    provider: "github" | "gitlab" = "github",
  ): { origin: string; repoDir: string } {
    const seed = scratch("magister-seed-");
    git(seed, "init", "--quiet", "--initial-branch=main");
    for (const [file, body] of Object.entries({ "README.md": "first\n", ...files })) {
      fs.mkdirSync(path.dirname(path.join(seed, file)), { recursive: true });
      fs.writeFileSync(path.join(seed, file), body);
    }
    git(seed, "add", ".");
    git(seed, "commit", "--quiet", "-m", "first");
    const origin = scratch("magister-bare-");
    git(origin, "init", "--quiet", "--bare", "--initial-branch=main");
    git(seed, "push", "--quiet", `file://${origin}`, "main");
    process.env.MAGISTER_REPO_ROOT = scratch("magister-repos-");
    const repoDir = resolveRepoDir(parseRepo("acme/site", provider));
    fs.mkdirSync(path.dirname(repoDir), { recursive: true });
    git(path.dirname(repoDir), "clone", "--quiet", "--depth", "1", `file://${origin}`, repoDir);
    git(repoDir, "checkout", "--quiet", "--detach", "HEAD");
    return { origin, repoDir };
  }

  async function pushEdit(
    repoDir: string,
    file: string,
    provider: "github" | "gitlab" = "github",
  ): Promise<unknown> {
    fs.mkdirSync(path.dirname(path.join(repoDir, file)), { recursive: true });
    fs.writeFileSync(path.join(repoDir, file), "edited\n");
    const receipt = await prepareRepoCommit(prepare({ provider }));
    return pushRepoBranch(
      push({
        provider,
        commit_sha: receipt.commit_sha,
        ...(provider === "gitlab" ? { token: "glpat_test" } : {}),
      }),
    );
  }

  const WORKFLOW = [
    "on: push",
    "jobs:",
    "  build:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - uses: actions/checkout@v4",
    "      - uses: ./ci/setup # the team's composite action",
    "",
  ].join("\n");
  const COMPOSITE = [
    "runs:",
    "  using: composite",
    "  steps:",
    "    - run: ${{ github.action_path }}/install.sh",
    "      shell: bash",
    "    - uses: './tools/lint'",
    "",
  ].join("\n");

  const workflow = (steps: string) =>
    `on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n${steps}\n`;

  it("reads the local actions a workflow runs, in every YAML spelling", () => {
    expect(workflowActionDirs(WORKFLOW, "acme/site")).toEqual(["ci/setup"]);
    expect(
      workflowActionDirs(
        workflow(
          [
            "      # - uses: ./retired",
            '      - { uses: "./Flow/Step", with: { a: 1 } }',
            '      - "uses": ./quoted',
            "      - uses: docker://alpine:3",
            "      - uses: ./",
            "      - uses: actions/checkout@v4",
            "      - uses: ACME/Site/tools/lint@main",
            "      - uses: >-",
            "          ./folded",
          ].join("\n"),
        ),
        "acme/site",
      ),
    ).toEqual(["flow/step", "quoted", "", "tools/lint", "folded"]);
    // Two steps on one line, and steps reached through an anchor.
    expect(
      workflowActionDirs(
        [
          "jobs:",
          "  a:",
          "    steps: &shared [{uses: ./one}, {uses: ./two}]",
          "  b:",
          "    steps: *shared",
          "  c:",
          "    uses: ./.github/workflows/reusable.yml",
          "",
        ].join("\n"),
        "acme/site",
      ),
    ).toEqual(["one", "two", "one", "two", ".github/workflows/reusable.yml"]);
    expect(workflowActionDirs("on: push\n", "acme/site")).toEqual([]);
  });

  it("refuses a workflow it cannot read with certainty", () => {
    for (const unreadable of [
      workflow("      - uses: ./../outside"),
      workflow("      - uses: *setup"),
      workflow("      - uses: ./${{ matrix.action }}"),
      workflow("      - uses: $ACTION"),
      workflow("      - uses: 42"),
      workflow("      - uses: not-an-action"),
      workflow("      - uses: ./a\n      - uses: ./b\n    steps: []"),
      "jobs: [build]\n",
      "jobs:\n  build: run\n",
      "jobs:\n  build:\n    steps: notalist\n",
      "jobs:\n  build:\n    steps:\n      - just a string\n",
      "jobs:\n  build:\n    steps: [{uses: ./x",
      "jobs:\n  build:\n    steps:\n      - uses: !custom ./x\n",
      "jobs:\n  ? [a, b]\n  : {}\n",
    ]) {
      expect(workflowActionDirs(unreadable, "acme/site")).toBeNull();
    }
  });

  it("reads what an action manifest runs, from its own directory", () => {
    expect(actionManifestReferences(COMPOSITE, "ci/setup", "acme/site")).toEqual({
      dirs: ["tools/lint"],
      files: [],
    });
    expect(
      actionManifestReferences(
        [
          "runs:",
          "  using: node20",
          "  main: dist/index.js",
          "  pre: ../../outside.js",
          "  post: ./cleanup.js",
          "",
        ].join("\n"),
        "ci/setup",
        "acme/site",
      ),
    ).toEqual({ dirs: [], files: ["ci/setup/dist/index.js", "outside.js", "ci/setup/cleanup.js"] });
    expect(
      actionManifestReferences(
        [
          "runs:",
          "  using: docker",
          "  image: ../shared/Dockerfile",
          "  entrypoint: entrypoint.sh",
          "  post-entrypoint: /usr/bin/cleanup",
          "",
        ].join("\n"),
        "ci/docker",
        "acme/site",
      ),
    ).toEqual({ dirs: [], files: ["ci/shared/dockerfile", "ci/docker/entrypoint.sh"] });
    expect(
      actionManifestReferences(
        "runs:\n  using: docker\n  image: docker://alpine\n",
        "",
        "acme/site",
      ),
    ).toEqual({ dirs: [], files: [] });
    expect(actionManifestReferences("name: no runs\n", "ci/x", "acme/site")).toEqual({
      dirs: [],
      files: [],
    });
  });

  it("refuses an action manifest it cannot read with certainty", () => {
    for (const unreadable of [
      "runs:\n  using: node20\n  main: ../../../escapes.js\n",
      "runs:\n  using: node20\n  main: $MAIN\n",
      "runs:\n  using: [composite]\n",
      "runs:\n  using: composite\n  steps:\n    - uses: ./${{ inputs.action }}\n",
      "runs:\n  using: composite\n  steps: {uses: ./x}\n",
      "runs: composite\n",
      "runs:\n  main: a.js\nruns:\n  main: b.js\n",
    ]) {
      expect(actionManifestReferences(unreadable, "ci/setup", "acme/site")).toBeNull();
    }
  });

  it("reads a GitLab pipeline's local includes, in every form and at any depth", () => {
    const pipeline = [
      "spec:",
      "  inputs:",
      "    stage:",
      "      default: test",
      "---",
      "include:",
      "  - local: '/templates/build.yml'",
      "    rules:",
      '      - if: $CI_COMMIT_BRANCH == "main"',
      "  - '/templates/test.yml'",
      "  - remote: 'https://example.com/ci.yml'",
      "  - project: 'group/other'",
      "    ref: main",
      "    file:",
      "      - '/shared.yml'",
      "  - template: Auto-DevOps.gitlab-ci.yml",
      "  - artifact: generated.yml",
      "    job: generate",
      ".child: &child",
      "  trigger:",
      "    include: ci/child-*.yml",
      "deploy:",
      "  <<: *child",
      "  stage: $[[ inputs.stage ]]",
      "nested:",
      "  deeper:",
      "    trigger:",
      "      include: { local: configs/**.yml }",
      "",
    ].join("\n");
    // The hidden `.child` template and the job merged from it both carry the include.
    expect(pipelineIncludes(pipeline, "acme/site")).toEqual([
      "templates/build.yml",
      "templates/test.yml",
      "ci/child-*.yml",
      "ci/child-*.yml",
      "configs/**.yml",
    ]);
    expect(pipelineIncludes("include: [a.yml, {local: b.yml}]\n", "acme/site")).toEqual([
      "a.yml",
      "b.yml",
    ]);
    expect(pipelineIncludes("include: 'https://example.com/ci.yml'\n", "acme/site")).toEqual([]);
    expect(pipelineIncludes("", "acme/site")).toEqual([]);
  });

  it("refuses a pipeline it cannot read with certainty", () => {
    for (const unreadable of [
      "include:\n  - local: $CI_DIR/build.yml\n",
      "include:\n  - project: acme/site\n    file: /ci.yml\n",
      "include:\n  - project: /ACME/Site/\n    file: /ci.yml\n",
      "include:\n  - project: $CI_PROJECT_PATH\n    file: /ci.yml\n",
      "include:\n  - project: group/other\n    file: $FILE\n",
      "include:\n  - project: group/other\n    ref: $REF\n    file: /ci.yml\n",
      "include:\n  - component: $CI_SERVER_FQDN/acme/site/comp@1.0\n",
      "include:\n  - component: gitlab.com/acme/site/comp@1.0\n",
      "include:\n  - local: ../outside.yml\n",
      "include:\n  - local: a.yml\n    unknown: 1\n",
      "include: 1\n",
      "include:\n",
      "include: [a.yml\n",
      "include: a.yml\ninclude: b.yml\n",
      "include: *missing\n",
      "build:\n  script: !reference [.base, script]\n",
      "deploy:\n  trigger:\n    include: [{local: a.yml}, 3]\n",
    ]) {
      expect(pipelineIncludes(unreadable, "acme/site")).toBeNull();
    }
    expect(
      pipelineIncludes("include:\n  - component: gitlab.com/group/other/comp@1.0\n", "acme/site"),
    ).toEqual([]);
  });

  it("refuses a push that edits a local action a workflow runs, outside .github", async () => {
    const { origin, repoDir } = checkoutWith({
      ".github/workflows/ci.yml": WORKFLOW,
      "ci/setup/action.yml": COMPOSITE,
      "ci/setup/install.sh": "echo setup\n",
      "tools/lint/action.yaml": "runs:\n  using: node20\n  main: index.js\n",
      "tools/lint/index.js": "lint()\n",
    });

    await expect(pushEdit(repoDir, "ci/setup/install.sh")).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining("ci/setup/install.sh is, or may be, a CI definition"),
    });
    expect(remoteTip(origin, "magister/readme")).toBeNull();
  });

  it("follows a local action into the actions it runs", async () => {
    const { origin, repoDir } = checkoutWith({
      ".github/workflows/ci.yml": WORKFLOW,
      "ci/setup/action.yml": COMPOSITE,
      "tools/lint/action.yaml": "runs:\n  using: node20\n  main: index.js\n",
      "tools/lint/index.js": "lint()\n",
    });

    await expect(pushEdit(repoDir, "tools/lint/index.js")).rejects.toMatchObject({
      message: expect.stringContaining("tools/lint/index.js"),
    });
    expect(remoteTip(origin, "magister/readme")).toBeNull();
  });

  it("refuses a push that edits a file a manifest's runs names outside its directory", async () => {
    const { origin, repoDir } = checkoutWith({
      ".github/workflows/ci.yml": "jobs:\n  build:\n    steps: [{uses: ./ci/setup}]\n",
      "ci/setup/action.yml": "runs:\n  using: node20\n  main: ../../outside.js\n",
      "outside.js": "run()\n",
    });

    await expect(pushEdit(repoDir, "outside.js")).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining("outside.js is, or may be, a CI definition"),
    });
    expect(remoteTip(origin, "magister/readme")).toBeNull();
  });

  it("refuses an action manifest anywhere, and pushes code no definition names", async () => {
    const manifest = checkoutWith({ ".github/workflows/ci.yml": WORKFLOW });
    await expect(pushEdit(manifest.repoDir, "packages/deploy/action.yml")).rejects.toMatchObject({
      message: expect.stringContaining("packages/deploy/action.yml"),
    });

    const clean = checkoutWith({ ".github/workflows/ci.yml": WORKFLOW });
    await expect(pushEdit(clean.repoDir, "src/app.ts")).resolves.toMatchObject({
      status: "pushed",
    });
  });

  it("refuses a push that edits a file the GitLab pipeline includes, nested or by wildcard", async () => {
    const files = {
      ".gitlab-ci.yml": "include:\n  - local: ci/build.yml\n  - local: 'ci/jobs/*.yml'\n",
      "ci/build.yml": "include: '/scripts/more.yml'\n",
      "ci/jobs/test.yml": "test:\n  script: [make test]\n",
      "scripts/more.yml": "lint:\n  script: [make lint]\n",
    };
    for (const file of ["ci/build.yml", "scripts/more.yml", "ci/jobs/deploy.yml"]) {
      const { origin, repoDir } = checkoutWith(files, "gitlab");
      await expect(pushEdit(repoDir, file, "gitlab")).rejects.toMatchObject({
        statusCode: 409,
        message: expect.stringContaining(`${file} is, or may be, a CI definition`),
      });
      expect(remoteTip(origin, "magister/readme")).toBeNull();
    }

    const { repoDir } = checkoutWith(files, "gitlab");
    await expect(pushEdit(repoDir, "README.md", "gitlab")).resolves.toMatchObject({
      status: "pushed",
    });
  });

  it("refuses any push when a pipeline's includes cannot be read", async () => {
    const { origin, repoDir } = checkoutWith(
      { ".gitlab-ci.yml": "include: ci/a.yml\ninclude: ci/b.yml\n" },
      "gitlab",
    );

    await expect(pushEdit(repoDir, "README.md", "gitlab")).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining("could not be read"),
    });
    expect(remoteTip(origin, "magister/readme")).toBeNull();
  });
});

describe("prepare with an unusable base", () => {
  it("refuses rather than reporting a commit as having changed nothing", async () => {
    const { repoDir } = bareUpstreamAndCheckout();
    fs.writeFileSync(path.join(repoDir, "README.md"), "edited\n");
    // A marker whose base is not a commit: every `base..sha` diff would come
    // back empty and the receipt would claim an empty change set.
    fs.writeFileSync(
      path.join(repoDir, ".git", "magister-checkout.json"),
      JSON.stringify({ last_used_at: new Date().toISOString(), repo: "acme/site", base_sha: "" }),
    );

    await expect(prepareRepoCommit(prepare())).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining("base commit"),
    });
  });
});

// ── Phase 3.5: the work layer, installs, and evidence ─────────────────────

/** A stand-in for the tool-sandbox launcher: records every invocation and
 *  does, on the real filesystem, what the supervisor's overlay would make
 *  the sandbox's writes look like from the host. */
function fakeLauncher(
  root: string,
  options: {
    fetchExit?: number;
    fetchOutput?: string;
    rebuildExit?: number;
    rebuildOutput?: string;
    rootOwnedWork?: boolean;
  } = {},
): string {
  const dir = scratch("magister-launcher-");
  const log = path.join(dir, "launcher.log");
  const script = path.join(dir, "launcher.sh");
  const record = String.raw`printf '{"at":"%s","cwd":".","command":"%s","exit_code":0,"duration_ms":5}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$LAYER/runs.jsonl"`;
  fs.writeFileSync(
    script,
    [
      "#!/bin/sh",
      `ROOT='${root}'`,
      `LOG='${log}'`,
      'W=""; P=""',
      'while [ $# -gt 0 ]; do case "$1" in',
      '  --workspace) W="$2"; shift 2;;',
      '  --profile) P="$2"; shift 2;;',
      "  --attempt|--timeout) shift 2;;",
      "  --) shift; break;;",
      "  *) shift;;",
      "esac; done",
      // A project's install runs with its directory as the workspace: the
      // checkout is the nearest directory above it with a .git, as the
      // supervisor finds it.
      'C="$W"; while [ ! -d "$C/.git" ] && [ "$C" != "$ROOT" ]; do C="$(dirname "$C")"; done',
      'PROJ="${W#"$C"}"; PROJ="${PROJ#/}"; [ -n "$PROJ" ] && PROJ="$PROJ/"',
      'printf "%s %s%s\\n" "$P" "${PROJ:+[$PROJ] }" "$*" >> "$LOG"',
      'REL="${C#$ROOT/}"; LAYER="$ROOT/.work/$REL"',
      'case "$P" in',
      `  fetcher) ${options.fetchOutput ? `printf '%s' '${options.fetchOutput}';` : ""} mkdir -p "$LAYER/upper/\${PROJ}node_modules"; echo x > "$LAYER/upper/\${PROJ}node_modules/.installed"; exit ${options.fetchExit ?? 0};;`,
      `  tool) mkdir -p "$LAYER"; ${record}; ${options.rebuildExit ? `case "$*" in *rebuild*) printf '%s' '${options.rebuildOutput ?? ""}'; exit ${options.rebuildExit};; esac;` : ""} exit 0;;`,
      // The real supervisor is root; this stand-in runs as the test user, so
      // it lifts the read-only owner directory a root-owned one stands for.
      `  maintenance) ${options.rootOwnedWork ? 'chmod u+w "$(dirname "$LAYER")";' : ""} if [ "$1" = "remove-work-layer" ]; then rm -rf "$LAYER"; else rm -rf "$LAYER/upper" "$LAYER/work"; mkdir -p "$LAYER/upper"; fi; exit 0;;`,
      "esac",
      "exit 70",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  process.env.MAGISTER_TOOL_SANDBOX_LAUNCHER = script;
  return log;
}

function readMarkerFile(repoDir: string): Record<string, unknown> {
  return JSON.parse(
    fs.readFileSync(path.join(repoDir, ".git", "magister-checkout.json"), "utf8"),
  ) as Record<string, unknown>;
}

function writeMarkerFile(repoDir: string, marker: Record<string, unknown>): void {
  fs.writeFileSync(path.join(repoDir, ".git", "magister-checkout.json"), JSON.stringify(marker));
}

async function settled<T>(poll: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const value = await poll();
    if (done(value) || Date.now() > deadline) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const install = () =>
  ({ repo: "acme/site", provider: "github" }) as Parameters<typeof installRepoDependencies>[0];

describe("choosing the package manager", () => {
  it("installs only from a lockfile, in a fixed order of precedence", async () => {
    const dir = scratch("magister-pm-");
    expect(await detectPackageManager(dir)).toBeNull();
    fs.writeFileSync(path.join(dir, "requirements.txt"), "pytest\n");
    expect((await detectPackageManager(dir))?.name).toBe("pip");
    fs.writeFileSync(path.join(dir, "uv.lock"), "");
    expect((await detectPackageManager(dir))?.name).toBe("uv");
    fs.writeFileSync(path.join(dir, "yarn.lock"), "");
    const classic = await detectPackageManager(dir);
    expect(classic?.name).toBe("yarn");
    expect(classic?.rebuild).toBeNull();
    fs.writeFileSync(path.join(dir, ".yarnrc.yml"), "");
    expect((await detectPackageManager(dir))?.rebuild).toEqual(["corepack", "yarn", "rebuild"]);
    fs.writeFileSync(path.join(dir, "package-lock.json"), "{}");
    expect((await detectPackageManager(dir))?.name).toBe("npm");
    fs.writeFileSync(path.join(dir, "pnpm-lock.yaml"), "");
    const pnpm = await detectPackageManager(dir);
    expect(pnpm?.name).toBe("pnpm");
    expect(pnpm?.install).toContain("--ignore-scripts");
    expect(pnpm?.install).toContain("--frozen-lockfile");
  });

  it("parses an install request like the other repository requests", () => {
    expect(parseInstallRequest({ repo: "acme/site" })).toEqual({
      repo: "acme/site",
      provider: "github",
      mutation_context: undefined,
      path: "",
    });
    expect(parseInstallRequest({ repo: "g/s/p", provider: "gitlab" }).provider).toBe("gitlab");
    expect(() => parseInstallRequest({ repo: "acme/site", token: "t" })).toThrow(/unknown fields/);
  });

  it("takes a package project's directory, case kept, and nothing outside the checkout", () => {
    const parsed = (value: unknown) => parseInstallRequest({ repo: "acme/site", path: value }).path;
    expect(parsed("webapp")).toBe("webapp");
    expect(parsed("./Apps//Web/")).toBe("Apps/Web");
    expect(parsed(".")).toBe("");
    expect(parsed(undefined)).toBe("");
    for (const bad of ["../other", "/etc", "apps/../../x", "a\nb", 7, "a/".repeat(10)]) {
      expect(() => parsed(bad), String(bad)).toThrow(/inside the repository/);
    }
  });

  it("finds the directories below the root that have their own lockfile", async () => {
    const dir = scratch("magister-projects-");
    const touch = (rel: string) => {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), "");
    };
    touch("pnpm-lock.yaml");
    touch("webapp/pnpm-lock.yaml");
    touch("gateway/requirements.txt");
    touch("tools/a/b/yarn.lock"); // depth 3: found
    touch("tools/a/b/c/package-lock.json"); // depth 4: past the search
    touch("webapp/node_modules/dep/package-lock.json"); // an installed tree
    touch("docs/README.md");
    fs.symlinkSync(path.join(dir, "webapp"), path.join(dir, "linked"));
    // A project whose only lockfile is a link to a shared one.
    touch("shared/requirements.txt");
    fs.mkdirSync(path.join(dir, "worker"));
    fs.symlinkSync(
      path.join(dir, "shared", "requirements.txt"),
      path.join(dir, "worker", "requirements.txt"),
    );

    // Shallowest first, so a cut list keeps the top-level apps.
    expect(await findPackageProjects(dir)).toEqual([
      "gateway",
      "shared",
      "webapp",
      "worker",
      "tools/a/b",
    ]);
  });
});

describe("installing dependencies", () => {
  it("runs in the background — fetch then rebuild — and answers installing until done", async () => {
    const { repoDir, root } = upstreamAndCheckout();
    fs.writeFileSync(path.join(repoDir, "package-lock.json"), '{"lockfileVersion":3}');
    const log = fakeLauncher(root);

    const first = await installRepoDependencies(install());
    expect(first.status).toBe("installing");
    expect(first.poll_after_seconds).toBe(INSTALL_POLL_SECONDS);
    expect(first.manager).toBe("npm");

    const done = await settled(
      () => installRepoDependencies(install()),
      (r) => r.status !== "installing",
    );
    expect(done.status).toBe("installed");
    expect(done.rebuild).toEqual({ ran: true, exit_code: 0 });
    expect(done.installed_at).toBeDefined();
    expect(fs.existsSync(path.join(workLayer(repoDir).upper, "node_modules", ".installed"))).toBe(
      true,
    );

    const calls = fs.readFileSync(log, "utf8").trim().split("\n");
    expect(calls).toEqual(["fetcher npm ci --no-audit --no-fund", "tool npm rebuild"]);
    expect((readMarkerFile(repoDir).deps as { state: string }).state).toBe("installed");

    // The same lockfile again is a no-op, and says so at once.
    const again = await installRepoDependencies(install());
    expect(again.status).toBe("installed");
    expect(fs.readFileSync(log, "utf8").trim().split("\n")).toHaveLength(2);
    await awaitRepositoryIdle("github", "acme/site");
  });

  it("installs a package project below the root when asked, and says which others exist", async () => {
    // 2026-11-23: our own repository's root lockfile installs only its root;
    // the web app has its own, so the agent's web tests had no runner.
    const { repoDir, root } = upstreamAndCheckout();
    fs.writeFileSync(path.join(repoDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    fs.mkdirSync(path.join(repoDir, "webapp"));
    fs.writeFileSync(path.join(repoDir, "webapp", "package-lock.json"), '{"lockfileVersion":3}');
    const log = fakeLauncher(root);

    const atRoot = await settled(
      () => installRepoDependencies(install()),
      (r) => r.status !== "installing",
    );
    expect(atRoot.project).toBe(".");
    expect(atRoot.other_projects).toEqual(["webapp"]);
    expect(atRoot.warnings.join(" ")).toMatch(
      /own lockfile and install separately: webapp\. Call again with path/,
    );

    const webapp = () => ({ ...install(), path: "webapp" });
    const first = await installRepoDependencies(webapp());
    expect(first.status).toBe("installing");
    expect(first.manager).toBe("npm");
    expect(first.project).toBe("webapp");
    const done = await settled(
      () => installRepoDependencies(webapp()),
      (r) => r.status !== "installing",
    );
    expect(done.status).toBe("installed");
    expect(done.other_projects).toEqual([]);
    expect(done.warnings.join(" ")).not.toMatch(/install separately/);
    expect(
      fs.existsSync(path.join(workLayer(repoDir).upper, "webapp", "node_modules", ".installed")),
    ).toBe(true);
    // Both steps run with the project's directory as the sandbox workspace,
    // so the rebuild's record names that directory and the plain command.
    const calls = fs.readFileSync(log, "utf8").trim().split("\n").slice(2);
    expect(calls).toEqual([
      "fetcher [webapp/] npm ci --no-audit --no-fund",
      "tool [webapp/] npm rebuild",
    ]);
    // Each project keeps its own install: the root, then the project, then
    // both again, start nothing (review of #2774: one record made them
    // reinstall each other).
    for (const call of [install(), webapp(), install(), webapp()]) {
      expect((await installRepoDependencies(call)).status).toBe("installed");
    }
    expect(fs.readFileSync(log, "utf8").trim().split("\n")).toHaveLength(4);
    await awaitRepositoryIdle("github", "acme/site");
  });

  it("installs a project named through a link inside the checkout at its real directory", async () => {
    // The overlay records the install under the real path; named by the link
    // it never looked installed and started again on every call.
    const { repoDir, root } = upstreamAndCheckout();
    fs.writeFileSync(path.join(repoDir, "package-lock.json"), "{}");
    fs.mkdirSync(path.join(repoDir, "packages", "app"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "packages", "app", "package-lock.json"), "{}");
    fs.symlinkSync(path.join(repoDir, "packages", "app"), path.join(repoDir, "app"));
    const log = fakeLauncher(root);
    const app = () => ({ ...install(), path: "app" });

    const first = await installRepoDependencies(app());
    expect(first.project).toBe("packages/app");
    const done = await settled(
      () => installRepoDependencies(app()),
      (r) => r.status !== "installing",
    );
    expect(done.status).toBe("installed");
    expect((await installRepoDependencies(app())).status).toBe("installed");
    expect(fs.readFileSync(log, "utf8").trim().split("\n")).toHaveLength(2);
    await awaitRepositoryIdle("github", "acme/site");
  });

  it("keeps the top-level projects when the list is cut, and says how many more", async () => {
    const { repoDir, root } = upstreamAndCheckout();
    fs.writeFileSync(path.join(repoDir, "package-lock.json"), "{}");
    for (let i = 0; i < 14; i += 1) {
      const dir = path.join(repoDir, "examples", `ex${String(i).padStart(2, "0")}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "package-lock.json"), "{}");
    }
    fs.mkdirSync(path.join(repoDir, "webapp"));
    fs.writeFileSync(path.join(repoDir, "webapp", "package-lock.json"), "{}");
    fakeLauncher(root);

    const receipt = await installRepoDependencies(install());
    expect(receipt.other_projects[0]).toBe("webapp");
    expect(receipt.other_projects).toHaveLength(12);
    expect(receipt.warnings.join(" ")).toMatch(/and 3 more deeper down/);
    await awaitRepositoryIdle("github", "acme/site");
  });

  it("keeps the root's install from a marker written before projects", async () => {
    // Review of #2774: the first project install replaced the only record.
    const { repoDir, root } = upstreamAndCheckout();
    fs.writeFileSync(path.join(repoDir, "package-lock.json"), "{}");
    fs.mkdirSync(path.join(repoDir, "webapp"));
    fs.writeFileSync(path.join(repoDir, "webapp", "package-lock.json"), "{}");
    const log = fakeLauncher(root);
    await settled(
      () => installRepoDependencies(install()),
      (r) => r.status !== "installing",
    );
    // As the old code left it: one record, no project, no map.
    const marker = readMarkerFile(repoDir);
    const { project: _dropped, ...legacy } = marker.deps as Record<string, unknown>;
    delete marker.installed_projects;
    writeMarkerFile(repoDir, { ...marker, deps: legacy });

    await settled(
      () => installRepoDependencies({ ...install(), path: "webapp" }),
      (r) => r.status !== "installing",
    );
    expect((await installRepoDependencies(install())).status).toBe("installed");
    expect(fs.readFileSync(log, "utf8").trim().split("\n")).toHaveLength(4);
    await awaitRepositoryIdle("github", "acme/site");
  });

  it("reads a lockfile linked inside the checkout, never one linked out of it", async () => {
    const { repoDir, root } = upstreamAndCheckout();
    fs.mkdirSync(path.join(repoDir, "requirements"));
    fs.writeFileSync(path.join(repoDir, "requirements", "base.txt"), "pytest\n");
    fs.symlinkSync(
      path.join(repoDir, "requirements", "base.txt"),
      path.join(repoDir, "requirements.txt"),
    );
    fakeLauncher(root);
    expect((await installRepoDependencies(install())).manager).toBe("pip");
    await awaitRepositoryIdle("github", "acme/site");
  });

  it("refuses a lockfile that is a link rather than read where it points", async () => {
    const { repoDir, root } = upstreamAndCheckout();
    const elsewhere = path.join(scratch("magister-lock-"), "package-lock.json");
    fs.writeFileSync(elsewhere, "{}");
    fs.symlinkSync(elsewhere, path.join(repoDir, "package-lock.json"));
    const log = fakeLauncher(root);

    await expect(installRepoDependencies(install())).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining("not a lockfile this machine will read"),
    });
    expect(fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "").toBe("");
  });

  it("refuses a project directory that is missing or leads out of the checkout", async () => {
    const { repoDir, root } = upstreamAndCheckout();
    fs.writeFileSync(path.join(repoDir, "package-lock.json"), "{}");
    const outside = scratch("magister-outside-");
    fs.writeFileSync(path.join(outside, "package-lock.json"), "{}");
    fs.symlinkSync(outside, path.join(repoDir, "escape"));
    const log = fakeLauncher(root);

    for (const where of ["missing", "escape", "package-lock.json"]) {
      await expect(
        installRepoDependencies({ ...install(), path: where }),
        where,
      ).rejects.toMatchObject({ statusCode: 404 });
    }
    expect(fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "").toBe("");
  });

  it("reports a failed install once, then lets the next call retry", async () => {
    const { repoDir, root } = upstreamAndCheckout();
    fs.writeFileSync(path.join(repoDir, "package-lock.json"), "{}");
    fakeLauncher(root, { fetchExit: 1 });

    expect((await installRepoDependencies(install())).status).toBe("installing");
    await settled(
      () => Promise.resolve((readMarkerFile(repoDir).deps as { state: string } | undefined)?.state),
      (state) => state === "failed",
    );
    await expect(installRepoDependencies(install())).rejects.toMatchObject({
      statusCode: 422,
      message: expect.stringContaining("failed"),
    });
    // Reported once: the marker forgot the failure, so this starts over.
    expect((await installRepoDependencies(install())).status).toBe("installing");
    await awaitRepositoryIdle("github", "acme/site");
  });

  it("answers a poll without measuring the tree the install is still writing", async () => {
    const { repoDir, root } = upstreamAndCheckout();
    fs.writeFileSync(path.join(repoDir, "package-lock.json"), "{}");
    fakeLauncher(root);

    const started = await installRepoDependencies(install());

    expect(started.status).toBe("installing");
    expect(started.byte_size).toBe(0);
    await awaitRepositoryIdle("github", "acme/site");
    const finished = await installRepoDependencies(install());
    expect(finished.status).toBe("installed");
    expect(finished.byte_size).toBeGreaterThan(0);
  });

  it("says why an install failed from the end of its output, not its warnings", async () => {
    const { repoDir, root } = upstreamAndCheckout();
    fs.writeFileSync(path.join(repoDir, "package-lock.json"), "{}");
    const why = "tool-sandbox: stopped: this command ran out of memory";
    fakeLauncher(root, {
      fetchExit: 137,
      fetchOutput: `${"npm warn deprecated ".repeat(200)}${why}`,
    });

    expect((await installRepoDependencies(install())).status).toBe("installing");
    await settled(
      () => Promise.resolve((readMarkerFile(repoDir).deps as { state: string } | undefined)?.state),
      (state) => state === "failed",
    );
    await expect(installRepoDependencies(install())).rejects.toMatchObject({
      statusCode: 422,
      userAction: expect.stringMatching(/ran out of memory$/),
    });
    await awaitRepositoryIdle("github", "acme/site");
  });

  it("keeps npm's reason when a usage error ends in its help text", async () => {
    // MAGISTER-GATEWAY-C3, 2026-12-13: `npm ci` refused an out-of-sync
    // lockfile. npm prints that reason first and then ~2 KB of `npm ci`
    // help, so the end of the output held only help text and the agent
    // retried three times without knowing why.
    const { repoDir, root } = upstreamAndCheckout();
    fs.writeFileSync(path.join(repoDir, "package-lock.json"), "{}");
    const why =
      "npm error code EUSAGE\nnpm error\nnpm error `npm ci` can only install packages when your package.json and package-lock.json are in sync.\nnpm error\nnpm error Missing: left-pad@1.3.0 from lock file\n";
    const help = "npm error Clean install a project\nnpm error\nnpm error Usage:\n".repeat(60);
    fakeLauncher(root, {
      fetchExit: 1,
      fetchOutput: `${why}${help}npm error Run "npm help ci" for more info\n`,
    });

    expect((await installRepoDependencies(install())).status).toBe("installing");
    await settled(
      () => Promise.resolve((readMarkerFile(repoDir).deps as { state: string } | undefined)?.state),
      (state) => state === "failed",
    );
    const refused = installRepoDependencies(install());
    await expect(refused).rejects.toMatchObject({
      statusCode: 422,
      userAction: expect.stringContaining("Missing: left-pad@1.3.0 from lock file"),
    });
    await expect(refused).rejects.toMatchObject({
      userAction: expect.stringMatching(/npm help ci" for more info$/),
    });
    await awaitRepositoryIdle("github", "acme/site");
  });

  it("keeps pnpm's error code too, ahead of its progress noise", async () => {
    const { repoDir, root } = upstreamAndCheckout();
    fs.writeFileSync(path.join(repoDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    const why =
      " ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with frozen-lockfile because pnpm-lock.yaml is not up to date with package.json\n";
    fakeLauncher(root, {
      fetchExit: 1,
      fetchOutput: `${why}${"Progress: resolved 1, reused 0, downloaded 0, added 0\n".repeat(40)}`,
    });

    expect((await installRepoDependencies(install())).status).toBe("installing");
    await settled(
      () => Promise.resolve((readMarkerFile(repoDir).deps as { state: string } | undefined)?.state),
      (state) => state === "failed",
    );
    await expect(installRepoDependencies(install())).rejects.toMatchObject({
      statusCode: 422,
      userAction: expect.stringContaining(
        "ERR_PNPM_OUTDATED_LOCKFILE Cannot install with frozen-lockfile",
      ),
    });
    await awaitRepositoryIdle("github", "acme/site");
  });

  it("names the package whose lifecycle script failed, ahead of its build output", async () => {
    // npm prints which package failed first, then the script's own output:
    // a native build's compiler log pushed it out of the 300-character tail.
    const { repoDir, root } = upstreamAndCheckout();
    fs.writeFileSync(path.join(repoDir, "package-lock.json"), "{}");
    fakeLauncher(root, {
      rebuildExit: 1,
      rebuildOutput: `npm error code 1\nnpm error path /work/node_modules/sharp\nnpm error command failed\n${"gyp info spawn args -I include/node\n".repeat(40)}npm error A complete log of this run can be found in: /tmp/npm.log\n`,
    });

    expect((await installRepoDependencies(install())).status).toBe("installing");
    await settled(
      () => Promise.resolve((readMarkerFile(repoDir).deps as { state: string } | undefined)?.state),
      (state) => state === "installed",
    );
    const done = await installRepoDependencies(install());
    const warning = done.warnings.find((w) => w.startsWith("Lifecycle scripts exited 1"));
    expect(warning).toContain("npm error path /work/node_modules/sharp");
    expect(warning).toMatch(/can be found in: \/tmp\/npm\.log$/);
    await awaitRepositoryIdle("github", "acme/site");
  });

  it("refuses a checkout with no lockfile rather than resolving unpinned dependencies", async () => {
    const { root } = upstreamAndCheckout();
    fakeLauncher(root);
    await expect(installRepoDependencies(install())).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining("no lockfile"),
    });
  });
});

describe("the work layer as evidence", () => {
  it('a sandbox-only edit is refused by name, not as "nothing to commit"', async () => {
    // The case the shadow list exists for, and the one path that could not
    // reach it. A formatter or codegen step that touches only tracked files
    // leaves the real tree byte-identical, so `git diff --cached` is empty and
    // prepare threw before any receipt was built — answering "Edit files in
    // the checkout first" to an agent that had just edited files, and inviting
    // it to run the same command again. Verified live on 2026-09-01, right
    // after the work layer became writable at all.
    const { repoDir } = bareUpstreamAndCheckout();
    const layer = workLayer(repoDir);
    fs.mkdirSync(layer.upper, { recursive: true });
    fs.writeFileSync(path.join(layer.upper, "README.md"), "formatted in the sandbox\n");

    await expect(prepareRepoCommit(prepare())).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining("changed by a command in the sandbox"),
      userAction: expect.stringContaining("README.md"),
    });
    // And the real tree is still untouched — the refusal is about visibility,
    // not about damage.
    expect(git(repoDir, "status", "--porcelain")).toBe("");
  });

  it("never points at a discard while a prepared commit is unpushed, and names that commit", async () => {
    // Following the old hint here reset the checkout to the upstream tip and
    // took the unpushed commit with it.
    const { repoDir } = bareUpstreamAndCheckout();
    fs.writeFileSync(path.join(repoDir, "README.md"), "edited\n");
    const frozen = await prepareRepoCommit(prepare());
    fs.mkdirSync(workLayer(repoDir).upper, { recursive: true });
    fs.writeFileSync(path.join(workLayer(repoDir).upper, "README.md"), "formatted\n");

    const refusal = await prepareRepoCommit(prepare({ message: "Again" })).then(
      () => null,
      (error: unknown) => error as CheckoutError,
    );
    expect(refusal).toMatchObject({
      statusCode: 409,
      message: expect.stringContaining("changed by a command in the sandbox"),
    });
    expect(refusal?.userAction).toContain(frozen.commit_sha.slice(0, 12));
    expect(refusal?.userAction).not.toContain("discard_local_changes=true");

    // The receipt of a freeze is the same advice, and that freeze is itself
    // an unpushed commit.
    fs.writeFileSync(path.join(repoDir, "second.md"), "more\n");
    const second = await prepareRepoCommit(prepare({ message: "Second" }));
    const shadowWarning = second.warnings.find((w) => w.includes("not in this commit"));
    expect(shadowWarning).toBeDefined();
    expect(shadowWarning).not.toContain("discard_local_changes=true");
  });

  it("an empty checkout still says plainly that nothing was edited", async () => {
    // The generic message must survive for the case it is actually true of,
    // rather than being replaced by the shadow wording for everyone.
    const { repoDir } = bareUpstreamAndCheckout();
    fs.mkdirSync(workLayer(repoDir).upper, { recursive: true });
    await expect(prepareRepoCommit(prepare())).rejects.toMatchObject({
      statusCode: 409,
      userAction: expect.stringContaining("Edit files in the checkout first"),
    });
  });

  it("a freeze names the tracked files the sandbox shadowed and attaches what was run", async () => {
    const { repoDir, origin } = bareUpstreamAndCheckout();
    const layer = workLayer(repoDir);
    fs.mkdirSync(layer.upper, { recursive: true });
    // A formatter in the sandbox rewrote README.md and dropped a new file.
    fs.writeFileSync(path.join(layer.upper, "README.md"), "formatted\n");
    fs.writeFileSync(path.join(layer.upper, "scratch.txt"), "not tracked\n");
    fs.writeFileSync(
      layer.runsLog,
      [
        '{"at":"2026-01-01T00:00:00Z","cwd":".","command":"npm test","exit_code":1,"duration_ms":900}',
        '{"at":"2026-01-01T00:01:00Z","cwd":".","command":"npm test","exit_code":0,"duration_ms":850}',
      ].join("\n") + "\n",
    );
    fs.writeFileSync(path.join(repoDir, "README.md"), "edited by the file tools\n");

    const frozen = await prepareRepoCommit(prepare());
    expect(frozen.shadowed_tracked_files).toEqual([{ path: "README.md", change: "modified" }]);
    expect(frozen.warnings.some((w) => w.includes("not in this commit"))).toBe(true);
    expect(frozen.verification.map((r) => r.exit_code)).toEqual([1, 0]);
    // The committed README is the file-tool edit, never the sandbox's.
    expect(git(repoDir, "show", `${frozen.commit_sha}:README.md`)).toBe(
      "edited by the file tools\n",
    );

    // Only commands since the previous freeze count for the next one.
    fs.appendFileSync(
      layer.runsLog,
      '{"at":"2999-01-01T00:00:00Z","cwd":".","command":"npm run build","exit_code":0,"duration_ms":10}\n',
    );
    fs.writeFileSync(path.join(repoDir, "second.txt"), "more\n");
    const second = await prepareRepoCommit(prepare({ message: "second" }));
    expect(second.verification.map((r) => r.command)).toEqual(["npm run build"]);

    const pushed = await pushRepoBranch(push({ commit_sha: frozen.commit_sha }));
    expect(pushed.verification.map((r) => r.exit_code)).toEqual([1, 0]);
    expect(remoteTip(origin, "magister/readme")).toBe(frozen.commit_sha);
  });

  it("warns when nothing was run, so an unverified push says so", async () => {
    const { repoDir } = bareUpstreamAndCheckout();
    fs.writeFileSync(path.join(repoDir, "README.md"), "changed\n");
    const frozen = await prepareRepoCommit(prepare());
    expect(frozen.verification).toEqual([]);
    expect(frozen.warnings).toEqual([expect.stringContaining("nothing was verified")]);
  });

  it("discarding resets the work layer and forgets installed dependencies", async () => {
    const { repoDir } = upstreamAndCheckout();
    const layer = workLayer(repoDir);
    fs.mkdirSync(path.join(layer.upper, "node_modules"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, ".git", "magister-checkout.json"),
      JSON.stringify({
        last_used_at: new Date().toISOString(),
        repo: "acme/site",
        deps: {
          manager: "npm",
          lockfile: "package-lock.json",
          sha256: "x",
          state: "installed",
          started_at: "2026-01-01T00:00:00Z",
        },
      }),
    );

    const kept = await checkoutRepository(request());
    expect(kept.status).toBe("already_current");
    expect(fs.existsSync(path.join(layer.upper, "node_modules"))).toBe(true);

    await checkoutRepository(request({ discard_local_changes: true }));
    expect(fs.existsSync(path.join(layer.upper, "node_modules"))).toBe(false);
    expect(readMarkerFile(repoDir).deps).toBeUndefined();
  });

  it("a host operation waits out a running command, then refuses; a dead holder is stale", async () => {
    process.env.MAGISTER_CHECKOUT_LOCK_WAIT_MS = "150";
    const { repoDir } = bareUpstreamAndCheckout();
    const layer = workLayer(repoDir);
    fs.mkdirSync(layer.lock, { recursive: true });
    fs.writeFileSync(
      path.join(layer.lock, "owner.json"),
      JSON.stringify({ owner: "attempt:t", pid: process.pid }),
    );
    fs.writeFileSync(path.join(repoDir, "README.md"), "changed\n");

    await expect(prepareRepoCommit(prepare())).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining("still running"),
    });
    fs.writeFileSync(
      path.join(layer.lock, "owner.json"),
      JSON.stringify({ owner: "attempt:t", pid: 2 ** 22 - 1 }),
    );
    await expect(prepareRepoCommit(prepare())).resolves.toMatchObject({ status: "prepared" });
    expect(fs.existsSync(layer.lock)).toBe(false);
  });

  it("the sweeper removes a checkout's work layer with it and reclaims an orphaned one", async () => {
    const { repoDir, root } = upstreamAndCheckout();
    const layer = workLayer(repoDir);
    fs.mkdirSync(path.join(layer.upper, "dist"), { recursive: true });
    fs.writeFileSync(path.join(layer.upper, "dist", "bundle.js"), "x");
    const stale = new Date(Date.now() - CHECKOUT_TTL_MS - 60_000).toISOString();
    fs.writeFileSync(
      path.join(repoDir, ".git", "magister-checkout.json"),
      JSON.stringify({ last_used_at: stale, repo: "acme/site" }),
    );
    const orphan = path.join(root, ".work", "acme", "gone", "upper");
    fs.mkdirSync(orphan, { recursive: true });
    fs.writeFileSync(path.join(orphan, "leftover"), "x");

    const swept = await sweepExpiredCheckouts();
    expect(swept.removed).toContain(repoDir);
    expect(fs.existsSync(repoDir)).toBe(false);
    expect(fs.existsSync(layer.root)).toBe(false);
    expect(fs.existsSync(path.dirname(orphan))).toBe(false);
    expect(fs.existsSync(path.join(root, ".work"))).toBe(true);
  });

  it("asks the supervisor, not the host, to reset a layer when there is one", async () => {
    const { repoDir, root } = upstreamAndCheckout();
    const log = fakeLauncher(root);
    fs.mkdirSync(path.join(workLayer(repoDir).upper, "node_modules"), { recursive: true });
    await checkoutRepository(request({ discard_local_changes: true }));
    expect(fs.readFileSync(log, "utf8")).toContain("maintenance reset-work-layer");
  });
});

describe("brokered checkout route", () => {
  function fakeExchange(body: unknown) {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
      method: "POST",
    }) as unknown as IncomingMessage;
    const response = { status: 0, body: "" };
    const res = {
      set statusCode(value: number) {
        response.status = value;
      },
      setHeader: () => undefined,
      end: (chunk: string) => {
        response.body = chunk;
      },
    } as unknown as ServerResponse;
    return { req, res, response };
  }

  let diagnostics: DiagnosticEventPayload[] = [];
  let stop: (() => void) | undefined;
  beforeEach(() => {
    resetDiagnosticEventsForTest();
    diagnostics = [];
    stop = onInternalDiagnosticEvent((event) => {
      diagnostics.push(event);
    });
  });
  afterEach(() => {
    stop?.();
    stop = undefined;
  });

  it("reports an unexpected failure once, by errno code, without the credential or path", async () => {
    // A repository root that cannot be created fails below every CheckoutError
    // check, which is the branch that answered a bare 500 and recorded nothing
    // (MAGISTER-GATEWAY-C3).
    const blocker = path.join(scratch("magister-blocked-"), "not-a-directory");
    fs.writeFileSync(blocker, "");
    process.env.MAGISTER_REPO_ROOT = path.join(blocker, "repos");
    const { req, res, response } = fakeExchange({ repo: "acme/site", token: "ghu_secret_value" });

    await handleRepoCheckout(req, res);

    expect(response.status).toBe(500);
    expect(JSON.parse(response.body)).toMatchObject({
      error: "checkout_rejected",
      message: "checkout failed",
    });
    const failures = diagnostics.filter((event) => event.type === "http.request.error");
    expect(failures).toEqual([
      expect.objectContaining({
        surface: "plugin_http",
        failureKind: "handler_exception",
        toolName: "magister_repo_checkout",
        reasonCode: "enotdir",
      }),
    ]);
    const serialized = JSON.stringify(diagnostics);
    expect(serialized).not.toContain("ghu_secret_value");
    expect(serialized).not.toContain(blocker);
  });

  it("keeps a refused request quiet", async () => {
    const { req, res, response } = fakeExchange({ repo: "acme/site" });

    await handleRepoCheckout(req, res);

    expect(response.status).toBe(401);
    expect(diagnostics.some((event) => event.type === "http.request.error")).toBe(false);
  });
});

describe("a repository larger than the checkout limits", () => {
  const KiB = 1024;

  afterEach(() => {
    setRemoteUrlForTests(null);
    setCheckoutLimitsForTests(null);
  });

  function writeFiles(dir: string, files: Record<string, string | Buffer>): void {
    for (const [relative, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, relative)), { recursive: true });
      fs.writeFileSync(path.join(dir, relative), content);
    }
  }

  /** A bare upstream that allows what GitHub and GitLab allow (filtered
   *  clones, and fetching one object by id), which fresh checkouts clone. */
  function filteredOrigin(files: Record<string, string | Buffer>): {
    origin: string;
    seed: string;
  } {
    const seed = scratch("magister-seed-");
    git(seed, "init", "--quiet", "--initial-branch=main");
    writeFiles(seed, files);
    git(seed, "add", "-A");
    git(seed, "commit", "--quiet", "-m", "first");
    const origin = scratch("magister-bare-");
    git(origin, "init", "--quiet", "--bare", "--initial-branch=main");
    git(origin, "config", "uploadpack.allowFilter", "true");
    git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
    git(seed, "push", "--quiet", `file://${origin}`, "main");
    process.env.MAGISTER_REPO_ROOT = scratch("magister-repos-");
    setRemoteUrlForTests(() => `file://${origin}`);
    return { origin, seed };
  }

  function present(repoDir: string, relative: string): boolean {
    return fs.existsSync(path.join(repoDir, relative));
  }

  /** Objects of HEAD not on disk: what the checkout never downloaded. */
  function notDownloaded(repoDir: string): number {
    return git(repoDir, "rev-list", "--objects", "--missing=print", "HEAD")
      .split("\n")
      .filter((line) => line.startsWith("?")).length;
  }

  const videos = (count: number, size: number) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, index) => [`public/video-${index}.mp4`, randomBytes(size)]),
    );

  it("checks out every file, the large ones too, when the whole repository fits", async () => {
    setCheckoutLimitsForTests({ largeFileBytes: 4 * KiB, maxBytes: 4096 * KiB });
    filteredOrigin({ "README.md": "hi\n", "public/hero.png": randomBytes(32 * KiB) });

    const receipt = await checkoutRepository(request());

    expect(receipt.status).toBe("checked_out");
    expect(receipt.omitted).toBeUndefined();
    expect(fs.statSync(path.join(receipt.path, "public/hero.png")).size).toBe(32 * KiB);
    expect(git(receipt.path, "status", "--porcelain")).toBe("");
    expect(notDownloaded(receipt.path)).toBe(0);
  });

  it("leaves the large files out for now when the volume reaches its floor, and fetches them once there is room", async () => {
    // Before: a 507 during the attempt was recorded as "over the size limit",
    // kept as the checkout's mode, and no later refresh tried them again.
    setCheckoutLimitsForTests({ largeFileBytes: 4 * KiB, maxBytes: 4096 * KiB, volumePollMs: 1 });
    filteredOrigin({ "README.md": "hi\n", "public/hero.png": randomBytes(32 * KiB) });
    const root = process.env.MAGISTER_REPO_ROOT as string;
    const room = VOLUME_BYTE_FLOOR + 500 * 1024 * 1024;
    const full = VOLUME_BYTE_FLOOR - 10 * 1024 * 1024;
    // Room until the checkout has counted its files; then the large files'
    // download starts with room and takes the volume under its floor.
    let counted = false;
    let afterCounting = 0;
    const statfs = vi.spyOn(fs.promises, "statfs").mockImplementation(async (target) => {
      let free = room;
      if (String(target) !== root) {
        counted = true;
      } else if (counted) {
        free = afterCounting++ === 0 ? room : full;
      }
      return {
        files: 64_000,
        ffree: 60_000,
        bsize: 4096,
        bavail: Math.floor(free / 4096),
      } as Awaited<ReturnType<typeof fs.promises.statfs>>;
    });
    let receipt: Awaited<ReturnType<typeof checkoutRepository>>;
    try {
      receipt = await checkoutRepository(request());
    } finally {
      statfs.mockRestore();
    }
    expect(receipt.status).toBe("checked_out");
    expect(receipt.omitted?.note).toContain("almost full");
    expect(present(receipt.path, "public/hero.png")).toBe(false);
    expect(readMarkerFile(receipt.path).omitted).toBeUndefined();

    // With room again, the next refresh tries them, and they fit.
    setCheckoutLimitsForTests({ largeFileBytes: 4 * KiB, maxBytes: 4096 * KiB });
    const refreshed = await checkoutRepository(request());
    expect(refreshed.omitted).toBeUndefined();
    expect(fs.statSync(path.join(refreshed.path, "public/hero.png")).size).toBe(32 * KiB);
  });

  it("stops a clone that took the volume under its floor between two readings", async () => {
    // Before: a download that finished before the next reading was never checked.
    setCheckoutLimitsForTests({ volumePollMs: 60_000 });
    filteredOrigin({ "README.md": "hi\n", "src/a.ts": randomBytes(8 * KiB) });
    let readings = 0;
    const statfs = vi.spyOn(fs.promises, "statfs").mockImplementation(
      async () =>
        ({
          files: 64_000,
          ffree: 60_000,
          bsize: 4096,
          // The room check and the clone's start: room. As it ends: under the floor.
          bavail: Math.floor(
            (readings++ < 2
              ? VOLUME_BYTE_FLOOR + 50 * 1024 * 1024
              : VOLUME_BYTE_FLOOR - 10 * 1024 * 1024) / 4096,
          ),
        }) as Awaited<ReturnType<typeof fs.promises.statfs>>,
    );
    try {
      await expect(checkoutRepository(request())).rejects.toMatchObject({
        statusCode: 507,
        message: expect.stringContaining("almost full"),
      });
    } finally {
      statfs.mockRestore();
    }
  });

  it("undoes a refresh's large-files attempt stopped at the floor, leaving the tree at one commit", async () => {
    // The attempt writes over the brand's tree with the floor on; stopped, it is
    // undone and the commit checked out again without the large files.
    setCheckoutLimitsForTests({ largeFileBytes: 4 * KiB, maxBytes: 4096 * KiB });
    const { seed, origin } = filteredOrigin({ "README.md": "hi\n" });
    const first = await checkoutRepository(request());
    writeFiles(seed, { "README.md": "two\n", "public/hero.png": randomBytes(256 * KiB) });
    git(seed, "add", "-A");
    git(seed, "commit", "--quiet", "-m", "hero");
    git(seed, "push", "--quiet", `file://${origin}`, "main");
    setCheckoutLimitsForTests({ largeFileBytes: 4 * KiB, maxBytes: 4096 * KiB, volumePollMs: 1 });
    const lock = path.join(first.path, ".git", "index.lock");
    const room = VOLUME_BYTE_FLOOR + 500 * 1024 * 1024;
    const full = VOLUME_BYTE_FLOOR - 10 * 1024 * 1024;
    const statfs = vi
      .spyOn(fs.promises, "statfs")
      .mockImplementation(
        async () =>
          ({
            files: 64_000,
            ffree: 60_000,
            bsize: 4096,
            bavail: Math.floor((fs.existsSync(lock) ? full : room) / 4096),
          }) as Awaited<ReturnType<typeof fs.promises.statfs>>,
      );
    let refreshed: Awaited<ReturnType<typeof checkoutRepository>>;
    try {
      refreshed = await checkoutRepository(request());
    } finally {
      statfs.mockRestore();
    }
    expect(refreshed.status).toBe("refreshed");
    expect(refreshed.omitted?.note).toContain("almost full");
    expect(fs.readFileSync(path.join(first.path, "README.md"), "utf8")).toBe("two\n");
    expect(git(first.path, "status", "--porcelain")).toBe("");
  });

  it("leaves the large files out when they do not fit, keeps the lockfile, and says which", async () => {
    // Before: every checkout of this repository was refused as too large.
    setCheckoutLimitsForTests({ largeFileBytes: 4 * KiB, maxBytes: 400 * KiB });
    filteredOrigin({
      "README.md": "hi\n",
      "src/app.ts": "export const app = 1;\n",
      "package-lock.json": JSON.stringify({ padding: "x".repeat(10 * KiB) }),
      ...videos(3, 200 * KiB),
    });

    const receipt = await checkoutRepository(request());

    expect(receipt.status).toBe("checked_out");
    expect(receipt.omitted).toMatchObject({ reason: "large_files", count: 3 });
    expect(receipt.omitted?.paths.toSorted()).toEqual([
      "public/video-0.mp4",
      "public/video-1.mp4",
      "public/video-2.mp4",
    ]);
    expect(receipt.omitted?.note).toContain("still in the repository");
    expect(present(receipt.path, "public/video-0.mp4")).toBe(false);
    expect(present(receipt.path, "src/app.ts")).toBe(true);
    expect(present(receipt.path, "package-lock.json")).toBe(true);
    expect(receipt.byte_size).toBeLessThanOrEqual(400 * KiB);
    // The download that did not fit was dropped, not kept in .git.
    expect(notDownloaded(receipt.path)).toBe(3);
    expect(git(receipt.path, "status", "--porcelain")).toBe("");
  });

  it("keeps the left-out files unchanged in a commit it prepares and pushes", async () => {
    setCheckoutLimitsForTests({ largeFileBytes: 4 * KiB, maxBytes: 400 * KiB });
    const { origin } = filteredOrigin({ "README.md": "hi\n", ...videos(3, 200 * KiB) });
    const receipt = await checkoutRepository(request());
    expect(receipt.omitted?.count).toBe(3);

    fs.writeFileSync(path.join(receipt.path, "README.md"), "edited\n");
    const prepared = await prepareRepoCommit(prepare());
    expect(prepared.changed_files).toEqual([{ path: "README.md", change: "modified" }]);
    const pushed = await pushRepoBranch(push({ commit_sha: prepared.commit_sha }));

    expect(pushed.status).toBe("pushed");
    const onMain = git(origin, "ls-tree", "-r", "main", "--", "public");
    const onBranch = git(origin, "ls-tree", "-r", "magister/readme", "--", "public");
    expect(onBranch).toBe(onMain);
    expect(onBranch.split("\n").filter(Boolean)).toHaveLength(3);
  });

  it("leaves a new large file out on refresh without downloading it", async () => {
    setCheckoutLimitsForTests({ largeFileBytes: 4 * KiB, maxBytes: 400 * KiB });
    const { origin, seed } = filteredOrigin({ "README.md": "hi\n", ...videos(3, 200 * KiB) });
    const first = await checkoutRepository(request());
    expect(first.omitted?.count).toBe(3);

    writeFiles(seed, { "README.md": "second\n", "public/new.mp4": randomBytes(8 * KiB) });
    git(seed, "add", "-A");
    git(seed, "commit", "--quiet", "-m", "second");
    git(seed, "push", "--quiet", `file://${origin}`, "main");

    const refreshed = await checkoutRepository(request());

    expect(refreshed.status).toBe("refreshed");
    expect(refreshed.omitted).toMatchObject({ reason: "large_files", count: 4 });
    expect(fs.readFileSync(path.join(refreshed.path, "README.md"), "utf8")).toBe("second\n");
    expect(present(refreshed.path, "public/new.mp4")).toBe(false);
    expect(notDownloaded(refreshed.path)).toBe(4);
  });

  it("leaves images and media out when even the smaller files do not fit", async () => {
    setCheckoutLimitsForTests({ largeFileBytes: 64 * KiB, maxBytes: 200 * KiB });
    const images = Object.fromEntries(
      Array.from({ length: 30 }, (_, index) => [`public/img-${index}.png`, randomBytes(10 * KiB)]),
    );
    filteredOrigin({ "src/app.ts": "export const app = 1;\n", "package.json": "{}\n", ...images });

    const receipt = await checkoutRepository(request());

    expect(receipt.status).toBe("checked_out");
    expect(receipt.omitted).toMatchObject({ reason: "media", count: 30 });
    expect(present(receipt.path, "src/app.ts")).toBe(true);
    expect(present(receipt.path, "package.json")).toBe(true);
    expect(present(receipt.path, "public/img-0.png")).toBe(false);
    expect(receipt.byte_size).toBeLessThanOrEqual(200 * KiB);
    expect(git(receipt.path, "status", "--porcelain")).toBe("");
  });

  it("never follows a folder the old commit made a link when removing a left-out file", async () => {
    setCheckoutLimitsForTests({ largeFileBytes: 4 * KiB, maxBytes: 400 * KiB });
    const outside = scratch("magister-outside-");
    fs.writeFileSync(path.join(outside, "victim.txt"), "keep me\n");
    const { origin, seed } = filteredOrigin({ "README.md": "hi\n", ...videos(3, 200 * KiB) });
    fs.symlinkSync(outside, path.join(seed, "x"));
    git(seed, "add", "-A");
    git(seed, "commit", "--quiet", "-m", "link");
    git(seed, "push", "--quiet", `file://${origin}`, "main");
    const first = await checkoutRepository(request());
    expect(first.omitted?.reason).toBe("large_files");

    git(seed, "rm", "--quiet", "x");
    writeFiles(seed, { "x/victim.txt": randomBytes(8 * KiB) });
    git(seed, "add", "-A");
    git(seed, "commit", "--quiet", "-m", "folder");
    git(seed, "push", "--quiet", `file://${origin}`, "main");

    const refreshed = await checkoutRepository(request());

    expect(refreshed.status).toBe("refreshed");
    expect(fs.readFileSync(path.join(outside, "victim.txt"), "utf8")).toBe("keep me\n");
  });

  it("refuses to prepare a commit that changes a left-out file, naming it", async () => {
    setCheckoutLimitsForTests({ largeFileBytes: 4 * KiB, maxBytes: 400 * KiB });
    filteredOrigin({ "README.md": "hi\n", ...videos(3, 200 * KiB) });
    const receipt = await checkoutRepository(request());
    fs.writeFileSync(path.join(receipt.path, "README.md"), "edited\n");
    fs.mkdirSync(path.join(receipt.path, "public"), { recursive: true });
    fs.writeFileSync(path.join(receipt.path, "public/video-0.mp4"), "compressed\n");

    await expect(prepareRepoCommit(prepare())).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining("public/video-0.mp4"),
    });
  });

  it("refuses rather than leave out more files than git can match quickly", async () => {
    setCheckoutLimitsForTests({ largeFileBytes: 4 * KiB, maxBytes: 400 * KiB, maxOmitted: 2 });
    filteredOrigin({ "README.md": "hi\n", ...videos(3, 200 * KiB) });

    await expect(checkoutRepository(request())).rejects.toMatchObject({
      statusCode: 413,
      message: expect.stringContaining("would have to be left out"),
    });
  });

  it("leaves the media out when the smaller files download within the limit but not once checked out too", async () => {
    setCheckoutLimitsForTests({ largeFileBytes: 64 * KiB, maxBytes: 250 * KiB });
    const images = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [`public/img-${index}.webp`, randomBytes(4 * KiB)]),
    );
    filteredOrigin({ "src/app.ts": "export const app = 1;\n", ...images });

    const receipt = await checkoutRepository(request());

    expect(receipt.omitted).toMatchObject({ reason: "media", count: 40 });
    expect(receipt.byte_size).toBeLessThanOrEqual(250 * KiB);
    // Exact paths, never a wildcard that could also hide a folder.
    const patterns = fs.readFileSync(
      path.join(receipt.path, ".git", "info", "sparse-checkout"),
      "utf8",
    );
    expect(patterns).toContain("!/public/img-0.webp\n");
    expect(patterns).not.toMatch(/^!\*/m);
  });

  it("in media mode keeps a folder named like a media file, and refuses a commit changing a left-out image", async () => {
    setCheckoutLimitsForTests({ largeFileBytes: 64 * KiB, maxBytes: 200 * KiB });
    const images = Object.fromEntries(
      Array.from({ length: 30 }, (_, index) => [`public/img-${index}.png`, randomBytes(10 * KiB)]),
    );
    filteredOrigin({ "sites/acme.png/index.html": "<h1>acme</h1>\n", ...images });

    const receipt = await checkoutRepository(request());
    expect(receipt.omitted?.reason).toBe("media");
    expect(present(receipt.path, "sites/acme.png/index.html")).toBe(true);

    fs.mkdirSync(path.join(receipt.path, "public"), { recursive: true });
    fs.writeFileSync(path.join(receipt.path, "public/new.png"), "new\n");
    const prepared = await prepareRepoCommit(prepare());
    expect(prepared.changed_files).toEqual([{ path: "public/new.png", change: "added" }]);

    fs.writeFileSync(path.join(receipt.path, "public/img-0.png"), "changed\n");
    await expect(prepareRepoCommit(prepare({ message: "Change an image" }))).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining("public/img-0.png"),
    });
  });

  it("refuses a path with another checkout inside it, even when told to discard", async () => {
    filteredOrigin({ "README.md": "hi\n" });
    const root = process.env.MAGISTER_REPO_ROOT as string;
    fs.mkdirSync(path.join(root, "acme", "site", "nested", ".git"), { recursive: true });

    await expect(
      checkoutRepository(request({ discard_local_changes: true })),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining("another checkout is inside it"),
    });
    expect(fs.existsSync(path.join(root, "acme", "site", "nested", ".git"))).toBe(true);
  });

  it("in media mode still leaves out the large files the first clone found", async () => {
    setCheckoutLimitsForTests({ largeFileBytes: 64 * KiB, maxBytes: 200 * KiB });
    const images = Object.fromEntries(
      Array.from({ length: 30 }, (_, index) => [`public/img-${index}.png`, randomBytes(10 * KiB)]),
    );
    filteredOrigin({
      "src/app.ts": "export const app = 1;\n",
      "data/big.json": randomBytes(150 * KiB),
      ...images,
    });

    const receipt = await checkoutRepository(request());

    expect(receipt.omitted).toMatchObject({ reason: "media", count: 31 });
    expect(present(receipt.path, "data/big.json")).toBe(false);
    expect(present(receipt.path, "src/app.ts")).toBe(true);

    const refreshed = await checkoutRepository(request());
    expect(refreshed.status).toBe("already_current");
    expect(refreshed.omitted?.count).toBe(31);
  });

  it("refuses a commit that deletes a folder holding left-out files, naming them", async () => {
    setCheckoutLimitsForTests({ largeFileBytes: 4 * KiB, maxBytes: 400 * KiB });
    filteredOrigin({
      "README.md": "hi\n",
      "public/index.html": "<h1>hi</h1>\n",
      ...videos(3, 200 * KiB),
    });
    const receipt = await checkoutRepository(request());
    fs.rmSync(path.join(receipt.path, "public"), { recursive: true, force: true });

    await expect(prepareRepoCommit(prepare())).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining("public/video-0.mp4"),
    });
  });

  it("refuses a checkout that would take the volume's last inodes", async () => {
    setCheckoutLimitsForTests({ inodeFloor: Number.MAX_SAFE_INTEGER / 2 });
    filteredOrigin({ "README.md": "hi\n" });

    await expect(checkoutRepository(request())).rejects.toMatchObject({ statusCode: 507 });
  });

  it("counts only the files a refresh adds against free inodes, never the checkout's own", async () => {
    const { origin, seed } = filteredOrigin({ "README.md": "hi\n", "src/a.ts": "a\n" });
    await checkoutRepository(request());
    writeFiles(seed, { "src/b.ts": "b\n" });
    git(seed, "add", "-A");
    git(seed, "commit", "--quiet", "-m", "second");
    git(seed, "push", "--quiet", `file://${origin}`, "main");
    // A volume with room for a few new files above the floor, not for the whole tree again.
    const statfs = vi
      .spyOn(fs.promises, "statfs")
      .mockResolvedValue({ files: 64_000, ffree: 2_100 } as Awaited<
        ReturnType<typeof fs.promises.statfs>
      >);
    const refreshed = await checkoutRepository(request());
    expect(refreshed.status).toBe("refreshed");

    writeFiles(
      seed,
      Object.fromEntries(
        Array.from({ length: 200 }, (_, index) => [`many/f-${index}.ts`, `${index}\n`]),
      ),
    );
    git(seed, "add", "-A");
    git(seed, "commit", "--quiet", "-m", "third");
    git(seed, "push", "--quiet", `file://${origin}`, "main");
    await expect(checkoutRepository(request())).rejects.toMatchObject({ statusCode: 507 });
    statfs.mockRestore();
  });

  it("refuses a checkout that would take the bytes the volume keeps for the machine", async () => {
    // Before: nothing counted bytes, so a checkout on a nearly full volume
    // wrote until ENOSPC, and then so did every write on the machine (2026-12-16).
    filteredOrigin({ "README.md": "hi\n", "src/a.ts": randomBytes(20 * KiB), "src/b.ts": "b\n" });
    const block = 4096;
    // Room for the floor and two blocks: the clone fits, its files do not.
    const statfs = vi.spyOn(fs.promises, "statfs").mockResolvedValue({
      files: 64_000,
      ffree: 60_000,
      bsize: block,
      bavail: VOLUME_BYTE_FLOOR / block + 2,
    } as Awaited<ReturnType<typeof fs.promises.statfs>>);
    try {
      await expect(checkoutRepository(request())).rejects.toMatchObject({
        statusCode: 507,
        message: expect.stringContaining("keeps 128 MiB for the machine itself"),
      });
    } finally {
      statfs.mockRestore();
    }
  });

  it("refuses a commit that empties a folder of its visible files while left-out ones stay", async () => {
    setCheckoutLimitsForTests({ largeFileBytes: 4 * KiB, maxBytes: 400 * KiB });
    filteredOrigin({
      "README.md": "hi\n",
      "public/index.html": "<h1>hi</h1>\n",
      ...videos(3, 200 * KiB),
    });
    const receipt = await checkoutRepository(request());
    fs.rmSync(path.join(receipt.path, "public/index.html"));

    await expect(prepareRepoCommit(prepare())).rejects.toMatchObject({ statusCode: 409 });
  });

  it("lets a commit delete a visible file beside left-out ones while their folder stays", async () => {
    setCheckoutLimitsForTests({ largeFileBytes: 4 * KiB, maxBytes: 400 * KiB });
    filteredOrigin({
      "README.md": "hi\n",
      "public/index.html": "<h1>hi</h1>\n",
      "public/about.html": "<h1>about</h1>\n",
      ...videos(3, 200 * KiB),
    });
    const receipt = await checkoutRepository(request());
    fs.rmSync(path.join(receipt.path, "public/index.html"));

    const prepared = await prepareRepoCommit(prepare());

    expect(prepared.changed_files).toEqual([{ path: "public/index.html", change: "deleted" }]);
  });

  it("keeps Yarn's checked-in release and Plug'n'Play files, whatever their size", async () => {
    setCheckoutLimitsForTests({ largeFileBytes: 4 * KiB, maxBytes: 400 * KiB });
    filteredOrigin({
      ".yarn/releases/yarn-4.cjs": randomBytes(8 * KiB),
      ".pnp.cjs": randomBytes(8 * KiB),
      ...videos(3, 200 * KiB),
    });

    const receipt = await checkoutRepository(request());

    expect(receipt.omitted?.count).toBe(3);
    expect(present(receipt.path, ".yarn/releases/yarn-4.cjs")).toBe(true);
    expect(present(receipt.path, ".pnp.cjs")).toBe(true);
  });

  it("refuses over files written where a removed checkout was, until the caller discards them", async () => {
    filteredOrigin({ "README.md": "hi\n" });
    const stray = path.join(process.env.MAGISTER_REPO_ROOT as string, "acme", "site");
    fs.mkdirSync(path.join(stray, "src"), { recursive: true });
    fs.writeFileSync(path.join(stray, "src", "a.ts"), "edit\n");

    await expect(checkoutRepository(request())).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining("no longer checked out"),
    });
    expect(fs.existsSync(path.join(stray, "src", "a.ts"))).toBe(true);

    const receipt = await checkoutRepository(request({ discard_local_changes: true }));
    expect(receipt.status).toBe("checked_out");
    expect(present(receipt.path, "README.md")).toBe(true);
  });

  it("refuses a repository with too many files, naming where they are", async () => {
    setCheckoutLimitsForTests({ maxFiles: 10 });
    filteredOrigin(
      Object.fromEntries(
        Array.from({ length: 20 }, (_, index) => [`content/post-${index}.md`, `# ${index}\n`]),
      ),
    );

    await expect(checkoutRepository(request())).rejects.toMatchObject({
      statusCode: 413,
      userAction: expect.stringContaining("content/ 20"),
    });
    expect(fs.existsSync(path.join(process.env.MAGISTER_REPO_ROOT as string, "acme", "site"))).toBe(
      false,
    );
  });
});

describe("making room for a new checkout", () => {
  afterEach(() => {
    setRemoteUrlForTests(null);
    setCheckoutLimitsForTests(null);
  });

  /** A checkout of `name` last used `ageMs` ago, cloned from a fresh upstream. */
  function existingCheckout(root: string, name: string, ageMs: number): string {
    const origin = scratch("magister-origin-");
    git(origin, "init", "--quiet", "--initial-branch=main");
    fs.writeFileSync(path.join(origin, "README.md"), `${name}\n`);
    git(origin, "add", "README.md");
    git(origin, "commit", "--quiet", "-m", "first");
    const repoDir = path.join(root, "acme", name);
    fs.mkdirSync(path.dirname(repoDir), { recursive: true });
    git(root, "clone", "--quiet", "--depth", "1", `file://${origin}`, repoDir);
    fs.writeFileSync(
      path.join(repoDir, ".git", "magister-checkout.json"),
      JSON.stringify({
        repo: `acme/${name}`,
        last_used_at: new Date(Date.now() - ageMs).toISOString(),
      }),
    );
    return repoDir;
  }

  function newUpstream(): void {
    const origin = scratch("magister-origin-");
    git(origin, "init", "--quiet", "--initial-branch=main");
    fs.writeFileSync(path.join(origin, "README.md"), "site\n");
    git(origin, "add", "README.md");
    git(origin, "commit", "--quiet", "-m", "first");
    setRemoteUrlForTests(() => `file://${origin}`);
  }

  it("removes an idle checkout with nothing unsaved, oldest first, then checks out", async () => {
    // Before: refused with 507 until the idle checkouts reached their 24-hour TTL.
    const root = scratch("magister-repos-");
    process.env.MAGISTER_REPO_ROOT = root;
    const idle = existingCheckout(root, "idle", EVICT_IDLE_MS + 60_000);
    const recent = existingCheckout(root, "recent", 60_000);
    newUpstream();
    // Room for what is left once the idle one is gone.
    const recentBytes = measureTree(recent, { maxFiles: Infinity, maxBytes: Infinity });
    setCheckoutLimitsForTests({ maxTotalBytes: (await recentBytes).bytes + 1 });

    const receipt = await checkoutRepository(request());

    expect(receipt.status).toBe("checked_out");
    expect(fs.existsSync(idle)).toBe(false);
    expect(fs.existsSync(recent)).toBe(true);
  });

  /** `statfs` with `free` bytes for a user who is not root, plenty of inodes. */
  function volumeWith(free: () => number) {
    return vi.spyOn(fs.promises, "statfs").mockImplementation(
      async () =>
        ({
          files: 64_000,
          ffree: 60_000,
          bsize: 4096,
          bavail: Math.floor(free() / 4096),
        }) as Awaited<ReturnType<typeof fs.promises.statfs>>,
    );
  }

  it("removes an idle checkout when the volume is under its byte floor, then checks out", async () => {
    // Before: only the repositories' own budget made room, so a clone started
    // on a volume with no bytes left and failed partway with ENOSPC.
    const root = scratch("magister-repos-");
    process.env.MAGISTER_REPO_ROOT = root;
    const idle = existingCheckout(root, "idle", EVICT_IDLE_MS + 60_000);
    const recent = existingCheckout(root, "recent", 60_000);
    newUpstream();
    const statfs = volumeWith(() => (fs.existsSync(idle) ? 0 : 2 * VOLUME_BYTE_FLOOR));
    try {
      const receipt = await checkoutRepository(request());

      expect(receipt.status).toBe("checked_out");
      expect(fs.existsSync(idle)).toBe(false);
      expect(fs.existsSync(recent)).toBe(true);
    } finally {
      statfs.mockRestore();
    }
  });

  it("answers a refresh that writes nothing, on a volume already under its byte floor", async () => {
    // A command stopped at the floor leaves the volume just under it, by
    // design. Before: every refresh there was refused with 507 for "about 0 MiB".
    const root = scratch("magister-repos-");
    process.env.MAGISTER_REPO_ROOT = root;
    newUpstream();
    expect((await checkoutRepository(request())).status).toBe("checked_out");
    const statfs = volumeWith(() => VOLUME_BYTE_FLOOR - 1024 * 1024);
    try {
      expect((await checkoutRepository(request())).status).toBe("already_current");
    } finally {
      statfs.mockRestore();
    }
  });

  it("stops a refresh's download at the volume's floor, and leaves no partial pack", async () => {
    // Before: the floor was read with the 3 s size walk, and a refresh's fetch
    // ran on to the end; on main it was not read at all while git downloaded.
    const root = scratch("magister-repos-");
    process.env.MAGISTER_REPO_ROOT = root;
    const origin = scratch("magister-origin-");
    git(origin, "init", "--quiet", "--initial-branch=main");
    fs.writeFileSync(path.join(origin, "README.md"), "site\n");
    git(origin, "add", "README.md");
    git(origin, "commit", "--quiet", "-m", "first");
    setRemoteUrlForTests(() => `file://${origin}`);
    expect((await checkoutRepository(request())).status).toBe("checked_out");
    for (let i = 0; i < 8; i += 1) {
      fs.writeFileSync(path.join(origin, `asset-${i}.bin`), randomBytes(512 * 1024));
    }
    git(origin, "add", ".");
    git(origin, "commit", "--quiet", "-m", "assets");
    setCheckoutLimitsForTests({ volumePollMs: 1 });
    // Room when the fetch starts, under the floor from then on: this download took it.
    let readings = 0;
    const statfs = volumeWith(() =>
      readings++ === 0
        ? VOLUME_BYTE_FLOOR + 100 * 1024 * 1024
        : VOLUME_BYTE_FLOOR - 10 * 1024 * 1024,
    );
    try {
      await expect(checkoutRepository(request())).rejects.toMatchObject({
        statusCode: 507,
        message: expect.stringContaining("almost full"),
      });
    } finally {
      statfs.mockRestore();
    }
    const packs = path.join(root, "acme", "site", ".git", "objects", "pack");
    expect(
      (fs.existsSync(packs) ? fs.readdirSync(packs) : []).filter((name) => name.startsWith("tmp_")),
    ).toEqual([]);
  });

  it("stops a new clone whose checkout downloads the files' contents past the floor, and leaves no staging", async () => {
    // A blob:none ("media") clone downloads nothing; its checkout downloads every
    // kept file. In the new clone's staging folder that checkout is held to the floor.
    const root = scratch("magister-repos-");
    process.env.MAGISTER_REPO_ROOT = root;
    const origin = scratch("magister-origin-");
    git(origin, "init", "--quiet", "--initial-branch=main");
    git(origin, "config", "uploadpack.allowFilter", "true");
    for (let i = 0; i < 6; i += 1) {
      fs.writeFileSync(path.join(origin, `src-${i}.txt`), randomBytes(256 * 1024).toString("hex"));
    }
    fs.writeFileSync(path.join(origin, "hero.mp4"), randomBytes(64 * 1024));
    git(origin, "add", ".");
    git(origin, "commit", "--quiet", "-m", "first");
    setRemoteUrlForTests(() => `file://${origin}`);
    // The small files alone are over the limit, so it clones blob:none and leaves media out.
    setCheckoutLimitsForTests({
      largeFileBytes: 1024 * 1024,
      maxBytes: 2 * 1024 * 1024,
      volumePollMs: 1,
    });
    const staging = path.join(root, ".staging");
    const lockInStaging = () =>
      fs.existsSync(staging) &&
      fs
        .readdirSync(staging)
        .some((name) => fs.existsSync(path.join(staging, name, ".git", "index.lock")));
    const statfs = volumeWith(() =>
      lockInStaging()
        ? VOLUME_BYTE_FLOOR - 10 * 1024 * 1024
        : VOLUME_BYTE_FLOOR + 500 * 1024 * 1024,
    );
    try {
      await expect(checkoutRepository(request())).rejects.toMatchObject({
        statusCode: 507,
        message: expect.stringContaining("almost full"),
      });
    } finally {
      statfs.mockRestore();
    }
    expect(fs.existsSync(path.join(root, "acme", "site"))).toBe(false);
    expect(
      fs.existsSync(staging) ? fs.readdirSync(staging).filter((n) => n.startsWith("clone-")) : [],
    ).toEqual([]);
  });

  it("never stops a refresh while it writes the tree, so the checkout is one commit or the other", async () => {
    // Before: the floor watch also ran on `git checkout`, so a refresh that grew
    // existing files could be killed mid-write, leaving files of two commits.
    const root = scratch("magister-repos-");
    process.env.MAGISTER_REPO_ROOT = root;
    const origin = scratch("magister-origin-");
    git(origin, "init", "--quiet", "--initial-branch=main");
    fs.writeFileSync(path.join(origin, "bundle.js"), "small\n");
    git(origin, "add", "bundle.js");
    git(origin, "commit", "--quiet", "-m", "first");
    setRemoteUrlForTests(() => `file://${origin}`);
    const first = await checkoutRepository(request());
    fs.writeFileSync(path.join(origin, "bundle.js"), randomBytes(4 * 1024 * 1024).toString("hex"));
    git(origin, "commit", "--quiet", "-am", "regenerated bundle");
    setCheckoutLimitsForTests({ volumePollMs: 1, maxBytes: 64 * 1024 * 1024 });
    // The volume falls under its floor while the tree is being written.
    const lock = path.join(first.path, ".git", "index.lock");
    const statfs = volumeWith(() =>
      fs.existsSync(lock)
        ? VOLUME_BYTE_FLOOR - 10 * 1024 * 1024
        : VOLUME_BYTE_FLOOR + 500 * 1024 * 1024,
    );
    try {
      expect((await checkoutRepository(request())).status).toBe("refreshed");
    } finally {
      statfs.mockRestore();
    }
    expect(git(first.path, "status", "--porcelain")).toBe("");
  });

  it("answers a refresh that creates nothing, on a volume already under its inode floor", async () => {
    const root = scratch("magister-repos-");
    process.env.MAGISTER_REPO_ROOT = root;
    newUpstream();
    expect((await checkoutRepository(request())).status).toBe("checked_out");
    const statfs = vi.spyOn(fs.promises, "statfs").mockResolvedValue({
      files: 64_000,
      ffree: 1_500,
      bsize: 4096,
      bavail: (2 * VOLUME_BYTE_FLOOR) / 4096,
    } as Awaited<ReturnType<typeof fs.promises.statfs>>);
    try {
      expect((await checkoutRepository(request())).status).toBe("already_current");
    } finally {
      statfs.mockRestore();
    }
  });

  it("stops a download only once it takes the volume's last free bytes, as the sandbox does", async () => {
    const MiB = 1024 * 1024;
    const floor = VOLUME_BYTE_FLOOR;
    let free = 0;
    const statfs = volumeWith(() => free);
    try {
      const cases: Array<[number, number | null, boolean]> = [
        [floor + MiB, floor + 100 * MiB, false], // still above the floor
        [floor - MiB, floor - MiB, false], // under it already, taking nothing
        [floor - 3 * MiB, floor - MiB, false], // within the slack: others write meanwhile
        [floor - 10 * MiB, floor + 50 * MiB, true], // this download took it under
        [VOLUME_BYTE_RESERVE - MiB, VOLUME_BYTE_RESERVE, true], // under the reserve: no slack
        [floor - 10 * MiB, null, false], // no reading at the start: never stopped
      ];
      for (const [now, atStart, stopped] of cases) {
        free = now;
        expect(await takingLastBytes(atStart), `${now} free, ${atStart} at start`).toBe(stopped);
      }
    } finally {
      statfs.mockRestore();
    }
  });

  it("refuses a new checkout on a volume under its byte floor when nothing can go", async () => {
    const root = scratch("magister-repos-");
    process.env.MAGISTER_REPO_ROOT = root;
    const recent = existingCheckout(root, "recent", 60_000);
    newUpstream();
    const statfs = volumeWith(() => VOLUME_BYTE_FLOOR - 1);
    try {
      await expect(checkoutRepository(request())).rejects.toMatchObject({
        statusCode: 507,
        message: expect.stringContaining("almost full"),
      });
      expect(fs.existsSync(recent)).toBe(true);
      expect(fs.existsSync(path.join(root, "acme", "site"))).toBe(false);
    } finally {
      statfs.mockRestore();
    }
  });

  it("never removes a checkout with uncommitted work, and refuses instead", async () => {
    const root = scratch("magister-repos-");
    process.env.MAGISTER_REPO_ROOT = root;
    const dirty = existingCheckout(root, "dirty", EVICT_IDLE_MS + 60_000);
    fs.writeFileSync(path.join(dirty, "README.md"), "unsaved\n");
    newUpstream();
    setCheckoutLimitsForTests({ maxTotalBytes: 1 });

    await expect(checkoutRepository(request())).rejects.toMatchObject({ statusCode: 507 });
    expect(fs.readFileSync(path.join(dirty, "README.md"), "utf8")).toBe("unsaved\n");
  });

  it("keeps an idle checkout that pushed a branch within the TTL", async () => {
    const root = scratch("magister-repos-");
    process.env.MAGISTER_REPO_ROOT = root;
    const pushed = existingCheckout(root, "pushed", EVICT_IDLE_MS + 60_000);
    const markerFile = path.join(pushed, ".git", "magister-checkout.json");
    const marker = JSON.parse(fs.readFileSync(markerFile, "utf8"));
    marker.pushed = [
      {
        branch: "magister/x",
        sha: "a".repeat(40),
        pushed_at: new Date(Date.now() - EVICT_IDLE_MS - 60_000).toISOString(),
      },
    ];
    fs.writeFileSync(markerFile, JSON.stringify(marker));
    setCheckoutLimitsForTests({ maxTotalBytes: 1 });

    const { removed } = await evictIdleCheckouts();

    expect(removed).toEqual([]);
    expect(fs.existsSync(pushed)).toBe(true);
  });

  it("stops removing once there is room", async () => {
    const root = scratch("magister-repos-");
    process.env.MAGISTER_REPO_ROOT = root;
    const oldest = existingCheckout(root, "oldest", EVICT_IDLE_MS + 120_000);
    const older = existingCheckout(root, "older", EVICT_IDLE_MS + 60_000);
    const olderBytes = (await measureTree(older, { maxFiles: Infinity, maxBytes: Infinity })).bytes;
    setCheckoutLimitsForTests({ maxTotalBytes: olderBytes + 1 });

    const { removed } = await evictIdleCheckouts();

    expect(removed).toEqual([oldest]);
    expect(fs.existsSync(older)).toBe(true);
  });
});
