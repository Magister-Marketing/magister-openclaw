/** Cancel switches of the agent runs this process accepted, by run id. A run has
 * one from the moment it is accepted, before its session or model call exists. */
const switches = new Map<string, AbortController>();
/** Cancelled before they were accepted; the newest few are enough. */
const cancelledEarly = new Set<string>();
const CANCELLED_EARLY_MAX = 200;

export function registerAgentRunCancel(runId: string, controller: AbortController): void {
  switches.set(runId, controller);
  if (cancelledEarly.delete(runId)) {
    controller.abort();
  }
}

export function releaseAgentRunCancel(runId: string, controller: AbortController): void {
  if (switches.get(runId) === controller) {
    switches.delete(runId);
  }
}

export function cancelAgentRun(runId: string): void {
  const controller = switches.get(runId);
  if (controller) {
    controller.abort();
    return;
  }
  cancelledEarly.add(runId);
  if (cancelledEarly.size > CANCELLED_EARLY_MAX) {
    cancelledEarly.delete(cancelledEarly.values().next().value!);
  }
}
