import { emitTrustedDiagnosticEvent } from "openclaw/plugin-sdk/diagnostic-runtime";
// The one public export of the runner's own failure classifier.
import { describeFailoverError } from "openclaw/plugin-sdk/image-generation-core";
import type { CheckpointLoss } from "./conversation-types.js";

// Kinds that can clear within a day: an outage, or an account someone has to fix.
// The classifier files 5xx, socket resets and refused connections under "timeout".
const TRANSIENT_KINDS = new Set([
  "timeout",
  "rate_limit",
  "overloaded",
  "auth",
  "auth_permanent",
  "billing",
  "model_not_found",
]);
// The only failures another chunk of the same backlog might not share.
const CHUNK_KINDS = new Set(["invalid_output", "content_refused"]);
// The runner's reader-facing copy for transport errors (formatTransportErrorCopy),
// which its own classifier no longer recognizes.
const TRANSPORT_COPY_RE =
  /connection refused by|connection was interrupted|DNS lookup for|endpoint is unreachable|returned an HTML error page/i;
// The LLM proxy's own refusals (`_is_own_proxy_refusal` in the Gateway's
// machine_telemetry.py), which it reports itself. They reach here word for word.
// A provider's 402 is not one of them.
const GATEWAY_REFUSAL_RE =
  /^402 (?:free trial budget exhausted|monthly budget exceeded|trial credits used|overage limit exceeded|workflow run spend cap reached|magister's agent (?:needs an active plan|comes with the agent plan)|\{.*hosted_agent_not_on_plan|.*reached its monthly credit cap)/i;
// This process is restarting; the model was never asked.
const RESTART_ERROR_NAMES = new Set(["GatewayDrainingError", "CommandLaneClearedError"]);

export type CheckpointFailure = {
  kind: string;
  transient: boolean;
  /** The Gateway refused the call for credits or plan: expected, not an error. */
  refusedByGateway?: true;
};

const GATEWAY_REFUSAL: CheckpointFailure = {
  kind: "billing",
  transient: true,
  refusedByGateway: true,
};

export const RUN_TIMEOUT: CheckpointFailure = { kind: "timeout", transient: true };

/** A summary run that answered with an error instead of throwing one. */
export class CheckpointRunError extends Error {
  constructor(readonly failure: CheckpointFailure) {
    super(`checkpoint_run_${failure.kind}`);
    this.name = "CheckpointRunError";
  }
}

/** The failure class of a run's error text. The text itself is not kept. */
export function checkpointRunErrorFromText(text: string): CheckpointRunError {
  return new CheckpointRunError(
    TRANSPORT_COPY_RE.test(text) ? RUN_TIMEOUT : classifyCheckpointFailure(new Error(text)),
  );
}

export function classifyCheckpointFailure(error: unknown): CheckpointFailure {
  if (error instanceof CheckpointRunError) {
    return error.failure;
  }
  if (error instanceof Error && GATEWAY_REFUSAL_RE.test(error.message)) {
    return GATEWAY_REFUSAL;
  }
  if (error instanceof Error && RESTART_ERROR_NAMES.has(error.name)) {
    return { kind: "restarting", transient: true };
  }
  if (error instanceof Error && error.message === "checkpoint_summary_invalid") {
    return { kind: "invalid_output", transient: false };
  }
  if (error instanceof Error && error.message.includes("content_filter")) {
    return { kind: "content_refused", transient: false };
  }
  const { reason, status } = describeFailoverError(error);
  const kind = reason ?? "unclassified";
  return {
    kind,
    transient: TRANSIENT_KINDS.has(kind) || (status !== undefined && status >= 500),
  };
}

export function failsWholeBacklog(failure: CheckpointFailure): boolean {
  return !CHUNK_KINDS.has(failure.kind);
}

/** The one error event for a conversation whose details were dropped. */
export function reportCheckpointLoss(loss: CheckpointLoss): void {
  try {
    emitTrustedDiagnosticEvent({ type: "memory.checkpoint.details_lost", ...loss });
  } catch {
    // Telemetry must never fail a checkpoint that is already stored.
  }
}
