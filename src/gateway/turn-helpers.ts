import { stopSubagentsForRequester } from "../auto-reply/reply/abort.js";
import { getRuntimeConfig } from "../config/config.js";
import { logWarn } from "../logger.js";

/**
 * Run one chat turn. If its caller closes the connection, the child agents it
 * started stop with it, and once more when it has settled, for a child that was
 * being started. Only its own: the caller also closes a turn that went quiet, to
 * replay it, and a child from an earlier turn still owes the person its result.
 */
export async function runTurnWithHelpers<T>(
  sessionKey: string,
  signal: AbortSignal,
  run: () => Promise<T>,
): Promise<T> {
  const startedSince = Date.now();
  const stopHelpers = () => {
    try {
      stopSubagentsForRequester({
        cfg: getRuntimeConfig(),
        requesterSessionKey: sessionKey,
        startedSince,
      });
    } catch (err) {
      logWarn(`could not stop the child agents of a stopped turn: ${String(err)}`);
    }
  };
  signal.addEventListener("abort", stopHelpers, { once: true });
  try {
    return await run();
  } finally {
    signal.removeEventListener("abort", stopHelpers);
    if (signal.aborted) {
      stopHelpers();
    }
  }
}
