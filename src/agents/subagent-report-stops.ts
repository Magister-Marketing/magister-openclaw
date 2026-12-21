import type { SubagentRunRecord } from "./subagent-registry.types.js";

type OpenReport = {
  requesterSessionKey: string;
  childStartedAt: number;
  openedAt: number;
  stop: AbortController;
};

/** Longer than a report waits or runs. */
const KEEP_MS = 2 * 60 * 60 * 1000;
let openReports: OpenReport[] = [];

/** A finished child starts reporting to its chat. Kept apart from the run's record,
 * which is deleted or replaced while the report still waits. */
export function openSubagentReport(params: {
  requesterSessionKey: string;
  childStartedAt: number;
}): AbortSignal {
  const openedAt = Date.now();
  const stop = new AbortController();
  openReports = openReports.filter((report) => openedAt - report.openedAt < KEEP_MS);
  openReports.push({ ...params, openedAt, stop });
  return stop.signal;
}

/** The chat was stopped: no report of a child started since then reaches it. */
export function stopSubagentReports(requesterSessionKey: string, startedSince = 0): void {
  openReports = openReports.filter((report) => {
    const stopped =
      report.requesterSessionKey === requesterSessionKey && report.childStartedAt >= startedSince;
    if (stopped) {
      report.stop.abort();
    }
    return !stopped;
  });
}

/** When the child was first started: a follow-up gives its record a new createdAt. */
export function subagentStartedAt(
  entry: Pick<SubagentRunRecord, "createdAt" | "sessionStartedAt">,
): number {
  return Math.min(entry.createdAt, entry.sessionStartedAt ?? entry.createdAt);
}
