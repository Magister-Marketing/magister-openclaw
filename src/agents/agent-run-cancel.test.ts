import { describe, expect, it } from "vitest";
import {
  cancelAgentRun,
  registerAgentRunCancel,
  releaseAgentRunCancel,
} from "./agent-run-cancel.js";

describe("cancelling an agent run by its id", () => {
  it("reaches a run that is accepted only after the cancel, and no other", () => {
    cancelAgentRun("late");
    const late = new AbortController();
    const other = new AbortController();
    registerAgentRunCancel("late", late);
    registerAgentRunCancel("other", other);
    expect(late.signal.aborted).toBe(true);
    expect(other.signal.aborted).toBe(false);
    releaseAgentRunCancel("late", late);
    releaseAgentRunCancel("other", other);
  });
});
