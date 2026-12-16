import { normalizeOptionalString } from "openclaw/plugin-sdk/text-runtime";
import { formatErrorMessage } from "../infra/errors.js";
import { parseRoleRef } from "./pw-role-snapshot.js";

let nextUploadArmId = 0;
let nextDialogArmId = 0;
let nextDownloadArmId = 0;

export function bumpUploadArmId(): number {
  nextUploadArmId += 1;
  return nextUploadArmId;
}

export function bumpDialogArmId(): number {
  nextDialogArmId += 1;
  return nextDialogArmId;
}

export function bumpDownloadArmId(): number {
  nextDownloadArmId += 1;
  return nextDownloadArmId;
}

export function requireRef(value: unknown): string {
  const raw = normalizeOptionalString(value) ?? "";
  const roleRef = raw ? parseRoleRef(raw) : null;
  const ref = roleRef ?? (raw.startsWith("@") ? raw.slice(1) : raw);
  if (!ref) {
    throw new Error("ref is required");
  }
  return ref;
}

export function requireRefOrSelector(
  ref: string | undefined,
  selector: string | undefined,
): { ref?: string; selector?: string } {
  const trimmedRef = normalizeOptionalString(ref) ?? "";
  const trimmedSelector = normalizeOptionalString(selector) ?? "";
  if (!trimmedRef && !trimmedSelector) {
    throw new Error("ref or selector is required");
  }
  return {
    ref: trimmedRef || undefined,
    selector: trimmedSelector || undefined,
  };
}

export function normalizeTimeoutMs(timeoutMs: number | undefined, fallback: number) {
  return Math.max(500, Math.min(120_000, timeoutMs ?? fallback));
}

export function toAIFriendlyError(error: unknown, selector: string): Error {
  const message = formatErrorMessage(error);

  if (message.includes("strict mode violation")) {
    const countMatch = message.match(/resolved to (\d+) elements/);
    const count = countMatch ? countMatch[1] : "multiple";
    return new Error(
      `Selector "${selector}" matched ${count} elements. ` +
        `Run a new snapshot to get updated refs, or use a different ref.`,
    );
  }

  // Magister fork: before the "not found" branch, from the latest state
  // Playwright logged for the element. A timeout on an element it found and
  // could not act on read as "not found", so the agent re-snapshotted and
  // retried the same element until the RECOVERY REQUIRED guard tripped
  // (2026-12-16). One replaced while the page changed is still a stale ref.
  const state = lastElementState(message);
  if (state?.kind === "detached") {
    return new Error(
      `Element "${selector}" is no longer on the page: it was replaced as the page changed. ` +
        `Run a new snapshot to get its current ref.`,
    );
  }
  if (state?.kind === "missing_option") {
    return new Error(
      `Element "${selector}" has no option matching that value. Run a new snapshot to read its options.`,
    );
  }
  if (
    state?.kind === "not_actionable" ||
    (message.includes("Timeout") &&
      message.includes("locator resolved to") &&
      callLogLines(message).some((line) => line.startsWith("waiting for element to be visible")))
  ) {
    return new Error(
      `Element "${selector}" is on the page but not interactable: ` +
        `${state?.kind === "not_actionable" ? state.reason : "it did not become visible, enabled and stable in time"}. ` +
        `Scroll it into view, close whatever covers it (a dialog, banner or overlay), or wait ` +
        `for the page to settle, then retry.`,
    );
  }

  if (
    (message.includes("Timeout") || message.includes("waiting for")) &&
    (message.includes("to be visible") || message.includes("waiting for locator("))
  ) {
    return new Error(
      `Element "${selector}" not found or not visible. ` +
        `Run a new snapshot to see current page elements.`,
    );
  }

  return error instanceof Error ? error : new Error(message);
}

type ElementState =
  | { kind: "detached" }
  | { kind: "missing_option" }
  | { kind: "not_actionable"; reason: string };

/** Playwright's own call-log lines, each without its "- " or "2 ×": not the
 *  error's first line, which names the call (and can echo the text typed). */
function callLogLines(message: string): string[] {
  const at = message.indexOf("Call log:");
  if (at < 0) {
    return [];
  }
  return message
    .slice(at + "Call log:".length)
    .split("\n")
    .map((line) =>
      line
        .trim()
        .replace(/^(?:\d+\s*×\s*)?(?:-\s*)?/, "")
        .trim(),
    )
    .filter(Boolean);
}

const MISSING_STATES: Record<string, string> = {
  visible: "it is hidden",
  enabled: "it is disabled",
  stable: "it is still moving",
  editable: "it is read-only",
};

/** The latest state Playwright logged for the element it waited on, matched
 *  only as whole status lines (never inside the element's HTML or typed text).
 *  An error with no call log keeps the older reading of its whole message. */
function lastElementState(message: string): ElementState | undefined {
  const lines = callLogLines(message);
  if (lines.length === 0) {
    return message.includes("intercepts pointer events") ||
      message.includes("not receive pointer events")
      ? { kind: "not_actionable", reason: "another element covers it" }
      : undefined;
  }
  let state: ElementState | undefined;
  for (const line of lines) {
    const missing = line.match(/^element is not (visible|enabled|stable|editable)$/)?.[1];
    // `<div class="consent">…</div> intercepts pointer events`: its opening tag.
    const cover = line.match(/^(<[^>]{1,160}>)[^\n]* intercepts pointer events$/)?.[1];
    if (
      line.startsWith("element was detached from the DOM") ||
      line.endsWith("not attached to the DOM")
    ) {
      state = { kind: "detached" };
    } else if (line === "did not find some options") {
      state = { kind: "missing_option" };
    } else if (missing) {
      state = { kind: "not_actionable", reason: MISSING_STATES[missing] };
    } else if (cover) {
      state = {
        kind: "not_actionable",
        reason: `another element covers it, ${cover.slice(0, 120)}`,
      };
    } else if (line === "element does not receive pointer events") {
      state = { kind: "not_actionable", reason: "another element covers it" };
    } else if (line === "element is outside of the viewport") {
      state = { kind: "not_actionable", reason: "it is outside the viewport" };
    } else if (line === "option being selected is not enabled") {
      state = { kind: "not_actionable", reason: "the option to select is disabled" };
    } else if (line.startsWith("element is visible") || line.startsWith("locator resolved to")) {
      // Ready again, or found again after a re-render: what came before is over.
      state = undefined;
    }
  }
  return state;
}
