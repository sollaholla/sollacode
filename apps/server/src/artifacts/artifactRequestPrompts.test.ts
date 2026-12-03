import { ThreadArtifactId, ThreadArtifactKey } from "@t3tools/contracts";
import { parseArtifactRequestPrompt } from "@t3tools/shared/artifactRequestPrompt";
import { automaticMessageChip } from "@t3tools/shared/automaticMessages";
import { describe, expect, it } from "vite-plus/test";

import {
  buildArtifactCreateRequestPrompt,
  buildArtifactRevisionRequestPrompt,
  derivePendingArtifactKey,
  derivePendingArtifactTitle,
} from "./artifactRequestPrompts.ts";

describe("artifactRequestPrompts", () => {
  it("uses an explicit requested title when provided and falls back to a concise derived title", () => {
    expect(
      derivePendingArtifactTitle("  Quarterly email graph  ", "Build a chart of recent updates"),
    ).toBe("Quarterly email graph");

    expect(
      derivePendingArtifactTitle(
        "   ",
        "A graph of the most recent emails containing quarterly updates\nWith details",
      ),
    ).toBe("A graph of the most recent emails containing quarterly updates…");

    expect(derivePendingArtifactTitle(null, "Recent email graph")).toBe("Recent email graph");
  });

  it("derives valid stable artifact keys from the title or description", () => {
    const key = derivePendingArtifactKey(
      "Q4 Email Volume & Latency!",
      "Ignored when title is present",
      "abcdef123456",
    );
    expect(key).toMatch(/^[a-z0-9][a-z0-9._-]{0,127}$/);
    expect(key).toContain("q4-email-volume-latency");
    expect(key).toContain("abcdef123456");
  });

  it("instructs the agent to finish prerequisite work first and assign a title when blank", () => {
    const prompt = buildArtifactCreateRequestPrompt({
      artifactId: ThreadArtifactId.make("artifact-req-1"),
      key: ThreadArtifactKey.make("requested-email-graph-12345678"),
      description: "A graph of the most recent emails containing quarterly updates",
      requestedTitle: null,
    });
    expect(prompt).toContain("artifact-req-1");
    expect(prompt).toContain("requested-email-graph-12345678");
    expect(prompt).toContain("is not finished yet, finish that work first");
    expect(prompt).toContain("assigning a clear, concise `title`");
    expect(prompt).toContain("A graph of the most recent emails containing quarterly updates");
  });

  it("builds a targeted revision prompt referencing the existing artifact and revision", () => {
    const prompt = buildArtifactRevisionRequestPrompt({
      artifactId: ThreadArtifactId.make("artifact-existing-1"),
      key: ThreadArtifactKey.make("email-graph"),
      currentTitle: "Email Graph",
      currentRevision: 2,
      kind: "web",
      description: "Add a 30-day rolling average line",
      requestedTitle: "Email Trends (30-Day)",
    });
    expect(prompt).toContain("artifact-existing-1");
    expect(prompt).toContain("email-graph");
    expect(prompt).toContain("revision 2");
    expect(prompt).toContain('kind: "web"');
    expect(prompt).toContain("Email Trends (30-Day)");
    expect(prompt).toContain("Add a 30-day rolling average line");
  });

  it("round-trips through the shared parser and collapses to automatic message chips", () => {
    const createPrompt = buildArtifactCreateRequestPrompt({
      artifactId: ThreadArtifactId.make("artifact-roundtrip-1"),
      key: ThreadArtifactKey.make("latency-overview-1111"),
      description: "Latency overview across environments",
      requestedTitle: null,
    });
    expect(parseArtifactRequestPrompt(createPrompt)).toEqual({
      kind: "create",
      requestedTitle: null,
      description: "Latency overview across environments",
      artifactId: "artifact-roundtrip-1",
      key: "latency-overview-1111",
    });
    expect(automaticMessageChip({ id: "msg-1", text: createPrompt })).toEqual({
      kind: "artifact-request",
      label: "New artifact: Latency overview across environments",
    });

    const revisePrompt = buildArtifactRevisionRequestPrompt({
      artifactId: ThreadArtifactId.make("artifact-roundtrip-1"),
      key: ThreadArtifactKey.make("latency-overview-1111"),
      currentTitle: "Latency Overview",
      currentRevision: 1,
      kind: "web",
      description: "Highlight p99 spikes",
      requestedTitle: "Latency Overview (p99)",
    });
    expect(parseArtifactRequestPrompt(revisePrompt)).toEqual({
      kind: "revise",
      currentTitle: "Latency Overview",
      currentRevision: 1,
      artifactKind: "web",
      requestedTitle: "Latency Overview (p99)",
      description: "Highlight p99 spikes",
      artifactId: "artifact-roundtrip-1",
      key: "latency-overview-1111",
    });
    expect(automaticMessageChip({ id: "msg-2", text: revisePrompt })).toEqual({
      kind: "artifact-revision",
      label: "Revise artifact: Latency Overview · Highlight p99 spikes",
    });
  });
});
