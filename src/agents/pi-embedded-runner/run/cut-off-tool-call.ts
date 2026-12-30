import type { Agent, BeforeToolCallContext } from "@mariozechner/pi-agent-core";

/**
 * Magister fork: a reply that ends on its output limit partway through a tool
 * call leaves that call's arguments incomplete. The transport still parses what
 * arrived, so a `write` cut off mid-file is valid and pi-agent-core ran it: half
 * a file saved as if it were whole, or half a shell command. Refuse that call
 * and tell the model why, so it sends it again in parts.
 */
export const CUT_OFF_TOOL_CALL_REASON =
  "Your reply reached its output limit partway through this call, so its arguments are incomplete " +
  "and it did not run. Nothing was changed. Send it again in smaller parts: for a long file, write " +
  "the first part, then add the rest with separate calls.";

/** Only the last block can be cut off; the calls before it arrived whole. */
export function isCutOffToolCall({
  assistantMessage,
  toolCall,
}: Pick<BeforeToolCallContext, "assistantMessage" | "toolCall">): boolean {
  const last = assistantMessage.content.at(-1);
  return (
    assistantMessage.stopReason === "length" && last?.type === "toolCall" && last.id === toolCall.id
  );
}

/** Checks before the session's own hooks, which would approve or log a call that never runs. */
export function refuseCutOffToolCalls(agent: Pick<Agent, "beforeToolCall">): void {
  const next = agent.beforeToolCall;
  agent.beforeToolCall = async (context, signal) =>
    isCutOffToolCall(context)
      ? { block: true, reason: CUT_OFF_TOOL_CALL_REASON }
      : await next?.(context, signal);
}
