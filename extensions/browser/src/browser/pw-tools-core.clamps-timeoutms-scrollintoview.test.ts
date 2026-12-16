import { describe, expect, it, vi } from "vitest";
import {
  installPwToolsCoreTestHooks,
  setPwToolsCoreCurrentPage,
  setPwToolsCoreCurrentRefLocator,
} from "./pw-tools-core.test-harness.js";

installPwToolsCoreTestHooks();
const mod = await import("./pw-tools-core.js");

describe("pw-tools-core", () => {
  it("clamps timeoutMs for scrollIntoView", async () => {
    const scrollIntoViewIfNeeded = vi.fn(async () => {});
    setPwToolsCoreCurrentRefLocator({ scrollIntoViewIfNeeded });
    setPwToolsCoreCurrentPage({});

    await mod.scrollIntoViewViaPlaywright({
      cdpUrl: "http://127.0.0.1:18792",
      targetId: "T1",
      ref: "1",
      timeoutMs: 50,
    });

    expect(scrollIntoViewIfNeeded).toHaveBeenCalledWith({ timeout: 500 });
  });
  it.each([
    {
      name: "strict mode violations for scrollIntoView",
      errorMessage: 'Error: strict mode violation: locator("aria-ref=1") resolved to 2 elements',
      expectedMessage: /Run a new snapshot/i,
    },
    {
      name: "not-visible timeouts for scrollIntoView",
      errorMessage: 'Timeout 5000ms exceeded. waiting for locator("aria-ref=1") to be visible',
      expectedMessage: /not found or not visible/i,
    },
  ])("rewrites $name", async ({ errorMessage, expectedMessage }) => {
    const scrollIntoViewIfNeeded = vi.fn(async () => {
      throw new Error(errorMessage);
    });
    setPwToolsCoreCurrentRefLocator({ scrollIntoViewIfNeeded });
    setPwToolsCoreCurrentPage({});

    await expect(
      mod.scrollIntoViewViaPlaywright({
        cdpUrl: "http://127.0.0.1:18792",
        targetId: "T1",
        ref: "1",
      }),
    ).rejects.toThrow(expectedMessage);
  });
  it.each([
    {
      name: "strict mode violations into snapshot hints",
      errorMessage: 'Error: strict mode violation: locator("aria-ref=1") resolved to 2 elements',
      expectedMessage: /Run a new snapshot/i,
    },
    {
      name: "not-visible timeouts into snapshot hints",
      errorMessage: 'Timeout 5000ms exceeded. waiting for locator("aria-ref=1") to be visible',
      expectedMessage: /not found or not visible/i,
    },
    {
      name: "bare locator timeouts into snapshot hints",
      errorMessage:
        "locator.click: Timeout 30000ms exceeded.\nCall log:\n  - waiting for locator('aria-ref=ax13')",
      expectedMessage: /not found or not visible/i,
    },
  ])("rewrites $name", async ({ errorMessage, expectedMessage }) => {
    const click = vi.fn(async () => {
      throw new Error(errorMessage);
    });
    setPwToolsCoreCurrentRefLocator({ click });
    setPwToolsCoreCurrentPage({ url: vi.fn(() => "https://example.com") });

    await expect(
      mod.clickViaPlaywright({
        cdpUrl: "http://127.0.0.1:18792",
        targetId: "T1",
        ref: "1",
      }),
    ).rejects.toThrow(expectedMessage);
  });
  /** A click timeout as Playwright writes it: the locator resolved, then its checks failed. */
  const resolvedThen = (...lines: string[]) =>
    [
      "locator.click: Timeout 8000ms exceeded.",
      "Call log:",
      "  - waiting for locator('aria-ref=e12')",
      '    - locator resolved to <button type="submit" class="btn">Save</button>',
      "  - attempting click action",
      "    2 × waiting for element to be visible, enabled and stable",
      ...lines.map((line) => `      - ${line}`),
      "    - retrying click action",
    ].join("\n");

  it.each([
    {
      name: "a covered element",
      errorMessage: resolvedThen(
        "element is visible, enabled and stable",
        "scrolling into view if needed",
        "done scrolling",
        '<div class="cookie-consent">…</div> intercepts pointer events',
      ),
      expectedMessage: /not interactable: another element covers it, <div class="cookie-consent">/,
    },
    {
      name: "a moving element",
      errorMessage: resolvedThen("element is not stable"),
      expectedMessage: /not interactable: it is still moving/,
    },
    {
      name: "an element outside the viewport",
      errorMessage: resolvedThen("element is outside of the viewport"),
      expectedMessage: /not interactable: it is outside the viewport/,
    },
    {
      name: "an element that never became actionable",
      errorMessage: resolvedThen(),
      expectedMessage: /not interactable: it did not become visible, enabled and stable in time/,
    },
  ])(
    "tells the agent $name was found but could not be clicked",
    async ({ errorMessage, expectedMessage }) => {
      // Magister fork. Before: "not found or not visible. Run a new snapshot", so
      // the agent re-snapshotted, retried the same element and tripped the
      // RECOVERY REQUIRED guard (2026-12-16).
      const click = vi.fn(async () => {
        throw new Error(errorMessage);
      });
      setPwToolsCoreCurrentRefLocator({ click });
      setPwToolsCoreCurrentPage({ url: vi.fn(() => "https://example.com") });

      const clicked = mod.clickViaPlaywright({
        cdpUrl: "http://127.0.0.1:18792",
        targetId: "T1",
        ref: "e12",
      });

      await expect(clicked).rejects.toThrow(expectedMessage);
      await expect(clicked).rejects.not.toThrow(/not found|Run a new snapshot/);
    },
  );

  it.each([
    {
      name: "an element replaced as the page changed",
      errorMessage: resolvedThen("element was detached from the DOM, retrying").replace(
        "    - retrying click action",
        "  - waiting for locator('aria-ref=e12')",
      ),
      expectedMessage: /no longer on the page.*Run a new snapshot/,
    },
    {
      name: "an element hidden again after it was found again",
      errorMessage: resolvedThen(
        "element was detached from the DOM, retrying",
        "locator resolved to <button>Save</button>",
        "element is not visible",
      ),
      expectedMessage: /not interactable: it is hidden/,
    },
    {
      name: "a select with no such option",
      errorMessage: resolvedThen("did not find some options"),
      expectedMessage: /has no option matching that value/,
    },
  ])("tells the agent about $name", async ({ errorMessage, expectedMessage }) => {
    const click = vi.fn(async () => {
      throw new Error(errorMessage);
    });
    setPwToolsCoreCurrentRefLocator({ click });
    setPwToolsCoreCurrentPage({ url: vi.fn(() => "https://example.com") });

    await expect(
      mod.clickViaPlaywright({ cdpUrl: "http://127.0.0.1:18792", targetId: "T1", ref: "e12" }),
    ).rejects.toThrow(expectedMessage);
  });

  it("reads Playwright's status lines, never the text the call carried", async () => {
    // The first line names the call, and with it what was being typed.
    const fill = vi.fn(async () => {
      throw new Error(
        [
          'locator.fill: Timeout 8000ms exceeded. fill("the button is not visible, not enabled")',
          "Call log:",
          "  - waiting for locator('aria-ref=e12')",
          '    - locator resolved to <input value="element is not stable">',
          "    - waiting for element to be visible, enabled and editable",
          "      - element is not editable",
        ].join("\n"),
      );
    });
    setPwToolsCoreCurrentRefLocator({ fill });
    setPwToolsCoreCurrentPage({ url: vi.fn(() => "https://example.com") });

    await expect(
      mod.typeViaPlaywright({
        cdpUrl: "http://127.0.0.1:18792",
        targetId: "T1",
        ref: "e12",
        text: "x",
      }),
    ).rejects.toThrow(/not interactable: it is read-only\./);
  });

  it("says slow typing that stopped partway may have left part of the text", async () => {
    const click = vi.fn(async () => {});
    const type = vi.fn(async () => {
      throw new Error("locator.type: Timeout 8000ms exceeded.");
    });
    setPwToolsCoreCurrentRefLocator({ click, type });
    setPwToolsCoreCurrentPage({ url: vi.fn(() => "https://example.com") });

    const typed = mod.typeViaPlaywright({
      cdpUrl: "http://127.0.0.1:18792",
      targetId: "T1",
      ref: "e12",
      text: "a long description",
      slowly: true,
    });

    await expect(typed).rejects.toThrow(
      /may now hold part of the text\. Type it again without slowly/,
    );
    await expect(typed).rejects.not.toThrow(/not found|not interactable/);
  });

  it("rewrites covered/hidden errors into interactable hints", async () => {
    const click = vi.fn(async () => {
      throw new Error(
        "Element is not receiving pointer events because another element intercepts pointer events",
      );
    });
    setPwToolsCoreCurrentRefLocator({ click });
    setPwToolsCoreCurrentPage({ url: vi.fn(() => "https://example.com") });

    await expect(
      mod.clickViaPlaywright({
        cdpUrl: "http://127.0.0.1:18792",
        targetId: "T1",
        ref: "1",
      }),
    ).rejects.toThrow(/not interactable/i);
  });
});
