import type { AssistantMessage } from "@mariozechner/pi-ai";
import { describe, expect, it } from "vitest";
import { createSubscribedSessionHarness } from "./pi-embedded-subscribe.e2e-harness.js";

const NOTE = "Google Search is paused. I'm checking the signups now.";

function message(text: string, tool?: string): AssistantMessage {
  return {
    role: "assistant",
    content: [
      ...(text ? [{ type: "text", text }] : []),
      ...(tool ? [{ type: "toolCall", id: `call_${tool}`, name: tool, arguments: {} }] : []),
    ],
    stopReason: tool ? "toolUse" : "stop",
  } as AssistantMessage;
}

describe("subscribeEmbeddedPiSession progress notes", () => {
  function run(messages: AssistantMessage[]) {
    const { emit, subscription } = createSubscribedSessionHarness({ runId: "run" });
    for (const msg of messages) {
      emit({ type: "message_start", message: msg });
      emit({ type: "message_end", message: msg });
    }
    return subscription;
  }

  it("marks a text beside a tool call that more tool calls followed, and no other", () => {
    const subscription = run([
      message("Answer to the first question."),
      message("", "exec"),
      message(NOTE, "run_code"),
      message("", "exec"),
      message("128 registrations, and one paid."),
    ]);

    expect(subscription.assistantTexts).toEqual([
      "Answer to the first question.",
      NOTE,
      "128 registrations, and one paid.",
    ]);
    expect([...subscription.progressNoteIndexes]).toEqual([1]);
  });

  it("does not mark the text beside the last tool call: it may be the answer", () => {
    const subscription = run([
      message("", "read"),
      message("Here is the post, ready to publish.", "write"),
      message("Saved to your Library. I kept it short; want a second version, or Tuesday at 9?"),
    ]);

    expect([...subscription.progressNoteIndexes]).toEqual([]);
  });
});
