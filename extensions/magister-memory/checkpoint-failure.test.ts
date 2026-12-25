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
    ["a restart", withFields("draining", { name: "GatewayDrainingError" })],
    ...[
      "Request timed out before a response was generated.",
      "The model did not produce a response before the model idle timeout.",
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
    ["billing", withFields("Payment required", { status: 402 })],
    ["unclassified", checkpointRunErrorFromText("Provider finish_reason: content_filter")],
  ])("keeps the small limit for %s", (kind, error) => {
    expect(classifyCheckpointFailure(error)).toEqual({ kind, transient: false });
  });
});
