import { describe, expect, it } from "vitest";
import { checkpointRunErrorFromText, classifyCheckpointFailure } from "./checkpoint-failure.js";

const withFields = (message: string, fields: Record<string, unknown>) =>
  Object.assign(new Error(message), fields);

describe("checkpoint failure classification", () => {
  it.each<[string, Error]>([
    ["a 429", withFields("Too many requests", { status: 429 })],
    ["a 500", withFields("Internal error", { status: 500 })],
    ["a 503", withFields("Unavailable", { status: 503 })],
    ["a refused connection", withFields("connect failed", { code: "ECONNREFUSED" })],
    ["a runner failover error", withFields("x", { name: "FailoverError", reason: "overloaded" })],
    [
      "a 5xx the runner could not name",
      withFields("x", { name: "FailoverError", reason: "unknown", status: 500 }),
    ],
    ["a refused login", withFields("Unauthorized", { status: 401 })],
    ["a provider's billing failure", withFields("Payment required", { status: 402 })],
    ["a missing model", withFields("Not found", { status: 404 })],
    ["a restart", withFields("draining", { name: "GatewayDrainingError" })],
    ...[
      "Request timed out before a response was generated.",
      "The model did not produce a response before the model idle timeout.",
      "The provider returned an HTML error page instead of an API response. Retry in a moment.",
      "LLM request failed: connection refused by the provider endpoint.",
      "LLM request failed: network connection was interrupted.",
      "LLM request failed: DNS lookup for the provider endpoint failed.",
      "LLM request failed: the provider endpoint is unreachable from this host.",
    ].map((text): [string, Error] => [text, checkpointRunErrorFromText(text)]),
  ])("retries through %s", (_name, error) => {
    expect(classifyCheckpointFailure(error).transient).toBe(true);
  });

  it.each<[string, Error]>([
    ["invalid_output", new Error("checkpoint_summary_invalid")],
    ["format", withFields("Bad request", { status: 400 })],
    ["content_refused", checkpointRunErrorFromText("Provider finish_reason: content_filter")],
    ["unclassified", new Error("something else")],
  ])("keeps the small limit for %s", (kind, error) => {
    expect(classifyCheckpointFailure(error)).toEqual({ kind, transient: false });
  });

  // Word for word what the LLM proxy answers and the runner passes on.
  it.each([
    "402 Monthly budget exceeded",
    "402 Free trial budget exhausted",
    "402 Overage limit exceeded",
    "402 Trial credits used",
    "402 Workflow run spend cap reached",
    "402 Magister's agent needs an active plan and a brand with its own workspace.",
    "402 Magister's agent comes with the Agent plan in the Shopify app.",
    "402 Acme reached its monthly credit cap of 5,000 credits: it has used 5,001 this billing period.",
  ])("reads the Gateway's own refusal: %s", (text) => {
    const refusal = { kind: "billing", transient: true, refusedByGateway: true };
    expect(classifyCheckpointFailure(checkpointRunErrorFromText(text))).toEqual(refusal);
    expect(classifyCheckpointFailure(new Error(text))).toEqual(refusal);
  });

  it("still reports a provider's own billing failure", () => {
    const text =
      "⚠️ magister-gateway returned a billing error — your API key has run out of credits or has an insufficient balance.";
    expect(classifyCheckpointFailure(checkpointRunErrorFromText(text))).toEqual({
      kind: "billing",
      transient: true,
    });
  });
});
