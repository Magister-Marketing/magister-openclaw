import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it } from "vitest";
import { createOpenAICompletionsTransportStreamFn } from "./openai-transport-stream.js";

let server: http.Server | undefined;
afterEach(() => server?.close());

/** A model that says a word every 20 ms until it is hung up on (or 10 s pass). */
async function slowModel(): Promise<{ baseUrl: string; hungUp: Promise<void> }> {
  let sawClose = () => {};
  const hungUp = new Promise<void>((resolve) => {
    sawClose = resolve;
  });
  server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    let words = 0;
    const timer = setInterval(() => {
      words += 1;
      const choice = { index: 0, delta: { content: "word " }, finish_reason: null };
      res.write(
        `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [choice] })}\n\n`,
      );
      if (words === 500) {
        res.end("data: [DONE]\n\n");
      }
    }, 20);
    res.on("close", () => {
      clearInterval(timer);
      sawClose();
    });
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, hungUp };
}

// Every machine sets a provider time limit. With one, a Stop used to leave the
// model writing to its end, and the chat's next message waiting behind it.
it.each([undefined, 600_000])("a stop ends the model call (time limit: %s)", async (limit) => {
  const { baseUrl, hungUp } = await slowModel();
  const model = {
    id: "m",
    name: "m",
    api: "openai-completions",
    provider: "magister-gateway",
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 1_000,
    request: { allowPrivateNetwork: true },
    ...(limit ? { requestTimeoutMs: limit } : {}),
  };
  const stop = new AbortController();
  const stream = await createOpenAICompletionsTransportStreamFn()(
    model as never,
    { messages: [{ role: "user", content: "hi", timestamp: 1 }] } as never,
    { apiKey: "x", signal: stop.signal } as never,
  );

  let heard = 0;
  let last: { type: string; reason?: string } | undefined;
  for await (const event of stream) {
    last = event as typeof last;
    heard += 1;
    if (heard === 5) {
      stop.abort();
    }
  }

  expect(last).toMatchObject({ type: "error", reason: "aborted" });
  expect(heard).toBeLessThan(20);
  await hungUp;
});
