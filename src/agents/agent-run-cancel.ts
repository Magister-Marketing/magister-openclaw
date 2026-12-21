/** Cancel switches of the agent runs this process accepted, by run id. A run has
 * one from the moment it is accepted, before its session or model call exists. */
const switches = new Map<string, AbortController>();

export function registerAgentRunCancel(runId: string, controller: AbortController): void {
  switches.set(runId, controller);
}

export function releaseAgentRunCancel(runId: string, controller: AbortController): void {
  if (switches.get(runId) === controller) {
    switches.delete(runId);
  }
}

export function cancelAgentRun(runId: string): boolean {
  const controller = switches.get(runId);
  controller?.abort();
  return controller !== undefined;
}
