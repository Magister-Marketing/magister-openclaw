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
  it("marks the text of a message that also called tools, and no other", () => {
    const { emit, subscription } = createSubscribedSessionHarness({ runId: "run" });
    for (const msg of [
      message("Answer to the first question."),
      message("", "exec"),
      message(NOTE, "run_code"),
      message("128 registrations, and one paid."),
    ]) {
      emit({ type: "message_start", message: msg });
      emit({ type: "message_end", message: msg });
    }

    expect(subscription.assistantTexts).toEqual([
      "Answer to the first question.",
      NOTE,
      "128 registrations, and one paid.",
    ]);
    expect([...subscription.progressNoteIndexes]).toEqual([1]);
  });
});
