import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { parseAllDocuments } from "yaml";
import {
  reportHostRouteFailure,
  reportUnattributedCall,
  type HostRoute,
} from "./host-route-telemetry.js";
import { mirrorReadBits } from "./tool-readable.js";

/**
 * Brokered repository checkout, and what can be done with one (Phases 3.1–3.2).
 *
 * The checkout is the primitive: freezing a commit and pushing a branch both
 * operate on a tree this module put on disk and cannot exist without it, which
 * is why all three live here.
 *
 * The Gateway resolves the project's GitHub or GitLab grant and posts it here;
 * this host process runs `git` with the credential reachable only through `GIT_ASKPASS`
 * plus the child's own environment. The credential never appears in argv, in a
 * remote URL, in Git config, in a response body, or anywhere the sandbox can
 * read: the model-directed shell runs `--clearenv --unshare-net --unshare-pid`
 * as a different user, so it can neither inherit the variable nor read this
 * process's `/proc` entry. Freezing a commit is purely local, so that request
 * carries no credential at all.
 *
 * Checkouts live at `/data/repos`, a volume sibling *outside* `OPENCLAW_HOME`.
 * Every recursive walk on a machine — the backup checkpointer, the boot-time
 * workspace chmod, and the restore validator — is rooted at `/data/.openclaw`
 * or narrower, so a sibling is excluded from all of them by construction rather
 * than by six exclusion lists that a seventh walk would silently miss. See
 * `docs/plans/2026-08-24-phase-3-1-checkout-limits-lock.md` in the monorepo.
 */

/** Resolved per call, not frozen at import, matching `corpus-contract.workspaceDir`. */
export function repoRoot(): string {
  return path.resolve(process.env.MAGISTER_REPO_ROOT ?? "/data/repos");
}

export const STAGING_DIR_NAME = ".staging";

export const MAX_REQUEST_BYTES = 16 * 1024;
/** Checkouts live in `/data/repos`, outside `OPENCLAW_HOME`, so no backup
 *  checkpoint or boot walk counts their files. It was 20,000 to match the
 *  checkpoint's own cap in case the root ever moved inside HOME; content-heavy
 *  sites (an article, its Markdown twin and its images per post) passed that. */
export const MAX_CHECKOUT_FILES = 50_000;
export const MAX_CHECKOUT_BYTES = 256 * 1024 * 1024;
/** Files above this are not downloaded with the clone. They are fetched only
 *  when the whole repository still fits the limits, and otherwise left out of
 *  the working tree (they stay in the repository and in every commit). On
 *  2026-12-03 a site repository was 97 MiB of files under 1 MiB plus 78 images
 *  and videos over it, which together had refused every checkout of it. */
export const LARGE_FILE_BYTES = 1024 * 1024;
/** How long a checkout may spend fetching the files over `LARGE_FILE_BYTES`
 *  before it leaves them out instead. */
export const LARGE_FILES_ATTEMPT_MS = 30_000;
/** How many left-out paths a receipt names; the count is always complete. */
export const OMITTED_PATHS_LISTED = 20;
/** Each left-out file is one sparse pattern, and git matches every file against
 *  every pattern: measured on git 2.39, 20,000 patterns over 40,000 files made
 *  `add -A` take 5 s and 30,000 over 60,000 took 11 s, against a 30 s limit. */
export const MAX_OMITTED_FILES = 10_000;
const INODE_FLOOR_DEFAULT = 2_000;
/** Free bytes a checkout must leave on the volume, counted as what a user who
 *  is not root may write (`bavail`; ext4 keeps 5% for root, which this process
 *  cannot use): room for the machine's heartbeats, config writes, transcripts
 *  and a boot. The same number as the sandbox's `VOLUME_BYTE_FLOOR` in
 *  `openclaw-image/sandbox_supervisor.py`, which says why it is 128 MiB, and as
 *  the corpus's reserved headroom. On 2026-12-16 checkouts and installs filled
 *  a 5 GB volume and every write on the machine failed with ENOSPC after. */
export const VOLUME_BYTE_FLOOR = 128 * 1024 * 1024;
/** Below the floor, a download may still take this much before it is stopped
 *  (other writes land on the volume meanwhile), and below `VOLUME_BYTE_RESERVE`
 *  nothing: the sandbox's `BYTE_CHARGE_SLACK` and `VOLUME_BYTE_RESERVE`. */
export const BYTE_CHARGE_SLACK = 4 * 1024 * 1024;
export const VOLUME_BYTE_RESERVE = 32 * 1024 * 1024;
/** Never left out, whatever their size: installing dependencies needs them. */
const NEVER_OMITTED = new Set([
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "uv.lock",
  "poetry.lock",
  "pyproject.toml",
  "requirements.txt",
  "Pipfile.lock",
  "Gemfile.lock",
  "composer.lock",
  "Cargo.lock",
  "go.sum",
]);
/** Left out when even the files under `LARGE_FILE_BYTES` do not fit: what a
 *  site's code refers to but an agent editing it does not read. */
const MEDIA_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "avif",
  "bmp",
  "tif",
  "tiff",
  "ico",
  "heic",
  "heif",
  "psd",
  "ai",
  "sketch",
  "fig",
  "xcf",
  "raw",
  "cr2",
  "nef",
  "mp4",
  "mov",
  "webm",
  "mkv",
  "avi",
  "m4v",
  "mpg",
  "mpeg",
  "wmv",
  "flv",
  "mp3",
  "wav",
  "ogg",
  "oga",
  "flac",
  "m4a",
  "aac",
  "opus",
  "woff",
  "woff2",
  "ttf",
  "otf",
  "eot",
  "pdf",
  "zip",
  "gz",
  "tgz",
  "bz2",
  "xz",
  "7z",
  "rar",
  "tar",
  "jar",
  "dmg",
  "iso",
  "exe",
  "glb",
  "gltf",
  "fbx",
  "obj",
  "blend",
  "usdz",
  "onnx",
  "pt",
  "pth",
  "safetensors",
  "ckpt",
  "h5",
  "tflite",
  "parquet",
  "sqlite",
  "db",
]);
/** The real guard. A per-checkout cap alone never bounds the root — N
 *  checkouts still fill a 5 GB volume. Below the supervisor's 3 GiB
 *  `REPO_ROOT_MAX_BYTES`, so a checkout admitted here still has room to install.
 *  At 1 GiB, one installed Next.js project with a build refused every other
 *  checkout. */
export const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;

/** How often a download reads the volume's free bytes: one `statfs`, so far
 *  more often than the size walk. At 3 s a download faster than about 43 MiB/s
 *  went through the whole 128 MiB floor between two readings. */
const VOLUME_POLL_INTERVAL_MS = 250;
/** The size limits in force. Tests shrink them with `setCheckoutLimitsForTests`
 *  rather than writing hundreds of megabytes to disk. */
const limits = {
  maxFiles: MAX_CHECKOUT_FILES,
  maxBytes: MAX_CHECKOUT_BYTES,
  largeFileBytes: LARGE_FILE_BYTES,
  maxTotalBytes: MAX_TOTAL_BYTES,
  maxOmitted: MAX_OMITTED_FILES,
  inodeFloor: INODE_FLOOR_DEFAULT,
  byteFloor: VOLUME_BYTE_FLOOR,
  volumePollMs: VOLUME_POLL_INTERVAL_MS,
};

/** Tests only: replace some of the size limits; `null` restores them all. */
export function setCheckoutLimitsForTests(overrides: Partial<typeof limits> | null): void {
  Object.assign(limits, {
    maxFiles: MAX_CHECKOUT_FILES,
    maxBytes: MAX_CHECKOUT_BYTES,
    largeFileBytes: LARGE_FILE_BYTES,
    maxTotalBytes: MAX_TOTAL_BYTES,
    maxOmitted: MAX_OMITTED_FILES,
    inodeFloor: INODE_FLOOR_DEFAULT,
    byteFloor: VOLUME_BYTE_FLOOR,
    volumePollMs: VOLUME_POLL_INTERVAL_MS,
    ...overrides,
  });
}
export const CLONE_TIMEOUT_MS = 120_000;
export const GIT_COMMAND_TIMEOUT_MS = 30_000;
export const CHECKOUT_TTL_MS = 24 * 60 * 60 * 1000;
export const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
/** An orphaned staging tree can only come from a crashed clone, so anything
 *  older than a clone's own ceiling is unreachable by definition. */
export const STAGING_TTL_MS = CLONE_TIMEOUT_MS * 2;
const SIZE_POLL_INTERVAL_MS = 3_000;

/** Pushing a packfile is the same kind of network operation as fetching one,
 *  so it shares the clone ceiling. The Gateway's own timeout sits above both,
 *  so a structured refusal always wins the race against a bare transport
 *  timeout. */
export const PUSH_TIMEOUT_MS = CLONE_TIMEOUT_MS;

/** A change touching more than this many files is not a diff a person reviewed,
 *  and the manifest that describes it stops being readable long before here. */
export const MAX_PREPARED_FILES = 1_000;
export const MAX_PREPARED_BYTES = 32 * 1024 * 1024;
/** The receipt is read by the model on every call, so the manifest is bounded
 *  independently of how many files the commit is allowed to touch. */
export const MAX_MANIFEST_ENTRIES = 100;
/** Display only. A path is truncated when the *receipt* is built, never in the
 *  manifest itself — the same values address real files on disk. */
export const MAX_MANIFEST_PATH_CHARS = 200;
export const MAX_MARKER_HISTORY = 20;

/** Agent commits are attributed to the agent. Borrowing the connected user's
 *  identity would put their name on work they have not read yet, and the
 *  subdomain is deliberately non-routable. */
export const COMMIT_AUTHOR_NAME = "Magister Agent";
export const COMMIT_AUTHOR_EMAIL = "agent@noreply.magistermarketing.com";

/** Where the sandbox's writes to a checkout land (Phase 3.5): a sibling of
 *  the checkouts, mirrored by path. The supervisor mounts the real tree as
 *  the lower layer of an overlay and this as the upper, so build output,
 *  test caches, and a formatter's edits never reach the tree the freeze
 *  reads. Mirrors `sandbox_supervisor.WORK_DIR_NAME`. */
export const WORK_DIR_NAME = ".work";
export const RUNS_LOG_NAME = "runs.jsonl";
const CHECKOUT_LOCK_NAME = ".attempt.lock";
/** A holder that cannot be checked for liveness is presumed dead after this. */
const CHECKOUT_LOCK_STALE_MS = 120_000;
/** How long a host operation waits for a running command before refusing.
 *  Read per call so a test can shorten it. */
function checkoutLockWaitMs(): number {
  const configured = Number(process.env.MAGISTER_CHECKOUT_LOCK_WAIT_MS);
  return Number.isFinite(configured) && configured >= 0 ? configured : 30_000;
}
/** A dependency install and a rebuild each get this long inside the sandbox.
 *  Nothing waits on it but polls, and the machine's CPU quota can run out: the
 *  same install measured 53, 84 and 205 seconds, and npm with its rebuild 288. */
export const INSTALL_TIMEOUT_SECONDS = 600;
const SANDBOX_OUTPUT_TAIL_CHARS = 4_000;
/** How many run records a freeze attaches as its evidence. */
export const MAX_VERIFICATION_RECORDS = 20;
export const MAX_SHADOWED_ENTRIES = 100;
/** How many shadowed paths a refusal names outright. The full count is in the
 *  message; this bounds the `user_action` a person actually reads. */
export const SHADOWED_NAMES_IN_MESSAGE = 10;
/** The one client the host uses to reach the sandbox supervisor — the same
 *  launcher the exec tool uses, so there is no second privilege path. Read
 *  per call, like `repoRoot()`. */
function toolSandboxLauncher(): string | undefined {
  return process.env.MAGISTER_TOOL_SANDBOX_LAUNCHER || undefined;
}

const SEGMENT_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/;
const REF_RE = /^[A-Za-z0-9._][A-Za-z0-9._/-]{0,254}$/;
const SHA_RE = /^[0-9a-f]{40}$/;
/** GitHub owner names are alphanumerics and hyphens. Enforcing that here, not
 *  just trusting GitHub's own rule, is what keeps the two on-disk layouts
 *  apart: a GitLab checkout lives under a host-named directory, and no GitHub
 *  owner can be spelled like a hostname because one has no dot. */
const GITHUB_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/**
 * Every git host a checkout can talk to, and the few things that differ.
 *
 * The Gateway names the provider from the project's grant and the machine
 * owns the host mapping, so no URL ever travels on the wire to be validated —
 * a provider this table does not list is refused outright.
 */
export const REPO_PROVIDERS = {
  github: {
    host: "github.com",
    label: "GitHub",
    /** Installation and user-to-server tokens authenticate as this fixed user. */
    askpassUsername: "x-access-token",
    /** `owner/name` only; GitHub has no nested namespaces. */
    maxSegments: 2,
  },
  gitlab: {
    host: "gitlab.com",
    label: "GitLab",
    /** An OAuth access token is the password for the fixed user `oauth2`. */
    askpassUsername: "oauth2",
    /** `group/subgroup/…/project`: GitLab nests groups. Six is deeper than any
     *  layout seen in practice and keeps the containment check finite. */
    maxSegments: 6,
  },
} as const;
export type RepoProvider = keyof typeof REPO_PROVIDERS;

/**
 * The files a host's CI runs, as lowercase normalised paths: `[prefix, exact]`,
 * a path matching when it equals `exact` or starts with a non-empty `prefix`.
 *
 * A push runs no approval, so a branch carrying one of these would run
 * arbitrary CI before anyone reviewed it. The Gateway refuses the same paths
 * everywhere else a repository write skips the approval card, from
 * `gateway/app/actions/ci_definitions.py`; a Gateway test reads this constant
 * and fails when the two lists differ.
 */
export const CI_DEFINITION_PATHS: Record<
  RepoProvider,
  ReadonlyArray<readonly [prefix: string, exact: string]>
> = {
  // Workflows, and the composite actions workflows run.
  github: [
    [".github/workflows/", ".github/workflows"],
    [".github/actions/", ".github/actions"],
  ],
  // The default pipeline file and the conventional directory of included files.
  gitlab: [
    ["", ".gitlab-ci.yml"],
    [".gitlab/ci/", ".gitlab/ci"],
  ],
};

/** `value` lowercased and slash-separated, with `./`, duplicate and leading
 *  slashes dropped; null for a path with a `..` segment, which is refused
 *  rather than resolved. */
export function normalizeRepoPath(value: string): string | null {
  const segments = value
    .replace(/\\/g, "/")
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".");
  if (segments.includes("..")) {
    return null;
  }
  return segments.join("/").toLowerCase();
}

/** Whether `file` is one of the host's fixed CI paths, or cannot be shown not
 *  to be (a `..` path). `ciConfigPath` is a GitLab project's custom pipeline
 *  file, already normalised, as the Gateway sends it. CI code the definitions
 *  name from elsewhere in the tree (a local action, a local include) is found
 *  at push time by `localCiCode`. */
export function isCiDefinition(
  file: string,
  provider: RepoProvider,
  ciConfigPath?: string,
): boolean {
  const normalized = normalizeRepoPath(file);
  if (normalized === null) {
    return true;
  }
  if (provider === "gitlab" && ciConfigPath && normalized === ciConfigPath) {
    return true;
  }
  return CI_DEFINITION_PATHS[provider].some(
    ([prefix, exact]) => normalized === exact || (prefix !== "" && normalized.startsWith(prefix)),
  );
}

/** Aliases one CI file may resolve; GitLab allows about this many jobs. */
const MAX_CI_ALIASES = 1_000;

/**
 * The documents in one CI file as plain values (mappings as `Map`s), every
 * alias resolved and every `<<` merged. Null when the file cannot be read
 * with certainty: a parse error, a duplicate or non-string key, an alias
 * with no anchor or past the budget, or a tag the core schema does not know
 * (GitLab's `!reference`), which the parser reports as a warning.
 */
function readCiYaml(text: string): unknown[] | null {
  const values: unknown[] = [];
  try {
    for (const document of parseAllDocuments(text, { merge: true, stringKeys: true })) {
      if (document.errors.length > 0 || document.warnings.length > 0) {
        return null;
      }
      values.push(document.toJS({ mapAsMap: true, maxAliasCount: MAX_CI_ALIASES }));
    }
  } catch {
    return null;
  }
  return values;
}

/** A string a CI file can mean literally: not a CI variable or expression. */
function literal(value: unknown): value is string {
  return typeof value === "string" && !value.includes("$");
}

/** The same project, as `owner/repo` or `group/.../project` in a CI file. */
function namesRepo(value: string, repo: string): boolean {
  return value.replace(/^\/+|\/+$/g, "").toLowerCase() === repo.toLowerCase();
}

type UsesTarget = { kind: "local"; dir: string } | { kind: "external" };

/**
 * Where a `uses:` points: a directory of this repository (`./dir`, or
 * `owner/repo/dir@ref` naming this repository), or code from elsewhere
 * (another repository, a Docker image). Null when it cannot be told: not a
 * string, a CI variable, a `..` segment, or a form this reader does not know.
 */
function usesTarget(value: unknown, repo: string): UsesTarget | null {
  if (!literal(value)) {
    return null;
  }
  const spec = value.trim();
  if (spec === "." || spec.startsWith("./")) {
    const dir = normalizeRepoPath(spec);
    return dir === null ? null : { kind: "local", dir };
  }
  if (spec.startsWith("docker://")) {
    return { kind: "external" };
  }
  const at = spec.lastIndexOf("@");
  if (at <= 0) {
    return null;
  }
  const [owner, name, ...rest] = spec.slice(0, at).split("/");
  if (!owner || !name) {
    return null;
  }
  if (!namesRepo(`${owner}/${name}`, repo)) {
    return { kind: "external" };
  }
  const dir = normalizeRepoPath(rest.join("/"));
  return dir === null ? null : { kind: "local", dir };
}

/** Collect the local action a job or step `uses`, if any; false when it cannot be told. */
function collectUses(entry: Map<unknown, unknown>, repo: string, dirs: string[]): boolean {
  if (!entry.has("uses")) {
    return true;
  }
  const target = usesTarget(entry.get("uses"), repo);
  if (target === null) {
    return false;
  }
  if (target.kind === "local") {
    dirs.push(target.dir);
  }
  return true;
}

/**
 * The directories of this repository a workflow runs as actions: each job's
 * `uses` (a reusable workflow) and each step's. Null for a workflow this
 * reader cannot read with certainty: an unreadable file, or `jobs`, a job, its
 * `steps`, a step or a `uses` of a shape it does not know.
 */
export function workflowActionDirs(text: string, repo: string): string[] | null {
  const documents = readCiYaml(text);
  if (documents === null) {
    return null;
  }
  const dirs: string[] = [];
  for (const document of documents) {
    if (document === null || document === undefined) {
      continue;
    }
    if (!(document instanceof Map)) {
      return null;
    }
    const jobs = document.get("jobs");
    if (jobs === null || jobs === undefined) {
      continue;
    }
    if (!(jobs instanceof Map)) {
      return null;
    }
    for (const job of jobs.values()) {
      if (!(job instanceof Map) || !collectUses(job, repo, dirs)) {
        return null;
      }
      const steps = job.get("steps");
      if (steps === null || steps === undefined) {
        continue;
      }
      if (!Array.isArray(steps)) {
        return null;
      }
      for (const step of steps) {
        if (!(step instanceof Map) || !collectUses(step, repo, dirs)) {
          return null;
        }
      }
    }
  }
  return dirs;
}

/** The `runs` keys that name a file by a path from the action's directory. */
const ACTION_FILE_KEYS = ["main", "pre", "post", "image"] as const;
/** The `runs` keys that name a Docker entrypoint: a container path when
 *  absolute, otherwise a file the action directory holds. */
const ACTION_ENTRYPOINT_KEYS = ["entrypoint", "pre-entrypoint", "post-entrypoint"] as const;

/**
 * `relative`, as a manifest in `actionDir` names a file, from the repository
 * root. Null when it cannot be resolved here: a CI variable, or a path that
 * climbs out of the repository.
 */
function fileFromActionDir(actionDir: string, relative: string): string | null {
  if (relative.includes("$")) {
    return null;
  }
  const joined = path.posix.normalize(path.posix.join(actionDir, relative.replace(/\\/g, "/")));
  if (joined === ".." || joined.startsWith("../")) {
    return null;
  }
  return normalizeRepoPath(joined);
}

/**
 * What an action manifest in `actionDir` runs: the directories of this
 * repository its composite steps use, and the files its `runs` names (`main`,
 * `pre`, `post`, a Dockerfile `image`, a relative entrypoint), resolved from
 * the action's own directory so one that reaches outside it is still named.
 * Null for a manifest this reader cannot read with certainty, or a file that
 * climbs out of the repository.
 */
export function actionManifestReferences(
  text: string,
  actionDir: string,
  repo: string,
): { dirs: string[]; files: string[] } | null {
  const documents = readCiYaml(text);
  if (documents === null) {
    return null;
  }
  const dirs: string[] = [];
  const files: string[] = [];
  for (const document of documents) {
    if (document === null || document === undefined) {
      continue;
    }
    if (!(document instanceof Map)) {
      return null;
    }
    const runs = document.get("runs");
    if (runs === null || runs === undefined) {
      continue;
    }
    if (!(runs instanceof Map) || (runs.has("using") && typeof runs.get("using") !== "string")) {
      return null;
    }
    for (const key of ACTION_FILE_KEYS) {
      if (!runs.has(key)) {
        continue;
      }
      const value = runs.get(key);
      if (!literal(value)) {
        return null;
      }
      if (key === "image" && value.includes("://")) {
        continue;
      }
      const file = fileFromActionDir(actionDir, value);
      if (file === null) {
        return null;
      }
      files.push(file);
    }
    for (const key of ACTION_ENTRYPOINT_KEYS) {
      if (!runs.has(key)) {
        continue;
      }
      const value = runs.get(key);
      if (!literal(value)) {
        return null;
      }
      if (value.startsWith("/")) {
        continue;
      }
      const file = fileFromActionDir(actionDir, value);
      if (file === null) {
        return null;
      }
      files.push(file);
    }
    const steps = runs.get("steps");
    if (steps === null || steps === undefined) {
      continue;
    }
    if (!Array.isArray(steps)) {
      return null;
    }
    for (const step of steps) {
      if (!(step instanceof Map) || !collectUses(step, repo, dirs)) {
        return null;
      }
    }
  }
  return { dirs, files };
}

/** The keys one GitLab `include` entry may carry, in any of its forms. */
const INCLUDE_KEYS = new Set([
  "local",
  "project",
  "file",
  "ref",
  "remote",
  "integrity",
  "template",
  "component",
  "artifact",
  "job",
  "rules",
  "inputs",
]);
/** The include keys whose value names what is included; a CI variable in one
 *  leaves the included file unknown. `rules` and `inputs` carry variables by
 *  design and name nothing. */
const INCLUDE_TARGET_KEYS = [
  "local",
  "project",
  "file",
  "ref",
  "remote",
  "template",
  "component",
  "artifact",
  "job",
] as const;

/**
 * The project a component include names: `<server>/<project path>/<name>@<version>`.
 */
function componentProject(value: string): string {
  const segments = value
    .replace(/^[a-z]+:\/\//i, "")
    .split("@", 1)[0]
    .split("/");
  return segments.slice(1, -1).join("/");
}

/**
 * Read one `include` entry into `paths`; false when it cannot be read with
 * certainty: a key or shape this reader does not know, a CI variable where a
 * file is named, a `project` or `component` that is this project (its files
 * at some ref), or a path with a `..` segment.
 */
function collectIncludeEntry(entry: Map<unknown, unknown>, repo: string, paths: string[]): boolean {
  for (const key of entry.keys()) {
    if (!INCLUDE_KEYS.has(key as string)) {
      return false;
    }
  }
  for (const key of INCLUDE_TARGET_KEYS) {
    if (!entry.has(key)) {
      continue;
    }
    const value = entry.get(key);
    const values = key === "file" && Array.isArray(value) ? value : [value];
    if (!values.every(literal)) {
      return false;
    }
  }
  if (entry.has("local")) {
    const file = normalizeRepoPath(entry.get("local") as string);
    if (file === null) {
      return false;
    }
    paths.push(file);
  }
  if (entry.has("project") && namesRepo(entry.get("project") as string, repo)) {
    return false;
  }
  if (
    entry.has("component") &&
    namesRepo(componentProject(entry.get("component") as string), repo)
  ) {
    return false;
  }
  return true;
}

/** Read one `include` value, in any of its forms, into `paths`. */
function collectInclude(value: unknown, repo: string, paths: string[]): boolean {
  if (Array.isArray(value)) {
    return value.every((item) => collectInclude(item, repo, paths));
  }
  if (value instanceof Map) {
    return collectIncludeEntry(value, repo, paths);
  }
  if (!literal(value)) {
    return false;
  }
  if (value.includes("://")) {
    return true;
  }
  const file = normalizeRepoPath(value);
  if (file === null) {
    return false;
  }
  paths.push(file);
  return true;
}

/** Read every `include` under `value`, at any depth, into `paths`. */
function collectIncludes(value: unknown, repo: string, paths: string[]): boolean {
  if (Array.isArray(value)) {
    return value.every((item) => collectIncludes(item, repo, paths));
  }
  if (!(value instanceof Map)) {
    return true;
  }
  for (const [key, child] of value) {
    if (key === "include" && !collectInclude(child, repo, paths)) {
      return false;
    }
    if (!collectIncludes(child, repo, paths)) {
      return false;
    }
  }
  return true;
}

/**
 * The repository files a GitLab pipeline file includes, from every `include`
 * in it at any depth (the top level, a `trigger`'s child pipeline, a merged
 * anchor): `local:` entries and bare paths, normalised, `*` wildcards kept.
 * Remote and template includes, and other projects' files, are not this
 * repository's. Null when an include cannot be read with certainty (see
 * `collectIncludeEntry`), and for a file the parser cannot read.
 */
export function pipelineIncludes(text: string, repo: string): string[] | null {
  const documents = readCiYaml(text);
  if (documents === null) {
    return null;
  }
  const paths: string[] = [];
  return documents.every((document) => collectIncludes(document, repo, paths)) ? paths : null;
}

export type CheckoutRequest = {
  repo: string;
  provider: RepoProvider;
  ref?: string;
  discard_local_changes: boolean;
  token: string;
  mutation_context?: unknown;
  /** The calling chat, as `repoSessionTag` spells it. Never read from the
   *  wire: the parsers refuse it, and `callingSession` fills it in. */
  session?: string;
};

export type CheckoutReceipt = {
  status: "checked_out" | "refreshed" | "already_current";
  repo: string;
  provider: RepoProvider;
  path: string;
  ref: string;
  commit_sha: string;
  file_count: number;
  byte_size: number;
  expires_at: string;
  /** Present only when files were left out of the working tree to fit. */
  omitted?: OmittedFiles;
};

/** Files left out of a checkout's working tree. They are still in the
 *  repository: every commit made here keeps them unchanged. */
export type OmittedFiles = {
  /** `large_files`: over `LARGE_FILE_BYTES`. `media`: images, video, audio,
   *  fonts and archives, when even the smaller files did not fit. */
  reason: "large_files" | "media";
  count: number;
  /** Up to `OMITTED_PATHS_LISTED` of them. */
  paths: string[];
  note: string;
};

export type PrepareRequest = {
  repo: string;
  provider: RepoProvider;
  message: string;
  /** Deliberately always absent. Freezing a commit is a local `git` operation,
   *  so this is the one brokered request that never carries a credential; the
   *  field is declared so the shared handler still sees a scrubbing contract. */
  token?: undefined;
  mutation_context?: unknown;
  /** As on `CheckoutRequest`. */
  session?: string;
};

export type ManifestEntry = { path: string; change: "added" | "modified" | "deleted" };

/** One command the model ran inside the checkout, as the supervisor recorded
 *  it: what, where, how it ended. Never its output. */
export type RunRecord = {
  at: string;
  cwd: string;
  command: string;
  exit_code: number;
  duration_ms: number;
};

export type PrepareReceipt = {
  status: "prepared" | "already_prepared";
  repo: string;
  path: string;
  commit_sha: string;
  base_sha: string;
  message: string;
  changed_file_count: number;
  changed_files: ManifestEntry[];
  byte_size: number;
  /** Tracked files a sandbox command wrote — a formatter, a code generator.
   *  Those writes live in the work layer, not in this commit, and they hide
   *  the committed version from the sandbox's own view. */
  shadowed_tracked_files: ManifestEntry[];
  /** Commands run in the checkout since the previous freeze. */
  verification: RunRecord[];
  warnings: string[];
};

export type InstallRequest = {
  repo: string;
  provider: RepoProvider;
  token?: undefined;
  mutation_context?: unknown;
  /** As on `CheckoutRequest`. */
  session?: string;
  /** A package project inside the checkout with its own lockfile, relative
   *  to the root (`webapp`); empty for the root. */
  path?: string;
};

export type InstallReceipt = {
  /** `installing` means the work continues on the machine after this reply;
   *  call again after `poll_after_seconds` for the outcome. An install can
   *  run for minutes, longer than any single hop between the model and this
   *  host is allowed to wait. */
  status: "installing" | "installed";
  repo: string;
  provider: RepoProvider;
  path: string;
  manager: "pnpm" | "npm" | "yarn" | "uv" | "pip";
  lockfile: string;
  /** The package project installed, relative to the checkout: `.` for its root. */
  project: string;
  /** Other directories with their own lockfile, installed only when asked
   *  for by `path`: a repository can hold several package projects. */
  other_projects: string[];
  /** The offline second step that runs lifecycle scripts, for managers that
   *  have one. A non-zero exit is reported, not fatal: a package whose
   *  postinstall needs the network fails here by design. */
  rebuild: { ran: boolean; exit_code: number | null };
  byte_size: number;
  warnings: string[];
  installed_at?: string;
  poll_after_seconds?: number;
};

export const INSTALL_POLL_SECONDS = 20;
/** An install still marked running after this long is presumed dead —
 *  the host restarted mid-install — and a new one may start. */
const INSTALL_STALE_MS = 2 * INSTALL_TIMEOUT_SECONDS * 1_000 + 60_000;

export type PushRequest = {
  repo: string;
  provider: RepoProvider;
  branch: string;
  commit_sha: string;
  expected_remote_sha?: string;
  token: string;
  /** A GitLab project's custom pipeline file, normalised. Sent only when the
   *  project sets one; absent means the default `.gitlab-ci.yml`. */
  ci_config_path?: string;
  mutation_context?: unknown;
  /** As on `CheckoutRequest`. */
  session?: string;
};

export type PushReceipt = {
  status: "pushed" | "already_pushed";
  repo: string;
  provider: RepoProvider;
  branch: string;
  commit_sha: string;
  verified_sha: string;
  previous_remote_sha: string | null;
  default_branch: string;
  branch_url: string;
  pull_request_url: string;
  /** What was run against the tree this commit froze — the pull request's
   *  "Verification" section. Evidence a person reads, not a gate. */
  verification: RunRecord[];
};

export class CheckoutError extends Error {
  constructor(
    message: string,
    readonly statusCode = 400,
    readonly userAction?: string,
  ) {
    super(message);
  }
}

// ── Validation ──────────────────────────────────────────────────────────

/** Absent means GitHub. A Gateway from before GitLab support sends no
 *  provider, and every checkout it ever made was a GitHub one, so the default
 *  is what keeps those machines correct during a rollout. */
export function parseProvider(value: unknown): RepoProvider {
  if (value === undefined || value === null) {
    return "github";
  }
  if (typeof value === "string" && Object.hasOwn(REPO_PROVIDERS, value)) {
    return value as RepoProvider;
  }
  throw new CheckoutError("provider is not a supported git host");
}

export type ParsedRepo = { provider: RepoProvider; segments: string[]; full: string };

/** A repository path — `owner/name` on GitHub, `group/…/project` on GitLab —
 *  with every segment safe as a single path component.
 *
 *  The leading character class is what rejects `.` and `..`: a bare
 *  `[^/\s]+/[^/\s]+` pattern accepts `../x`, which would resolve outside the
 *  repo root. `resolveRepoDir` re-checks containment anyway. */
export function parseRepo(value: unknown, provider: RepoProvider = "github"): ParsedRepo {
  const spec = REPO_PROVIDERS[provider];
  const shape = provider === "github" ? "owner/name" : "group/subgroup/project";
  if (typeof value !== "string" || !value.includes("/")) {
    throw new CheckoutError(`repo must be in ${shape} form`);
  }
  const segments = value.split("/");
  if (segments.length < 2 || segments.length > spec.maxSegments) {
    throw new CheckoutError(`repo must be in ${shape} form`);
  }
  if (segments.some((segment) => !SEGMENT_RE.test(segment))) {
    throw new CheckoutError(`repo segments must be plain ${spec.label} identifiers`);
  }
  if (provider === "github" && !GITHUB_OWNER_RE.test(segments[0] ?? "")) {
    throw new CheckoutError("repo owner must be a plain GitHub account name");
  }
  return { provider, segments, full: segments.join("/") };
}

/** A branch, a tag, or a full commit SHA.
 *
 *  A ref beginning with `-` is argv injection into `git`, which is why the
 *  first character is constrained separately. Callers additionally pass `--`
 *  before every user-supplied value. */
export function parseRef(value: unknown): { ref: string; isSha: boolean } | null {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  if (typeof value !== "string") {
    throw new CheckoutError("ref must be a string");
  }
  if (SHA_RE.test(value)) {
    return { ref: value, isSha: true };
  }
  if (!REF_RE.test(value) || value.includes("..") || value.includes("//") || value.endsWith("/")) {
    throw new CheckoutError("ref is not an accepted branch, tag, or commit form");
  }
  return { ref: value, isSha: false };
}

/** A branch this action is allowed to write.
 *
 *  Stricter than `parseRef`: the value is interpolated into `refs/heads/<x>`,
 *  so a leading `refs/` would silently produce `refs/heads/refs/heads/x`, and
 *  a `.lock` suffix collides with git's own ref locking. */
export function parseBranch(value: unknown): string {
  const parsed = parseRef(value);
  if (!parsed || parsed.isSha) {
    throw new CheckoutError("branch must be a branch name");
  }
  const branch = parsed.ref;
  if (branch.startsWith("refs/") || branch.endsWith(".lock") || branch.includes("/.")) {
    throw new CheckoutError("branch is not an accepted branch name");
  }
  return branch;
}

export function parseSha(value: unknown, label: string): string {
  if (typeof value !== "string" || !SHA_RE.test(value)) {
    throw new CheckoutError(`${label} must be a full 40-character commit SHA`);
  }
  return value;
}

/** Where a checkout lives.
 *
 *  GitHub keeps the original two-level layout every existing checkout already
 *  uses, so nothing is orphaned or re-cloned by this change. Any other host
 *  gets a directory named after it, so `acme/site` on two hosts can never share
 *  a path — and that directory cannot collide with a GitHub owner, because
 *  `parseRepo` forbids the dot a hostname needs. */
export function resolveRepoDir(parsed: ParsedRepo): string {
  const parts =
    parsed.provider === "github"
      ? parsed.segments
      : [REPO_PROVIDERS[parsed.provider].host, ...parsed.segments];
  const resolved = path.resolve(repoRoot(), ...parts);
  const prefix = `${repoRoot()}${path.sep}`;
  if (
    !resolved.startsWith(prefix) ||
    resolved.slice(prefix.length).split(path.sep).length !== parts.length
  ) {
    throw new CheckoutError("resolved checkout path escapes the repository root", 400);
  }
  return resolved;
}

// ── Git execution ───────────────────────────────────────────────────────

type GitResult = { code: number; stdout: string; stderr: string };

/** Replace any accidental appearance of the credential before it reaches a
 *  response body or a log line. Nothing should place it there — argv and the
 *  remote URL are both clean — so this is insurance, not the mechanism. */
export function scrubToken(text: string, token: string): string {
  if (!token) {
    return text;
  }
  return text.split(token).join("***");
}

async function runGit(
  args: string[],
  options: {
    cwd?: string;
    token?: string;
    /** Which host the token belongs to — it decides the askpass username. */
    provider?: RepoProvider;
    timeoutMs: number;
    onTick?: () => Promise<boolean>;
    /** Hold this command to the volume's floor (default: a size-polled clone
     *  or fetch). A checkout only when stopping it partway is undone: in a new
     *  clone's staging folder, or the large files' attempt. Never a refresh's
     *  final checkout, which stopped partway would leave files of two commits;
     *  never a push's fetch, which is how finished work leaves the machine. */
    floor?: boolean;
  },
): Promise<GitResult> {
  const { cwd, token, provider = "github", timeoutMs, onTick } = options;
  // What a download may not take: the volume's last free bytes, by the
  // sandbox's own rule. Read before it starts.
  const holdsFloor =
    Boolean(onTick) && (options.floor ?? (args[0] === "clone" || args[0] === "fetch"));
  const freeAtStart = holdsFloor ? await volumeFreeBytes() : null;
  // An empty HOME plus GIT_CONFIG_NOSYSTEM means git reads no user or system
  // config, so no inherited credential.helper can cache or exfiltrate the
  // token, and no `~/.gitconfig` can rewrite the remote URL.
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: path.join(repoRoot(), STAGING_DIR_NAME, ".githome"),
    LC_ALL: "C",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
  };
  if (token) {
    env.GIT_ASKPASS = await ensureAskpassHelper(REPO_PROVIDERS[provider].askpassUsername);
    env.MAGISTER_GIT_TOKEN = token;
  }
  const child = spawn(
    "git",
    // No automatic gc: it detaches from the process group (so no kill reaches
    // it) and repacks while a stopped download's packs are being removed.
    [
      "-c",
      "credential.helper=",
      "-c",
      "advice.detachedHead=false",
      "-c",
      "gc.auto=0",
      "-c",
      "maintenance.auto=false",
      ...args,
    ],
    {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      // Its own process group, so a kill reaches the helpers git starts: in a
      // partial clone `checkout` downloads through a child `git fetch`, which
      // a kill of git alone left running, writing its pack after the cleanup.
      detached: true,
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    if (stderr.length < 64 * 1024) {
      stderr += chunk.toString("utf8");
    }
  });

  let abortReason: string | null = null;
  const kill = (reason: string) => {
    if (abortReason) {
      return;
    }
    abortReason = reason;
    try {
      process.kill(-(child.pid as number), "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  };
  const timer = setTimeout(() => kill("timeout"), timeoutMs);
  const poll = onTick
    ? setInterval(() => {
        void onTick().then((withinBudget) => {
          if (!withinBudget) {
            kill("quota");
          }
        });
      }, SIZE_POLL_INTERVAL_MS)
    : null;
  // The volume on its own timer: a `statfs`, not a walk of the checkout.
  const floorWatch = holdsFloor
    ? setInterval(() => {
        void takingLastBytes(freeAtStart).then((taking) => {
          if (taking) {
            kill("volume");
          }
        });
      }, limits.volumePollMs)
    : null;

  try {
    const code = await new Promise<number>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (value) => resolve(value ?? -1));
    });
    // Out of space mid-write is the volume's floor too, whatever git was doing.
    const outOfSpace = code !== 0 && /No space left on device/i.test(stderr);
    if ((abortReason || outOfSpace) && cwd) {
      // A git command killed mid-write leaves its locks (the index, a
      // shallow fetch's, HEAD's, the config's), which would refuse every
      // later command in this checkout.
      for (const lock of [
        "index.lock",
        "shallow.lock",
        "HEAD.lock",
        "config.lock",
        "packed-refs.lock",
      ]) {
        await fs.promises.rm(path.join(cwd, ".git", lock), { force: true });
      }
      await removeRefLocks(path.join(cwd, ".git", "refs"));
      // And the pack it was receiving: left there, each retry on a volume at
      // its floor would leave another, and nothing else removes them.
      const packs = path.join(cwd, ".git", "objects", "pack");
      for (const name of await fs.promises.readdir(packs).catch(() => [] as string[])) {
        if (name.startsWith("tmp_")) {
          await fs.promises.rm(path.join(packs, name), { force: true });
        }
      }
    }
    if (abortReason === "timeout") {
      throw new CheckoutError(
        `The clone exceeded the ${Math.round(timeoutMs / 1000)}s limit.`,
        504,
        "Retry with a smaller repository, or narrow the ref.",
      );
    }
    if (abortReason === "volume" || outOfSpace) {
      throw volumeFullError();
    }
    if (abortReason === "quota") {
      throw new CheckoutError(
        "The repository passed the checkout size limit while it was being downloaded.",
        413,
        "This repository is too large for a brokered checkout. Read the files you need one at a time through the integration API instead.",
      );
    }
    // A download can finish between two readings: one more as it ends, as the
    // sandbox reads once more when a command exits.
    if (code === 0 && holdsFloor && (await takingLastBytes(freeAtStart))) {
      throw volumeFullError();
    }
    return { code, stdout, stderr: token ? scrubToken(stderr, token) : stderr };
  } finally {
    clearTimeout(timer);
    if (poll) {
      clearInterval(poll);
    }
    if (floorWatch) {
      clearInterval(floorWatch);
    }
  }
}

/** Ref locks a fetch killed while updating its remote-tracking ref leaves. */
async function removeRefLocks(dir: string, depth = 0): Promise<void> {
  const entries = await fs.promises
    .readdir(dir, { withFileTypes: true })
    .catch(() => [] as fs.Dirent[]);
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory() && depth < 8) {
      await removeRefLocks(full, depth + 1);
    } else if (entry.isFile() && entry.name.endsWith(".lock")) {
      await fs.promises.rm(full, { force: true });
    }
  }
}

/**
 * Create the repository root at 0755, explicitly.
 *
 * The entrypoint already does this at boot, so this is the belt to that
 * braces — but it is load-bearing belt. Every other `mkdir` here is
 * `recursive: true` with mode 0700 for the staging directory, and a recursive
 * mkdir applies its mode to *every* directory it creates. On a machine where
 * the root is missing, creating `.staging` first would leave `/data/repos`
 * itself at 0700, and the tool user cannot traverse it — every checkout would
 * mount correctly and be unreadable, with nothing pointing at the cause.
 */
export async function ensureRepoRoot(): Promise<string> {
  const root = repoRoot();
  await fs.promises.mkdir(root, { recursive: true, mode: 0o755 });
  await fs.promises.chmod(root, 0o755);
  return root;
}

const askpassByRootAndUser = new Map<string, string>();

/** The helper itself holds no secret — it echoes the child's own environment,
 *  which only the host user can read. Written once per repository root and
 *  username; the username is the one thing about HTTPS auth that differs
 *  between hosts, so each gets its own tiny script rather than one that
 *  reads a second variable. */
async function ensureAskpassHelper(username: string): Promise<string> {
  const root = await ensureRepoRoot();
  const key = `${root}\0${username}`;
  const cached = askpassByRootAndUser.get(key);
  if (cached) {
    return cached;
  }
  const dir = path.join(root, STAGING_DIR_NAME);
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.promises.mkdir(path.join(dir, ".githome"), { recursive: true, mode: 0o700 });
  const target = path.join(dir, `askpass-${username}.sh`);
  const script = [
    "#!/bin/sh",
    'case "$1" in',
    `  Username*) printf '%s\\n' '${username}' ;;`,
    "  *) printf '%s\\n' \"$MAGISTER_GIT_TOKEN\" ;;",
    "esac",
    "",
  ].join("\n");
  await fs.promises.writeFile(target, script, { mode: 0o700 });
  await fs.promises.chmod(target, 0o700);
  askpassByRootAndUser.set(key, target);
  return target;
}

// ── Measurement, sweeping ───────────────────────────────────────────────

export type TreeStats = { files: number; bytes: number; exceeded: boolean };

/** Walk without following symlinks, stopping the moment a limit is passed.
 *
 *  Early exit is what makes the in-flight size poll cheap: an oversized clone
 *  is detected after a bounded number of `lstat` calls, not a full traversal. */
export async function measureTree(
  root: string,
  limits: { maxFiles: number; maxBytes: number },
): Promise<TreeStats> {
  let files = 0;
  let bytes = 0;
  // A hard-linked file takes its bytes once: pnpm links every package file
  // between its store and its virtual store. Same rule as `lenient_usage` in
  // `sandbox_supervisor.py`.
  const linked = new Set<string>();
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        files += 1;
        continue;
      }
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      files += 1;
      try {
        const stats = await fs.promises.lstat(full);
        const inode = `${stats.dev}:${stats.ino}`;
        if (!linked.has(inode)) {
          bytes += stats.size;
        }
        if (stats.nlink > 1) {
          linked.add(inode);
        }
      } catch {
        continue;
      }
      if (files > limits.maxFiles || bytes > limits.maxBytes) {
        return { files, bytes, exceeded: true };
      }
    }
  }
  return { files, bytes, exceeded: false };
}

/**
 * Mirror owner read/execute onto group and other, and drop every non-owner
 * write bit.
 *
 * The host process runs under a 0027 umask, so a fresh clone lands 0640 files
 * and 0750 directories — which the sandbox cannot read. Bubblewrap's user
 * namespace does not preserve the host supplementary-group mapping, so
 * traversal cannot rely on the shared group; `sandbox_supervisor.
 * prepare_workspace_read_surface` solves the identical problem for the
 * workspace with exactly this rule, and the checkout needs it for the same
 * reason. The bind itself is read-only, so widening the read bits grants
 * nothing beyond reading files the project already owns.
 */
export async function makeReadableByTools(root: string): Promise<void> {
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        continue;
      }
      if (entry.isDirectory()) {
        // Deliberately falls through to the chmod below: a directory the
        // sandbox cannot traverse hides every file under it.
        stack.push(full);
      } else if (!entry.isFile()) {
        continue;
      }
      await mirrorReadBits(full);
    }
  }
  await mirrorReadBits(root);
}

export type PreparedCommit = {
  sha: string;
  base_sha: string;
  prepared_at: string;
  message: string;
  verification?: RunRecord[];
  /** The chat that prepared it; absent when that cannot be told. */
  session?: string;
};

export type PushedBranch = { branch: string; sha: string; pushed_at: string };

/** The chat that last checked out, froze, pushed or installed in a checkout,
 *  and when. */
type CheckoutHolder = {
  session: string;
  at: string;
  op: "checkout" | "prepare" | "push" | "install";
};

export type InstalledDependencies = {
  manager: InstallReceipt["manager"];
  lockfile: string;
  /** The package project, relative to the checkout; empty (or absent, from
   *  before projects) for the root. */
  project?: string;
  sha256: string;
  state: "running" | "installed" | "failed";
  started_at: string;
  finished_at?: string;
  rebuild?: InstallReceipt["rebuild"];
  warnings?: string[];
  /** For `failed`: the bounded tail of the install's output. */
  error?: string;
};

type CheckoutMarker = {
  last_used_at: string;
  repo: string;
  /** The lockfile the work layer's dependencies were installed from, so a
   *  repeat install with the same lockfile is a no-op rather than a refetch.
   *  The latest install of any project: what is running, or just ended. */
  deps?: InstalledDependencies;
  /** Each project's last finished install, by project ("" for the root), so
   *  installing one does not make the next call for another start over. */
  installed_projects?: Record<string, InstalledDependencies>;
  /** The upstream commit this checkout started from. Every manifest is diffed
   *  against it, so a stack of prepared commits still describes one change set
   *  rather than the delta since the previous freeze. */
  base_sha?: string;
  prepared?: PreparedCommit[];
  /** Branches this checkout has pushed. This — not a remote lookup — is what
   *  "Magister-owned" means: reading a branch tip's committer would cost an
   *  extra authenticated fetch, and a record we wrote ourselves cannot be
   *  spoofed by whoever last pushed to the remote. */
  pushed?: PushedBranch[];
  holder?: CheckoutHolder;
  /** Why files were left out of this checkout, so a refresh does not spend
   *  its time fetching files that did not fit the last time. */
  omitted?: OmittedFiles["reason"];
};

/** Kept inside `.git/` on purpose: anything written into the working tree
 *  would show up as untracked in `git status --porcelain`, and the dirty-work
 *  refusal would then reject every refresh of a clean checkout. */
function markerPath(repoDir: string): string {
  return path.join(repoDir, ".git", "magister-checkout.json");
}

async function readMarker(repoDir: string): Promise<CheckoutMarker | null> {
  try {
    const parsed = JSON.parse(await fs.promises.readFile(markerPath(repoDir), "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as CheckoutMarker;
  } catch {
    return null;
  }
}

function trimHistory<T>(entries: T[]): T[] {
  return entries.slice(-MAX_MARKER_HISTORY);
}

async function stampMarker(
  repoDir: string,
  repo: string,
  patch?: Partial<Omit<CheckoutMarker, "last_used_at" | "repo">>,
): Promise<void> {
  const previous = (await readMarker(repoDir)) ?? {};
  const marker: CheckoutMarker = {
    ...previous,
    ...patch,
    last_used_at: new Date().toISOString(),
    repo,
  };
  // Written beside and renamed over, never in place: a write cut short (a
  // crash, a full 1 GB volume) would otherwise leave a truncated marker that
  // reads as no marker, forgetting every prepared commit, so the next refresh
  // would move HEAD over them.
  const target = markerPath(repoDir);
  const staged = `${target}.${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
  try {
    await fs.promises.writeFile(staged, JSON.stringify(marker), { mode: 0o600 });
    await fs.promises.rename(staged, target);
  } catch (error) {
    await fs.promises.rm(staged, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Prepared commits that have not reached any remote branch.
 *
 *  These leave the working tree *clean*, so the dirty-work refusal does not see
 *  them — without this the second `checkout_repo` of a session would detach
 *  HEAD back to the upstream tip and silently orphan frozen work.
 *
 *  Between two refreshes the prepared commits are one linear stack: each
 *  freeze commits on top of the one before, and a refresh empties the list.
 *  A push sends a commit together with its ancestors, so a pushed commit
 *  takes everything below it to the remote too — whichever branch it went
 *  to, and even after a later push to that branch replaced its entry. */
function unpushedCommits(marker: CheckoutMarker | null): PreparedCommit[] {
  const prepared = marker?.prepared ?? [];
  const pushed = new Set((marker?.pushed ?? []).map((entry) => entry.sha));
  const lastPushed = prepared.findLastIndex((commit) => pushed.has(commit.sha));
  return prepared.slice(lastPushed + 1);
}

// ── Chats sharing a checkout ────────────────────────────────────────────
//
// A machine keeps one working tree per repository, and every chat of the
// project works in it. Git history in one tree is linear, so two chats at
// once cannot be kept apart: a freeze commits everything in the tree, a
// commit stacks on whatever is unpushed, and a discard resets the tree for
// everyone. On 2026-11-10 one chat's freeze swept in another chat's edit, the
// second chat was then told to discard, and the discard destroyed the first
// chat's prepared, unpushed commit.
//
// So one chat at a time. The chat that last checked out, froze, pushed or
// installed *holds* the checkout, and while it is still at work there no
// other chat may check out, freeze, discard or install. "At work" means a
// repository step, a sandbox command, a dependency install or an uncommitted
// file edit within `CHECKOUT_HOLD_MS`. Only the first of these names a chat,
// so the rest count for the holder, and a refusal over them never claims to
// know whose they are. (Crediting each edited file to the chat whose file
// tool wrote it last was tried and removed: a file two chats edit belongs to
// neither, and a credit let one chat's freeze take the other's lines.) A
// holder that pushed everything and left the tree clean has finished and
// frees the checkout at once. A holder that went
// quiet with work still here keeps the checkout until the user agrees to drop
// that work (an explicit discard): another chat's freeze or install would
// build on it and take the hold, and the quiet chat's return would then count
// as the other chat's work.
//
// A commit another chat prepared and has not pushed is never stacked on, and
// is destroyed only by an explicit discard once that chat has stopped working
// here: the user's consent to drop a quiet chat's work. A commit no chat is
// recorded for (made before this rule, or by a call the host could not place)
// follows the old consent rule. A request from a chat the host cannot place
// is held to the old rules, except that it cannot discard the commit of a
// chat still at work.

/** How long a chat holds a checkout after its last sign of work there. */
export const CHECKOUT_HOLD_MS = 30 * 60 * 1000;
/** A recorded time further ahead of the clock than this is not believed. */
const CLOCK_SKEW_MS = 60_000;
/** Changed paths whose times are read at once. Every one is read; this only
 *  bounds how many are in flight, and a checkout holds at most
 *  `MAX_CHECKOUT_FILES`. */
const STAT_BATCH = 64;

type RepoAction =
  | "checkout_repo"
  | "prepare_repo_commit"
  | "push_repo_branch"
  | "install_repo_dependencies";

const ROUTE_BY_ACTION: Record<RepoAction, HostRoute> = {
  checkout_repo: "magister_repo_checkout",
  prepare_repo_commit: "magister_repo_prepare",
  push_repo_branch: "magister_repo_push",
  install_repo_dependencies: "magister_repo_install",
};

type RepoCall = { action: RepoAction; repo: string; key: string; session: string };

/** The action tool calls waiting on the Gateway right now, with their chat. */
const repoCalls = new Set<RepoCall>();

/** The marker's name for a chat: its runtime session key, hashed, so the
 *  marker holds a fixed-size token rather than a conversation identifier. */
export function repoSessionTag(sessionKey: string): string {
  return createHash("sha256").update(sessionKey).digest("hex").slice(0, 16);
}

/** Every spelling the Gateway's lax boolean reads as true, so a model that
 *  sends `"true"` is matched with the request the Gateway turns it into. */
const LAX_TRUE = new Set(["1", "on", "t", "true", "y", "yes"]);

function laxTrue(value: unknown): boolean {
  return (
    value === true ||
    value === 1 ||
    (typeof value === "string" && LAX_TRUE.has(value.trim().toLowerCase()))
  );
}

/** The argument that tells two calls of one action on one repository apart. */
function repoCallKey(action: RepoAction, fields: Record<string, unknown>): string {
  if (action === "checkout_repo") {
    return laxTrue(fields.discard_local_changes) ? "discard" : "keep";
  }
  if (action === "install_repo_dependencies") {
    return "";
  }
  const value = action === "prepare_repo_commit" ? fields.message : fields.commit_sha;
  return typeof value === "string" ? value.trim() : "";
}

function isRepoAction(action: string): action is RepoAction {
  return Object.hasOwn(ROUTE_BY_ACTION, action);
}

/**
 * Note that `sessionKey`'s chat is making `action` on a repository, until the
 * returned function is called.
 *
 * The Gateway's request to this host names no chat, and need not: every
 * brokered repository request is the Gateway calling back into this process
 * while the chat's own action tool, in this same process, is still waiting
 * on the Gateway for the answer. The tool notes its call here for exactly
 * that window, and `callingSession` matches the request against it.
 */
export function trackRepoCall(
  action: string,
  params: unknown,
  sessionKey: string | undefined,
): () => void {
  if (!sessionKey || !isRepoAction(action) || !params || typeof params !== "object") {
    return () => undefined;
  }
  const fields = params as Record<string, unknown>;
  if (typeof fields.repo !== "string") {
    return () => undefined;
  }
  const call: RepoCall = {
    action,
    repo: fields.repo.trim().toLowerCase(),
    key: repoCallKey(action, fields),
    session: repoSessionTag(sessionKey),
  };
  repoCalls.add(call);
  return () => {
    repoCalls.delete(call);
  };
}

/** The chat a request is for: the one chat with a matching call in flight.
 *  No match, or matching calls from two chats, is no known chat — nothing is
 *  attributed to a chat that cannot be shown to have made the call — and is
 *  reported, since every request should come from a waiting tool call. */
function callingSession(
  action: RepoAction,
  request: { repo: string; session?: string },
): string | undefined {
  if (request.session) {
    return request.session;
  }
  const repo = request.repo.toLowerCase();
  const key = repoCallKey(action, request as Record<string, unknown>);
  const sessions = new Set<string>();
  for (const call of repoCalls) {
    if (call.action === action && call.repo === repo && call.key === key) {
      sessions.add(call.session);
    }
  }
  if (sessions.size === 1) {
    return [...sessions][0];
  }
  reportUnattributedCall(ROUTE_BY_ACTION[action], sessions.size === 0 ? "no_call" : "ambiguous");
  return undefined;
}

/** A recorded time, in ms, that a hold may count. Unreadable, or ahead of the
 *  clock (a clock step, a hand-edited marker), is no time at all: a future
 *  time would otherwise keep a hold alive for ever. */
function pastTime(value: unknown, now: number): number {
  const at =
    typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(at) && at <= now + CLOCK_SKEW_MS ? at : Number.NEGATIVE_INFINITY;
}

/** The newest sign of work in the tree, none of which names a chat: a
 *  sandbox command ending, a dependency install starting or ending, a file
 *  edited and not yet committed. */
async function treeActivity(
  repoDir: string,
  marker: CheckoutMarker | null,
  changed: string[],
  now: number,
): Promise<number> {
  let newest = Math.max(
    pastTime(marker?.deps?.started_at, now),
    pastTime(marker?.deps?.finished_at, now),
  );
  // The supervisor stamps `at` when a command ends, so it already is the end.
  for (const record of await readRunRecords(repoDir)) {
    newest = Math.max(newest, pastTime(record.at, now));
  }
  // Every changed path is read: one left unread could be the fresh edit that
  // shows the holder is still at work.
  for (let start = 0; start < changed.length; start += STAT_BATCH) {
    const batch = changed.slice(start, start + STAT_BATCH);
    const stats = await Promise.all(
      batch.map((file) => fs.promises.lstat(path.join(repoDir, file)).catch(() => null)),
    );
    for (const stat of stats) {
      if (stat) {
        newest = Math.max(newest, pastTime(stat.mtimeMs, now));
      }
    }
  }
  return newest;
}

/** When `chat` last worked here: its own repository steps and, while it holds
 *  the checkout, every sign of work in the tree. */
function lastSeen(marker: CheckoutMarker | null, chat: string, tree: number, now: number): number {
  let seen = Number.NEGATIVE_INFINITY;
  for (const commit of marker?.prepared ?? []) {
    if (commit.session === chat) {
      seen = Math.max(seen, pastTime(commit.prepared_at, now));
    }
  }
  if (marker?.holder?.session === chat) {
    seen = Math.max(seen, pastTime(marker.holder.at, now), tree);
  }
  return seen;
}

type OtherChats = {
  /** Unpushed commits a different chat prepared; for a caller that cannot be
   *  placed, any chat's. */
  commits: PreparedCommit[];
  /** Whether a chat that prepared one of them is still at work here. */
  commitsLive: boolean;
  /** Another chat holding the checkout and still at work in it. */
  holder: CheckoutHolder | null;
  /** Another chat holding the checkout that has stopped working there while
   *  the checkout still has uncommitted or unpushed changes. Taking it over
   *  needs the user's consent: building on those changes would credit that
   *  chat's return to the caller. */
  idle: CheckoutHolder | null;
  /** When the holder, working or idle, was last seen at work. */
  seen: number;
};

/** The other chats with a claim on this checkout, as `session` sees it.
 *  `changed` is the tree's uncommitted paths. */
async function otherChats(
  repoDir: string,
  marker: CheckoutMarker | null,
  session: string | undefined,
  changed: string[],
): Promise<OtherChats> {
  const now = Date.now();
  const unpushed = unpushedCommits(marker);
  const commits = unpushed.filter(
    (commit) => typeof commit.session === "string" && commit.session !== session,
  );
  const holder = marker?.holder;
  const other =
    session !== undefined && typeof holder?.session === "string" && holder.session !== session
      ? holder
      : null;
  const none = { holder: null, idle: null, seen: Number.NEGATIVE_INFINITY };
  if (commits.length === 0 && !other) {
    return { commits, commitsLive: false, ...none };
  }
  const tree = await treeActivity(repoDir, marker, changed, now);
  const working = (chat: string) => now - lastSeen(marker, chat, tree, now) < CHECKOUT_HOLD_MS;
  const commitsLive = commits.some((commit) => working(commit.session as string));
  // Nothing uncommitted or unpushed: whatever the holder did is finished or
  // safely on the remote, so after a push the checkout is free at once.
  const settled = unpushed.length === 0 && changed.length === 0;
  if (!other || (other.op === "push" && settled)) {
    return { commits, commitsLive, ...none };
  }
  const seen = lastSeen(marker, other.session, tree, now);
  if (working(other.session)) {
    return { commits, commitsLive, holder: other, idle: null, seen };
  }
  return { commits, commitsLive, holder: null, idle: settled ? null : other, seen };
}

function shortShas(commits: PreparedCommit[]): string {
  const shown = commits.slice(0, 3).map((commit) => commit.sha.slice(0, 12));
  return commits.length > shown.length
    ? `${shown.join(", ")} and ${commits.length - shown.length} more`
    : shown.join(", ");
}

function describeCommits(commits: PreparedCommit[]): string {
  const shown = commits
    .slice(0, 3)
    .map((commit) => `${commit.sha.slice(0, 12)} ("${truncate(commit.message, 60)}")`);
  return commits.length > shown.length
    ? `${shown.join(", ")} and ${commits.length - shown.length} more`
    : shown.join(", ");
}

const SHARED_CHECKOUT =
  "Every chat of this project works in the same checkout of a repository, so two chats working in it at once commit or destroy each other's work.";

const QUIET = `${Math.round(CHECKOUT_HOLD_MS / 60_000)} minutes`;

function anotherChatsCommitsError(
  full: string,
  commits: PreparedCommit[],
  freezing: boolean,
  live: boolean,
): CheckoutError {
  const plural = commits.length === 1 ? "it" : "them";
  const consequence = freezing
    ? "A commit here would be stacked on that chat's work and would push it too."
    : "Checking out again here would destroy that chat's work.";
  // A chat still at work between preparing and pushing is a wait, as
  // `anotherChatWorkingError` is; one that went quiet with its commits
  // unpushed needs the user's decision.
  const remedy = live
    ? `${PLAN_TASK_WAITS} In a conversation with the user, tell them that ${describeCommits(commits)} must first be pushed or discarded from the chat that prepared ${plural}, then retry.`
    : `That chat has not worked here for over ${QUIET}. Ask the user whether to push ${describeCommits(commits)} from that chat or to drop ${plural}. Only if they choose to drop ${plural}, ${
        freezing
          ? "set aside anything this chat still needs from the checkout, because checkout_repo with discard_local_changes=true also discards every uncommitted edit; then run it, re-apply this chat's changes and prepare again."
          : "retry checkout_repo with discard_local_changes=true."
      }`;
  return new CheckoutError(
    live
      ? `Another chat in this project is working in ${full}: it prepared ${shortShas(commits)} there and has not pushed ${plural} yet.`
      : `Another chat in this project prepared ${shortShas(commits)} in ${full} and has not pushed ${plural}; it has not worked there for over ${QUIET}.`,
    409,
    `${SHARED_CHECKOUT} ${consequence} ${remedy}`,
  );
}

function since(seen: number): string {
  if (!Number.isFinite(seen)) {
    return "a while ago";
  }
  const minutes = Math.max(0, Math.round((Date.now() - seen) / 60_000));
  return minutes < 1 ? "less than a minute ago" : `${minutes} minute(s) ago`;
}

/** What the Gateway passes on of a refusal (`_failed` and the `user_action`
 *  bound in gateway/app/actions/repo_checkout.py): the rest is cut, silently. */
const RELAYED_MESSAGE_CHARS = 300;
const RELAYED_USER_ACTION_CHARS = 1000;

/** A refresh refused over uncommitted edits in a checkout this chat holds, or
 *  null when the whole list would not reach the model (the person decides).
 *  No other chat has taken a repository step there since, but a file edit
 *  names no chat (see "Chats sharing a checkout"), so this never says whose
 *  the edits are: it lists every one for the chat to check against what it
 *  did, and the commit takes them all, so a list cut short would hand it
 *  paths it never saw. Telling every chat to ask the person stopped a plan
 *  task that had just been approved, on its own new page (2026-11-23). */
function heldChangesError(holder: CheckoutHolder, changed: string[]): CheckoutError | null {
  const count = changed.length === 1 ? "1 path" : `${changed.length} paths`;
  // Without the repository's name, which the chat asked for: a long one
  // left no room in the Gateway's 300 characters (review of a12a77708e0).
  const message = `The checkout has uncommitted changes in ${count}, and this chat holds it: no other chat has taken a repository step there since this chat did, ${since(Date.parse(holder.at))}.`;
  // Each path quoted: a name with ", " or a newline in it could otherwise
  // read as more paths, or as words after the list.
  const userAction = `Changed (${count}): ${changed.map((path) => JSON.stringify(path)).join(", ")}. File edits do not record which chat made them. If every one of the ${count} listed is one this chat created or edited in an earlier turn, keep them and carry on: do not ask the user or check out again before they are pushed; commit them with magister_prepare_repo_commit and push with magister_push_repo_branch. If any is not, or fewer are listed, ask the user whether to keep or discard that work; retry with discard_local_changes=true only if they choose to discard it.`;
  if (message.length > RELAYED_MESSAGE_CHARS || userAction.length > RELAYED_USER_ACTION_CHARS) {
    return null;
  }
  return new CheckoutError(message, 409, userAction);
}

/** How a chat takes over a checkout that has changes nobody can attribute.
 *  Never "commit or discard them from the other chat": they may be this
 *  chat's own, and that is the cross-chat sweep this module exists to stop. */
const UNATTRIBUTED_CHANGES =
  "Which chat made the uncommitted changes cannot be told here, so nobody should commit or discard them from the other chat. If they are this chat's own, take the checkout over with the user's consent: set aside what this chat needs from it, retry checkout_repo with discard_local_changes=true, then re-apply it. Otherwise ask the user how to proceed.";

/** Another chat holds the checkout but has gone quiet, and the checkout has
 *  changes this chat's freeze or install would take in. */
function anotherChatsLeftWorkError(full: string, seen: number, step: string): CheckoutError {
  return new CheckoutError(
    `Another chat in this project holds the checkout of ${full} and last worked there ${since(seen)}; the checkout has uncommitted changes or unpushed commits this chat cannot be shown to have made.`,
    409,
    `${SHARED_CHECKOUT} ${step} here would take those changes in, whoever made them. ${UNATTRIBUTED_CHANGES} A discard also drops any unpushed commits of the other chat.`,
  );
}

/** Another chat is at work in the checkout: a wait, not anyone's decision.
 *  A plan task started with nobody watching (Autopilot, a continue) used to
 *  stop and ask the person to say when the other chat was done; it now waits,
 *  and Magister continues it once the checkout is free. */
const PLAN_TASK_WAITS =
  "On a plan task, do not ask the user and do not take the checkout over: that chat is at work, so this one waits. Call magister_update_plan_item_status with status blocked, waiting_for_repository true and a blocked_reason saying what waits on the repository, then end your turn: Magister continues the task once the checkout is free.";

function anotherChatWorkingError(full: string, seen: number, clean: boolean): CheckoutError {
  return new CheckoutError(
    `Another chat in this project is working in the checkout of ${full}; it last worked there ${since(seen)}.`,
    409,
    clean
      ? `${SHARED_CHECKOUT} ${PLAN_TASK_WAITS} In a conversation with the user, tell them, and wait for that chat to finish. If the user confirms it has, retry checkout_repo with discard_local_changes=true to take the checkout over: it holds no uncommitted or unpushed work.`
      : `${SHARED_CHECKOUT} ${PLAN_TASK_WAITS} In a conversation with the user, tell them another chat is working in this repository, and wait for it to finish. ${UNATTRIBUTED_CHANGES}`,
  );
}

/** A refresh refused because prepared commits were never pushed. `blocked`:
 *  a chat still at work here prepared some, so a discard cannot reach them. */
function unpushedError(full: string, unpushed: PreparedCommit[], blocked: boolean): CheckoutError {
  return new CheckoutError(
    `The existing checkout of ${full} has ${unpushed.length} prepared commit(s) that were never pushed: ${shortShas(unpushed)}.`,
    409,
    blocked
      ? `Push that work to a branch first. It cannot be discarded from here: a chat that is still working in this checkout prepared ${describeCommits(unpushed)}.`
      : "Push that work to a branch first, or ask the user whether to discard it and retry with discard_local_changes=true.",
  );
}

async function markerAge(repoDir: string, now: number): Promise<number> {
  const parsed = await readMarker(repoDir);
  if (parsed) {
    // Unvalidated JSON from disk: a non-string parses to NaN and falls through
    // to the directory mtime below, which is the point of the guard.
    const stamped = Date.parse(parsed.last_used_at);
    if (Number.isFinite(stamped)) {
      return now - stamped;
    }
  }
  try {
    return now - (await fs.promises.stat(repoDir)).mtimeMs;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** A checkout is any directory under the root that has a `.git`; the walk
 *  stops there and never descends into a repository's own tree. Bounded by the
 *  deepest layout a provider allows plus its host directory, so a stray deep
 *  tree cannot turn the hourly sweep into a full-volume crawl. */
const MAX_CHECKOUT_DEPTH =
  1 + Math.max(...Object.values(REPO_PROVIDERS).map((spec) => spec.maxSegments));

async function listCheckouts(): Promise<string[]> {
  const found: string[] = [];
  const stack: Array<{ dir: string; depth: number }> = [{ dir: repoRoot(), depth: 0 }];
  while (stack.length > 0) {
    const { dir, depth } = stack.pop() as { dir: string; depth: number };
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) {
        continue;
      }
      const full = path.join(dir, entry.name);
      const isCheckout = await fs.promises
        .stat(path.join(full, ".git"))
        .then(() => true)
        .catch(() => false);
      if (isCheckout) {
        found.push(full);
      } else if (depth + 1 < MAX_CHECKOUT_DEPTH) {
        stack.push({ dir: full, depth: depth + 1 });
      }
    }
  }
  return found;
}

/** Whether any folder under `dir`, to the deepest checkout layout, is a checkout. */
async function containsCheckout(dir: string): Promise<boolean> {
  const stack: Array<{ dir: string; depth: number }> = [{ dir, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop() as { dir: string; depth: number };
    const entries = await fs.promises
      .readdir(current.dir, { withFileTypes: true })
      .catch(() => [] as fs.Dirent[]);
    for (const entry of entries) {
      if (entry.name === ".git") {
        return true;
      }
      if (entry.isDirectory() && current.depth + 1 < MAX_CHECKOUT_DEPTH) {
        stack.push({ dir: path.join(current.dir, entry.name), depth: current.depth + 1 });
      }
    }
  }
  return false;
}

/** The `inFlight` key for a checkout directory — the same `provider:path`
 *  the repository lock uses, so the sweeper and the lock agree on identity.
 *  A directory under a host name belongs to that host; anything else is the
 *  GitHub layout. */
function repoKeyForDir(repoDir: string): string {
  const relative = path.relative(repoRoot(), repoDir).split(path.sep);
  for (const [provider, spec] of Object.entries(REPO_PROVIDERS)) {
    if (provider !== "github" && relative[0] === spec.host) {
      return lockKey(provider as RepoProvider, relative.slice(1).join("/"));
    }
  }
  return lockKey("github", relative.join("/"));
}

function lockKey(provider: RepoProvider, repo: string): string {
  return `${provider}:${repo.toLowerCase()}`;
}

/**
 * Delete checkouts past their TTL, plus staging trees orphaned by a crash.
 *
 * Repo content is fully reproducible from the remote, so its value on the
 * volume decays to nothing while its bulk does not. This is a hard requirement
 * of the design, not housekeeping: it is the term on which repo bytes are
 * allowed onto a backed-up volume at all.
 */
export async function sweepExpiredCheckouts(now = Date.now()): Promise<{ removed: string[] }> {
  const removed: string[] = [];
  for (const repoDir of await listCheckouts()) {
    // A checkout with an operation in flight is in use whatever its marker
    // says. The marker is only stamped when an operation *finishes*, and the
    // sweeper also runs on its own hourly timer, so without this a prepare or
    // push against a day-old checkout can have its tree deleted underneath it.
    if (inFlight.has(repoKeyForDir(repoDir))) {
      continue;
    }
    if ((await markerAge(repoDir, now)) > CHECKOUT_TTL_MS) {
      const remove = async () => {
        // The layer goes first, while the marker still exists to name it.
        await workLayerControl(repoDir, "remove-work-layer");
        await fs.promises.rm(repoDir, { recursive: true, force: true });
      };
      try {
        // Taken with no wait: a command running in a day-old checkout keeps
        // it alive for one more sweep rather than losing its tree.
        await withCheckoutLock(repoDir, "host:sweep", remove).catch(async (error: unknown) => {
          // The lock is a folder and a file, which a volume with no bytes left
          // for this user refuses, so the one sweep that would free it never
          // ran (2026-12-16: a brand's full volume stayed full). The supervisor
          // takes the same lock as root, who keeps ext4's 5%, and removes the
          // layer, where installs live: the sweep removes it first anyway, and
          // a command still running there refuses it. Then the lock fits.
          if ((error as NodeJS.ErrnoException).code !== "ENOSPC") {
            throw error;
          }
          await workLayerControl(repoDir, "remove-work-layer");
          await withCheckoutLock(repoDir, "host:sweep", remove);
        });
      } catch {
        // Busy (409) or not removable right now: try again next sweep. The
        // sweep runs before every checkout, so letting one stale sibling's
        // failure escape would fail an operation on a different repository.
        continue;
      }
      await pruneEmptyAncestors(path.dirname(repoDir));
      removed.push(repoDir);
    }
  }
  removed.push(...(await sweepOrphanedWorkLayers()));
  const staging = path.join(repoRoot(), STAGING_DIR_NAME);
  let pending: fs.Dirent[] = [];
  try {
    pending = await fs.promises.readdir(staging, { withFileTypes: true });
  } catch {
    return { removed };
  }
  for (const entry of pending) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) {
      continue;
    }
    const full = path.join(staging, entry.name);
    try {
      if (now - (await fs.promises.stat(full)).mtimeMs > STAGING_TTL_MS) {
        await fs.promises.rm(full, { recursive: true, force: true });
        removed.push(full);
      }
    } catch {
      continue;
    }
  }
  return { removed };
}

/** A work layer whose checkout is gone — a crash between the two halves of
 *  a sweep — is reclaimed on the next one. The supervisor accepts the removal
 *  by path even without the marker, for exactly this case. */
async function sweepOrphanedWorkLayers(): Promise<string[]> {
  const removed: string[] = [];
  const workRoot = path.join(repoRoot(), WORK_DIR_NAME);
  const stack: Array<{ dir: string; depth: number }> = [{ dir: workRoot, depth: 0 }];
  while (stack.length > 0) {
    const { dir, depth } = stack.pop() as { dir: string; depth: number };
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const isLayer = entries.some((entry) => entry.name === "upper" || entry.name === RUNS_LOG_NAME);
    if (isLayer && dir !== workRoot) {
      const checkout = path.join(repoRoot(), path.relative(workRoot, dir));
      const present = await fs.promises
        .stat(path.join(checkout, ".git"))
        .then(() => true)
        .catch(() => false);
      if (!present) {
        try {
          await workLayerControl(checkout, "remove-work-layer");
          removed.push(dir);
        } catch {
          // Try again next sweep.
        }
      }
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith(".") && depth + 1 < MAX_CHECKOUT_DEPTH) {
        stack.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
      }
    }
  }
  return removed;
}

/** Remove now-empty owner, group, and host directories up to — never
 *  including — the repository root, so a nested GitLab path leaves no husk
 *  behind once its checkout is gone. */
async function pruneEmptyAncestors(dir: string, stopAt = repoRoot()): Promise<void> {
  const root = stopAt;
  let current = dir;
  while (current !== root && current.startsWith(`${root}${path.sep}`)) {
    try {
      if ((await fs.promises.readdir(current)).length > 0) {
        return;
      }
      await fs.promises.rmdir(current);
    } catch {
      return; // A non-empty or already-removed directory is fine either way.
    }
    current = path.dirname(current);
  }
}

async function totalBytes(): Promise<number> {
  let total = 0;
  for (const repoDir of await listCheckouts()) {
    total += (
      await measureTree(repoDir, {
        maxFiles: Number.POSITIVE_INFINITY,
        maxBytes: Number.POSITIVE_INFINITY,
      })
    ).bytes;
    total += (
      await measureTree(workLayer(repoDir).upper, {
        maxFiles: Number.POSITIVE_INFINITY,
        maxBytes: Number.POSITIVE_INFINITY,
      })
    ).bytes;
  }
  return total;
}

// ── Work layer ──────────────────────────────────────────────────────────

export type WorkLayer = {
  root: string;
  upper: string;
  work: string;
  runsLog: string;
  lock: string;
};

/** The sandbox-owned layer beside a checkout, mirrored by path. */
export function workLayer(repoDir: string): WorkLayer {
  const root = path.join(repoRoot(), WORK_DIR_NAME, path.relative(repoRoot(), repoDir));
  return {
    root,
    upper: path.join(root, "upper"),
    work: path.join(root, "work"),
    runsLog: path.join(root, RUNS_LOG_NAME),
    lock: path.join(root, CHECKOUT_LOCK_NAME),
  };
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM still proves the process exists; only ESRCH means it is gone.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function lockIsStale(lockDir: string): boolean {
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(lockDir, "owner.json"), "utf8")) as {
      pid?: unknown;
    };
    const pid = Number(owner.pid);
    return !Number.isInteger(pid) || pid <= 0 || !pidAlive(pid);
  } catch {
    try {
      return Date.now() - fs.lstatSync(lockDir).mtimeMs > CHECKOUT_LOCK_STALE_MS;
    } catch {
      return true;
    }
  }
}

/** Hold the checkout against the sandbox while a host operation runs.
 *
 *  The supervisor takes the same directory lock for every command it runs in
 *  the checkout, because a `git reset` or a layer reset under a mounted
 *  overlay is undefined, and two commands cannot share one upper layer. A
 *  directory is the lock because both sides can take it with nothing but
 *  `mkdir`; the holder's pid is what makes a crashed holder's lock stale.
 *  The in-process `withRepoLock` still serialises host operations among
 *  themselves; this one is host-versus-sandbox. */
async function withCheckoutLock<T>(
  repoDir: string,
  owner: string,
  task: () => Promise<T>,
  waitMs = checkoutLockWaitMs(),
): Promise<T> {
  const layer = workLayer(repoDir);
  await ensureWorkLayerRoot(repoDir);
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      await fs.promises.mkdir(layer.lock, { mode: 0o770 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
      if (lockIsStale(layer.lock)) {
        await fs.promises.rm(layer.lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline) {
        throw new CheckoutError(
          "A command is still running in this checkout.",
          409,
          "Wait for it to finish — or stop it — then retry.",
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  try {
    await fs.promises.writeFile(
      path.join(layer.lock, "owner.json"),
      JSON.stringify({ owner, pid: process.pid, at: Math.floor(Date.now() / 1000) }),
      { mode: 0o660 },
    );
    return await task();
  } finally {
    await fs.promises.rm(layer.lock, { recursive: true, force: true });
  }
}

type SandboxRun = { code: number; output: string };

/** Run one command through the tool-sandbox launcher and collect a bounded
 *  tail of its output. The launcher's own diagnostics arrive on stderr
 *  prefixed `tool-sandbox:`; a contract refusal is exit 64. */
async function runInSandbox(
  profile: "fetcher" | "tool" | "maintenance",
  repoDir: string,
  argv: string[],
  timeoutSeconds: number,
): Promise<SandboxRun> {
  const launcher = toolSandboxLauncher();
  if (!launcher) {
    throw new CheckoutError(
      "The tool sandbox is unavailable on this machine.",
      503,
      "Retry later; if it persists the machine needs attention.",
    );
  }
  const attempt = `repo-${profile}-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
  const child = spawn(
    launcher,
    [
      "--workspace",
      repoDir,
      "--attempt",
      attempt,
      "--profile",
      profile,
      "--timeout",
      String(timeoutSeconds),
      "--",
      ...argv,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  const collect = (chunk: Buffer) => {
    output = (output + chunk.toString("utf8")).slice(-SANDBOX_OUTPUT_TAIL_CHARS);
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  const code = await new Promise<number>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (value) => resolve(value ?? -1));
  });
  return { code, output };
}

/** Reset or remove a checkout's work layer.
 *
 *  Entries the sandbox created inside `upper` belong to the sandbox user, and
 *  a directory it made is not one the host may delete from, so the supervisor
 *  does this as root on the host's behalf. Without a supervisor — tests, a
 *  machine with the sandbox off — the host removes what it can itself. */
async function workLayerControl(
  repoDir: string,
  operation: "reset-work-layer" | "remove-work-layer",
): Promise<void> {
  const layer = workLayer(repoDir);
  if (!toolSandboxLauncher()) {
    if (operation === "remove-work-layer") {
      await fs.promises.rm(layer.root, { recursive: true, force: true });
      // Up to, never including, `.work` — the same rule the supervisor keeps.
      await pruneEmptyAncestors(path.dirname(layer.root), path.join(repoRoot(), WORK_DIR_NAME));
    } else {
      await fs.promises.rm(layer.upper, { recursive: true, force: true });
      await fs.promises.rm(layer.work, { recursive: true, force: true });
    }
    return;
  }
  const run = await runInSandbox("maintenance", repoDir, [operation], 60);
  if (run.code !== 0) {
    throw new CheckoutError(
      `Could not ${operation === "reset-work-layer" ? "reset" : "remove"} the checkout's work layer.`,
      run.output.includes("still running") ? 409 : 502,
      truncate(run.output),
    );
  }
}

/** Make sure the directory the checkout lock lives in exists.
 *
 *  The supervisor creates `.work` and every directory down to a layer as
 *  root, 0755, the first time a command runs in any checkout. From then on
 *  the host cannot create a layer beside it: a second checkout of the same
 *  owner that never ran a command has no layer, and taking its lock failed
 *  with EACCES. The sweep takes that lock before every checkout, so one idle
 *  sibling broke every checkout on the machine (MAGISTER-MACHINES-Q). The
 *  supervisor creates layers with the right ownership on request, exactly as
 *  it does before a command; with nothing in the layer yet, a reset is only
 *  that creation. */
async function ensureWorkLayerRoot(repoDir: string): Promise<void> {
  try {
    await fs.promises.mkdir(workLayer(repoDir).root, { recursive: true });
    return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if ((code !== "EACCES" && code !== "EPERM") || !toolSandboxLauncher()) {
      throw error;
    }
  }
  await workLayerControl(repoDir, "reset-work-layer");
}

/** The supervisor's run log, newest last. Unreadable or absent is empty:
 *  the evidence is a courtesy, never a precondition. */
async function readRunRecords(repoDir: string): Promise<RunRecord[]> {
  let raw: string;
  try {
    raw = await fs.promises.readFile(workLayer(repoDir).runsLog, "utf8");
  } catch {
    return [];
  }
  const records: RunRecord[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) {
      continue;
    }
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (typeof parsed.at === "string" && typeof parsed.command === "string") {
        records.push({
          at: parsed.at,
          cwd: typeof parsed.cwd === "string" ? parsed.cwd : ".",
          command: parsed.command,
          exit_code: typeof parsed.exit_code === "number" ? parsed.exit_code : -1,
          duration_ms: typeof parsed.duration_ms === "number" ? parsed.duration_ms : 0,
        });
      }
    } catch {
      continue;
    }
  }
  return records;
}

/** Tracked files the sandbox wrote or deleted, read from the upper layer.
 *
 *  A regular file in `upper` at a tracked path is a modification the freeze
 *  will not see; overlayfs records a deletion as a character device, so that
 *  is a tracked file the sandbox removed. Package and cache directories are
 *  skipped by name, and the walk is bounded — this is a warning, not an audit. */
async function shadowedTrackedFiles(
  repoDir: string,
  tracked: Set<string>,
): Promise<ManifestEntry[]> {
  const upper = workLayer(repoDir).upper;
  const skip = new Set([
    ".git",
    ".magister-cache",
    "node_modules",
    ".venv",
    ".yarn",
    "__pycache__",
  ]);
  const found: ManifestEntry[] = [];
  const stack = [upper];
  let visited = 0;
  while (stack.length > 0 && found.length < MAX_SHADOWED_ENTRIES && visited < 20_000) {
    const current = stack.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited += 1;
      if (current === upper && skip.has(entry.name)) {
        continue;
      }
      const full = path.join(current, entry.name);
      const relative = path.relative(upper, full).split(path.sep).join("/");
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        stack.push(full);
      } else if (entry.isCharacterDevice() && tracked.has(relative)) {
        found.push({ path: relative, change: "deleted" });
      } else if ((entry.isFile() || entry.isSymbolicLink()) && tracked.has(relative)) {
        found.push({ path: relative, change: "modified" });
      }
      if (found.length >= MAX_SHADOWED_ENTRIES) {
        break;
      }
    }
  }
  return found.toSorted((a, b) => a.path.localeCompare(b.path));
}

// ── Checkout ────────────────────────────────────────────────────────────

const inFlight = new Map<string, Promise<unknown>>();

async function headSha(repoDir: string): Promise<string> {
  const result = await runGit(["rev-parse", "HEAD"], {
    cwd: repoDir,
    timeoutMs: GIT_COMMAND_TIMEOUT_MS,
  });
  return result.code === 0 ? result.stdout.trim() : "";
}

/** The paths `git status` reports as changed, every untracked file listed by
 *  itself: a new folder is otherwise one entry whose time a file rewritten in
 *  place inside it never changes.
 *
 *  A status git cannot produce is refused, never read as a clean tree: a
 *  refresh over a tree misread as clean would overwrite uncommitted work. */
async function changedPaths(repoDir: string): Promise<string[]> {
  const result = await runGit(
    ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"],
    { cwd: repoDir, timeoutMs: GIT_COMMAND_TIMEOUT_MS },
  );
  if (result.code !== 0) {
    throw new CheckoutError(
      "Could not read the state of this checkout, so nothing was changed.",
      409,
      truncate(result.stderr) || "git status failed.",
    );
  }
  // `XY path`, NUL-terminated; with renames off there is no second path.
  return result.stdout
    .split("\0")
    .filter((entry) => entry.length > 3)
    .map((entry) => entry.slice(3));
}

let remoteForTests: ((provider: RepoProvider, repo: string) => string) | null = null;

/** Tests only: clone from a local repository instead of the provider, so a
 *  fresh clone runs against real git. `null` restores the provider. */
export function setRemoteUrlForTests(
  remote: ((provider: RepoProvider, repo: string) => string) | null,
): void {
  remoteForTests = remote;
}

function remoteUrl(provider: RepoProvider, repo: string): string {
  if (remoteForTests) {
    return remoteForTests(provider, repo);
  }
  // No credential and no username here: the whole point of GIT_ASKPASS is that
  // the URL stays clean enough to appear in an error message.
  return `https://${REPO_PROVIDERS[provider].host}/${repo}.git`;
}

/** How to treat files that may not fit: `auto` fetches the files over
 *  `LARGE_FILE_BYTES` when the whole tree still fits and leaves them out when
 *  it does not; `large_files` leaves them out without trying (a refresh of a
 *  checkout that already had to); `media` leaves out images, video, audio,
 *  fonts and archives (a clone whose smaller files alone did not fit). */
type MaterializeMode = "auto" | OmittedFiles["reason"];

/** Fetch `ref` (the default branch when absent) and make the working tree
 *  that commit. A partial clone's fetch keeps the clone's filter, so a refresh
 *  downloads the new commit's large files only if they are then checked out. */
async function fetchRef(
  repoDir: string,
  request: CheckoutRequest,
  ref: { ref: string; isSha: boolean } | null,
  budget: () => Promise<boolean>,
  mode: MaterializeMode,
  deadline = Date.now() + CLONE_TIMEOUT_MS,
): Promise<OmittedFiles | undefined> {
  const target = ref ? ref.ref : "HEAD";
  const fetched = await runGit(["fetch", "--depth", "1", "--no-tags", "origin", "--", target], {
    cwd: repoDir,
    token: request.token,
    provider: request.provider,
    timeoutMs: remaining(deadline),
    onTick: budget,
  });
  if (fetched.code !== 0) {
    throw new CheckoutError(
      `Could not fetch ${describeRef(ref)} from ${request.repo}.`,
      422,
      truncate(fetched.stderr),
    );
  }
  return materialize(repoDir, await resolveCommit(repoDir, "FETCH_HEAD"), request, ref, {
    mode,
    deadline,
    budget,
  });
}

/** What is left of a checkout's time, refusing once it has run out: every git
 *  step of one checkout shares `CLONE_TIMEOUT_MS`, which keeps the whole call
 *  inside the Gateway's wait for it. */
function remaining(deadline: number): number {
  const left = deadline - Date.now();
  if (left < 1_000) {
    throw new CheckoutError(
      `The checkout took longer than ${Math.round(CLONE_TIMEOUT_MS / 1000)}s.`,
      504,
      "Retry with a smaller repository, or narrow the ref.",
    );
  }
  return left;
}

async function resolveCommit(dir: string, rev: string): Promise<string> {
  const resolved = await runGit(["rev-parse", "--verify", "--end-of-options", `${rev}^{commit}`], {
    cwd: dir,
    timeoutMs: GIT_COMMAND_TIMEOUT_MS,
  });
  const sha = resolved.stdout.trim();
  if (resolved.code !== 0 || !SHA_RE.test(sha)) {
    throw new CheckoutError(`Could not resolve ${rev}.`, 422, truncate(resolved.stderr));
  }
  return sha;
}

type TreeEntry = { path: string; oid: string };

type TreeInventory = {
  entries: TreeEntry[];
  /** Files whose contents are not on disk yet (a partial clone left them out). */
  missing: Set<string>;
  /** What the files whose contents are on disk take. */
  presentBytes: number;
  /** Each downloaded file's size, by object id. */
  sizes: Map<string, number>;
};

/** Every file of `commit`, and which of them a partial clone did not download.
 *
 *  Reads only what is already on disk. `rev-list --missing=print` and
 *  `cat-file --batch-all-objects` never fetch, where `ls-tree -l` fetches each
 *  missing file one at a time to learn its size (minutes on a large repo). */
async function treeInventory(dir: string, commit: string): Promise<TreeInventory> {
  const listed = await runGit(["ls-tree", "-r", "-z", "--full-tree", commit], {
    cwd: dir,
    timeoutMs: GIT_COMMAND_TIMEOUT_MS,
  });
  if (listed.code !== 0) {
    throw new CheckoutError("Could not list the repository's files.", 422, truncate(listed.stderr));
  }
  const entries: TreeEntry[] = [];
  for (const record of listed.stdout.split("\0")) {
    // `<mode> <type> <oid>\t<path>`; a submodule is a `commit` and is never checked out.
    const tab = record.indexOf("\t");
    const [, type, oid] = record.slice(0, Math.max(tab, 0)).split(" ");
    if (tab > 0 && type === "blob" && oid) {
      entries.push({ path: record.slice(tab + 1), oid });
    }
  }
  const walked = await runGit(
    ["rev-list", "--objects", "--no-object-names", "--missing=print", commit],
    { cwd: dir, timeoutMs: GIT_COMMAND_TIMEOUT_MS },
  );
  if (walked.code !== 0) {
    throw new CheckoutError(
      "Could not read the repository's objects.",
      422,
      truncate(walked.stderr),
    );
  }
  const missing = new Set(
    walked.stdout
      .split("\n")
      .filter((line) => line.startsWith("?"))
      .map((line) => line.slice(1).trim()),
  );
  const objects = await runGit(
    [
      "cat-file",
      "--batch-all-objects",
      "--unordered",
      "--batch-check=%(objectname) %(objecttype) %(objectsize)",
    ],
    { cwd: dir, timeoutMs: GIT_COMMAND_TIMEOUT_MS },
  );
  const sizes = new Map<string, number>();
  for (const line of objects.stdout.split("\n")) {
    const [oid, type, size] = line.split(" ");
    if (type === "blob") {
      sizes.set(oid, Number(size));
    }
  }
  let presentBytes = 0;
  for (const entry of entries) {
    if (!missing.has(entry.oid)) {
      presentBytes += sizes.get(entry.oid) ?? 0;
    }
  }
  return { entries, missing, presentBytes, sizes };
}

function extensionOf(file: string): string {
  const base = path.posix.basename(file);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

/** Kept whatever their size, because installing dependencies reads them:
 *  lockfiles and manifests, Yarn's checked-in release and its Plug'n'Play files. */
function neverOmitted(file: string): boolean {
  const base = path.posix.basename(file);
  return NEVER_OMITTED.has(base) || base.startsWith(".pnp.") || file.startsWith(".yarn/releases/");
}

/** The files to leave out: the large ones, plus images, video, audio, fonts
 *  and archives when `media`. A lockfile, and a path a sparse pattern cannot
 *  spell (a newline in it), are always kept. */
function omissionsFor(tree: TreeInventory, media: boolean, large: Set<string>): TreeEntry[] {
  return tree.entries.filter(
    (entry) =>
      !entry.path.includes("\n") &&
      !neverOmitted(entry.path) &&
      (large.has(entry.oid) || (media && MEDIA_EXTENSIONS.has(extensionOf(entry.path)))),
  );
}

/** Where a clone with no contents keeps the large files its size-filtered
 *  first clone found, since it cannot tell them apart itself. */
function largeObjectsFile(dir: string): string {
  return path.join(dir, ".git", "magister-large-objects");
}

/** The files over LARGE_FILE_BYTES in `tree`: in a clone filtered by size,
 *  the ones it did not download; in a clone with no contents, the ones its
 *  first clone recorded at the default branch's tip. That record can miss
 *  some (a clone stopped before its tip was known, a SHA ref, a large file
 *  added since): those are downloaded, and the size limit refuses the
 *  checkout if they do not fit, as it refused every such checkout before. */
async function largeObjects(dir: string, tree: TreeInventory): Promise<Set<string>> {
  const filter = await runGit(["config", "--get", "remote.origin.partialclonefilter"], {
    cwd: dir,
    timeoutMs: GIT_COMMAND_TIMEOUT_MS,
  });
  if (filter.stdout.trim() !== "blob:none") {
    return tree.missing;
  }
  const recorded = await fs.promises.readFile(largeObjectsFile(dir), "utf8").catch(() => "");
  return new Set(recorded.split("\n").filter(Boolean));
}

/** One left-out file as a sparse-checkout pattern: anchored, and with every
 *  character gitignore syntax would read as a wildcard, an escape or a dropped
 *  trailing space escaped, so it matches that one path and nothing else. */
function exclusionPattern(file: string): string {
  const escaped = file
    .replace(/[\\*?[\]!#]/g, (character) => `\\${character}`)
    .replace(/ +$/, (spaces) => "\\ ".repeat(spaces.length));
  return `!/${escaped}`;
}

function sparseFile(dir: string): string {
  return path.join(dir, ".git", "info", "sparse-checkout");
}

/** Leave `omit` out of the working tree from the next checkout on. A checkout
 *  that never left anything out is not touched; one that did goes back to
 *  `/*` alone, which includes every file again (turning sparse checkout off
 *  instead would leave the skip-worktree bits behind on the old paths). */
async function setOmissions(dir: string, omit: TreeEntry[]): Promise<void> {
  const patterns = omit.map((entry) => exclusionPattern(entry.path));
  const file = sparseFile(dir);
  const wasSparse = await fs.promises
    .stat(file)
    .then(() => true)
    .catch(() => false);
  if (omit.length === 0 && !wasSparse) {
    return;
  }
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await fs.promises.writeFile(file, `${["/*", ...patterns].join("\n")}\n`);
  const enabled = await runGit(["config", "core.sparseCheckout", "true"], {
    cwd: dir,
    timeoutMs: GIT_COMMAND_TIMEOUT_MS,
  });
  if (enabled.code !== 0) {
    throw new CheckoutError(
      "Could not set which files to leave out.",
      422,
      truncate(enabled.stderr),
    );
  }
  // A left-out file still on disk would be read as present by git (it clears
  // the skip-worktree bit of a file it finds), and as changed if a stopped
  // download had cut it short. Every one of them is a tracked file of a clean
  // or discarded tree, or a file this checkout just wrote.
  for (const entry of omit) {
    await removeInside(dir, entry.path);
  }
}

/** Remove `relative` under `dir` only when no folder on the way is a symbolic
 *  link: the tree on disk is still the old commit's, and a repository can make
 *  one of its folders a link to anywhere on the machine. */
async function removeInside(dir: string, relative: string): Promise<void> {
  const parts = relative.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    return;
  }
  let current = dir;
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    const stats = await fs.promises.lstat(current).catch(() => null);
    if (!stats || stats.isSymbolicLink() || !stats.isDirectory()) {
      return;
    }
  }
  await fs.promises
    .rm(path.join(current, parts.at(-1) as string), { force: true })
    .catch(() => undefined);
}

/** Changed paths this checkout left out, read from its own exact patterns
 *  rather than git's skip-worktree bit, whose handling of a left-out file
 *  found on disk differs between git versions. */
async function changedLeftOutFiles(repoDir: string): Promise<string[]> {
  const patterns = await fs.promises.readFile(sparseFile(repoDir), "utf8").catch(() => "");
  const leftOut = new Set(
    patterns
      .split("\n")
      .filter((line) => line.startsWith("!/"))
      .map((line) => line.slice(2).replace(/\\(.)/g, "$1")),
  );
  if (leftOut.size === 0) {
    return [];
  }
  return (await changedPaths(repoDir)).filter((file) => leftOut.has(file));
}

/** A folder still on disk with something in it: removed, emptied, or
 *  replaced by a file all count as gone. */
function folderHasEntries(folder: string): boolean {
  try {
    return fs.statSync(folder).isDirectory() && fs.readdirSync(folder).length > 0;
  } catch {
    return false;
  }
}

/** Left-out files whose folder the caller deleted or moved: the nearest
 *  folder with visible tracked files is gone, and all of them with it. `add -A`
 *  cannot stage their deletion, so the commit would keep them in place. */
async function leftOutInRemovedFolders(repoDir: string): Promise<string[]> {
  const patterns = await fs.promises.readFile(sparseFile(repoDir), "utf8").catch(() => "");
  const leftOut = patterns
    .split("\n")
    .filter((line) => line.startsWith("!/"))
    .map((line) => line.slice(2).replace(/\\(.)/g, "$1"));
  if (leftOut.length === 0) {
    return [];
  }
  const hidden = new Set(leftOut);
  const listing = async (args: string[]) => {
    const listed = await runGit(["ls-files", "-z", ...args], {
      cwd: repoDir,
      timeoutMs: GIT_COMMAND_TIMEOUT_MS,
    });
    if (listed.code !== 0) {
      throw new CheckoutError(
        "Could not read the state of this checkout.",
        409,
        truncate(listed.stderr),
      );
    }
    return listed.stdout.split("\0").filter((file) => file && !hidden.has(file));
  };
  const count = (files: string[]) => {
    const counts = new Map<string, number>();
    for (const file of files) {
      for (let slash = file.indexOf("/"); slash > 0; slash = file.indexOf("/", slash + 1)) {
        const folder = file.slice(0, slash);
        counts.set(folder, (counts.get(folder) ?? 0) + 1);
      }
    }
    return counts;
  };
  const visible = count(await listing([]));
  const deleted = count(await listing(["--deleted"]));
  return leftOut.filter((file) => {
    for (let slash = file.lastIndexOf("/"); slash > 0; slash = file.lastIndexOf("/", slash - 1)) {
      const folder = file.slice(0, slash);
      const files = visible.get(folder) ?? 0;
      if (files > 0) {
        return deleted.get(folder) === files && !folderHasEntries(path.join(repoDir, folder));
      }
    }
    return false;
  });
}

/** A new clone's folder, removed whole on any failure: there, a checkout
 *  stopped partway leaves nothing behind, so in a partial clone (where the
 *  checkout downloads the files' contents) it is held to the volume's floor.
 *  A refresh's checkout writes over the brand's tree and is not. */
function inStaging(dir: string): boolean {
  const staging = path.join(repoRoot(), STAGING_DIR_NAME) + path.sep;
  return path.resolve(dir).startsWith(staging);
}

async function checkoutCommit(
  dir: string,
  commit: string,
  request: CheckoutRequest,
  ref: { ref: string; isSha: boolean } | null,
  timeoutMs: number,
  budget: () => Promise<boolean>,
  /** Where a stop is undone: a new clone's staging folder (`inStaging`) and
   *  the large files' attempt. Never a refresh's final checkout. */
  floor = false,
): Promise<void> {
  // With the credential: in a partial clone this is what downloads the
  // contents of every file it writes.
  let checkedOut: GitResult;
  try {
    checkedOut = await runGit(["checkout", "--detach", "--force", commit], {
      cwd: dir,
      token: request.token,
      provider: request.provider,
      timeoutMs,
      onTick: budget,
      floor,
    });
  } catch (error) {
    // A checkout stopped by the size poll or the deadline leaves its index
    // lock, which would refuse every later git command in this checkout.
    await fs.promises.rm(path.join(dir, ".git", "index.lock"), { force: true });
    throw error;
  }
  if (checkedOut.code !== 0) {
    throw new CheckoutError(
      `Could not check out ${describeRef(ref)}.`,
      422,
      truncate(checkedOut.stderr),
    );
  }
}

async function packFiles(dir: string): Promise<Set<string>> {
  return new Set(
    await fs.promises
      .readdir(path.join(dir, ".git", "objects", "pack"))
      .catch(() => [] as string[]),
  );
}

/** Undo a download of the large files that did not fit: the packs it wrote
 *  (finished or cut short) and the index lock a stopped checkout leaves. The
 *  objects in them are the remote's and are fetched again if ever needed. */
async function abandonDownload(dir: string, before: Set<string>): Promise<void> {
  const packDir = path.join(dir, ".git", "objects", "pack");
  for (const name of await packFiles(dir)) {
    if (!before.has(name)) {
      await fs.promises.rm(path.join(packDir, name), { force: true });
    }
  }
  await fs.promises.rm(path.join(dir, ".git", "index.lock"), { force: true });
}

/** The top-level folders with the most files, for a refusal to name what made
 *  a repository too big. */
function largestFolders(entries: TreeEntry[]): string {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    const slash = entry.path.indexOf("/");
    const top = slash < 0 ? "(top level)" : `${entry.path.slice(0, slash)}/`;
    counts.set(top, (counts.get(top) ?? 0) + 1);
  }
  return [...counts]
    .toSorted((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([folder, files]) => `${folder} ${files}`)
    .join(", ");
}

/** The omission mode a checkout keeps for its next refresh: none for one made
 *  for space, so that refresh tries the large files again. */
function savedOmission(omitted: OmittedFiles | undefined): OmittedFiles["reason"] | undefined {
  return omitted && !leftOutForSpace.has(omitted) ? omitted.reason : undefined;
}

/** Omissions made because the volume was at its floor, not for the size
 *  limit: never saved as the checkout's mode, so a later refresh tries the
 *  large files again once there is room. */
const leftOutForSpace = new WeakSet<OmittedFiles>();

function describeOmissions(
  reason: OmittedFiles["reason"],
  omit: TreeEntry[],
  provider: RepoProvider,
  forSpace = false,
): OmittedFiles {
  const files = `file${omit.length === 1 ? "" : "s"}`;
  const what =
    reason === "large_files"
      ? `${omit.length} ${files} over ${limits.largeFileBytes / (1024 * 1024)} MiB`
      : `${omit.length} image, video, audio, font, archive and large ${files}`;
  const why = forSpace
    ? `because the brand's volume is almost full (a later refresh tries them again once there is room)`
    : `so the checkout fits its ${limits.maxBytes / (1024 * 1024)} MiB limit`;
  const described: OmittedFiles = {
    reason,
    count: omit.length,
    paths: omit.slice(0, OMITTED_PATHS_LISTED).map((entry) => entry.path),
    note:
      `${what} were left out of the working tree ${why}. They are still in the repository, and ` +
      `every commit made here keeps them unchanged; they cannot be changed from this checkout. Read one through the ` +
      `${REPO_PROVIDERS[provider].label} integration if you need it; a build that needs them can fail.`,
  };
  if (forSpace) {
    leftOutForSpace.add(described);
  }
  return described;
}

/** Inodes a checkout must leave free on the volume: the sandbox refuses
 *  commands below the same floor (`VOLUME_INODE_FLOOR`), and a 1 GB volume
 *  has about 64,000 inodes in all, which bytes alone never grow. */
export const INODE_FLOOR = INODE_FLOOR_DEFAULT;

const MIB = 1024 * 1024;

/** Bytes a user who is not root may still write, as `statfs` reads them;
 *  `null` if it does not say. */
function freeBytes(stats: fs.StatsFs | null): number | null {
  return stats && Number.isFinite(stats.bavail) && stats.bsize > 0
    ? stats.bavail * stats.bsize
    : null;
}

/** Refuse a checkout whose files and folders would take the volume's last
 *  inodes, or the free bytes it keeps for the machine (`VOLUME_BYTE_FLOOR`),
 *  instead of failing partway with "No space left on device". */
async function ensureFreeSpace(
  dir: string,
  tree: TreeInventory,
  omit: TreeEntry[],
  repo: string,
): Promise<void> {
  const stats = await fs.promises.statfs(dir).catch(() => null);
  const free = freeBytes(stats);
  const block = stats && stats.bsize > 0 ? stats.bsize : 4096;
  // Only what this checkout will create takes inodes: on a refresh, a file
  // already in the index and a folder already on disk reuse their own. Bytes
  // are counted for the same files: what each takes on disk, a whole block at
  // least, and one block per folder. A file not downloaded yet counts one
  // block, so this is the least it needs; the size budget bounds the rest.
  const listed = await runGit(["ls-files", "-z"], { cwd: dir, timeoutMs: GIT_COMMAND_TIMEOUT_MS });
  const indexed = new Set(listed.code === 0 ? listed.stdout.split("\0").filter(Boolean) : []);
  const skipped = new Set(omit.map((entry) => entry.path));
  let files = 0;
  let bytes = 0;
  const folders = new Set<string>();
  for (const entry of tree.entries) {
    if (skipped.has(entry.path) || indexed.has(entry.path)) {
      continue;
    }
    files += 1;
    bytes += Math.max(1, Math.ceil((tree.sizes.get(entry.oid) ?? block) / block)) * block;
    for (
      let slash = entry.path.indexOf("/");
      slash > 0;
      slash = entry.path.indexOf("/", slash + 1)
    ) {
      folders.add(entry.path.slice(0, slash));
    }
  }
  let newFolders = 0;
  for (const folder of folders) {
    if (!fs.existsSync(path.join(dir, folder))) {
      newFolders += 1;
    }
  }
  bytes += newFolders * block;
  const needed = files + newFolders + limits.inodeFloor;
  // A filesystem that does not count inodes reports none at all. A refresh
  // that creates nothing is never refused (a command stopped at the inode
  // floor leaves the volume just under it, by design).
  if (stats && stats.files > 0 && files + newFolders > 0 && stats.ffree < needed) {
    throw new CheckoutError(
      `${repo} needs about ${needed - limits.inodeFloor} new files and folders, and the brand's volume has ${stats.ffree} left.`,
      507,
      "Finish or abandon other repository work on this brand, or use the integration to read individual files.",
    );
  }
  // A refresh that writes nothing is never refused, even on a volume already
  // under the floor (a command stopped there leaves it so).
  if (free !== null && bytes > 0 && free < bytes + limits.byteFloor) {
    throw new CheckoutError(
      `${repo} needs about ${Math.ceil(bytes / MIB)} MiB, and the brand's volume has ${Math.floor(free / MIB)} MiB free, ` +
        `of which it keeps ${Math.round(limits.byteFloor / MIB)} MiB for the machine itself.`,
      507,
      "Finish or abandon other repository work on this brand (unused checkouts are removed after a day), or use the integration to read individual files.",
    );
  }
}

/** Whether the repository volume still has the free bytes it keeps for the
 *  machine; an unreadable volume reads as yes. */
async function volumeHasFloor(): Promise<boolean> {
  const free = await volumeFreeBytes();
  return free === null || free >= limits.byteFloor;
}

async function volumeFreeBytes(): Promise<number | null> {
  return freeBytes(await fs.promises.statfs(repoRoot()).catch(() => null));
}

/** Whether a download is taking the volume's last free bytes: under the floor
 *  and below where it started, past a little slack (none under the reserve).
 *  The sandbox's rule for a command (`taking_last_bytes`), so a refresh on a
 *  volume already under the floor is not stopped for what others write. */
export async function takingLastBytes(freeAtStart: number | null): Promise<boolean> {
  const free = await volumeFreeBytes();
  if (free === null || freeAtStart === null || free >= limits.byteFloor) {
    return false;
  }
  const slack = free < VOLUME_BYTE_RESERVE ? 0 : BYTE_CHARGE_SLACK;
  return free < freeAtStart - slack;
}

function volumeFullError(): CheckoutError {
  return new CheckoutError(
    `The brand's volume is almost full: under the ${Math.round(limits.byteFloor / MIB)} MiB it keeps for the machine itself.`,
    507,
    "Finish or abandon other repository work on this brand (unused checkouts are removed after a day), or use the integration to read individual files.",
  );
}

/** Make the working tree `commit`, leaving out what does not fit (see
 *  `MaterializeMode`). */
async function materialize(
  dir: string,
  commit: string,
  request: CheckoutRequest,
  ref: { ref: string; isSha: boolean } | null,
  options: {
    mode: MaterializeMode;
    deadline: number;
    budget: () => Promise<boolean>;
  },
): Promise<OmittedFiles | undefined> {
  const { mode, deadline, budget } = options;
  const tree = await treeInventory(dir, commit);
  // What the files already downloaded take on disk: in the tree once checked
  // out, and in `.git` already (compressed, though media hardly compresses).
  const gitBytes = (
    await measureTree(path.join(dir, ".git"), {
      maxFiles: Number.POSITIVE_INFINITY,
      maxBytes: Number.POSITIVE_INFINITY,
    })
  ).bytes;
  const smallFilesFit = tree.presentBytes + gitBytes <= limits.maxBytes;
  // A clone with no contents (`media`) leaves the media out; so does one whose
  // files under LARGE_FILE_BYTES alone do not fit, together with the large ones.
  const reason: OmittedFiles["reason"] =
    mode === "media" || !smallFilesFit ? "media" : "large_files";
  const omit = omissionsFor(tree, reason === "media", await largeObjects(dir, tree));
  const kept = tree.entries.length - omit.length;
  // One exact pattern per file, never a wildcard: a pattern like `*.ai` would
  // also hide folders such as `acme.ai/`, and only exact paths let prepare
  // refuse a change to a left-out file. git matches every file against every
  // pattern, so their number is capped.
  if (omit.length > limits.maxOmitted) {
    throw new CheckoutError(
      `${request.repo} has ${omit.length} files that would have to be left out, over the limit of ${limits.maxOmitted}.`,
      413,
      `This repository is too large for a brokered checkout (most files: ${largestFolders(tree.entries)}). ` +
        `Use the ${REPO_PROVIDERS[request.provider].label} integration to read individual files.`,
    );
  }
  if (kept > limits.maxFiles) {
    throw new CheckoutError(
      `${request.repo} has ${kept} files to check out, over the limit of ${limits.maxFiles}.`,
      413,
      `This repository is too large for a brokered checkout (most files: ${largestFolders(tree.entries)}). ` +
        `Use the ${REPO_PROVIDERS[request.provider].label} integration to read individual files.`,
    );
  }
  await ensureFreeSpace(dir, tree, omit, request.repo);

  if (omit.length === 0) {
    await setOmissions(dir, []);
    await checkoutCommit(dir, commit, request, ref, remaining(deadline), budget, inStaging(dir));
    return undefined;
  }
  // Each large file is at least LARGE_FILE_BYTES, once in the tree and once in
  // `.git`, so past this they cannot fit and are not worth downloading.
  const mightFit =
    tree.presentBytes + gitBytes + 2 * omit.length * limits.largeFileBytes <= limits.maxBytes;
  let forSpace = false;
  if (mode === "auto" && reason === "large_files" && mightFit) {
    const before = await packFiles(dir);
    try {
      await setOmissions(dir, []);
      await checkoutCommit(
        dir,
        commit,
        request,
        ref,
        Math.min(LARGE_FILES_ATTEMPT_MS, remaining(deadline)),
        budget,
        true,
      );
      if (await budget()) {
        return undefined;
      }
    } catch (error) {
      // Over the size limit (413), out of time (504) or at the volume's floor
      // (507): leave them out instead. Anything else is a real failure.
      if (
        !(error instanceof CheckoutError) ||
        (error.statusCode !== 413 && error.statusCode !== 504 && error.statusCode !== 507)
      ) {
        throw error;
      }
      forSpace = error.statusCode === 507;
    }
    await abandonDownload(dir, before);
  }
  await setOmissions(dir, omit);
  await checkoutCommit(dir, commit, request, ref, remaining(deadline), budget, inStaging(dir));
  return describeOmissions(reason, omit, request.provider, forSpace);
}

function describeRef(ref: { ref: string; isSha: boolean } | null): string {
  return ref ? ref.ref : "the default branch";
}

function truncate(value: string, limit = 400): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  return collapsed.length > limit ? `${collapsed.slice(0, limit)}…` : collapsed;
}

/** The end of a command's output, which is where a failure says why: the head of
 *  a failed install is its deprecation warnings. */
function outputTail(value: string, limit: number): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  return collapsed.length > limit ? `…${collapsed.slice(-limit)}` : collapsed;
}

// The first error code npm or pnpm prints. A usage error (`npm ci` against
// an out-of-sync lockfile) prints its reason first and then kilobytes of
// help, so the reason is not in the tail.
const INSTALL_ERROR_CODE = /npm (?:error|ERR!) code \S+|ERR_PNPM_[A-Z_]+/;

/** Why an install or its lifecycle scripts failed: the end of the output,
 *  and also the package manager's own error code and reason (for a script,
 *  the package that failed) when that came earlier and the tail would drop
 *  it (MAGISTER-GATEWAY-C3). */
function installFailure(value: string, limit: number): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  const at = collapsed.search(INSTALL_ERROR_CODE);
  if (collapsed.length <= limit || at < 0 || at >= collapsed.length - limit) {
    return outputTail(value, limit);
  }
  const reason = collapsed.slice(at, at + Math.floor(limit / 2));
  return `${reason}… ${outputTail(value, limit - reason.length - 2)}`;
}

async function performCheckout(request: CheckoutRequest): Promise<CheckoutReceipt> {
  const parsed = parseRepo(request.repo, request.provider);
  const { full } = parsed;
  const ref = parseRef(request.ref);
  const repoDir = resolveRepoDir(parsed);

  await ensureRepoRoot();
  await sweepExpiredCheckouts();

  const existing = await fs.promises
    .stat(path.join(repoDir, ".git"))
    .then(() => true)
    .catch(() => false);
  if (!existing) {
    // Files written where a checkout was removed (after it sat idle) are not
    // a checkout, and a fresh clone cannot be moved over them.
    const stray = await fs.promises.readdir(repoDir).catch(() => [] as string[]);
    if (stray.length > 0 && (await containsCheckout(repoDir))) {
      throw new CheckoutError(
        `${full} is not a repository path here: another checkout is inside it.`,
        409,
        "Check the repository path; nothing was changed.",
      );
    }
    if (stray.length > 0) {
      if (!request.discard_local_changes) {
        throw new CheckoutError(
          `${full} is no longer checked out (it was removed after sitting unused), but files were written where it was: ${stray.slice(0, 5).join(", ")}.`,
          409,
          "Ask the user whether to discard them; retry with discard_local_changes=true only if they agree, then redo the edits in the new checkout.",
        );
      }
      await fs.promises.rm(repoDir, { recursive: true, force: true });
    }
  }

  const { session } = request;
  let status: CheckoutReceipt["status"];
  let omitted: OmittedFiles | undefined;
  if (existing) {
    status = await withCheckoutLock(repoDir, "host:checkout", async () => {
      const marker = await readMarker(repoDir);
      const unpushed = unpushedCommits(marker);
      const changed = await changedPaths(repoDir);
      const clean = unpushed.length === 0 && changed.length === 0;
      const others = await otherChats(repoDir, marker, session, changed);
      // Refreshing moves HEAD, so it destroys unpushed commits whatever the
      // discard flag says. Another chat's go only by an explicit discard, and
      // only once that chat has stopped working here.
      if (others.commits.length > 0 && (!request.discard_local_changes || others.commitsLive)) {
        throw session
          ? anotherChatsCommitsError(full, others.commits, false, others.commitsLive)
          : unpushedError(full, unpushed, others.commitsLive);
      }
      // Taking over a clean checkout loses nothing, so the user may hand it on.
      if (others.holder && !(clean && request.discard_local_changes)) {
        throw anotherChatWorkingError(full, others.seen, clean);
      }
      if (unpushed.length > 0 && !request.discard_local_changes) {
        throw unpushedError(full, unpushed, false);
      }
      if (changed.length > 0) {
        if (!request.discard_local_changes) {
          const held =
            session !== undefined && marker?.holder?.session === session
              ? heldChangesError(marker.holder, changed)
              : null;
          throw (
            held ??
            new CheckoutError(
              `The existing checkout of ${full} has uncommitted changes.`,
              409,
              "Ask the user whether to keep or discard that work; retry with discard_local_changes=true only if they choose to discard it.",
            )
          );
        }
        await runGit(["reset", "--hard"], { cwd: repoDir, timeoutMs: GIT_COMMAND_TIMEOUT_MS });
        await runGit(["clean", "-fdx"], { cwd: repoDir, timeoutMs: GIT_COMMAND_TIMEOUT_MS });
      }
      if (request.discard_local_changes) {
        // Discarding means the whole state, not only what git tracks: the
        // work layer's build output and shadowed edits go with it. Installed
        // dependencies go too, so the marker forgets them.
        const deps = marker?.deps;
        if (deps?.state === "running" && !installIsStale(deps)) {
          throw new CheckoutError(
            `Dependencies are still installing in ${full}.`,
            409,
            "Wait for the install to finish, then retry.",
          );
        }
        await workLayerControl(repoDir, "reset-work-layer");
        await stampMarker(repoDir, full, { deps: undefined, installed_projects: undefined });
      }
      const before = await headSha(repoDir);
      omitted = await fetchRef(
        repoDir,
        request,
        ref,
        () => withinCheckoutBudget(repoDir),
        marker?.omitted ?? "auto",
      );
      return (await headSha(repoDir)) === before ? "already_current" : "refreshed";
    });
  } else {
    await ensureRoomForNewCheckout();
    omitted = await cloneFresh(repoDir, request, ref);
    status = "checked_out";
  }

  const stats = await measureTree(repoDir, {
    maxFiles: limits.maxFiles,
    maxBytes: limits.maxBytes,
  });
  if (stats.exceeded) {
    await fs.promises.rm(repoDir, { recursive: true, force: true });
    await pruneEmptyAncestors(path.dirname(repoDir));
    throw new CheckoutError(
      `${full} exceeds the checkout limit of ${limits.maxFiles} files or ${Math.round(limits.maxBytes / (1024 * 1024))} MiB.`,
      413,
      `This repository is too large for a brokered checkout. Use the ${REPO_PROVIDERS[request.provider].label} integration to read individual files.`,
    );
  }

  await makeReadableByTools(repoDir);
  const head = await headSha(repoDir);
  const held = session
    ? { holder: { session, at: new Date().toISOString(), op: "checkout" as const } }
    : {};
  // HEAD moved, so any prepared commit now sits on a base that is no longer
  // this checkout's. `pushed` survives: those branches still exist on the
  // remote and are still ours to fast-forward.
  await stampMarker(
    repoDir,
    full,
    status === "already_current"
      ? { ...held, omitted: savedOmission(omitted) }
      : { base_sha: head, prepared: [], ...held, omitted: savedOmission(omitted) },
  );
  return {
    status,
    repo: full,
    provider: request.provider,
    path: repoDir,
    ref: ref ? ref.ref : "HEAD",
    commit_sha: head,
    file_count: stats.files,
    byte_size: stats.bytes,
    expires_at: new Date(Date.now() + CHECKOUT_TTL_MS).toISOString(),
    ...(omitted ? { omitted } : {}),
  };
}

async function withinCheckoutBudget(dir: string): Promise<boolean> {
  const stats = await measureTree(dir, {
    maxFiles: limits.maxFiles,
    maxBytes: limits.maxBytes,
  });
  return !stats.exceeded;
}

/** Whether a new checkout has room: within the repositories' budget, on a
 *  volume that still has the bytes it keeps for the machine. A clone writes
 *  up to the checkout size limit into `.git` before its files are counted. */
async function roomForNewCheckout(): Promise<boolean> {
  return (await totalBytes()) < limits.maxTotalBytes && (await volumeHasFloor());
}

async function ensureRoomForNewCheckout(): Promise<void> {
  if (await roomForNewCheckout()) {
    return;
  }
  await sweepExpiredCheckouts();
  if (await roomForNewCheckout()) {
    return;
  }
  await evictIdleCheckouts();
  if ((await totalBytes()) >= limits.maxTotalBytes) {
    throw new CheckoutError(
      `Checked-out repositories already use the full ${Math.round(limits.maxTotalBytes / (1024 * 1024))} MiB budget.`,
      507,
      "Finish or abandon the current repository work; unused checkouts are removed automatically after 24 hours.",
    );
  }
  if (!(await volumeHasFloor())) {
    throw volumeFullError();
  }
}

/** A checkout nobody has used for this long, with nothing in it that is not
 *  on the remote, may be removed to make room for another repository. */
export const EVICT_IDLE_MS = 6 * 60 * 60 * 1000;

/**
 * Make room for a new checkout by removing idle ones, least recently used
 * first, until the budget has room and the volume its free-byte floor.
 *
 * Without this a machine that had checked out two repositories and installed
 * their dependencies refused every other repository until the 24-hour TTL,
 * whatever its size (2026-12-03: a 5 MB repository, twelve hours after the
 * other two were last used). Only what the remote can give back goes: a
 * checkout with uncommitted changes in its tree or tracked files edited in its work layer, commits it
 * has not pushed, or an install still running is kept, as is one used within
 * `EVICT_IDLE_MS` or with an operation in flight.
 */
export async function evictIdleCheckouts(now = Date.now()): Promise<{ removed: string[] }> {
  const idle: Array<{ repoDir: string; age: number }> = [];
  for (const repoDir of await listCheckouts()) {
    if (inFlight.has(repoKeyForDir(repoDir))) {
      continue;
    }
    const age = await markerAge(repoDir, now);
    if (age >= EVICT_IDLE_MS) {
      idle.push({ repoDir, age });
    }
  }
  const removed: string[] = [];
  for (const { repoDir } of idle.toSorted((a, b) => b.age - a.age)) {
    if (await roomForNewCheckout()) {
      break;
    }
    try {
      // Taken with no wait, like the sweep: a checkout something is working
      // in is not idle.
      const evicted = await withCheckoutLock(
        repoDir,
        "host:evict",
        async () => {
          const marker = await readMarker(repoDir);
          if (unpushedCommits(marker).length > 0) {
            return false;
          }
          // The marker is the only record of which branches this checkout
          // pushed, and a follow-up push to its own pull request needs it.
          const pushedSince = Date.now() - CHECKOUT_TTL_MS;
          if ((marker?.pushed ?? []).some((branch) => Date.parse(branch.pushed_at) > pushedSince)) {
            return false;
          }
          if (marker?.deps?.state === "running" && !installIsStale(marker.deps)) {
            return false;
          }
          if ((await changedPaths(repoDir)).length > 0) {
            return false;
          }
          if ((await shadowedTrackedFiles(repoDir, await trackedFiles(repoDir))).length > 0) {
            return false;
          }
          await workLayerControl(repoDir, "remove-work-layer");
          await fs.promises.rm(repoDir, { recursive: true, force: true });
          return true;
        },
        0,
      );
      if (evicted) {
        await pruneEmptyAncestors(path.dirname(repoDir));
        removed.push(repoDir);
      }
    } catch {
      // Busy, or its state could not be read: it stays.
      continue;
    }
  }
  return { removed };
}

async function cloneFresh(
  repoDir: string,
  request: CheckoutRequest,
  ref: { ref: string; isSha: boolean } | null,
): Promise<OmittedFiles | undefined> {
  const staging = path.join(repoRoot(), STAGING_DIR_NAME, `clone-${process.pid}-${Date.now()}`);
  await fs.promises.mkdir(path.dirname(staging), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + CLONE_TIMEOUT_MS;
  const budget = () => withinCheckoutBudget(staging);
  try {
    // Files over LARGE_FILE_BYTES are not downloaded here; `materialize`
    // fetches them when the whole tree fits. Should even the smaller files
    // not fit, start again with no file contents, and leave the media out.
    let mode: MaterializeMode = "auto";
    let fits: boolean;
    try {
      await cloneWithFilter(
        staging,
        request,
        ref,
        `blob:limit=${limits.largeFileBytes}`,
        deadline,
        budget,
      );
      // The size is polled every few seconds, so a fast download can finish
      // past the limit before a poll sees it.
      fits = (await budget()) && (await downloadedFilesFit(staging));
    } catch (error) {
      if (!(error instanceof CheckoutError) || error.statusCode !== 413) {
        throw error;
      }
      fits = false;
    }
    if (!fits) {
      // What the size-filtered clone left out is what is large; a clone with
      // no contents cannot tell, so carry it over.
      const large = await runGit(
        ["rev-list", "--objects", "--no-object-names", "--missing=print", "HEAD"],
        {
          cwd: staging,
          timeoutMs: GIT_COMMAND_TIMEOUT_MS,
        },
      ).catch(() => ({ code: 1, stdout: "", stderr: "" }));
      const largeOids = large.stdout
        .split("\n")
        .filter((line) => line.startsWith("?"))
        .map((line) => line.slice(1).trim());
      await fs.promises.rm(staging, { recursive: true, force: true });
      await cloneWithFilter(staging, request, ref, "blob:none", deadline, budget);
      await fs.promises.writeFile(largeObjectsFile(staging), `${largeOids.join("\n")}\n`);
      mode = "media";
    }
    const omitted = ref?.isSha
      ? await fetchRef(staging, request, ref, budget, mode, deadline)
      : await materialize(staging, await resolveCommit(staging, "HEAD"), request, ref, {
          mode,
          deadline,
          budget,
        });
    // 0755: the sandbox must traverse owner directories to reach the checkout,
    // and cannot rely on the shared group (see makeReadableByTools).
    await fs.promises.mkdir(path.dirname(repoDir), { recursive: true, mode: 0o755 });
    await fs.promises.chmod(path.dirname(repoDir), 0o755);
    await fs.promises.rename(staging, repoDir);
    return omitted;
  } finally {
    await fs.promises.rm(staging, { recursive: true, force: true });
  }
}

/** Whether the files a size-filtered clone downloaded fit once checked out:
 *  they are then on disk twice, in the tree and in `.git`. When they do not,
 *  leaving media out of the tree alone frees nothing, since `.git` keeps them. */
async function downloadedFilesFit(dir: string): Promise<boolean> {
  const tree = await treeInventory(dir, await resolveCommit(dir, "HEAD"));
  const gitBytes = (
    await measureTree(path.join(dir, ".git"), {
      maxFiles: Number.POSITIVE_INFINITY,
      maxBytes: Number.POSITIVE_INFINITY,
    })
  ).bytes;
  return tree.presentBytes + gitBytes <= limits.maxBytes;
}

/** A shallow clone of one branch with no working tree yet, downloading only
 *  the file contents `filter` lets through. A host that does not support
 *  filters sends everything, which the size budget still bounds. */
async function cloneWithFilter(
  staging: string,
  request: CheckoutRequest,
  ref: { ref: string; isSha: boolean } | null,
  filter: string,
  deadline: number,
  budget: () => Promise<boolean>,
): Promise<void> {
  const args = [
    "clone",
    "--depth",
    "1",
    "--single-branch",
    "--no-tags",
    "--no-checkout",
    `--filter=${filter}`,
  ];
  if (ref && !ref.isSha) {
    args.push("--branch", ref.ref);
  }
  args.push("--", remoteUrl(request.provider, request.repo), staging);
  const cloned = await runGit(args, {
    token: request.token,
    provider: request.provider,
    timeoutMs: remaining(deadline),
    onTick: budget,
  });
  if (cloned.code !== 0) {
    throw new CheckoutError(
      `Could not clone ${request.repo} at ${describeRef(ref)}.`,
      422,
      truncate(cloned.stderr),
    );
  }
}

/** One operation per repository at a time — checkout, prepare, and push all
 *  mutate the same working tree, so they share one lock rather than three.
 *
 *  Unlike the Gateway's `min instances = 2`, the OpenClaw host is a single
 *  process on a single machine, so an in-process map really is the authority
 *  here — there is no second writer to race with. It orders operations, not
 *  chats: which chat may work in the tree at all is the checkout's holder. */
async function withRepoLock<T>(
  provider: RepoProvider,
  repo: string,
  busy: string,
  task: () => Promise<T>,
): Promise<T> {
  const key = lockKey(provider, repo);
  if (inFlight.has(key)) {
    throw new CheckoutError(
      busy,
      409,
      "Wait for the in-flight repository operation to finish, then retry.",
    );
  }
  const running = task();
  inFlight.set(key, running);
  try {
    return await running;
  } finally {
    inFlight.delete(key);
  }
}

export async function checkoutRepository(request: CheckoutRequest): Promise<CheckoutReceipt> {
  const session = callingSession("checkout_repo", request);
  return withRepoLock(
    request.provider,
    request.repo,
    `A checkout of ${request.repo} is already running.`,
    () => performCheckout({ ...request, session }),
  );
}

// ── Prepare ─────────────────────────────────────────────────────────────

async function requireCheckout(
  repo: string,
  provider: RepoProvider,
): Promise<{ repoDir: string; full: string }> {
  const parsed = parseRepo(repo, provider);
  const { full } = parsed;
  const repoDir = resolveRepoDir(parsed);
  const present = await fs.promises
    .stat(path.join(repoDir, ".git"))
    .then(() => true)
    .catch(() => false);
  if (!present) {
    throw new CheckoutError(
      `${full} is not checked out on this machine.`,
      409,
      "Check the repository out first, then retry.",
    );
  }
  return { repoDir, full };
}

/** `git diff --name-status -z`, parsed into the manifest shape the receipt uses.
 *
 *  `-z` is load-bearing, not a style choice. In its default line format git
 *  C-quotes any path holding a byte above 0x7f, so `docs/café.md` arrives as
 *  `"docs/caf\303\251.md"` — and every consumer below joins that value onto
 *  `repoDir`. A quoted path silently misses `lstat`, so the file escapes the
 *  byte budget and never has its permissions mirrored; the model is shown a
 *  name that does not exist. `-z` emits the raw bytes with no quoting at all,
 *  and `--no-renames` keeps the stream a flat status/path alternation. */
function parseNameStatus(stdout: string): ManifestEntry[] {
  const entries: ManifestEntry[] = [];
  const fields = stdout.split("\0");
  // The stream is NUL-*terminated*, so the split leaves one empty tail field;
  // requiring a full pair to remain drops it.
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const code = fields[index] ?? "";
    const file = fields[index + 1] ?? "";
    if (!code || !file) {
      continue;
    }
    const change: ManifestEntry["change"] = code.startsWith("A")
      ? "added"
      : code.startsWith("D")
        ? "deleted"
        : "modified";
    entries.push({ path: file, change });
  }
  return entries;
}

async function changedBytes(repoDir: string, entries: ManifestEntry[]): Promise<number> {
  let total = 0;
  for (const entry of entries) {
    if (entry.change === "deleted") {
      continue;
    }
    try {
      total += (await fs.promises.lstat(path.join(repoDir, entry.path))).size;
    } catch {
      continue;
    }
  }
  return total;
}

/** Mirror read bits onto the files this commit touched, and onto every
 *  directory leading to them.
 *
 *  A file the agent creates lands under the host's 0027 umask, which leaves the
 *  checkout internally inconsistent with the tree `makeReadableByTools`
 *  produced. The ancestors matter as much as the file: a brand-new folder is
 *  created at 0750, and the sandbox cannot traverse it — so widening only the
 *  leaf would produce a correctly-permissioned file nobody can reach. Walking
 *  the manifest rather than the repository keeps the cost proportional to the
 *  change. */
async function mirrorChangedFiles(repoDir: string, entries: ManifestEntry[]): Promise<void> {
  const targets = new Set<string>();
  for (const entry of entries) {
    if (entry.change === "deleted") {
      continue;
    }
    const segments = entry.path.split("/");
    // git emits repo-relative paths and never a traversal segment; one that has
    // one is not a path this checkout owns, so it is skipped rather than joined.
    if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
      continue;
    }
    let current = repoDir;
    for (const segment of segments) {
      current = path.join(current, segment);
      targets.add(current);
    }
  }
  for (const target of targets) {
    await mirrorReadBits(target);
  }
}

async function trackedFiles(repoDir: string): Promise<Set<string>> {
  const listed = await runGit(["ls-files", "-z"], {
    cwd: repoDir,
    timeoutMs: GIT_COMMAND_TIMEOUT_MS,
  });
  return new Set(listed.code === 0 ? listed.stdout.split("\0").filter(Boolean) : []);
}

/** The commands run in the checkout since the previous freeze, oldest first
 *  and bounded. What they were run against is the tree this freeze reads. */
async function verificationSince(
  repoDir: string,
  previous: PreparedCommit | undefined,
): Promise<RunRecord[]> {
  const records = await readRunRecords(repoDir);
  const since = previous?.prepared_at;
  return records.filter((record) => !since || record.at > since).slice(-MAX_VERIFICATION_RECORDS);
}

async function performPrepare(request: PrepareRequest): Promise<PrepareReceipt> {
  const { repoDir, full } = await requireCheckout(request.repo, request.provider);
  return withCheckoutLock(repoDir, "host:prepare", () => freezeCheckout(repoDir, full, request));
}

async function freezeCheckout(
  repoDir: string,
  full: string,
  request: PrepareRequest,
): Promise<PrepareReceipt> {
  const marker = await readMarker(repoDir);
  const prepared = marker?.prepared ?? [];
  const unpushed = unpushedCommits(marker);
  const { session } = request;
  // `git add -A` takes everything in the tree, and the commit stacks on
  // everything unpushed, so another chat's work here would be swept in. A
  // caller that cannot be placed keeps the old behaviour.
  if (session) {
    const changed = await changedPaths(repoDir);
    const others = await otherChats(repoDir, marker, session, changed);
    if (others.commits.length > 0) {
      throw anotherChatsCommitsError(full, others.commits, true, others.commitsLive);
    }
    if (others.holder) {
      throw anotherChatWorkingError(
        full,
        others.seen,
        unpushed.length === 0 && changed.length === 0,
      );
    }
    if (others.idle) {
      throw anotherChatsLeftWorkError(full, others.seen, "A commit");
    }
  }
  // A marker written before this field existed, or a checkout nothing has
  // frozen yet: HEAD *is* the base in both cases.
  const base = marker?.base_sha ?? (prepared.at(-1)?.base_sha || (await headSha(repoDir)));
  // `headSha` answers with an empty string when git fails, and an empty base
  // would make every `base..sha` diff below silently report zero changed files
  // — a receipt that says nothing changed about a commit that changed plenty.
  if (!SHA_RE.test(base)) {
    throw new CheckoutError(
      `Could not determine the base commit of ${full}.`,
      409,
      "Check the repository out again, then retry.",
    );
  }

  // `add -A` skips a left-out path, so a change to one would silently miss
  // the commit and leave the tree dirty.
  const leftOut = [
    ...(await changedLeftOutFiles(repoDir)),
    ...(await leftOutInRemovedFolders(repoDir)),
  ];
  if (leftOut.length > 0) {
    throw new CheckoutError(
      `${leftOut.length} changed file${leftOut.length === 1 ? " was" : "s were"} left out of this checkout and cannot be committed from it: ${leftOut.slice(0, 10).join(", ")}.`,
      409,
      "Undo those changes (check out again with discard_local_changes=true if the user agrees), and change those files through the integration instead.",
    );
  }
  const staged = await runGit(["add", "-A"], { cwd: repoDir, timeoutMs: GIT_COMMAND_TIMEOUT_MS });
  if (staged.code !== 0) {
    throw new CheckoutError(`Could not stage changes in ${full}.`, 422, truncate(staged.stderr));
  }

  const pending = await runGit(["diff", "--cached", "--name-status", "--no-renames", "-z"], {
    cwd: repoDir,
    timeoutMs: GIT_COMMAND_TIMEOUT_MS,
  });
  const pendingEntries = parseNameStatus(pending.stdout);

  if (pendingEntries.length === 0) {
    const last = prepared.at(-1);
    // Re-running the same prepare after a lost response must succeed, not fail
    // with "nothing to commit": the freeze it asked for already happened.
    if (last && last.message === request.message) {
      return await prepareReceipt(repoDir, full, "already_prepared", last);
    }
    // "Nothing staged" is precisely the shape a sandbox-only edit takes, and
    // the reason `shadowed_tracked_files` exists — but that field lives on a
    // receipt, and this path returns none. A formatter, a codegen step, or an
    // in-place compiler that touched only tracked files leaves the real tree
    // byte-identical, so the generic answer below is actively wrong: the agent
    // did edit files, into a layer this commit cannot see, and telling it to
    // "edit files first" invites it to do the same thing again.
    const shadowed = await shadowedTrackedFiles(repoDir, await trackedFiles(repoDir));
    if (shadowed.length > 0) {
      const names = shadowed.slice(0, SHADOWED_NAMES_IN_MESSAGE).map((entry) => entry.path);
      const rest = shadowed.length - names.length;
      // Discarding resets HEAD to the upstream tip, so while a prepared commit
      // is unpushed it is never the advice: it would destroy that commit.
      const remedy =
        unpushed.length > 0
          ? `Re-apply them with the file tools. This checkout also holds ${unpushed.length} prepared commit(s) that were never pushed, ${describeCommits(unpushed)}; push ${unpushed.length === 1 ? "it" : "them"} before discarding anything, because a discard would destroy ${unpushed.length === 1 ? "it" : "them"} too.`
          : "Re-apply them with the file tools, or discard them with checkout_repo discard_local_changes=true.";
      throw new CheckoutError(
        `There is nothing to commit in ${full}: ${shadowed.length} tracked file(s) were changed by a command in the sandbox rather than by the file tools.`,
        409,
        `Those changes live in the checkout's work layer and are never committed: ${names.join(", ")}${
          rest > 0 ? `, and ${rest} more` : ""
        }. ${remedy}`,
      );
    }
    throw new CheckoutError(
      `There is nothing to commit in ${full}.`,
      409,
      "Edit files in the checkout first. Files ignored by the repository's .gitignore are never committed.",
    );
  }
  if (pendingEntries.length > MAX_PREPARED_FILES) {
    throw new CheckoutError(
      `This change touches ${pendingEntries.length} files, above the ${MAX_PREPARED_FILES}-file limit for one commit.`,
      413,
      "Split the work into smaller commits, or revert the files that were not meant to change.",
    );
  }
  const bytes = await changedBytes(repoDir, pendingEntries);
  if (bytes > MAX_PREPARED_BYTES) {
    throw new CheckoutError(
      `This change adds ${Math.round(bytes / (1024 * 1024))} MiB, above the ${Math.round(MAX_PREPARED_BYTES / (1024 * 1024))} MiB limit for one commit.`,
      413,
      "Remove large generated or binary files from the change; they usually belong in .gitignore.",
    );
  }

  const committed = await runGit(
    [
      "-c",
      `user.name=${COMMIT_AUTHOR_NAME}`,
      "-c",
      `user.email=${COMMIT_AUTHOR_EMAIL}`,
      "commit",
      "--quiet",
      "--no-verify",
      "--message",
      request.message,
    ],
    { cwd: repoDir, timeoutMs: GIT_COMMAND_TIMEOUT_MS },
  );
  if (committed.code !== 0) {
    throw new CheckoutError(
      `Could not create a commit in ${full}.`,
      422,
      truncate(committed.stderr),
    );
  }

  const commit: PreparedCommit = {
    sha: await headSha(repoDir),
    base_sha: base,
    prepared_at: new Date().toISOString(),
    message: request.message,
    verification: await verificationSince(repoDir, prepared.at(-1)),
    ...(session ? { session } : {}),
  };
  await mirrorChangedFiles(repoDir, pendingEntries);
  await stampMarker(repoDir, full, {
    base_sha: base,
    prepared: trimHistory([...prepared, commit]),
    ...(session ? { holder: { session, at: commit.prepared_at, op: "prepare" as const } } : {}),
  });
  return await prepareReceipt(repoDir, full, "prepared", commit);
}

/** One manifest entry as the *receipt* shows it, shortened here and nowhere
 *  else: `entries` keeps the real path, because that is what `changedBytes` and
 *  `mirrorChangedFiles` address files on disk by. A deeply nested path is
 *  unhelpful in full and unusable cut from the front, so it keeps the end —
 *  the file name is the part that identifies it. */
function forDisplay(entry: ManifestEntry): ManifestEntry {
  return {
    path:
      entry.path.length > MAX_MANIFEST_PATH_CHARS
        ? `…${entry.path.slice(-(MAX_MANIFEST_PATH_CHARS - 1))}`
        : entry.path,
    change: entry.change,
  };
}

/** The manifest is always the whole change against the checkout's base, not the
 *  delta since the previous freeze — that is what a reviewer sees on the pull
 *  request, and therefore what the agent must be describing. */
async function prepareReceipt(
  repoDir: string,
  full: string,
  status: PrepareReceipt["status"],
  commit: PreparedCommit,
): Promise<PrepareReceipt> {
  const diff = await runGit(
    ["diff", "--name-status", "--no-renames", "-z", `${commit.base_sha}..${commit.sha}`],
    { cwd: repoDir, timeoutMs: GIT_COMMAND_TIMEOUT_MS },
  );
  const entries = parseNameStatus(diff.stdout);
  const shadowed = await shadowedTrackedFiles(repoDir, await trackedFiles(repoDir));
  const verification = commit.verification ?? [];
  const warnings: string[] = [];
  if (shadowed.length > 0) {
    // Not "discard the work layer": a discard now would destroy this commit.
    warnings.push(
      `${shadowed.length} tracked file(s) were changed by a command in the sandbox and are not in this commit. Re-apply those changes with the file tools and prepare again, or push this commit before discarding them, because a discard would destroy this commit too.`,
    );
  }
  if (verification.length === 0) {
    warnings.push(
      "No command was run in this checkout since the last freeze; nothing was verified.",
    );
  }
  return {
    status,
    repo: full,
    path: repoDir,
    commit_sha: commit.sha,
    base_sha: commit.base_sha,
    message: commit.message,
    changed_file_count: entries.length,
    changed_files: entries.slice(0, MAX_MANIFEST_ENTRIES).map(forDisplay),
    byte_size: await changedBytes(repoDir, entries),
    shadowed_tracked_files: shadowed.map(forDisplay),
    verification,
    warnings,
  };
}

export async function prepareRepoCommit(request: PrepareRequest): Promise<PrepareReceipt> {
  const session = callingSession("prepare_repo_commit", request);
  return withRepoLock(
    request.provider,
    request.repo,
    `An operation on ${request.repo} is already running.`,
    () => performPrepare({ ...request, session }),
  );
}

// ── Push ────────────────────────────────────────────────────────────────

type RemoteView = { defaultBranch: string; tip: string | null };

/** One authenticated round trip that answers both questions push needs: which
 *  branch is the default (never writable), and where the target branch is now. */
async function readRemote(
  repoDir: string,
  repo: string,
  provider: RepoProvider,
  branch: string,
  token: string,
): Promise<RemoteView> {
  const listed = await runGit(["ls-remote", "--symref", "origin", "HEAD", `refs/heads/${branch}`], {
    cwd: repoDir,
    token,
    provider,
    timeoutMs: GIT_COMMAND_TIMEOUT_MS,
  });
  if (listed.code !== 0) {
    throw new CheckoutError(
      `Could not read the current state of ${repo} on ${REPO_PROVIDERS[provider].label}.`,
      502,
      truncate(listed.stderr),
    );
  }
  let defaultBranch = "";
  let tip: string | null = null;
  for (const line of listed.stdout.split("\n")) {
    const symref = /^ref:\s+refs\/heads\/(\S+)\s+HEAD$/.exec(line.trim());
    if (symref?.[1]) {
      defaultBranch = symref[1];
      continue;
    }
    const [sha = "", ref = ""] = line.trim().split(/\s+/);
    if (ref === `refs/heads/${branch}` && SHA_RE.test(sha)) {
      tip = sha;
    }
  }
  if (!defaultBranch) {
    throw new CheckoutError(
      `Could not determine the default branch of ${repo}.`,
      502,
      "Retry; if it keeps failing the repository may be empty or the connection may have lost access to it.",
    );
  }
  return { defaultBranch, tip };
}

/** The two links a reviewer follows from the receipt, in each host's own URL
 *  grammar. GitLab's compare page is the merge-request form itself, so the
 *  link lands on "new merge request" with both branches filled in. */
export function reviewUrls(
  provider: RepoProvider,
  repo: string,
  defaultBranch: string,
  branch: string,
): { branch_url: string; pull_request_url: string } {
  const base = `https://${REPO_PROVIDERS[provider].host}/${repo}`;
  if (provider === "gitlab") {
    const source = encodeURIComponent(branch);
    const target = encodeURIComponent(defaultBranch);
    return {
      branch_url: `${base}/-/tree/${branch}`,
      pull_request_url: `${base}/-/merge_requests/new?merge_request%5Bsource_branch%5D=${source}&merge_request%5Btarget_branch%5D=${target}`,
    };
  }
  return {
    branch_url: `${base}/tree/${branch}`,
    pull_request_url: `${base}/compare/${defaultBranch}...${branch}?expand=1`,
  };
}

/**
 * The repository paths where the tree pushed to `request.branch` differs from
 * what the remote holds now: the branch's own head when the branch exists,
 * otherwise the remote default branch's head. Compared tree to tree, not from
 * a merge base, because CI runs the branch's own files: a branch cut from an
 * old commit carries that commit's workflows even when it changes none of
 * them. Null when the remote head cannot be read (the fetch fails or the ref
 * moved), which the caller refuses rather than guessing.
 */
async function pushedPaths(
  repoDir: string,
  request: PushRequest,
  remote: RemoteView,
): Promise<string[] | null> {
  const target = remote.tip === null ? remote.defaultBranch : request.branch;
  const fetched = await runGit(
    ["fetch", "--quiet", "--no-tags", "origin", "--", `refs/heads/${target}`],
    {
      cwd: repoDir,
      token: request.token,
      provider: request.provider,
      timeoutMs: CLONE_TIMEOUT_MS,
      onTick: () => withinCheckoutBudget(repoDir),
      floor: false,
    },
  );
  if (fetched.code !== 0) {
    return null;
  }
  const local = { cwd: repoDir, timeoutMs: GIT_COMMAND_TIMEOUT_MS };
  const head = (
    await runGit(["rev-parse", "--verify", "--quiet", "FETCH_HEAD^{commit}"], local)
  ).stdout.trim();
  if (!SHA_RE.test(head) || (remote.tip !== null && head !== remote.tip)) {
    return null;
  }
  const diff = await runGit(
    ["diff", "--name-only", "--no-renames", "--no-ext-diff", "-z", head, request.commit_sha],
    local,
  );
  if (diff.code !== 0) {
    return null;
  }
  return diff.stdout.split("\0").filter((file) => file !== "");
}

/** A local action's manifest, GitHub's own two names for it. */
const ACTION_MANIFESTS = ["action.yml", "action.yaml"] as const;
/** CI files one push may read, and the largest one; past either the push is
 *  refused as unreadable. GitLab caps a pipeline at 150 includes. */
const MAX_CI_FILES = 200;
const MAX_CI_FILE_CHARS = 1024 * 1024;

/**
 * The CI code the pushed commit's own definitions name from outside the fixed
 * CI paths, as a test of a normalised path: on GitHub every directory a
 * workflow or a local action runs as an action (`uses: ./ci/setup` makes all
 * of `ci/setup/` CI code), every file an action manifest's `runs` names, and
 * any action manifest anywhere; on GitLab every file the pipeline includes
 * locally, at any depth, wildcards included. Read at the pushed commit, whose
 * definitions are the ones CI runs. Null when a definition cannot be read with
 * certainty (`workflowActionDirs`, `actionManifestReferences`,
 * `pipelineIncludes`): the push then cannot be shown not to change CI, and is
 * refused.
 */
async function localCiCode(
  repoDir: string,
  full: string,
  request: PushRequest,
): Promise<((normalized: string) => boolean) | null> {
  const local = { cwd: repoDir, timeoutMs: GIT_COMMAND_TIMEOUT_MS };
  const listed = await runGit(["ls-tree", "-r", "-z", "--name-only", request.commit_sha], local);
  if (listed.code !== 0) {
    return null;
  }
  const tree = new Map<string, string>();
  for (const file of listed.stdout.split("\0")) {
    const normalized = file === "" ? null : normalizeRepoPath(file);
    if (normalized !== null && !tree.has(normalized)) {
      tree.set(normalized, file);
    }
  }

  const exact = new Set<string>();
  const dirs: string[] = [];
  const patterns: RegExp[] = [];
  const queue: string[] = [];
  const enqueue = (file: string) => {
    if (tree.has(file)) {
      queue.push(file);
    }
  };
  const guardActionDir = (dir: string) => {
    dirs.push(dir);
    for (const manifest of ACTION_MANIFESTS) {
      enqueue(dir === "" ? manifest : `${dir}/${manifest}`);
    }
  };
  if (request.provider === "github") {
    for (const file of tree.keys()) {
      if (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(file)) {
        enqueue(file);
      }
    }
  } else {
    enqueue(request.ci_config_path ?? ".gitlab-ci.yml");
    for (const file of tree.keys()) {
      if (file.startsWith(".gitlab/ci/")) {
        enqueue(file);
      }
    }
  }

  const read = new Set<string>();
  for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
    if (read.has(file)) {
      continue;
    }
    read.add(file);
    if (read.size > MAX_CI_FILES) {
      return null;
    }
    const shown = await runGit(
      ["cat-file", "blob", `${request.commit_sha}:${tree.get(file)}`],
      local,
    );
    if (shown.code !== 0 || shown.stdout.length > MAX_CI_FILE_CHARS) {
      return null;
    }
    if (request.provider === "github") {
      if (file.startsWith(".github/workflows/")) {
        const used = workflowActionDirs(shown.stdout, full);
        if (used === null) {
          return null;
        }
        used.forEach(guardActionDir);
        continue;
      }
      const actionDir = path.posix.dirname(file);
      const refs = actionManifestReferences(shown.stdout, actionDir === "." ? "" : actionDir, full);
      if (refs === null) {
        return null;
      }
      refs.dirs.forEach(guardActionDir);
      for (const named of refs.files) {
        exact.add(named);
      }
      continue;
    }
    const includes = pipelineIncludes(shown.stdout, full);
    if (includes === null) {
      return null;
    }
    for (const include of includes) {
      if (!include.includes("*")) {
        exact.add(include);
        enqueue(include);
        continue;
      }
      // GitLab's `*` stays in a directory and `**` crosses them; matching
      // across directories for both only ever refuses more.
      const pattern = new RegExp(
        `^${include
          .split("*")
          .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
          .join(".*")}$`,
      );
      patterns.push(pattern);
      for (const candidate of tree.keys()) {
        if (pattern.test(candidate)) {
          enqueue(candidate);
        }
      }
    }
  }

  return (normalized) =>
    exact.has(normalized) ||
    patterns.some((pattern) => pattern.test(normalized)) ||
    dirs.some((dir) => dir === "" || normalized === dir || normalized.startsWith(`${dir}/`)) ||
    (request.provider === "github" &&
      ACTION_MANIFESTS.some((manifest) => path.posix.basename(normalized) === manifest));
}

async function performPush(request: PushRequest): Promise<PushReceipt> {
  const { repoDir, full } = await requireCheckout(request.repo, request.provider);
  return withCheckoutLock(repoDir, "host:push", () => pushFrozenCommit(repoDir, full, request));
}

async function pushFrozenCommit(
  repoDir: string,
  full: string,
  request: PushRequest,
): Promise<PushReceipt> {
  const label = REPO_PROVIDERS[request.provider].label;
  const marker = await readMarker(repoDir);
  const prepared = marker?.prepared ?? [];
  const frozen = prepared.find((commit) => commit.sha === request.commit_sha);
  if (!frozen) {
    throw new CheckoutError(
      `${request.commit_sha.slice(0, 12)} was not prepared from this checkout.`,
      400,
      "Prepare a commit first and push the commit_sha it returns.",
    );
  }

  const remote = await readRemote(repoDir, full, request.provider, request.branch, request.token);
  const receipt = (status: PushReceipt["status"], verified: string): PushReceipt => ({
    status,
    repo: full,
    provider: request.provider,
    branch: request.branch,
    commit_sha: request.commit_sha,
    verified_sha: verified,
    previous_remote_sha: remote.tip,
    default_branch: remote.defaultBranch,
    ...reviewUrls(request.provider, full, remote.defaultBranch, request.branch),
    verification: frozen.verification ?? [],
  });

  const recordPush = async () => {
    const pushedAt = new Date().toISOString();
    // Pushing its own commit keeps a chat's hold, marked as a push so the
    // checkout frees itself once nothing is left uncommitted or unpushed. It
    // never takes the hold back: another chat may have checked out since (a
    // retried push of an earlier commit), and its edits would then count as
    // this chat's.
    const own =
      request.session !== undefined &&
      frozen.session === request.session &&
      marker?.holder?.session === request.session;
    await stampMarker(repoDir, full, {
      pushed: trimHistory([
        ...(marker?.pushed ?? []).filter((entry) => entry.branch !== request.branch),
        { branch: request.branch, sha: request.commit_sha, pushed_at: pushedAt },
      ]),
      ...(own && request.session
        ? { holder: { session: request.session, at: pushedAt, op: "push" as const } }
        : {}),
    });
  };

  // Idempotency is checked before every refusal below. A retry after a lost
  // response finds its own commit on the branch, and must report success rather
  // than trip the "that branch already exists" rule it created.
  if (remote.tip === request.commit_sha) {
    await recordPush();
    return receipt("already_pushed", remote.tip);
  }
  if (request.branch === remote.defaultBranch) {
    throw new CheckoutError(
      `${request.branch} is the default branch of ${full}.`,
      409,
      "Push to a new branch and open a pull request; merging is the only way the default branch changes.",
    );
  }
  if (remote.tip === null) {
    if (request.expected_remote_sha) {
      throw new CheckoutError(
        `Branch ${request.branch} does not exist in ${full}, so it cannot be at ${request.expected_remote_sha.slice(0, 12)}.`,
        409,
        "Omit expected_remote_sha to create the branch, or push to the branch that does exist.",
      );
    }
  } else {
    const owned = (marker?.pushed ?? []).some((entry) => entry.branch === request.branch);
    if (!owned) {
      throw new CheckoutError(
        `Branch ${request.branch} already exists in ${full} and was not created by this checkout.`,
        409,
        "Push to a new branch name. An existing branch may hold work this project did not write.",
      );
    }
    if (request.expected_remote_sha !== remote.tip) {
      throw new CheckoutError(
        `Branch ${request.branch} has moved since it was read.`,
        409,
        `It is now at ${remote.tip.slice(0, 12)}. Re-read the branch and retry with that value as expected_remote_sha.`,
      );
    }
  }

  // The last check before anything leaves the machine: what this push sends,
  // judged against the remote itself rather than the checkout's base, which
  // need not be on the remote at all.
  const sent = await pushedPaths(repoDir, request, remote);
  if (sent === null) {
    throw new CheckoutError(
      `Could not establish what pushing ${request.commit_sha.slice(0, 12)} to ${request.branch} would send to ${full}.`,
      409,
      "Check the repository out again from its default branch, re-apply the change, and prepare a new commit.",
    );
  }
  let ci = sent.find((file) => isCiDefinition(file, request.provider, request.ci_config_path));
  if (ci === undefined && sent.length > 0) {
    const localCi = await localCiCode(repoDir, full, request);
    if (localCi === null) {
      throw new CheckoutError(
        `The CI definitions in ${request.commit_sha.slice(0, 12)} could not be read, so this push cannot be shown to leave CI unchanged; this branch is not pushed.`,
        409,
        `Push this change in ${label} directly.`,
      );
    }
    // isCiDefinition refused every `..` path, so each of these normalises.
    ci = sent.find((file) => {
      const normalized = normalizeRepoPath(file);
      return normalized !== null && localCi(normalized);
    });
  }
  if (ci !== undefined) {
    throw new CheckoutError(
      `${truncate(ci, 200)} is, or may be, a CI definition: pushing it runs CI before anyone reviews it, so this branch is not pushed.`,
      409,
      `Make CI changes in ${label} directly, and prepare a commit that leaves them out.`,
    );
  }

  // Never `--force` and never `--force-with-lease`: a plain push is itself a
  // compare-and-swap, because git refuses any update that is not a
  // fast-forward. The shallow clone can push because the frozen commit's parent
  // is the remote's own tip, so there is no missing history to send.
  const pushed = await runGit(
    ["push", "origin", `${request.commit_sha}:refs/heads/${request.branch}`],
    {
      cwd: repoDir,
      token: request.token,
      provider: request.provider,
      timeoutMs: PUSH_TIMEOUT_MS,
    },
  );
  if (pushed.code !== 0) {
    throw new CheckoutError(
      `${label} rejected the push to ${request.branch}.`,
      409,
      truncate(pushed.stderr),
    );
  }

  const after = await readRemote(repoDir, full, request.provider, request.branch, request.token);
  if (after.tip !== request.commit_sha) {
    throw new CheckoutError(
      `The push to ${request.branch} reported success but the branch is not at ${request.commit_sha.slice(0, 12)}.`,
      502,
      `Re-read the branch on ${label} before making any further change to it.`,
    );
  }
  await recordPush();
  return receipt("pushed", after.tip);
}

export async function pushRepoBranch(request: PushRequest): Promise<PushReceipt> {
  const session = callingSession("push_repo_branch", request);
  return withRepoLock(
    request.provider,
    request.repo,
    `An operation on ${request.repo} is already running.`,
    () => performPush({ ...request, session }),
  );
}

// ── Install dependencies ────────────────────────────────────────────────

export type PackageManager = {
  name: InstallReceipt["manager"];
  lockfile: string;
  /** Runs in the fetcher profile: network on, lifecycle scripts off. */
  install: string[];
  /** Runs in the tool profile afterwards: lifecycle scripts on, network off.
   *  Null for managers that have no offline second step. */
  rebuild: string[] | null;
  warnings: string[];
};

/** Which manager a checkout is installed with, decided by its lockfile.
 *
 *  Only a lockfile is ever installed from: resolving unpinned dependencies
 *  would put whatever is newest on the registry into the tree the agent then
 *  tests and pushes, and that is not the project the user has. */
export async function detectPackageManager(repoDir: string): Promise<PackageManager | null> {
  const has = (name: string) =>
    fs.promises
      .stat(path.join(repoDir, name))
      .then(() => true)
      .catch(() => false);
  if (await has("pnpm-lock.yaml")) {
    return {
      name: "pnpm",
      lockfile: "pnpm-lock.yaml",
      install: ["corepack", "pnpm", "install", "--frozen-lockfile", "--ignore-scripts"],
      rebuild: ["corepack", "pnpm", "rebuild"],
      warnings: [],
    };
  }
  if (await has("package-lock.json")) {
    return {
      name: "npm",
      lockfile: "package-lock.json",
      // Scripts are off through the fetcher's environment, which wins over .npmrc.
      install: ["npm", "ci", "--no-audit", "--no-fund"],
      rebuild: ["npm", "rebuild"],
      warnings: [],
    };
  }
  if (await has("yarn.lock")) {
    if (await has(".yarnrc.yml")) {
      return {
        name: "yarn",
        lockfile: "yarn.lock",
        install: ["corepack", "yarn", "install", "--immutable"],
        rebuild: ["corepack", "yarn", "rebuild"],
        warnings: [],
      };
    }
    return {
      name: "yarn",
      lockfile: "yarn.lock",
      install: [
        "corepack",
        "yarn@1",
        "install",
        "--frozen-lockfile",
        "--ignore-scripts",
        "--non-interactive",
      ],
      rebuild: null,
      warnings: [
        "Yarn 1 lifecycle scripts were not run; a package that builds itself on install may not work.",
      ],
    };
  }
  if (await has("uv.lock")) {
    return {
      name: "uv",
      lockfile: "uv.lock",
      // --no-build: a source distribution is code, and the fetcher runs none.
      install: ["uv", "sync", "--frozen", "--no-build", "--no-install-project"],
      rebuild: null,
      warnings: [
        "Dependencies only: the project itself was not installed. Run tests with `uv run --offline --no-sync pytest`, or point PYTHONPATH at the source directory.",
      ],
    };
  }
  if (await has("requirements.txt")) {
    return {
      name: "pip",
      lockfile: "requirements.txt",
      install: [
        "sh",
        "-c",
        "uv venv .venv && uv pip install --python .venv/bin/python --only-binary :all: -r requirements.txt",
      ],
      rebuild: null,
      warnings: [
        "Installed into .venv from binary wheels only; a requirement that ships no wheel fails the install rather than building from source.",
      ],
    };
  }
  return null;
}

/** Lockfiles `detectPackageManager` installs from. */
const LOCKFILES = new Set([
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "uv.lock",
  "requirements.txt",
]);
/** Directories never searched for a package project: installed trees,
 *  caches and the repository's own metadata. */
const PROJECT_SEARCH_SKIP = new Set([
  ".git",
  ".magister-cache",
  "node_modules",
  ".venv",
  ".yarn",
  "__pycache__",
  ".next",
  "dist",
  "build",
]);
const PROJECT_SEARCH_DEPTH = 3;
const PROJECT_SEARCH_MAX_DIRS = 2_000;
const OTHER_PROJECTS_SHOWN = 12;
/** A lockfile larger than this is not read: real ones are a few megabytes. */
const LOCKFILE_MAX_BYTES = 64 * 1024 * 1024;

/** Directories below the checkout's root that hold their own lockfile,
 *  shallowest first, then by name, so a cut list keeps the top-level apps:
 *  each is a package project installed separately, with `path`.
 *  A monorepo whose root lockfile installs only its root (2026-11-23: our own
 *  repository, whose web app has its own) left the agent with no test runner.
 *  Bounded in depth and directories; a symbolic link is never followed. */
export async function findPackageProjects(repoDir: string): Promise<string[]> {
  const found: string[] = [];
  const queue: Array<{ rel: string; depth: number }> = [{ rel: "", depth: 0 }];
  let visited = 0;
  while (queue.length > 0 && visited < PROJECT_SEARCH_MAX_DIRS) {
    const { rel, depth } = queue.shift() as { rel: string; depth: number };
    visited += 1;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(path.join(repoDir, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    if (
      rel &&
      entries.some(
        // A lockfile that is a link counts: the install reads it where it
        // points, when that is inside the checkout.
        (entry) => (entry.isFile() || entry.isSymbolicLink()) && LOCKFILES.has(entry.name),
      )
    ) {
      found.push(rel);
    }
    if (depth >= PROJECT_SEARCH_DEPTH) {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && !PROJECT_SEARCH_SKIP.has(entry.name)) {
        queue.push({ rel: rel ? `${rel}/${entry.name}` : entry.name, depth: depth + 1 });
      }
    }
  }
  const depth = (rel: string) => rel.split("/").length;
  return found.toSorted((a, b) => depth(a) - depth(b) || a.localeCompare(b));
}

/** `path` as the Gateway sends it: a directory inside the checkout, relative
 *  to its root, case kept. Empty for the root. */
export function parseProjectPath(value: unknown): string {
  if (value === undefined || value === null || value === "" || value === ".") {
    return "";
  }
  const hasControl =
    typeof value === "string" && [...value].some((char) => char < " " || char === "\u007f");
  if (typeof value !== "string" || value.length > 300 || hasControl || value.startsWith("/")) {
    throw new CheckoutError("path must be a directory inside the repository", 400);
  }
  const segments = value
    .replace(/\\/g, "/")
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".");
  if (segments.length > 8 || segments.includes("..")) {
    throw new CheckoutError("path must be a directory inside the repository", 400);
  }
  return segments.join("/");
}

/** The project as the directory it really is inside the checkout, and that
 *  directory on the host; refused unless it is one. A symbolic link out of
 *  the checkout would have the host read a lockfile from elsewhere, and one
 *  inside it is followed to where the sandbox writes: the overlay records the
 *  install under the real path, which is the one the marker and the presence
 *  check must name. */
async function projectDirectory(
  repoDir: string,
  full: string,
  requested: string,
): Promise<{ project: string; projectDir: string }> {
  if (!requested) {
    return { project: "", projectDir: repoDir };
  }
  const [root, real] = await Promise.all([
    fs.promises.realpath(repoDir),
    fs.promises.realpath(path.join(repoDir, requested)).catch(() => null),
  ]);
  const stat = real ? await fs.promises.stat(real).catch(() => null) : null;
  if (!real || !stat?.isDirectory() || !real.startsWith(root + path.sep)) {
    throw new CheckoutError(
      `${full} has no directory ${requested}.`,
      404,
      "Pass the directory of a package project inside the checkout, as listed in other_projects.",
    );
  }
  const project = path.relative(root, real).split(path.sep).join("/");
  return { project, projectDir: path.join(repoDir, project) };
}

/** The two sandbox steps, run to completion and recorded in the marker.
 *
 *  Runs detached from the request that started it: an install can take
 *  minutes, and no hop between the model and this host waits that long. The
 *  marker is the only channel back — every exit of this function, including
 *  a thrown one, leaves a terminal state there for the next call to read. */
async function runInstall(
  repoDir: string,
  full: string,
  manager: PackageManager,
  sha256: string,
  project: string,
): Promise<void> {
  // The sandbox runs in the project's directory: the supervisor finds the
  // checkout above it, and records the rebuild with that directory as its cwd.
  const workspace = project ? path.join(repoDir, project) : repoDir;
  const record = async (patch: Partial<InstalledDependencies>) => {
    const entry: InstalledDependencies = {
      manager: manager.name,
      lockfile: manager.lockfile,
      project,
      sha256,
      state: "running",
      started_at: new Date().toISOString(),
      ...patch,
    };
    // A finished install is also kept by project, beside another project's.
    const projects =
      entry.state === "running"
        ? undefined
        : { ...(await readMarker(repoDir))?.installed_projects, [project]: entry };
    await stampMarker(repoDir, full, {
      deps: entry,
      ...(projects ? { installed_projects: projects } : {}),
    });
  };
  try {
    // Fetch without executing: the fetcher has the network and runs no
    // repository or package code.
    const fetched = await runInSandbox(
      "fetcher",
      workspace,
      manager.install,
      INSTALL_TIMEOUT_SECONDS,
    );
    if (fetched.code !== 0) {
      await record({
        state: "failed",
        finished_at: new Date().toISOString(),
        error:
          fetched.code === 124
            ? `The install exceeded ${INSTALL_TIMEOUT_SECONDS}s. ${installFailure(fetched.output, 900)}`
            : installFailure(fetched.output, 950),
      });
      return;
    }
    // Execute without the network: lifecycle scripts run in the same sandbox
    // the test suite does, with exactly its blast radius.
    let rebuild: InstallReceipt["rebuild"] = { ran: false, exit_code: null };
    const warnings = [...manager.warnings];
    if (manager.rebuild) {
      const rebuilt = await runInSandbox(
        "tool",
        workspace,
        manager.rebuild,
        INSTALL_TIMEOUT_SECONDS,
      );
      rebuild = { ran: true, exit_code: rebuilt.code };
      if (rebuilt.code !== 0) {
        warnings.push(
          `Lifecycle scripts exited ${rebuilt.code}. A package that downloads during install cannot here, because the sandbox has no network: ${installFailure(rebuilt.output, 300)}`,
        );
      }
    }
    await record({ state: "installed", finished_at: new Date().toISOString(), rebuild, warnings });
  } catch (error) {
    await record({
      state: "failed",
      finished_at: new Date().toISOString(),
      error: truncate(error instanceof Error ? error.message : String(error), 600),
    });
  }
}

function installIsStale(deps: InstalledDependencies): boolean {
  const started = Date.parse(deps.started_at);
  return !Number.isFinite(started) || Date.now() - started > INSTALL_STALE_MS;
}

async function performInstall(request: InstallRequest): Promise<InstallReceipt> {
  const { repoDir, full } = await requireCheckout(request.repo, request.provider);
  const { session } = request;
  const marker = await readMarker(repoDir);
  // An install holds the repository lock for up to ten minutes, so another
  // chat's would shut the holder out of its own checkout.
  if (session && marker?.holder && marker.holder.session !== session) {
    const changed = await changedPaths(repoDir);
    const others = await otherChats(repoDir, marker, session, changed);
    if (others.holder) {
      throw anotherChatWorkingError(
        full,
        others.seen,
        unpushedCommits(marker).length === 0 && changed.length === 0,
      );
    }
    // An install takes the hold below, which is only right when nobody's
    // work is left here; otherwise that chat's return would count as ours.
    if (others.idle) {
      throw anotherChatsLeftWorkError(full, others.seen, "Installing dependencies");
    }
  }
  // The install takes the hold: past the check above, the caller holds it or
  // its holder has finished. With no holder recorded, any uncommitted or
  // unpushed work here was made by calls nobody could place, and taking the
  // hold over it would make it read as this chat's.
  const takesHold =
    session !== undefined &&
    (typeof marker?.holder?.session === "string" ||
      (unpushedCommits(marker).length === 0 && (await changedPaths(repoDir)).length === 0));
  const { project, projectDir } = await projectDirectory(repoDir, full, request.path ?? "");
  const others = (await findPackageProjects(repoDir)).filter((rel) => rel !== project);
  const otherProjects = others.slice(0, OTHER_PROJECTS_SHOWN);
  const listed =
    otherProjects.join(", ") +
    (others.length > otherProjects.length
      ? ` and ${others.length - otherProjects.length} more deeper down`
      : "");
  const manager = await detectPackageManager(projectDir);
  if (!manager) {
    const where = project ? `${full}/${project}` : full;
    throw new CheckoutError(
      `${where} has no lockfile this machine can install from.`,
      409,
      otherProjects.length > 0
        ? `These directories have their own lockfile: ${listed}. Call again with path set to the one your change is in.`
        : "Supported: pnpm-lock.yaml, package-lock.json, yarn.lock, uv.lock, requirements.txt. Unpinned dependencies are never resolved here.",
    );
  }
  // Said on every answer at the root: its install does not reach them.
  const otherProjectsNote =
    !project && otherProjects.length > 0
      ? [
          `Only the repository root's dependencies are installed here. These directories have their own lockfile and install separately: ${listed}. Call again with path set to the one your change is in.`,
        ]
      : [];
  // Read only as the regular file a lockfile is, inside the checkout: a
  // committed link to a device, out of the checkout, or a huge file would
  // otherwise have the host read without end. A link to a file inside it
  // (requirements.txt -> requirements/base.txt) is read where it points.
  const lockPath = await fs.promises
    .realpath(path.join(projectDir, manager.lockfile))
    .catch(() => null);
  const realRoot = await fs.promises.realpath(repoDir);
  const lockStat = lockPath ? await fs.promises.stat(lockPath).catch(() => null) : null;
  if (
    !lockPath ||
    !lockPath.startsWith(realRoot + path.sep) ||
    !lockStat?.isFile() ||
    lockStat.size > LOCKFILE_MAX_BYTES
  ) {
    throw new CheckoutError(
      `${manager.lockfile} in ${project || full} is not a lockfile this machine will read.`,
      409,
      `A lockfile must be a file inside the checkout of at most ${LOCKFILE_MAX_BYTES / 1024 / 1024} MB.`,
    );
  }
  const sha256 = createHash("sha256")
    .update(await fs.promises.readFile(lockPath))
    .digest("hex");
  const layer = workLayer(repoDir);
  const receipt = async (
    status: InstallReceipt["status"],
    rebuild: InstallReceipt["rebuild"],
    warnings: string[],
  ): Promise<InstallReceipt> => ({
    status,
    repo: full,
    provider: request.provider,
    path: repoDir,
    manager: manager.name,
    lockfile: manager.lockfile,
    project: project || ".",
    other_projects: otherProjects,
    rebuild,
    // Not while installing: walking a tree mid-install, on a shared CPU the
    // install is using, made a poll take over 30 seconds to say "still going".
    byte_size:
      status === "installing"
        ? 0
        : (
            await measureTree(layer.upper, {
              maxFiles: Number.POSITIVE_INFINITY,
              maxBytes: Number.POSITIVE_INFINITY,
            })
          ).bytes,
    warnings: [...warnings, ...otherProjectsNote],
    ...(status === "installing" ? { poll_after_seconds: INSTALL_POLL_SECONDS } : {}),
  });

  const current = await readMarker(repoDir);
  const deps = current?.deps;
  // This project's last install: the latest one when it was this project's,
  // else the one kept for it (a marker from before projects is the root's).
  const mine =
    deps && (deps.project ?? "") === project ? deps : current?.installed_projects?.[project];
  const sameLockfile = mine?.sha256 === sha256 && mine.manager === manager.name;
  if (deps?.state === "running" && !installIsStale(deps)) {
    const running = deps.project ?? "";
    return receipt("installing", { ran: false, exit_code: null }, [
      running === project
        ? `Dependencies are still installing; call again in about ${INSTALL_POLL_SECONDS} seconds.`
        : `The dependencies of ${running || "the repository root"} are still installing; call again in about ${INSTALL_POLL_SECONDS} seconds to install these.`,
    ]);
  }
  if (mine?.state === "failed" && sameLockfile) {
    // Reported once. The marker forgets the failure so the next call retries
    // rather than repeating the same refusal forever.
    const { [project]: _forgotten, ...kept } = current?.installed_projects ?? {};
    await stampMarker(repoDir, full, {
      ...(mine === deps ? { deps: undefined } : {}),
      installed_projects: kept,
    });
    throw new CheckoutError(
      `Installing dependencies with ${manager.name} failed.`,
      422,
      mine.error ?? "The install produced no output.",
    );
  }
  const installedRoot = manager.name === "uv" || manager.name === "pip" ? ".venv" : "node_modules";
  const present = await fs.promises
    .stat(path.join(layer.upper, project, installedRoot))
    .then(() => true)
    .catch(() => false);
  if (mine?.state === "installed" && sameLockfile && present) {
    return {
      ...(await receipt("installed", mine.rebuild ?? { ran: false, exit_code: null }, [
        ...(mine.warnings ?? []),
      ])),
      installed_at: mine.finished_at,
    };
  }

  const startedAt = new Date().toISOString();
  // The latest install, once finished, stays as its project's: a marker
  // written before projects keeps the root's install only there.
  const keep =
    deps && deps.state !== "running"
      ? { installed_projects: { ...current?.installed_projects, [deps.project ?? ""]: deps } }
      : {};
  await stampMarker(repoDir, full, {
    deps: {
      manager: manager.name,
      lockfile: manager.lockfile,
      project,
      sha256,
      state: "running",
      started_at: startedAt,
    },
    ...keep,
    ...(session && takesHold ? { holder: { session, at: startedAt, op: "install" as const } } : {}),
  });
  // Detached on purpose — see runInstall. The in-process repository lock is
  // held for the install's whole duration so a freeze or push cannot start
  // underneath it; the checkout lock itself belongs to the supervisor for
  // each sandbox step it runs on the host's behalf.
  void withRepoLock(
    request.provider,
    request.repo,
    `An operation on ${request.repo} is already running.`,
    () => runInstall(repoDir, full, manager, sha256, project),
  ).catch(async (error: unknown) => {
    // Another operation took the lock between this call's check and here:
    // without this the marker would say "running" with nothing running until
    // it went stale. Only the lock's own refusal: anything else is runInstall
    // failing to record its own end, which this must not overwrite.
    if (!(error instanceof CheckoutError) || error.statusCode !== 409) {
      return;
    }
    await stampMarker(repoDir, full, {
      deps: {
        manager: manager.name,
        lockfile: manager.lockfile,
        project,
        sha256,
        state: "failed",
        started_at: startedAt,
        finished_at: new Date().toISOString(),
        error: "Another repository operation started at the same moment; call again once it ends.",
      },
    }).catch(() => undefined);
  });
  return receipt("installing", { ran: false, exit_code: null }, [
    `Installing with ${manager.name} from ${project ? `${project}/` : ""}${manager.lockfile}; call again in about ${INSTALL_POLL_SECONDS} seconds.`,
    ...manager.warnings,
  ]);
}

/** Wait for whatever is in flight on a repository — a detached install, most
 *  likely — to finish. For tests and orderly shutdown; never a user path. */
export async function awaitRepositoryIdle(provider: RepoProvider, repo: string): Promise<void> {
  const running = inFlight.get(lockKey(provider, repo));
  if (running) {
    await running.catch(() => undefined);
  }
}

export async function installRepoDependencies(request: InstallRequest): Promise<InstallReceipt> {
  const key = lockKey(request.provider, request.repo);
  // A poll while the install runs must answer, not collide with the lock the
  // install holds; anything else in flight is a genuine conflict.
  const deps = (await readMarker(resolveRepoDir(parseRepo(request.repo, request.provider))))?.deps;
  if (inFlight.has(key) && !(deps?.state === "running" && !installIsStale(deps))) {
    throw new CheckoutError(
      `An operation on ${request.repo} is already running.`,
      409,
      "Wait for the in-flight repository operation to finish, then retry.",
    );
  }
  return performInstall({
    ...request,
    session: callingSession("install_repo_dependencies", request),
  });
}

// ── HTTP surface ────────────────────────────────────────────────────────

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const raw of req) {
    const chunk = Buffer.from(raw);
    bytes += chunk.byteLength;
    if (bytes > MAX_REQUEST_BYTES) {
      throw new CheckoutError("checkout request is too large", 413);
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new CheckoutError("checkout request must be valid JSON");
  }
}

export function parseRequest(value: unknown): CheckoutRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CheckoutError("checkout request must be an object");
  }
  const row = value as Record<string, unknown>;
  const allowed = new Set([
    "repo",
    "provider",
    "ref",
    "discard_local_changes",
    "token",
    "mutation_context",
  ]);
  if (Object.keys(row).some((key) => !allowed.has(key))) {
    throw new CheckoutError("checkout request has unknown fields");
  }
  if (typeof row.token !== "string" || !row.token) {
    throw new CheckoutError("checkout request is missing the repository credential", 401);
  }
  if (row.discard_local_changes !== undefined && typeof row.discard_local_changes !== "boolean") {
    throw new CheckoutError("discard_local_changes must be a boolean");
  }
  const provider = parseProvider(row.provider);
  const { full } = parseRepo(row.repo, provider);
  const ref = parseRef(row.ref);
  return {
    repo: full,
    provider,
    ref: ref?.ref,
    discard_local_changes: row.discard_local_changes === true,
    token: row.token,
    mutation_context: row.mutation_context,
  };
}

function requireFields(value: unknown, allowed: string[], label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CheckoutError(`${label} request must be an object`);
  }
  const row = value as Record<string, unknown>;
  const permitted = new Set([...allowed, "provider", "mutation_context"]);
  if (Object.keys(row).some((key) => !permitted.has(key))) {
    throw new CheckoutError(`${label} request has unknown fields`);
  }
  return row;
}

export function parsePrepareRequest(value: unknown): PrepareRequest {
  const row = requireFields(value, ["repo", "message"], "prepare");
  const provider = parseProvider(row.provider);
  const { full } = parseRepo(row.repo, provider);
  if (typeof row.message !== "string" || !row.message.trim()) {
    throw new CheckoutError("prepare request needs a commit message");
  }
  if (row.message.length > 2_000) {
    throw new CheckoutError("commit message is too long");
  }
  return {
    repo: full,
    provider,
    message: row.message.trim(),
    mutation_context: row.mutation_context,
  };
}

export function parseInstallRequest(value: unknown): InstallRequest {
  const row = requireFields(value, ["repo", "path"], "install");
  const provider = parseProvider(row.provider);
  const { full } = parseRepo(row.repo, provider);
  return {
    repo: full,
    provider,
    mutation_context: row.mutation_context,
    path: parseProjectPath(row.path),
  };
}

/** A GitLab project's custom pipeline file, normalised; undefined when the
 *  Gateway sent none. Only GitLab has one, and a path that cannot be
 *  normalised is refused rather than ignored. */
function parseCiConfigPath(value: unknown, provider: RepoProvider): string | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  if (provider !== "gitlab") {
    throw new CheckoutError("ci_config_path is only meaningful for GitLab", 400);
  }
  // Control characters (code points below 0x20, and DEL) never belong in a path.
  const hasControl =
    typeof value === "string" && [...value].some((char) => char < " " || char === "\u007f");
  if (typeof value !== "string" || value.length > 500 || hasControl) {
    throw new CheckoutError("ci_config_path must be a repository file path", 400);
  }
  const normalized = normalizeRepoPath(value);
  if (!normalized) {
    throw new CheckoutError("ci_config_path must be a repository file path", 400);
  }
  return normalized;
}

export function parsePushRequest(value: unknown): PushRequest {
  const row = requireFields(
    value,
    ["repo", "branch", "commit_sha", "expected_remote_sha", "token", "ci_config_path"],
    "push",
  );
  if (typeof row.token !== "string" || !row.token) {
    throw new CheckoutError("push request is missing the repository credential", 401);
  }
  const provider = parseProvider(row.provider);
  const { full } = parseRepo(row.repo, provider);
  const ciConfigPath = parseCiConfigPath(row.ci_config_path, provider);
  return {
    ...(ciConfigPath ? { ci_config_path: ciConfigPath } : {}),
    repo: full,
    provider,
    branch: parseBranch(row.branch),
    commit_sha: parseSha(row.commit_sha, "commit_sha"),
    expected_remote_sha:
      row.expected_remote_sha === undefined || row.expected_remote_sha === null
        ? undefined
        : parseSha(row.expected_remote_sha, "expected_remote_sha"),
    token: row.token,
    mutation_context: row.mutation_context,
  };
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.setHeader("content-length", Buffer.byteLength(body));
  res.end(body);
}

/** Parse, then run, then answer — with the credential scrubbed from every exit.
 *
 *  The request is parsed before the work starts so that the token is known for
 *  scrubbing even when the work itself is what fails. */
async function handleBrokeredPost<Request extends { token?: string }, Receipt>(
  req: IncomingMessage,
  res: ServerResponse,
  operation: {
    parse: (body: unknown) => Request;
    execute: (request: Request) => Promise<Receipt>;
    route: HostRoute;
    errorCode: string;
    failure: string;
  },
): Promise<boolean> {
  if (req.method !== "POST") {
    res.setHeader("allow", "POST");
    sendJson(res, 405, { error: "method_not_allowed" });
    return true;
  }
  let token = "";
  try {
    const request = operation.parse(await readJsonBody(req));
    token = request.token ?? "";
    sendJson(res, 200, await operation.execute(request));
  } catch (error) {
    if (!(error instanceof CheckoutError)) {
      // Name and code only: the message can carry git output, and git output
      // can carry the remote URL the credential rides on.
      reportHostRouteFailure(operation.route, error);
    }
    const status = error instanceof CheckoutError ? error.statusCode : 500;
    const raw = error instanceof CheckoutError ? error.message : operation.failure;
    const userAction = error instanceof CheckoutError ? error.userAction : undefined;
    sendJson(res, status, {
      error: operation.errorCode,
      message: scrubToken(raw, token),
      user_action: userAction ? scrubToken(userAction, token) : undefined,
    });
  }
  return true;
}

export function handleRepoCheckout(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  return handleBrokeredPost(req, res, {
    parse: parseRequest,
    execute: checkoutRepository,
    route: "magister_repo_checkout",
    errorCode: "checkout_rejected",
    failure: "checkout failed",
  });
}

export function handleRepoPrepare(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  return handleBrokeredPost(req, res, {
    parse: parsePrepareRequest,
    execute: prepareRepoCommit,
    route: "magister_repo_prepare",
    errorCode: "prepare_rejected",
    failure: "preparing the commit failed",
  });
}

export function handleRepoPush(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  return handleBrokeredPost(req, res, {
    parse: parsePushRequest,
    execute: pushRepoBranch,
    route: "magister_repo_push",
    errorCode: "push_rejected",
    failure: "pushing the branch failed",
  });
}

export function handleRepoInstall(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  return handleBrokeredPost(req, res, {
    parse: parseInstallRequest,
    execute: installRepoDependencies,
    route: "magister_repo_install",
    errorCode: "install_rejected",
    failure: "installing dependencies failed",
  });
}

/** Periodic TTL enforcement, independent of whether a checkout is requested.
 *
 *  Unreferenced so it can never hold the host process open. */
export function startCheckoutSweeper(): NodeJS.Timeout {
  const timer = setInterval(() => {
    void sweepExpiredCheckouts().catch(() => undefined);
  }, SWEEP_INTERVAL_MS);
  timer.unref?.();
  return timer;
}
