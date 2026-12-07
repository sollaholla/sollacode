import type { Session } from "electron";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  isAppTabAudioCapture,
  makeBrowserSessionInstrumentation,
} from "./browserSessionInstrumentation.ts";

describe("browserSessionInstrumentation permissions", () => {
  it("allows only clipboard-sanitized-write and app tab audio capture while denying clipboard-read, geolocation, and notifications", () => {
    let requestHandler:
      | ((
          wc: unknown,
          permission: string,
          callback: (granted: boolean) => void,
          details: unknown,
        ) => void)
      | null = null;
    let checkHandler: ((wc: unknown, permission: string) => boolean) | null = null;

    const fakeSession = {
      setPermissionRequestHandler: vi.fn((fn) => {
        requestHandler = fn;
      }),
      setPermissionCheckHandler: vi.fn((fn) => {
        checkHandler = fn;
      }),
    } as unknown as Session;

    const instrumentation = makeBrowserSessionInstrumentation({
      runFork: () => undefined,
    });
    instrumentation.attach(fakeSession);

    expect(requestHandler).not.toBeNull();
    expect(checkHandler).not.toBeNull();

    const askRequest = (permission: string, details: unknown = {}) => {
      let granted: boolean | null = null;
      requestHandler!(
        null,
        permission,
        (result) => {
          granted = result;
        },
        details,
      );
      return granted;
    };

    expect(askRequest("clipboard-sanitized-write")).toBe(true);
    expect(checkHandler!(null, "clipboard-sanitized-write")).toBe(true);

    for (const denied of ["clipboard-read", "geolocation", "notifications", "media", "midi"]) {
      expect(askRequest(denied, { securityOrigin: "https://untrusted.example" })).toBe(false);
      expect(checkHandler!(null, denied)).toBe(false);
    }

    expect(
      askRequest("media", {
        securityOrigin: "sollacode://app/",
        mediaTypes: ["audio"],
      }),
    ).toBe(true);
    expect(
      isAppTabAudioCapture("media", {
        securityOrigin: "https://untrusted.example",
        mediaTypes: ["audio"],
      }),
    ).toBe(false);
  });
});
