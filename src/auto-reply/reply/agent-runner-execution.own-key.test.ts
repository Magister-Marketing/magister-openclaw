import { describe, expect, it } from "vitest";
import { FailoverError } from "../../agents/failover-error.js";
import { formatAssistantErrorText } from "../../agents/pi-embedded-helpers.js";
import { makeAssistantMessageFixture } from "../../agents/test-helpers/assistant-message-fixtures.js";
import type { TemplateContext } from "../templating.js";
import { buildKnownAgentRunFailureReplyPayload } from "./agent-runner-execution.js";

// The Gateway's text, word for word (gateway/app/routes/llm_proxy.py, provider_error_message).
const CREDIT =
  "Your organization's own Anthropic API key was refused by Anthropic (out of credit or quota) while running anthropic/claude-sonnet-5-6. This is your Anthropic account, not your Magister credit. Magister has paused that key, so your next message uses your Magister plan credits. To use your own key again, update it in Settings > API keys.";
const REVOKED =
  "Your organization's own OpenAI API key was refused by OpenAI (HTTP 401) while running openai/gpt-6.2-sol. This is your OpenAI account, not your Magister credit. Check that key and its billing in Settings > API keys.";

describe("a refused customer key in Slack", () => {
  it.each([
    [
      CREDIT,
      " Anthropic said: Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
    ],
    [REVOKED, " OpenAI said: Incorrect API key provided."],
  ])("is told in the channel and in a direct message", (sentence, quote) => {
    const errorMessage = `400 ${sentence}${quote}`;
    const formatted = formatAssistantErrorText(
      makeAssistantMessageFixture({ errorMessage, content: [] }),
      { provider: "magister-gateway" },
    );
    expect(formatted).toBe(`⚠️ ${sentence}`);
    const err = new FailoverError(formatted ?? "", {
      reason: "billing",
      provider: "magister-gateway",
      model: "m",
    });
    for (const ChatType of ["channel", "direct"]) {
      const reply = buildKnownAgentRunFailureReplyPayload({
        err,
        sessionCtx: { Provider: "slack", Surface: "slack", ChatType } as TemplateContext,
        resolvedVerboseLevel: "off",
      });
      expect(reply?.text).toBe(`⚠️ ${sentence}`);
    }
  });
});
