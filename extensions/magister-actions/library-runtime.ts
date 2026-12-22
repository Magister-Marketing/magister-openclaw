import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  AnyAgentTool,
  WorkspaceFileAuthorityContext,
  WorkspacePatchPlan,
} from "openclaw/plugin-sdk/core";
import { LibraryHttpError } from "./library-bridge.js";
import { outsideLibraryHold, withLibraryLock } from "./library-lock.js";
import { promotionContentType } from "./library-mime.js";
import {
  atomicWrite,
  expandLibraryToolPath,
  digest,
  LibraryStore,
  libraryRelative,
  readJson,
  resolveLibraryToolTarget,
  safeLibraryPath,
} from "./library-store.js";
import type {
  LibraryBridge,
  LibraryCache,
  LibraryChange,
  LibraryCommit,
  LibraryFile,
  LibraryReceipt,
  LibraryState,
} from "./library-types.js";

/** `files`: revisions this session read. `written`: revisions it saved itself,
 * which an edit may build on without a reread. */
type ObservationLedger = {
  files: Record<string, LibraryFile>;
  written?: Record<string, LibraryFile>;
  sequence?: number;
};
/** How a legacy write lease ends (Gateway contract: `completed` | `no_effect`).
 * `unknown` (bytes changed, then the writer failed) sends nothing: the lease
 * stays open for cutover to reconcile, as a timeout or lost reply does. */
export type LegacyWriteOutcome = "completed" | "no_effect" | "unknown";
type Admission =
  | { mode: "active"; state: LibraryState; cache: LibraryCache }
  | { mode: "recovery"; state: LibraryState; cache?: LibraryCache };
/** Who is admitting the turn: the Gateway's reconcile call, or run setup of
 * the Gateway's turn `turnId`. */
type TurnAdmission = { fromGateway?: boolean; turnId?: string };
type AdmissionCaller = {
  refresh: boolean;
  turn: TurnAdmission;
  readonly done: boolean;
  /** When this caller stops waiting for its pass to take the lock. */
  readonly deadline: number;
  /** The pass holds the lock: this caller's wait is over. */
  started(): void;
  serve(admission: Admission | undefined): void;
  fail(error: unknown): void;
};
type AdmissionPass = { callers: AdmissionCaller[] };
/** Admissions of one kind: the pass not started yet, and the last started. */
type AdmissionSlot = { queued?: AdmissionPass; last?: Promise<void> };
/** A caller of a pass and its own result. It waits at most `waitMs` for its
 * pass to take the lock, as the lock alone allowed, however long the pass
 * ahead of it runs. */
function admissionCaller(
  refresh: boolean,
  turn: TurnAdmission,
  waitMs: number,
): { caller: AdmissionCaller; result: Promise<Admission | undefined> } {
  let resolve!: (admission: Admission | undefined) => void;
  let reject!: (error: unknown) => void;
  const result = new Promise<Admission | undefined>((done, failed) => {
    resolve = done;
    reject = failed;
  });
  let done = false;
  const timer = setTimeout(
    () => caller.fail(new Error("temporarily_unavailable: Library lock timed out")),
    waitMs,
  );
  timer.unref?.();
  const caller: AdmissionCaller = {
    refresh,
    turn,
    deadline: performance.now() + waitMs,
    get done() {
      return done;
    },
    started: () => clearTimeout(timer),
    serve: (admission) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve(admission);
      }
    },
    fail: (error) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        reject(error);
      }
    },
  };
  return { caller, result };
}
/** Turns whose Gateway barrier is remembered; far more than run concurrently. */
const MAX_TURN_BARRIERS = 256;
/** The Library barrier a turn admission crosses: this project, epoch and sequence. */
const barrierKey = (state: LibraryState) => `${state.project_id}:${state.epoch}:${state.sequence}`;
const recoveryError = () =>
  new Error(
    "temporarily_unavailable: Library recovery is in progress; Library files are unavailable until it finishes. Other tools keep working.",
  );
type PreparedOperation = { input_digest: string; request: LibraryCommit; receipt?: LibraryReceipt };
const toolNames = new Set(["read", "write", "edit", "apply_patch", "exec", "grep", "find", "ls"]);
const sourcePaths = new Set([
  "BRAND.md",
  "PLAN.md",
  "INTEGRATIONS.md",
  "WORKFLOWS.md",
  "MEMORY.md",
]);
// Roots trusted publication creates paths under (library_publication.py:
// audits/, data/<source>/ and data/pages/; resources/ is handled below). Agents
// can never create there (the Gateway's canonical_path), so treating them as
// Library paths only refuses a local write a later publication would overwrite.
// Every folder a Gateway publication creates outside resources/ (library_publication.py;
// gateway/tests/test_library_publication_roots.py fails if the two lists drift).
const publishedRoots = ["audits", "data", "plans"];
// What stays on this volume on an active brand, as a legacy brand keeps it: the
// platform's files, context other writers keep current, and runtime folders. Mirrors
// what gateway/app/services/library_machine_scan.py leaves out of the migration
// (gateway/tests/test_library_publication_roots.py fails if they drift). Any other
// file an agent writes is a Library file: saved at the path it named and listed in
// the Library, so a deliverable is never a local file no surface can see.
const machineLocalRoots = new Set([
  "AGENTS.md",
  "SOUL.md",
  "TOOLS.md",
  "IDENTITY.md",
  "BOOTSTRAP.md",
  "HEARTBEAT.md",
  "USER.md",
  "PROJECT.md",
  "product-marketing-context.md",
  "memory",
  "memory.archive",
  "skills",
  "hooks",
]);
const machineLocalFolders = new Set(["node_modules", "__pycache__", "venv", "tmp", "temp"]);
// The native tools read these as plain spaces before they resolve a path.
const withPlainSpaces = (input: string) =>
  input.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ");
const jsonResult = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
  details: value,
});
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
// Same matching rules as the Gateway's hosted edit: a leading BOM and
// consistent CRLF are ignored for matching and preserved on write; a file with
// mixed line endings is matched exactly.
const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0;
const lineEndings = (text: string): "lf" | "crlf" | "mixed" => {
  const crlf = count(text, /\r\n/g);
  if (count(text, /\r/g) !== crlf) return "mixed";
  if (!crlf) return "lf";
  return crlf === count(text, /\n/g) ? "crlf" : "mixed";
};
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
      : item,
  );

/** True once this volume has cloud Library authority: activation.json is
 * written for active and recovery brands and is never removed. Local only, so
 * a Gateway or database outage cannot make it answer "legacy". */
export async function libraryActivated(workspace: string): Promise<boolean> {
  const marker = path.join(".magister", "library-v1", "activation.json");
  await safeLibraryPath(workspace, marker);
  return !!(await readJson(path.join(workspace, marker)));
}

/** Where a link takes a tool's path, as given and as the tool reads it; empty when none does. */
const linkedPaths = async (workspace: string, input: string) => {
  const realWorkspace = await fs.realpath(workspace);
  const landing = await Promise.all(
    [input, withPlainSpaces(input)].map(async (spelling) => {
      const resolved = libraryRelative(
        realWorkspace,
        await resolveLibraryToolTarget(path.resolve(workspace, expandLibraryToolPath(spelling))),
      );
      return resolved === libraryRelative(workspace, spelling) ? undefined : resolved;
    }),
  );
  return landing.filter((entry) => entry !== undefined);
};
export class LibraryRuntime {
  readonly store: LibraryStore;
  private acknowledged: string | undefined;
  active = false;
  /** Turn admission on a never-enrolled brand asks the Gateway once, bounded:
   * a failure or a hang is legacy storage, as before the Library existed. A
   * legacy answer or a failure is reused for discoveryBackoffMs, so a legacy
   * brand costs at most one state read a minute; the Gateway's own reconcile
   * call (sent when a brand enters shadow or cuts over) always asks again. */
  discoveryTimeoutMs = 3_000;
  discoveryBackoffMs = 60_000;
  private discoveryPausedUntil = 0;
  /** The barrier the Gateway's admission crossed for each turn: run setup of
   * the same turn reuses it while the Library is still at that epoch and
   * sequence. One entry per turn, so turns admitted together each keep theirs. */
  private gatewayBarriers = new Map<string, string>();
  /** Admissions waiting to start, by kind, and the last one started. Many
   * turns starting at once each asked for the exclusive lock, and each held it
   * across Gateway calls (state, /context-ready, manifest, downloads): sixteen
   * tasks started together on 2026-11-22 left turns waiting past the lock's
   * 30 s. A caller now joins the admission that has not started yet, which
   * still begins after it asked, so a burst takes at most one running and one
   * waiting pass of each kind. Turn admissions (which publish sources) and
   * catch-ups are separate, so a publication failure never fails a read. */
  private passes: Record<"refresh" | "plain", AdmissionSlot> = { refresh: {}, plain: {} };
  /** How long a caller waits for its admission to take the lock. */
  admissionWaitMs = 30_000;
  /** Recovery's cloud path list is reused this long; a failure is never cached. */
  recoveryListingTtlMs = 30_000;
  private recoveryListing:
    | { key: string; listedAt: number; files: Record<string, LibraryFile> }
    | undefined;
  constructor(
    readonly workspace: string,
    readonly bridge: LibraryBridge,
    readonly identity?: {
      machine_id: string;
      runtime_release: string;
      process_generation?: string;
    },
  ) {
    this.store = new LibraryStore(workspace, bridge);
  }
  private lock<T>(
    mode: "shared" | "exclusive",
    run: () => Promise<T>,
    timeoutMs?: number,
  ): Promise<T> {
    return withLibraryLock(path.join(this.store.directory, "lock"), mode, run, timeoutMs);
  }
  private marker(name: "activation" | "shadow"): string {
    return path.join(this.store.directory, `${name}.json`);
  }
  /** Shadow or active brands leave a marker on the volume. Without one this
   * runtime is not in the file path at all: no lock, no network, no files. */
  private async enrollment(): Promise<"active" | "shadow" | undefined> {
    for (const name of ["activation", "shadow"] as const) {
      const marker = path.join(".magister", "library-v1", `${name}.json`);
      await safeLibraryPath(this.workspace, marker);
      if (await readJson(path.join(this.workspace, marker)))
        return name === "activation" ? "active" : "shadow";
    }
    return undefined;
  }
  /** An activated volume: the Library owns its files (active or recovery) and
   * can never fall back to legacy storage. A local marker read, no network. */
  async activated(): Promise<boolean> {
    return libraryActivated(this.workspace);
  }
  /** One bounded state read for a brand that is not enrolled yet. */
  private async discover(): Promise<boolean> {
    if (Date.now() < this.discoveryPausedUntil) return false;
    const request = this.bridge.request<LibraryState>("GET", "/state");
    request.catch(() => {}); // A late answer after the timeout is ignored.
    let timer: NodeJS.Timeout | undefined;
    try {
      const state = await Promise.race([
        request,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error("Library discovery timed out")),
            this.discoveryTimeoutMs,
          );
        }),
      ]);
      const enrolled = !!state && ["shadow", "active", "recovery"].includes(state.mode);
      if (!enrolled) this.discoveryPausedUntil = Date.now() + this.discoveryBackoffMs;
      return enrolled;
    } catch {
      this.discoveryPausedUntil = Date.now() + this.discoveryBackoffMs;
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
  private async state(): Promise<LibraryState | undefined> {
    const activated = await readJson<{ project_id: string; epoch: number }>(
      this.marker("activation"),
    );
    let state: LibraryState;
    try {
      state = await this.bridge.request<LibraryState>(
        "GET",
        "/state",
        activated ? { project_id: activated.project_id } : undefined,
      );
    } catch (error) {
      if (!activated && error instanceof LibraryHttpError && error.status === 404) return undefined;
      throw error;
    }
    if (
      !state ||
      !["legacy", "shadow", "active", "recovery"].includes(state.mode) ||
      !state.project_id ||
      !Number.isSafeInteger(state.epoch) ||
      !Number.isSafeInteger(state.sequence)
    )
      throw new Error("Invalid Library state");
    if (
      activated &&
      (state.project_id !== activated.project_id ||
        state.epoch < activated.epoch ||
        state.mode === "legacy" ||
        state.mode === "shadow")
    )
      throw new Error("Library activation cannot fall back to legacy storage");
    if (
      (state.mode === "active" || state.mode === "recovery") &&
      (!activated || state.epoch !== activated.epoch)
    ) {
      // Persist activation before capability/publication/network work can fail.
      await atomicWrite(
        this.marker("activation"),
        JSON.stringify({ project_id: state.project_id, epoch: state.epoch }),
      );
    }
    if (state.mode === "shadow" && !activated)
      // Durable before the acknowledgement below: once the Gateway holds an
      // acknowledgement, every hosted write on this volume takes a lease.
      await atomicWrite(this.marker("shadow"), JSON.stringify({ project_id: state.project_id }));
    if (state.mode !== "shadow") await fs.rm(this.marker("shadow"), { force: true });
    const processState = await readJson<{
      active?: { release_id?: string };
      machine_id?: string;
      process_generation?: string;
    }>(path.join(this.workspace, ".magister/runtime/process-state.json"));
    const identity = this.identity ?? {
      machine_id: process.env.FLY_MACHINE_ID ?? process.env.FLY_ALLOC_ID,
      runtime_release: processState?.active?.release_id,
      process_generation:
        processState?.process_generation ?? process.env.MAGISTER_PROCESS_GENERATION,
    };
    const acknowledgement = JSON.stringify([
      identity.machine_id,
      identity.runtime_release,
      identity.process_generation,
      state.epoch,
    ]);
    if (
      state.mode !== "legacy" &&
      identity.machine_id &&
      identity.runtime_release &&
      identity.process_generation &&
      this.acknowledged !== acknowledgement
    ) {
      // Only a cutover precondition, which SQL re-checks against the live
      // machine, release and process. A refusal (e.g. reconcile_pending after a
      // runtime-bundle broadcast) is retried on the next call, never fatal.
      try {
        await this.bridge.request("POST", "/capabilities", {
          project_id: state.project_id,
          capabilities: ["library_files_v1"],
          ...identity,
          epoch: state.epoch,
        });
        this.acknowledged = acknowledgement;
      } catch {
        /* retried on the next state read */
      }
    }
    if (
      state.mode === "active" &&
      (!identity.machine_id || !identity.runtime_release || !identity.process_generation)
    )
      throw new Error("temporarily_unavailable: Library runtime identity is not ready");
    return state;
  }
  /** undefined: legacy storage (never enrolled, legacy, or shadow). Only turn
   * admission discovers; a never-enrolled brand's tool calls cost nothing. */
  private async admitted(
    refreshSources = false,
    turn: TurnAdmission = {},
  ): Promise<Admission | undefined> {
    if (!(await this.enrollment()) && !(refreshSources && (await this.discover()))) {
      this.active = false;
      return undefined;
    }
    await this.store.initialize();
    return this.joinAdmission(refreshSources, turn);
  }
  /** Join the admission of this kind that has not started yet, or queue one
   * behind the last started. Its pass begins after every caller in it asked. */
  private joinAdmission(refresh: boolean, turn: TurnAdmission): Promise<Admission | undefined> {
    const slot = this.passes[refresh ? "refresh" : "plain"];
    const { caller, result } = admissionCaller(refresh, turn, this.admissionWaitMs);
    let pass = slot.queued;
    if (!pass) {
      const queued: AdmissionPass = { callers: [] };
      const previous = slot.last ?? Promise.resolve();
      // The pass serves every caller that joins it: it must not run inside a
      // Library hold of the caller that happened to start it.
      slot.last = outsideLibraryHold(() =>
        previous.then(() => {
          // Started: later callers queue the next pass.
          if (slot.queued === queued) {
            slot.queued = undefined;
          }
          return this.runPass(queued.callers);
        }),
      );
      slot.queued = queued;
      pass = queued;
    }
    pass.callers.push(caller);
    return result;
  }
  /** Settles every caller; never rejects, so the next pass always starts. */
  private async runPass(joined: AdmissionCaller[]): Promise<void> {
    const callers = joined.filter((caller) => !caller.done);
    if (callers.length === 0) {
      return;
    }
    // The pass waits in the lock's queue only while one of its callers does:
    // a pass nobody waits for would hold up every read queued behind it.
    const waitMs = Math.max(...callers.map((caller) => caller.deadline)) - performance.now();
    if (waitMs <= 0) {
      return;
    }
    try {
      await this.lock(
        "exclusive",
        async () => {
          const waiting = callers.filter((caller) => !caller.done);
          if (waiting.length === 0) {
            return;
          }
          for (const caller of waiting) {
            caller.started();
          }
          await this.crossBarrier(waiting);
        },
        waitMs,
      );
    } catch (error) {
      for (const caller of callers) {
        caller.fail(error);
      }
    }
  }
  /** One admission for every caller that joined it, under the exclusive lock.
   * Settles each caller: a crossing that some of them needed and could not get
   * fails only those. */
  private async crossBarrier(callers: AdmissionCaller[]): Promise<void> {
    const serveAll = (admission: Admission | undefined) => {
      for (const caller of callers) {
        caller.serve(admission);
      }
    };
    let state: LibraryState | undefined;
    try {
      state = await this.state();
    } catch (error) {
      // Only an activated volume fails closed; a shadow brand's files are
      // still legacy-authoritative, so its reads carry on locally.
      if ((await this.enrollment()) === "active") {
        throw error;
      }
      this.active = false;
      serveAll(undefined);
      return;
    }
    if (!state || state.mode !== "active") {
      await this.serveInactive(callers, state);
      return;
    }
    // Run setup of a turn the Gateway already admitted: that admission
    // published the required context for this turn. Reused only for the same
    // turn and while the Library has not moved; anything else crosses it again.
    const current = barrierKey(state);
    const crossed = ({ turn }: AdmissionCaller) =>
      !turn.fromGateway && !!turn.turnId && this.gatewayBarriers.get(turn.turnId) === current;
    const needing = callers.filter((caller) => caller.refresh && !crossed(caller));
    let served = callers;
    if (needing.length > 0) {
      let next: LibraryState | undefined;
      let published = false;
      try {
        await this.bridge.request("POST", "/context-ready", { project_id: state.project_id });
        next = await this.state();
        published = true;
      } catch (error) {
        // A run setup whose turn already crossed needs none of this: it is
        // served from the state its barrier was checked against. A failed
        // read after the crossing says nothing about where the Library went.
        for (const caller of needing) {
          caller.fail(error);
        }
        served = callers.filter((caller) => !needing.includes(caller));
        if (served.length === 0) {
          return;
        }
      }
      if (published) {
        if (!next || next.mode !== "active") {
          // The Library left active: nobody is served from the state before.
          const changed = new Error("Library state changed during context admission");
          for (const caller of needing) {
            caller.fail(changed);
          }
          await this.serveInactive(
            callers.filter((caller) => !needing.includes(caller)),
            next,
          );
          return;
        }
        state = next;
      }
    }
    // /context-ready publishes the required context (audit, brand, plan,
    // memory) or fails closed. Other views publish in the background and
    // their last committed revision stays readable, so a pending results
    // page or plan re-render must not fail every turn and tool call.
    if (!state.coverage.complete) {
      throw new Error(
        "publication_pending: Library context is not ready; retry after publication completes",
      );
    }
    const cache = await this.store.reconcile(state.project_id, state.epoch, state.sequence);
    // Recorded only once the whole admission succeeded, local catch-up included.
    for (const { refresh, turn } of served) {
      if (refresh && turn.fromGateway && turn.turnId) {
        this.recordBarrier(turn.turnId, barrierKey(state));
      }
    }
    this.active = true;
    const admission: Admission = { mode: "active", state, cache };
    for (const caller of served) {
      caller.serve(admission);
    }
  }
  /** Callers admitted while the Library is not active: recovery admits the
   * turn without Library authority; legacy or shadow storage answers none. */
  private async serveInactive(
    callers: AdmissionCaller[],
    state: LibraryState | undefined,
  ): Promise<void> {
    this.active = false;
    const admission: Admission | undefined =
      state?.mode === "recovery"
        ? { mode: "recovery", state, cache: await this.store.cache() }
        : undefined;
    for (const caller of callers) {
      caller.serve(admission);
    }
  }
  private recordBarrier(turnId: string, key: string): void {
    this.gatewayBarriers.delete(turnId);
    this.gatewayBarriers.set(turnId, key);
    // Oldest first: a turn's run setup follows its admission within seconds.
    while (this.gatewayBarriers.size > MAX_TURN_BARRIERS) {
      const oldest = this.gatewayBarriers.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.gatewayBarriers.delete(oldest);
    }
  }
  /** Turn admission. Recovery admits the turn without Library authority: only
   * Library file tools answer temporarily_unavailable. */
  async admit(options: TurnAdmission = {}): Promise<boolean> {
    return (await this.admissionMode(options)) === "active";
  }
  /** The mode turn admission settled on, which the Gateway's reconcile call
   * checks: it admits a recovery turn only on an explicit "recovery". */
  async admissionMode(options: TurnAdmission = {}): Promise<"active" | "recovery" | "legacy"> {
    // The Gateway calling us is proof it is reachable: skip any discovery backoff.
    if (options.fromGateway) this.discoveryPausedUntil = 0;
    return (await this.admitted(true, options))?.mode ?? "legacy";
  }
  private async activeAdmission(): Promise<
    { state: LibraryState; cache: LibraryCache } | undefined
  > {
    const admitted = await this.admitted();
    if (admitted?.mode === "recovery") throw recoveryError();
    return admitted;
  }

  async readSnapshot<T>(read: () => Promise<T>): Promise<T> {
    if (!(await this.admitted())) return read();
    return this.lock("shared", async () => {
      if (await this.store.installing())
        throw new Error("Library context installation must recover");
      return read();
    });
  }

  async writeLegacyProjection(write: () => Promise<void>): Promise<void> {
    if (!(await this.enrollment())) return write();
    await this.store.initialize();
    await this.lock("exclusive", async () => {
      const state = await this.state();
      if (!state || state.mode === "legacy") return write();
      if (state.mode === "active" || state.mode === "recovery") return;
      const lease = await this.bridge.request<{ mode: string; lease_id?: string }>(
        "POST",
        "/legacy-writes",
        {
          project_id: state.project_id,
          writer_id: "hosted.tools",
          operation_id: `projection:${randomUUID()}`,
        },
      );
      // The server serializes this decision with cutover. Never write from a
      // previously read legacy state if the lease now reports cloud authority.
      if (lease.mode === "active" || lease.mode === "recovery") return;
      if (!lease.lease_id) throw new Error("Invalid legacy projection lease");
      // An opaque writer's bytes cannot be compared: a failure stays unknown
      // (its lease stays open); success completes it.
      await write();
      await this.completeLegacyWrite(state.project_id, lease.lease_id, "completed");
    });
  }

  /** Settles a lease. Best effort: the outcome already happened, and a lease a
   * lost reply leaves open is the Gateway's settle step to reconcile. */
  private async completeLegacyWrite(
    projectId: string,
    leaseId: string,
    outcome: LegacyWriteOutcome,
  ): Promise<void> {
    if (outcome === "unknown") return;
    await this.bridge
      .request("POST", `/legacy-writes/${leaseId}/complete`, { project_id: projectId, outcome })
      .catch(() => {});
  }

  /** Opens a lease for a hosted legacy mutation on a shadow brand. The returned
   * function settles it and must be called on every path, including errors.
   * The id is per attempt: the database refuses any id it has seen before. */
  async beginLegacyWrite(
    writerId: "hosted.tools" | "sandbox.promotion",
    operationId: string,
  ): Promise<(outcome?: LegacyWriteOutcome) => Promise<void>> {
    if (!(await this.enrollment())) return async () => {}; // Never enrolled: as before.
    const state = await this.state();
    // Legacy, or a pre-Library Gateway (404), cannot cut over.
    if (!state || state.mode === "legacy") return async () => {};
    if (state.mode !== "shadow")
      throw new Error("conflict: Library cutover changed the file authority; retry");
    const lease = await this.bridge.request<{ lease_id: string }>("POST", "/legacy-writes", {
      project_id: state.project_id,
      writer_id: writerId,
      operation_id: `${operationId}:${randomUUID()}`,
      expected_epoch: state.epoch,
    });
    if (!lease.lease_id) throw new Error("Invalid legacy file write lease");
    return (outcome: LegacyWriteOutcome = "completed") =>
      this.completeLegacyWrite(state.project_id, lease.lease_id, outcome);
  }

  /** Bytes of each target, so a lease can report what the tool really did. */
  private async fingerprint(targets: string[]): Promise<string> {
    const parts: string[] = [];
    for (const target of targets) {
      const absolute = path.resolve(this.workspace, expandLibraryToolPath(target));
      parts.push(
        await fs.readFile(absolute).then(
          (bytes) => digest(bytes),
          (error: NodeJS.ErrnoException) =>
            error.code === "ENOENT" ? "absent" : `error:${error.code}`,
        ),
      );
    }
    return parts.join("\0");
  }

  private async legacyTool(
    tool: AnyAgentTool,
    context: WorkspaceFileAuthorityContext,
    args: Parameters<AnyAgentTool["execute"]>,
    targets: string[],
  ) {
    if (!["write", "edit", "apply_patch"].includes(tool.name)) return tool.execute(...args);
    // A never-enrolled brand behaves exactly as before the Library existed.
    if (!(await this.enrollment())) return tool.execute(...args);
    const session = context.sessionId || context.sessionKey;
    if (!session || !args[0])
      throw new Error("precondition_required: stable identity required for legacy file mutation");
    const complete = await this.beginLegacyWrite(
      "hosted.tools",
      `legacy:${digest(`${session}\0${args[0]}`)}`,
    );
    const before = await this.fingerprint(targets);
    const changed = async () => (await this.fingerprint(targets)) !== before;
    let result: Awaited<ReturnType<AnyAgentTool["execute"]>>;
    try {
      result = await tool.execute(...args);
    } catch (error) {
      // A deterministic failure (oldText not found) changed nothing: settle it.
      // Changed bytes after a failure are unknown: the lease stays open.
      await complete((await changed()) ? "unknown" : "no_effect");
      throw error;
    }
    const failed = !!record(result).isError;
    await complete((await changed()) ? (failed ? "unknown" : "completed") : "no_effect");
    return result;
  }

  private ledgerPath(session: string): string {
    return path.join(this.store.directory, "observations", `${digest(session)}.json`);
  }
  private async ledger(session: string): Promise<ObservationLedger> {
    return (await readJson<ObservationLedger>(this.ledgerPath(session))) ?? { files: {} };
  }
  private async recordRead(session: string, cache: LibraryCache, relative?: string): Promise<void> {
    await withLibraryLock(
      path.join(this.store.directory, "observations", digest(session)),
      "exclusive",
      async () => {
        const ledger = await this.ledger(session);
        if (relative) {
          const file = Object.values(cache.files).find(
            (file) => file.path === relative && file.lifecycle === "active",
          );
          if (file) ledger.files[relative] = file;
        } else {
          // A shell search can touch any admitted file. Do not silently refresh an
          // older observation: only an explicit successful read advances its CAS.
          for (const file of Object.values(cache.files))
            if (file.lifecycle === "active" && !ledger.files[file.path])
              ledger.files[file.path] = file;
          ledger.sequence = Math.min(ledger.sequence ?? cache.sequence, cache.sequence);
        }
        await atomicWrite(this.ledgerPath(session), JSON.stringify(ledger));
      },
    );
  }
  private async recordWritten(session: string, file: LibraryFile): Promise<void> {
    await withLibraryLock(
      path.join(this.store.directory, "observations", digest(session)),
      "exclusive",
      async () => {
        const ledger = await this.ledger(session);
        ledger.written = { ...ledger.written, [file.path]: file };
        await atomicWrite(this.ledgerPath(session), JSON.stringify(ledger));
      },
    );
  }
  private async recoveryPaths(state: LibraryState): Promise<Record<string, LibraryFile>> {
    const key = `${state.project_id}:${state.epoch}`;
    const saved = this.recoveryListing;
    if (saved?.key === key && Date.now() - saved.listedAt < this.recoveryListingTtlMs)
      return saved.files;
    // A failed listing also drops the old one: the next call must list again.
    this.recoveryListing = undefined;
    const files = await this.store.listed(state.project_id, state.sequence);
    this.recoveryListing = { key, listedAt: Date.now(), files };
    return files;
  }
  private managedPath(relative: string | undefined, cache: LibraryCache): boolean {
    return (
      !!relative &&
      (sourcePaths.has(relative) ||
        relative === "resources" ||
        relative.startsWith("resources/") ||
        publishedRoots.some((root) => relative === root || relative.startsWith(`${root}/`)) ||
        Object.values(cache.files).some(
          (file) =>
            file.path === relative ||
            (file.entry_type === "directory" && relative.startsWith(`${file.path}/`)),
        ))
    );
  }
  /** Whether a write to this path goes to the Library rather than the volume. */
  private libraryWritePath(relative: string | undefined, cache: LibraryCache): boolean {
    if (this.managedPath(relative, cache)) return true;
    if (!relative) return false;
    const pieces = relative.split("/");
    return (
      !machineLocalRoots.has(pieces[0]) &&
      !pieces.some((piece) => piece.startsWith(".") || machineLocalFolders.has(piece))
    );
  }
  private async base(
    relative: string,
    session: string,
    cache: LibraryCache,
    options?: { acceptOwnWrite?: boolean },
  ): Promise<LibraryFile | undefined> {
    const current = Object.values(cache.files).find(
      (file) => file.path === relative && file.lifecycle === "active",
    );
    if (current?.ownership === "managed" || sourcePaths.has(relative))
      throw new Error(
        `managed_file: ${relative}; edit its source with ${JSON.stringify(current?.managed_edit_target ?? "the owning feature")}`,
      );
    const ledger = await this.ledger(session);
    const observed = ledger.files[relative];
    if (!current) {
      if (observed) throw new Error(`moved: ${relative}; reread the current Library path`);
      return undefined;
    }
    const written = options?.acceptOwnWrite ? ledger.written?.[relative] : undefined;
    if (written?.file_id === current.file_id && written.revision_id === current.revision_id)
      return current;
    if (!observed)
      throw new Error(
        `precondition_required: read ${relative} before replacing, editing or deleting it`,
      );
    if (observed.file_id !== current.file_id || observed.revision_id !== current.revision_id)
      throw new Error(`conflict: ${relative} changed since your read; reread before editing`);
    return observed;
  }
  private operationPath(session: string, toolCallId: string): string {
    return path.join(
      this.store.directory,
      "operations",
      `${digest(`${session}\0${toolCallId}\0file-commit`)}.json`,
    );
  }
  private async commit(
    session: string,
    toolCallId: string,
    input: unknown,
    state: LibraryState,
    prepare: () => Promise<LibraryChange[]>,
  ): Promise<LibraryReceipt> {
    if (!toolCallId || !session)
      throw new Error("precondition_required: stable tool and session identity required");
    const operationPath = this.operationPath(session, toolCallId);
    const inputDigest = digest(canonical(input));
    let operation = await readJson<PreparedOperation>(operationPath);
    if (operation && operation.input_digest !== inputDigest)
      throw new Error("operation_key_reused: tool retry changed its arguments");
    if (!operation) {
      const changes = await prepare();
      if (!changes.length || changes.length > 20)
        throw new Error("limit_exceeded: atomic file change count");
      const sizes = changes.map((change) =>
        "text" in change && typeof change.text === "string" ? Buffer.byteLength(change.text) : 0,
      );
      if (
        sizes.some((size) => size > 1024 * 1024) ||
        sizes.reduce((a, b) => a + b, 0) > 2 * 1024 * 1024
      )
        throw new Error("limit_exceeded: atomic file content size");
      operation = {
        input_digest: inputDigest,
        request: {
          project_id: state.project_id,
          operation_id: `runtime:${digest(`${session}\0${toolCallId}\0file-commit`)}`,
          expected_epoch: state.epoch,
          changes,
        },
      };
      await atomicWrite(operationPath, JSON.stringify(operation));
    }
    if (!operation.receipt) {
      let receipt: LibraryReceipt;
      try {
        receipt = await this.bridge.request<LibraryReceipt>("POST", "/commit", operation.request);
      } catch (error) {
        if (error instanceof LibraryHttpError && record(error.body).status === "rejected")
          receipt = error.body as LibraryReceipt;
        else throw error; // Leave the exact prepared request durable for retry.
      }
      if (
        receipt.operation_id !== operation.request.operation_id ||
        receipt.project_id !== state.project_id ||
        !["committed", "rejected"].includes(receipt.status)
      )
        throw new Error("Invalid Library operation receipt");
      operation.receipt = receipt;
      await atomicWrite(operationPath, JSON.stringify(operation));
    }
    const receipt = operation.receipt;
    if (receipt.status === "committed") {
      // An old replay may follow a newer local install. Reconcile monotonically;
      // never write bytes taken directly from this potentially stale receipt.
      try {
        for (const file of receipt.files) {
          const change = operation.request.changes.find(
            (change) =>
              (change.kind === "replace" && change.file_id === file.file_id) ||
              (change.kind === "create" && change.path === file.path),
          );
          if (change && "text" in change && typeof change.text === "string")
            await this.store.seedObject(file, Buffer.from(change.text));
        }
        const latest = await this.state();
        if (!latest || latest.mode !== "active") throw new Error("Library is not active");
        await this.store.reconcile(
          latest.project_id,
          latest.epoch,
          Math.max(latest.sequence, receipt.sequence),
        );
        return { ...receipt, materialization: "not_required" };
      } catch {
        return { ...receipt, materialization: "pending" };
      }
    }
    return receipt;
  }
  private async changeForWrite(
    relative: string,
    text: string,
    session: string,
    cache: LibraryCache,
  ): Promise<LibraryChange> {
    const base = await this.base(relative, session, cache);
    if (!base) {
      const existing = await fs.lstat(path.join(this.workspace, relative)).catch((error) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      });
      if (existing)
        throw new Error(
          `conflict: ${relative} has unregistered local bytes; reconcile the Library inventory first`,
        );
    }
    return base
      ? { kind: "replace", file_id: base.file_id, expected_revision: base.revision_id, text }
      : { kind: "create", path: relative, expected_absent: true, text };
  }
  private async patchChanges(
    plan: WorkspacePatchPlan,
    session: string,
    cache: LibraryCache,
  ): Promise<LibraryChange[]> {
    const relative = (input: string) => {
      const value = libraryRelative(this.workspace, input);
      if (!value || !this.libraryWritePath(value, cache))
        throw new Error("invalid_path: mixed Library and local patch targets");
      return value;
    };
    const bases = new Map<string, LibraryFile | undefined>();
    for (const raw of plan.paths) {
      const name = relative(raw);
      await safeLibraryPath(this.workspace, name);
      // Validate all ownership/preconditions before computing any changes.
      bases.set(name, await this.base(name, session, cache));
    }
    const staged = await plan.stage(async (raw) => {
      const file = bases.get(relative(raw));
      if (!file) throw new Error(`not_found: ${raw}`);
      return this.store.text(file);
    });
    const changes: LibraryChange[] = [];
    const touched = new Set<string>();
    for (const change of staged) {
      const name = relative(change.path);
      if (touched.has(name)) throw new Error("invalid_path: duplicate patch target");
      touched.add(name);
      const file = bases.get(name);
      if (change.kind === "delete") {
        if (!file) throw new Error(`not_found: ${name}`);
        changes.push({ kind: "trash", file_id: file.file_id, expected_revision: file.revision_id });
      } else {
        if (change.kind === "add" && file) throw new Error(`conflict: ${name} already exists`);
        if (change.kind === "update" && !file) throw new Error(`not_found: ${name}`);
        changes.push(await this.changeForWrite(name, change.text, session, cache));
        if (change.movePath && file) {
          const destination = relative(change.movePath);
          if (bases.get(destination) || touched.has(destination))
            throw new Error(`conflict: ${destination} already exists`);
          touched.add(destination);
          changes.push({
            kind: "move",
            file_id: file.file_id,
            expected_revision: file.revision_id,
            path: destination,
          });
        }
      }
    }
    return changes;
  }
  /** Rename or trash a Library file. Hosted models reach providers through the
   * Gateway, so apply_patch's move is unavailable and exec cannot write the
   * workspace: without these an agent could not rename or remove a file. */
  fileTool(
    name: "move_file" | "trash_file",
    context: { sessionId?: string; sessionKey?: string },
  ): AnyAgentTool {
    const runtime = this;
    const move = name === "move_file";
    const properties: Record<string, unknown> = {
      path: { type: "string", description: "Current Library path, e.g. resources/brief.md" },
    };
    if (move) properties.destination = { type: "string", description: "New path under resources/" };
    return {
      name,
      label: move ? "Move Library file" : "Trash Library file",
      description: move
        ? "Rename or move one Library file you have read, keeping its history. Fails if the destination exists."
        : "Move one Library file you have read to the recoverable Library trash.",
      parameters: {
        type: "object",
        properties,
        required: Object.keys(properties),
        additionalProperties: false,
      },
      execute: async (toolCallId: string, args: unknown) => {
        const params = record(args);
        const admitted = await runtime.activeAdmission();
        if (!admitted)
          throw new Error(
            "temporarily_unavailable: Library file authority is not active for this project",
          );
        const session = context.sessionId || context.sessionKey;
        if (!session) throw new Error("precondition_required: Library session identity is missing");
        const relative = libraryRelative(runtime.workspace, String(params.path ?? ""));
        const destination = move
          ? libraryRelative(runtime.workspace, String(params.destination ?? ""))
          : undefined;
        if (!relative || !runtime.managedPath(relative, admitted.cache))
          throw new Error("invalid_path: not a Library file");
        await safeLibraryPath(runtime.workspace, relative);
        if (destination !== undefined) {
          // A move may only land on a new, unowned path under resources/.
          if (!destination.startsWith("resources/") || destination === relative)
            throw new Error("invalid_path: move to a new path under resources/");
          await safeLibraryPath(runtime.workspace, destination);
        }
        return runtime.lock("exclusive", async () => {
          await runtime.store.recover();
          const cache = await runtime.store.cache();
          if (!cache) throw new Error("temporarily_unavailable: Library cache missing");
          const receipt = await runtime.commit(
            session,
            toolCallId,
            { tool: name, args },
            admitted.state,
            async () => {
              const base = await runtime.base(relative, session, cache);
              if (!base) throw new Error(`not_found: ${relative}`);
              if (destination) {
                const entries = Object.values(cache.files);
                // Any lifecycle: a trashed entry still owns its path for restore.
                if (entries.some((f) => f.path === destination))
                  throw new Error(`conflict: ${destination} already exists`);
                if (
                  entries.some(
                    (f) => f.ownership === "managed" && destination.startsWith(`${f.path}/`),
                  )
                )
                  throw new Error(`managed_file: ${destination} is inside a system-owned view`);
                const local = await fs
                  .lstat(path.join(runtime.workspace, destination))
                  .catch((error) => {
                    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
                    throw error;
                  });
                if (local)
                  throw new Error(
                    `conflict: ${destination} has unregistered local bytes; reconcile the Library inventory first`,
                  );
              }
              return [
                destination
                  ? {
                      kind: "move",
                      file_id: base.file_id,
                      expected_revision: base.revision_id,
                      path: destination,
                    }
                  : { kind: "trash", file_id: base.file_id, expected_revision: base.revision_id },
              ];
            },
          );
          return jsonResult(receipt);
        });
      },
    } as AnyAgentTool;
  }
  wrap(tool: AnyAgentTool, context: WorkspaceFileAuthorityContext): AnyAgentTool {
    if (!toolNames.has(tool.name)) return tool;
    const runtime = this;
    return {
      ...tool,
      execute: async (toolCallId, args, signal, onUpdate) => {
        const params = record(args);
        const rawPath = params.path ?? params.file_path;
        const patch =
          tool.name === "apply_patch" ? context.planPatch(String(params.input ?? "")) : undefined;
        for (const input of patch?.paths ?? (typeof rawPath === "string" ? [rawPath] : [])) {
          const absolute = path.resolve(runtime.workspace, expandLibraryToolPath(input));
          const resolved = await resolveLibraryToolTarget(absolute);
          for (const candidate of [absolute, resolved]) {
            const internal = path.relative(runtime.store.directory, candidate);
            if (
              !internal ||
              (!internal.startsWith(`..${path.sep}`) &&
                internal !== ".." &&
                !path.isAbsolute(internal))
            )
              throw new Error("invalid_path: Library control files are private runtime state");
          }
        }
        const targets = patch?.paths ?? (typeof rawPath === "string" ? [rawPath] : []);
        const mutating = ["write", "edit", "apply_patch"].includes(tool.name);
        const libraryPath = (entry: string | undefined, cache: LibraryCache) =>
          mutating ? runtime.libraryWritePath(entry, cache) : runtime.managedPath(entry, cache);
        const admitted = await runtime.admitted();
        if (!admitted)
          return runtime.legacyTool(tool, context, [toolCallId, args, signal, onUpdate], targets);
        if (admitted.mode === "recovery") {
          // Library files are refused; every other path keeps working locally.
          // A replaced volume's cache is empty, so the Library's own path list
          // decides: a local write to a Library path would be overwritten
          // silently when the brand returns to active.
          const cache: LibraryCache = {
            project_id: admitted.state.project_id,
            epoch: admitted.state.epoch,
            sequence: admitted.state.sequence,
            files: { ...admitted.cache?.files },
          };
          try {
            for (const file of Object.values(await runtime.recoveryPaths(admitted.state)))
              cache.files[`listed:${file.file_id}`] = file;
          } catch {
            // Without the list no write can be proven safe; reads still use the cache.
            if (mutating) throw recoveryError();
          }
          // Checked where it lands too: a link under a local folder can reach a Library path.
          for (const input of targets) {
            const linked = await linkedPaths(runtime.workspace, input);
            if (
              libraryPath(libraryRelative(runtime.workspace, input), cache) ||
              libraryPath(libraryRelative(runtime.workspace, withPlainSpaces(input)), cache) ||
              linked.some((entry) => libraryPath(entry, cache))
            )
              throw recoveryError();
          }
          return tool.execute(toolCallId, args, signal, onUpdate);
        }
        const session = context.sessionId || context.sessionKey;
        if (!session) throw new Error("precondition_required: Library session identity is missing");
        for (const input of patch?.paths ?? (typeof rawPath === "string" ? [rawPath] : [])) {
          const relative = libraryRelative(runtime.workspace, input);
          const linked = await linkedPaths(runtime.workspace, input);
          const normalized = libraryRelative(runtime.workspace, withPlainSpaces(input));
          if (
            linked.some((entry) => libraryPath(entry, admitted.cache)) ||
            (!libraryPath(relative, admitted.cache) && libraryPath(normalized, admitted.cache))
          )
            throw new Error("invalid_path: aliases cannot bypass Library file authority");
        }
        const relative =
          typeof rawPath === "string" ? libraryRelative(runtime.workspace, rawPath) : undefined;
        const patchPaths = patch?.paths.map((entry) => libraryRelative(runtime.workspace, entry));
        const managed = patchPaths
          ? patchPaths.some((entry) => libraryPath(entry, admitted.cache))
          : libraryPath(relative, admitted.cache);
        if (
          patchPaths &&
          managed &&
          !patchPaths.every((entry) => libraryPath(entry, admitted.cache))
        )
          throw new Error("invalid_path: an atomic patch cannot mix Library and local paths");
        if (mutating) {
          if (!managed) return tool.execute(toolCallId, args, signal, onUpdate);
          return runtime.lock("exclusive", async () => {
            await runtime.store.recover();
            const cache = await runtime.store.cache();
            if (!cache) throw new Error("temporarily_unavailable: Library cache missing");
            const receipt = await runtime.commit(
              session,
              toolCallId,
              { tool: tool.name, args },
              admitted.state,
              async () => {
                if (patch) return runtime.patchChanges(patch, session, cache);
                if (!relative) throw new Error("invalid_path");
                await safeLibraryPath(runtime.workspace, relative);
                if (tool.name === "write") {
                  if (typeof params.content !== "string")
                    throw new Error("File content is required");
                  return [await runtime.changeForWrite(relative, params.content, session, cache)];
                }
                // An edit must match exact text in the current revision, so unlike a
                // replacement it can safely follow the session's own last save.
                const base = await runtime.base(relative, session, cache, {
                  acceptOwnWrite: true,
                });
                if (!base) throw new Error(`not_found: ${relative}`);
                // The edit tool's own schema is `edits: [{oldText, newText}]`;
                // the single-pair form is kept for older callers.
                const edits = Array.isArray(params.edits)
                  ? params.edits.map((entry) => record(entry))
                  : [
                      {
                        oldText: params.oldText ?? params.old_string,
                        newText: params.newText ?? params.new_string,
                      },
                    ];
                const raw = await runtime.store.text(base);
                const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
                const endings = lineEndings(raw.slice(bom.length));
                const toLF = (value: string) =>
                  endings === "mixed" ? value : value.replace(/\r\n/g, "\n");
                const text = toLF(raw.slice(bom.length));
                // Like the edit tool: every oldText matches exactly once in the
                // revision read (BOM and consistent CRLF ignored for matching),
                // edits do not overlap, and all apply together.
                const spans = edits.map((edit) => {
                  if (
                    typeof edit.oldText !== "string" ||
                    !edit.oldText ||
                    typeof edit.newText !== "string"
                  )
                    throw new Error("Exact oldText and newText are required");
                  const oldText = toLF(edit.oldText.replace(/^\uFEFF/, ""));
                  const start = text.indexOf(oldText);
                  if (start < 0)
                    throw new Error(
                      `edit_text_not_found: oldText is not in ${relative}; reread it and copy the exact text`,
                    );
                  if (text.indexOf(oldText, start + 1) >= 0)
                    throw new Error(
                      `edit_text_ambiguous: oldText matches more than once in ${relative}; include more surrounding text`,
                    );
                  return { start, end: start + oldText.length, newText: toLF(edit.newText) };
                });
                if (!spans.length) throw new Error("Exact oldText and newText are required");
                spans.sort((a, b) => a.start - b.start);
                let edited = "";
                let cursor = 0;
                for (const span of spans) {
                  if (span.start < cursor) throw new Error("conflict: edits overlap");
                  edited += text.slice(cursor, span.start) + span.newText;
                  cursor = span.end;
                }
                edited += text.slice(cursor);
                return [
                  {
                    kind: "replace",
                    file_id: base.file_id,
                    expected_revision: base.revision_id,
                    text: bom + (endings === "crlf" ? edited.replace(/\n/g, "\r\n") : edited),
                  },
                ];
              },
            );
            const saved =
              receipt.status === "committed"
                ? receipt.files.find((file) => file.path === relative)
                : undefined;
            // The save already landed. Losing this note only costs a reread, so it
            // must never turn the save into a reported failure.
            if (saved) await runtime.recordWritten(session, saved).catch(() => {});
            return jsonResult(receipt);
          });
        }
        return runtime.lock("shared", async () => {
          // A writer may have completed between admission and acquiring this read
          // lock. Record the revision actually installed, not admission's earlier one.
          const cache = await runtime.store.cache();
          if (!cache) throw new Error("temporarily_unavailable: Library cache missing");
          if (await runtime.store.installing())
            throw new Error(
              "temporarily_unavailable: Library installation must recover before reading",
            );
          if (managed && relative) await safeLibraryPath(runtime.workspace, relative);
          const file =
            tool.name === "read" && managed && relative
              ? Object.values(cache.files).find(
                  (file) => file.path === relative && file.lifecycle === "active",
                )
              : undefined;
          // The underlying read tool normalizes some Unicode spaces. For exact
          // UTF-8 Library names, read the verified immutable local object so it
          // cannot silently return a differently named file and record its CAS.
          const exactRead = file && /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/.test(file.path);
          const readArgs = exactRead
            ? { ...params, path: runtime.store.object(file), file_path: runtime.store.object(file) }
            : args;
          const result = await tool.execute(toolCallId, readArgs, signal, onUpdate);
          if (exactRead && relative) {
            for (const content of result.content) {
              if (content.type === "text")
                content.text = content.text.replaceAll(runtime.store.object(file), relative);
            }
          }
          const details = record(result.details);
          if (
            (tool.name !== "read" || managed) &&
            !record(result).isError &&
            details.status !== "running" &&
            details.status !== "error"
          )
            await runtime.recordRead(session, cache, tool.name === "read" ? relative : undefined);
          return result;
        });
      },
    };
  }
  async promote(
    input: {
      attempt_id: string;
      destination_path: string;
      sha256: string;
      replace_sha256?: string;
    },
    bytes?: Buffer,
  ): Promise<LibraryReceipt | { status: "already_current" } | undefined> {
    const admitted = await this.activeAdmission();
    if (!admitted) return undefined;
    if (!this.managedPath(input.destination_path, admitted.cache))
      throw new Error("invalid_path: promote generated files into resources/");
    if (bytes && digest(bytes) !== input.sha256)
      throw new Error("Artifact changed before Library promotion");
    return this.lock("exclusive", async () => {
      const cache = await this.store.cache();
      if (!cache) throw new Error("temporarily_unavailable: Library cache missing");
      const session = `promotion:${input.attempt_id}`;
      const current = Object.values(cache.files).find(
        (file) => file.path === input.destination_path && file.lifecycle === "active",
      );
      // The same bytes are already there: nothing to commit, which is what a
      // promotion outside the Library answers too (`destinationState`). Never
      // in place of a promotion this attempt already prepared: that one
      // replays its own receipt.
      if (
        bytes &&
        current &&
        current.ownership !== "managed" &&
        current.sha256 === input.sha256 &&
        !(await readJson(this.operationPath(session, input.destination_path)))
      )
        return { status: "already_current" as const };
      const stableInput = {
        attempt_id: input.attempt_id,
        destination_path: input.destination_path,
        sha256: input.sha256,
        replace_sha256: input.replace_sha256,
      };
      return this.commit(session, input.destination_path, stableInput, admitted.state, async () => {
        if (!bytes)
          throw new Error("not_found: promotion has no staged bytes or persisted request");
        if (current?.ownership === "managed")
          throw new Error("managed_file: a system-owned Library file is at destination_path");
        if (current && (!input.replace_sha256 || current.sha256 !== input.replace_sha256))
          // Named, so the agent can act on it; the hash it needs is the one it read,
          // never handed over here, which would let it replace a file unread.
          throw new Error(
            "precondition_required: a file is already at destination_path; to replace it, " +
              "pass replace_sha256: the sha256 of that file as you last read it",
          );
        const operationId = `upload:${digest(`${input.attempt_id}\0${input.destination_path}\0${input.sha256}`)}`;
        const contentType = promotionContentType(input.destination_path);
        const upload = await this.bridge.request<{
          upload_id: string;
          upload_url: string;
          verified?: boolean;
        }>("POST", "/uploads", {
          project_id: admitted.state.project_id,
          operation_id: operationId,
          path: input.destination_path,
          size: bytes.byteLength,
          sha256: input.sha256,
          content_type: contentType,
        });
        if (!upload.verified) {
          await this.bridge.upload(upload.upload_url, bytes, contentType);
          await this.bridge.request("POST", `/uploads/${upload.upload_id}/finalize`, {
            project_id: admitted.state.project_id,
          });
        }
        return [
          current
            ? {
                kind: "replace",
                file_id: current.file_id,
                expected_revision: current.revision_id,
                upload_id: upload.upload_id,
              }
            : {
                kind: "create",
                path: input.destination_path,
                expected_absent: true,
                upload_id: upload.upload_id,
              },
        ];
      });
    });
  }

  async replayPromotion(input: {
    attempt_id: string;
    destination_path: string;
    sha256: string;
    replace_sha256?: string;
  }): Promise<LibraryReceipt | undefined> {
    if (
      !(await readJson(this.operationPath(`promotion:${input.attempt_id}`, input.destination_path)))
    )
      return undefined;
    // With no bytes, only the prepared promotion's own receipt comes back.
    const receipt = await this.promote(input);
    return receipt?.status === "already_current" ? undefined : receipt;
  }
}
