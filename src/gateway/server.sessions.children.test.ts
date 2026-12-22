import { afterEach, expect, test, vi } from "vitest";
import {
  addSubagentRunForTests,
  listSubagentRunsForController,
  resetSubagentRegistryForTests,
} from "../agents/subagent-registry.js";
import { rpcReq, writeSessionStore } from "./test-helpers.js";
import {
  sessionCleanupMocks,
  sessionStoreEntry,
  setupGatewaySessionsTestHarness,
} from "./test/server-sessions.test-helpers.js";

const { createSessionStoreDir, openClient } = setupGatewaySessionsTestHarness();

afterEach(() => {
  resetSubagentRegistryForTests({ persist: false });
});

function child(runId: string, requesterSessionKey: string, endedAt?: number) {
  addSubagentRunForTests({
    runId,
    childSessionKey: `agent:main:subagent:${runId}`,
    controllerSessionKey: requesterSessionKey,
    requesterSessionKey,
    requesterDisplayKey: "chat",
    task: runId,
    cleanup: "keep",
    createdAt: Date.now() - 1_000,
    endedAt,
  });
}

// The Gateway's chats keep their key as it was first sent: the first chat of a
// brand has the older, agent-less form.
test.each(["agent:main:webchat:chat-1", "audit_kickoff:7a062b7d"])(
  "sessions.children counts a chat's running children, and stops only those (%s)",
  async (CHAT) => {
    await createSessionStoreDir();
    await writeSessionStore({ entries: { [CHAT]: sessionStoreEntry("sess-chat-1") } });
    child("one", CHAT);
    child("two", CHAT);
    child("done", CHAT, Date.now());
    child("other", "agent:main:webchat:chat-2");
    const { ws } = await openClient();

    const asked = await rpcReq(ws, "sessions.children", { key: CHAT });
    expect(asked.payload).toEqual({ ok: true, running: 2, stopped: 0 });

    // The shared harness replaces the stop; this test is about the real one.
    const real = await vi.importActual<typeof import("../auto-reply/reply/abort.js")>(
      "../auto-reply/reply/abort.js",
    );
    sessionCleanupMocks.stopSubagentsForRequester.mockImplementationOnce(
      real.stopSubagentsForRequester as never,
    );
    const stopped = await rpcReq(ws, "sessions.children", { key: CHAT, stop: true });
    expect(stopped.payload).toEqual({ ok: true, running: 0, stopped: 2 });
    expect(
      listSubagentRunsForController("agent:main:webchat:chat-2").filter((run) => !run.endedAt),
    ).toHaveLength(1);
    ws.close();
  },
);
