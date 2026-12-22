import { beforeEach, describe, expect, it, vi } from "vitest";

const stopSubagentsForRequester = vi.hoisted(() => vi.fn(() => ({ stopped: 0 })));
vi.mock("../auto-reply/reply/abort.js", () => ({ stopSubagentsForRequester }));
vi.mock("../config/config.js", () => ({ getRuntimeConfig: () => ({}) }));

const { runTurnWithHelpers } = await import("./turn-helpers.js");
const KEY = "agent:main:chat-1";

describe("a turn and the child agents working for it", () => {
  beforeEach(() => {
    stopSubagentsForRequester.mockReset().mockReturnValue({ stopped: 0 });
  });

  it("leaves the children of a turn that ended by itself, even if the signal fires later", async () => {
    const controller = new AbortController();
    await expect(runTurnWithHelpers(KEY, controller.signal, async () => "done")).resolves.toBe(
      "done",
    );
    controller.abort();
    expect(stopSubagentsForRequester).not.toHaveBeenCalled();
  });

  it("stops them at once, and again when the turn has settled", async () => {
    const controller = new AbortController();
    let settle = () => {};
    const turn = runTurnWithHelpers(
      KEY,
      controller.signal,
      () => new Promise<void>((resolve) => (settle = resolve)),
    );
    controller.abort();
    expect(stopSubagentsForRequester).toHaveBeenCalledTimes(1);
    settle();
    await turn;
    expect(stopSubagentsForRequester).toHaveBeenCalledTimes(2);
    expect(stopSubagentsForRequester).toHaveBeenCalledWith({
      cfg: {},
      requesterSessionKey: KEY,
      startedSince: expect.any(Number),
    });
  });

  it("keeps the turn's own error when the children cannot be stopped", async () => {
    stopSubagentsForRequester.mockImplementation(() => {
      throw new Error("registry unavailable");
    });
    const controller = new AbortController();
    await expect(
      runTurnWithHelpers(KEY, controller.signal, async () => {
        controller.abort();
        throw new Error("Operation aborted");
      }),
    ).rejects.toThrow("Operation aborted");
  });
});
