import { describe, expect, it } from "vite-plus/test";

import { recoveryRedeployNote } from "./recoveryRedeploy.ts";

describe("recoveryRedeployNote", () => {
  it("explains what retrying deploys on a manual-deploy board with a target branch", () => {
    const note = recoveryRedeployNote({
      queued: [],
      covered: [],
      manual: [
        {
          clearedLabels: ["v3.0.0"],
          releaseLabel: "v3.0.0",
          branch: "main",
          shippedReleaseLabel: null,
          hasCommit: true,
        },
      ],
      refused: [],
    });
    expect(note).toBe(
      "This board deploys manually. Cleared the deploy alert for v3.0.0. Deploy when you are ready — retrying v3.0.0 deploys the current tip of main (including this fix), not the failed commit. If a tag for v3.0.0 was already published, deploy a newer release or use Deploy workspace instead.",
    );
  });

  it("handles branchless workspaces, multiple cleared releases, and a recovery that shipped its own release", () => {
    const branchless = recoveryRedeployNote({
      queued: [],
      covered: [],
      manual: [
        {
          clearedLabels: ["release 12345678", "release 87654321"],
          releaseLabel: "release 12345678",
          branch: null,
          shippedReleaseLabel: null,
          hasCommit: false,
        },
      ],
      refused: [],
    });
    expect(branchless).toBe(
      "This board deploys manually. Cleared the deploy alerts for release 12345678 and release 87654321. Deploy when you are ready — retrying release 12345678 deploys the current workspace HEAD, not the failed commit. If a tag for release 12345678 was already published, deploy a newer release or use Deploy workspace instead.",
    );

    const ownRelease = recoveryRedeployNote({
      queued: [],
      covered: [],
      manual: [
        {
          clearedLabels: ["v3.0.0"],
          releaseLabel: "v3.0.0",
          branch: "main",
          shippedReleaseLabel: "v3.0.1",
          hasCommit: true,
        },
      ],
      refused: [],
    });
    expect(ownRelease).toBe(
      "This board deploys manually. Cleared the deploy alert for v3.0.0. Deploy v3.0.1 when you are ready — it deploys the current tip of main (including this fix).",
    );
  });
});
