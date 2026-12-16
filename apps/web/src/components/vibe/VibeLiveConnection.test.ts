import { describe, expect, it } from "vite-plus/test";

import { vibeConnectionCopy } from "./VibeLiveConnection";

const base = {
  hostLabel: "Windows PC",
  keepsDropping: false,
  view: "board" as const,
};

describe("vibeConnectionCopy", () => {
  it("names the computer while reconnecting, and says when the link keeps dropping", () => {
    expect(vibeConnectionCopy({ ...base, status: "unreachable", phase: "reconnecting" })).toEqual({
      title: "Reconnecting to Windows PC…",
      description: "The board loads as soon as Windows PC is reachable again.",
    });
    expect(
      vibeConnectionCopy({
        ...base,
        status: "unreachable",
        phase: "connected",
        keepsDropping: true,
      }).description,
    ).toBe(
      "The connection to Windows PC keeps dropping. The board loads as soon as the link holds.",
    );
  });

  it("describes a board kept on screen and the overview's statuses in their own words", () => {
    expect(
      vibeConnectionCopy({ ...base, status: "stale", phase: "reconnecting" }).description,
    ).toBe(
      "Showing the board as it was when the connection dropped. It updates as soon as Windows PC is reachable again.",
    );
    expect(
      vibeConnectionCopy({ ...base, view: "overview", status: "unreachable", phase: "connecting" })
        .description,
    ).toBe("Board statuses load as soon as Windows PC is reachable again.");
    expect(
      vibeConnectionCopy({ ...base, view: "overview", status: "updated", phase: "connected" }),
    ).toEqual({
      title: "Up to date",
      description: "Reconnected to Windows PC; statuses are current again.",
    });
  });

  it("covers offline, failed and unregistered environments", () => {
    expect(vibeConnectionCopy({ ...base, status: "unreachable", phase: "offline" }).title).toBe(
      "You are offline",
    );
    expect(vibeConnectionCopy({ ...base, status: "unreachable", phase: "error" }).title).toBe(
      "Couldn't connect to Windows PC",
    );
    expect(
      vibeConnectionCopy({ ...base, hostLabel: null, status: "unreachable", phase: null }).title,
    ).toBe("Can't reach this computer");
  });
});
