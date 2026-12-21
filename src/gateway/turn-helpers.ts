import { stopSubagentsForRequester } from "../auto-reply/reply/abort.js";
import { getRuntimeConfig } from "../config/config.js";
import { logWarn } from "../logger.js";

/**
 * Run one chat turn. If it is stopped (the caller closed the connection), the
 * child agents working for that chat stop with it. Once more when the turn has
 * settled, for a child that was being started when the stop came.
 */
export async function runTurnWithHelpers<T>(
  sessionKey: string,
  signal: AbortSignal,
  run: () => Promise<T>,
): Promise<T> {
  const stopHelpers = () => {
    try {
      stopSubagentsForRequester({ cfg: getRuntimeConfig(), requesterSessionKey: sessionKey });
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
