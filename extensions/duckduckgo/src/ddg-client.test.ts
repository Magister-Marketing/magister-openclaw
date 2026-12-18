import { describe, expect, it, vi } from "vitest";

const { withTrustedWebSearchEndpoint } = vi.hoisted(() => ({
  withTrustedWebSearchEndpoint: vi.fn(async (_params: { timeoutSeconds: number }) => []),
}));

vi.mock("openclaw/plugin-sdk/provider-web-search", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/provider-web-search")>()),
  withTrustedWebSearchEndpoint,
}));

describe("duckduckgo client", () => {
  it("gives up after a few seconds by default, so a refused fetch fails fast", async () => {
    // A normal DuckDuckGo answer from a Fly host takes under a second
    // (0.6-0.8 s measured 2026-12-17). Where DuckDuckGo refuses a host, the
    // old 20 s default made every fallback search hang that long.
    const { runDuckDuckGoSearch } = await import("./ddg-client.js");
    await runDuckDuckGoSearch({ query: "fail fast default timeout" });

    expect(withTrustedWebSearchEndpoint).toHaveBeenCalledTimes(1);
    expect(withTrustedWebSearchEndpoint.mock.calls[0]?.[0].timeoutSeconds).toBe(5);
  });

  it("still honours an explicit timeout", async () => {
    withTrustedWebSearchEndpoint.mockClear();
    const { runDuckDuckGoSearch } = await import("./ddg-client.js");
    await runDuckDuckGoSearch({ query: "explicit timeout", timeoutSeconds: 12 });

    expect(withTrustedWebSearchEndpoint.mock.calls[0]?.[0].timeoutSeconds).toBe(12);
  });
});
