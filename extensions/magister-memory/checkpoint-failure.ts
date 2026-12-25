import { emitTrustedDiagnosticEvent } from "openclaw/plugin-sdk/diagnostic-runtime";
// The one public export of the runner's own failure classifier.
import { describeFailoverError } from "openclaw/plugin-sdk/image-generation-core";
import type { CheckpointLoss } from "./conversation-types.js";

// The classifier files 5xx, socket resets and refused connections under "timeout".
const TRANSIENT_KINDS = new Set(["timeout", "rate_limit", "overloaded"]);
// The runner's reader-facing copy for transport errors (formatTransportErrorCopy),
// which its own classifier no longer recognizes.
const TRANSPORT_COPY_RE =
  /connection refused by|connection was interrupted|DNS lookup for|endpoint is unreachable/i;
// This process is restarting; the model was never asked.
const RESTART_ERROR_NAMES = new Set(["GatewayDrainingError", "CommandLaneClearedError"]);

export type CheckpointFailure = { kind: string; transient: boolean };

/** A summary run that answered with an error instead of throwing one. */
export class CheckpointRunError extends Error {
  constructor(readonly kind: string) {
    super(`checkpoint_run_${kind}`);
    this.name = "CheckpointRunError";
  }
}

/** The failure class of a run's error text. The text itself is not kept. */
export function checkpointRunErrorFromText(text: string): CheckpointRunError {
  if (TRANSPORT_COPY_RE.test(text)) {
    return new CheckpointRunError("timeout");
  }
  return new CheckpointRunError(describeFailoverError(new Error(text)).reason ?? "unclassified");
}

export function classifyCheckpointFailure(error: unknown): CheckpointFailure {
  if (error instanceof CheckpointRunError) {
    return { kind: error.kind, transient: TRANSIENT_KINDS.has(error.kind) };
  }
  if (error instanceof Error && RESTART_ERROR_NAMES.has(error.name)) {
    return { kind: "restarting", transient: true };
  }
  if (error instanceof Error && error.message === "checkpoint_summary_invalid") {
    return { kind: "invalid_output", transient: false };
  }
  const { reason, status } = describeFailoverError(error);
  const kind = reason ?? "unclassified";
  return {
    kind,
    transient: TRANSIENT_KINDS.has(kind) || (status !== undefined && status >= 500),
  };
}

/** The one error event for a conversation whose details were dropped. */
export function reportCheckpointLoss(loss: CheckpointLoss): void {
  try {
    emitTrustedDiagnosticEvent({ type: "memory.checkpoint.details_lost", ...loss });
  } catch {
    // Telemetry must never fail a checkpoint that is already stored.
  }
}
