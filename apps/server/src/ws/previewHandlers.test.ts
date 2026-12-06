import { AuthAccessWriteScope, AuthStandardClientScopes } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import {
  canPublishPreviewTabMedia,
  clampPreviewAutomationHostPrivileges,
} from "./previewHandlers.ts";

describe("clampPreviewAutomationHostPrivileges", () => {
  it("strips environmentLocal and manageCredentials for non-local paired sessions", () => {
    const clamped = clampPreviewAutomationHostPrivileges(
      {
        clientId: "remote-client",
        environmentId: "env-1",
        environmentLocal: true,
        manageCredentials: true,
      },
      false,
    );

    assert.deepEqual(clamped, {
      clientId: "remote-client",
      environmentId: "env-1",
      environmentLocal: false,
      manageCredentials: false,
    });
  });

  it("strips spoofed environmentLocal even when manageCredentials is omitted", () => {
    const clamped = clampPreviewAutomationHostPrivileges(
      {
        clientId: "remote-client",
        environmentId: "env-1",
        environmentLocal: true,
      },
      false,
    );

    assert.equal(clamped.environmentLocal, false);
    assert.equal("manageCredentials" in clamped, false);
  });

  it("preserves environmentLocal and manageCredentials for the local desktop session", () => {
    const input = {
      clientId: "local-desktop",
      environmentId: "env-1",
      environmentLocal: true,
      manageCredentials: true,
    } as const;

    assert.strictEqual(clampPreviewAutomationHostPrivileges(input, true), input);
  });
});

describe("canPublishPreviewTabMedia", () => {
  it("allows local desktop sessions and admin sessions with an active media host stream", () => {
    assert.equal(
      canPublishPreviewTabMedia({
        isLocalDesktopSession: true,
        hasActiveMediaHostStream: false,
        sessionScopes: AuthStandardClientScopes,
      }),
      true,
    );
    assert.equal(
      canPublishPreviewTabMedia({
        isLocalDesktopSession: false,
        hasActiveMediaHostStream: true,
        sessionScopes: [...AuthStandardClientScopes, AuthAccessWriteScope],
      }),
      true,
    );
  });

  it("rejects standard remote clients and inactive non-local sessions", () => {
    assert.equal(
      canPublishPreviewTabMedia({
        isLocalDesktopSession: false,
        hasActiveMediaHostStream: true,
        sessionScopes: AuthStandardClientScopes,
      }),
      false,
    );
    assert.equal(
      canPublishPreviewTabMedia({
        isLocalDesktopSession: false,
        hasActiveMediaHostStream: false,
        sessionScopes: [...AuthStandardClientScopes, AuthAccessWriteScope],
      }),
      false,
    );
  });
});
