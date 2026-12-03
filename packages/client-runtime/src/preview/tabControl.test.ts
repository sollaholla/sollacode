import { PreviewTabId, type PreviewSessionSnapshot } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  formatPreviewHandBackActionLabel,
  formatPreviewTabLabel,
  takenOverPreviewTabs,
} from "./tabControl.ts";

function makeSession(overrides: Partial<PreviewSessionSnapshot> = {}): PreviewSessionSnapshot {
  return {
    threadId: "thread-1",
    tabId: PreviewTabId.make("tab-1"),
    navStatus: {
      _tag: "Success",
      url: "https://example.com/dashboard",
      title: "Acme Dashboard",
    },
    canGoBack: false,
    canGoForward: false,
    updatedAt: "2026-11-29T12:00:00.000Z",
    ...overrides,
  };
}

describe("preview tab hand-back helpers", () => {
  it("selects only tabs currently controlled by the user, newest first", () => {
    const older = makeSession({
      tabId: PreviewTabId.make("tab-1"),
      controller: "user",
      updatedAt: "2026-11-29T12:00:00.000Z",
    });
    const newer = makeSession({
      tabId: PreviewTabId.make("tab-2"),
      controller: "user",
      updatedAt: "2026-11-29T12:05:00.000Z",
    });
    const agentTab = makeSession({
      tabId: PreviewTabId.make("tab-3"),
      controller: "agent",
      updatedAt: "2026-11-29T12:06:00.000Z",
    });
    const idleTab = makeSession({
      tabId: PreviewTabId.make("tab-4"),
      updatedAt: "2026-11-29T12:07:00.000Z",
    });

    expect(takenOverPreviewTabs([older, agentTab, newer, idleTab]).map((tab) => tab.tabId)).toEqual(
      ["tab-2", "tab-1"],
    );
  });

  it("formats singular and plural hand-back action labels", () => {
    expect(formatPreviewHandBackActionLabel(1)).toBe("Hand back tab");
    expect(formatPreviewHandBackActionLabel(2)).toBe("Hand back 2 tabs");
    expect(formatPreviewHandBackActionLabel(3)).toBe("Hand back 3 tabs");
  });

  it("formats tab labels cleanly and never exposes IP addresses or email addresses", () => {
    expect(formatPreviewTabLabel(makeSession())).toBe("Acme Dashboard");
    expect(
      formatPreviewTabLabel(
        makeSession({
          navStatus: { _tag: "Success", url: "https://docs.example.com/guide", title: "" },
        }),
      ),
    ).toBe("docs.example.com");
    expect(
      formatPreviewTabLabel(
        makeSession({
          navStatus: { _tag: "Success", url: "http://192.168.1.42:8080/panel", title: "" },
        }),
      ),
    ).toBe("Browser tab");
    expect(
      formatPreviewTabLabel(
        makeSession({
          navStatus: {
            _tag: "Success",
            url: "https://mail.example.com",
            title: "Inbox — work@example.com",
          },
        }),
      ),
    ).toBe("mail.example.com");
    expect(
      formatPreviewTabLabel(
        makeSession({
          simulator: {
            platform: "ios",
            deviceId: "sim-1",
            deviceName: "iPhone 16 Pro",
            deviceKind: "phone",
          },
        }),
      ),
    ).toBe("iPhone 16 Pro");
  });
});
