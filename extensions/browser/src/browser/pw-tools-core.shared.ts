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

  // Magister fork: before the "not found" branch. Playwright logs "waiting for
  // element to be visible, enabled and stable", and why it is not, only once
  // the locator resolved, so a timeout with those lines is an element that is
  // there and cannot be acted on. Told "not found", the agent re-snapshotted
  // and retried the same element until the RECOVERY REQUIRED guard tripped
  // (2026-12-16).
  const reason = whyNotActionable(message);
  if (reason || (message.includes("locator resolved to") && message.includes("Timeout"))) {
    return new Error(
      `Element "${selector}" is on the page but not interactable: ` +
        `${reason ?? "it did not become visible, enabled and stable in time"}. ` +
        `Scroll it into view, close whatever covers it (a dialog, banner or overlay), or wait ` +
        `for the page to settle, then retry; a new snapshot shows the same element.`,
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

/** Why Playwright could not act on an element it found, from its call log. */
function whyNotActionable(message: string): string | undefined {
  if (
    message.includes("intercepts pointer events") ||
    message.includes("not receive pointer events")
  ) {
    // `<div class="consent">…</div> intercepts pointer events`: its opening tag.
    const cover = message.match(/(<[^\n>]{1,160}>)[^\n]* intercepts pointer events/)?.[1];
    return cover
      ? `another element covers it, ${cover.slice(0, 120)}`
      : "another element covers it";
  }
  if (message.includes("not stable")) {
    return "it is still moving";
  }
  if (message.includes("outside of the viewport")) {
    return "it is outside the viewport";
  }
  if (message.includes("not enabled")) {
    return "it is disabled";
  }
  if (message.includes("not visible")) {
    return "it is hidden";
  }
  return undefined;
}
