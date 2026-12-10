import { describe, expect, it } from "vitest";
import {
  extractMagisterApprovalEvent,
  extractMagisterApprovalEventFromToolEvent,
} from "./magister-approval-event.js";

const approvalId = "11111111-1111-4111-8111-111111111111";
const operationId = `op_${"a".repeat(32)}`;

function pendingEnvelope(errorCode = "approval_required") {
  return {
    ok: false,
    operation_id: operationId,
    status: { state: "running", terminal: false },
    error: { code: errorCode, retryable: false },
    receipt: {
      approval_id: approvalId,
      approval_state: "pending",
      approval_presentation: "inline_web",
    },
  };
}

describe("extractMagisterApprovalEvent", () => {
  it("emits only the opaque identifiers from a closed pending envelope", () => {
    expect(
      extractMagisterApprovalEvent({
        phase: "result",
        name: "magister_send_agent_email",
        isError: false,
        result: JSON.stringify(pendingEnvelope()),
      }),
    ).toEqual({
      approval_id: approvalId,
      operation_id: operationId,
      state: "pending",
    });
  });

  it("emits a held approval from a tool progress update", () => {
    expect(
      extractMagisterApprovalEventFromToolEvent({
        phase: "update",
        name: "magister_send_agent_email",
        isError: false,
        partialResult: {
          content: [{ type: "text", text: JSON.stringify(pendingEnvelope()) }],
        },
      }),
    ).toEqual({
      approval_id: approvalId,
      operation_id: operationId,
      state: "pending",
    });
  });

  it("accepts the legacy approval code during rolling upgrades", () => {
    expect(
      extractMagisterApprovalEvent({
        phase: "result",
        name: "magister_send_agent_email",
        isError: false,
        result: pendingEnvelope("not_authorized"),
      }),
    ).toEqual({
      approval_id: approvalId,
      operation_id: operationId,
      state: "pending",
    });
  });

  it("rejects unrelated authorization errors", () => {
    expect(
      extractMagisterApprovalEvent({
        phase: "result",
        name: "magister_send_agent_email",
        isError: false,
        result: pendingEnvelope("forbidden"),
      }),
    ).toBeUndefined();
  });

  it("emits the one approval a script's queued steps are asked for with", () => {
    expect(
      extractMagisterApprovalEventFromToolEvent({
        phase: "update",
        name: "run_code",
        isError: false,
        partialResult: {
          content: [{ type: "text", text: JSON.stringify(pendingEnvelope()) }],
        },
      }),
    ).toEqual({
      approval_id: approvalId,
      operation_id: operationId,
      state: "pending",
    });
    // What the script printed comes back inside the run's own result, never as an envelope.
    expect(
      extractMagisterApprovalEvent({
        phase: "result",
        name: "run_code",
        isError: false,
        result: { ok: true, exit_code: 0, stdout: JSON.stringify(pendingEnvelope()) },
      }),
    ).toBeUndefined();
    expect(
      extractMagisterApprovalEvent({
        phase: "update",
        name: "run_code_2",
        isError: false,
        result: pendingEnvelope(),
      }),
    ).toBeUndefined();
  });

  it("rejects model-shaped tools and envelopes without inline presentation", () => {
    expect(
      extractMagisterApprovalEvent({
        phase: "result",
        name: "send_agent_email",
        isError: false,
        result: pendingEnvelope(),
      }),
    ).toBeUndefined();
    expect(
      extractMagisterApprovalEvent({
        phase: "result",
        name: "magister_send_agent_email",
        isError: false,
        result: {
          ...pendingEnvelope(),
          receipt: {
            ...pendingEnvelope().receipt,
            approval_presentation: "link_only",
          },
        },
      }),
    ).toBeUndefined();
  });
});
