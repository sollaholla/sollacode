import { describe, expect, it } from "vite-plus/test";

import {
  composerQueryLooksLikePath,
  formatEnvironmentReferenceDetail,
  orderComposerMentionItems,
  searchComposerReferenceChats,
  searchComposerReferenceEnvironments,
  searchComposerReferenceProjects,
} from "./composerReferenceSearch";

const chat = (id: string, title: string, at: string, extra: Record<string, unknown> = {}) => ({
  environmentId: "env-a",
  id,
  projectId: "project-1",
  title,
  updatedAt: at,
  latestUserMessageAt: at,
  archivedAt: null,
  ...extra,
});

const chats = [
  chat("t1", "Orbit api rate limits", "2026-11-10T00:00:00.000Z"),
  chat("t2", "Lumen dashboard polish", "2026-11-12T00:00:00.000Z"),
  chat("t3", "Fix the orbit renderer", "2026-11-14T00:00:00.000Z"),
  chat("t4", "Reorbital mechanics notes", "2026-11-15T00:00:00.000Z"),
  chat("t5", "Archived orbit idea", "2026-11-16T00:00:00.000Z", {
    archivedAt: "2026-11-16T01:00:00.000Z",
  }),
  chat("t6", "Orbit side helper", "2026-11-16T00:00:00.000Z", { isSideChat: true }),
  chat("t7", "Orbit in the orchestrator", "2026-11-16T00:00:00.000Z", { projectId: "hidden" }),
];

const search = (query: string, currentId: string | null = null) =>
  searchComposerReferenceChats({
    chats,
    query,
    currentThread: currentId ? { environmentId: "env-a", id: currentId } : null,
    isHiddenProject: (_environmentId, projectId) => projectId === "hidden",
  }).map((match) => match.candidate.id);

describe("searchComposerReferenceChats", () => {
  it("ranks a title prefix, then a word prefix, then a match inside a word", () => {
    expect(search("orbit")).toEqual(["t1", "t3", "t4"]);
  });

  it("lists the most recent chats for a bare @", () => {
    expect(search("")).toEqual(["t4", "t3", "t2", "t1"]);
  });

  it("leaves out the current, archived, side and hidden-project chats", () => {
    expect(search("orbit", "t1")).toEqual(["t3", "t4"]);
  });

  it("matches regardless of case and caps the list", () => {
    expect(search("LUMEN")).toEqual(["t2"]);
    expect(
      searchComposerReferenceChats({
        chats,
        query: "",
        currentThread: null,
        isHiddenProject: () => false,
        limit: 2,
      }),
    ).toHaveLength(2);
  });
});

describe("searchComposerReferenceProjects", () => {
  it("matches project titles", () => {
    const projects = [
      { environmentId: "env-a", id: "p1", title: "Lumen", workspaceRoot: "/w/lumen" },
      { environmentId: "env-a", id: "p2", title: "Orbit API", workspaceRoot: "/w/orbit" },
    ];
    expect(
      searchComposerReferenceProjects({ projects, query: "orb" }).map((m) => m.candidate.id),
    ).toEqual(["p2"]);
  });
});

describe("composerQueryLooksLikePath", () => {
  it("reads slashes and dots as a file search", () => {
    expect(composerQueryLooksLikePath("src/comp")).toBe(true);
    expect(composerQueryLooksLikePath("main.ts")).toBe(true);
    expect(composerQueryLooksLikePath("orbit")).toBe(false);
  });
});

describe("searchComposerReferenceEnvironments", () => {
  const environments = [
    {
      id: "env-studio",
      label: "Studio Mac",
      aliases: ["macOS", "this computer", "local"],
      isCurrent: true,
      isConnected: true,
    },
    {
      id: "env-acorn",
      label: "Acorn's Computer",
      aliases: ["Windows"],
      isCurrent: false,
      isConnected: true,
    },
    {
      id: "env-linux",
      label: "Build Linux",
      aliases: ["Linux"],
      isCurrent: false,
      isConnected: false,
    },
  ];

  it("matches space-free and punctuation-free queries like @StudioMac and @AcornsComputer", () => {
    expect(
      searchComposerReferenceEnvironments({ environments, query: "StudioMac" }).map(
        (m) => m.candidate.id,
      ),
    ).toEqual(["env-studio"]);
    expect(
      searchComposerReferenceEnvironments({ environments, query: "AcornsComputer" }).map(
        (m) => m.candidate.id,
      ),
    ).toEqual(["env-acorn"]);
  });

  it("ranks connected and current environments ahead of offline ones on bare @", () => {
    expect(
      searchComposerReferenceEnvironments({ environments, query: "" }).map((m) => m.candidate.id),
    ).toEqual(["env-studio", "env-acorn", "env-linux"]);
  });

  it("matches OS aliases without outranking direct label matches", () => {
    expect(
      searchComposerReferenceEnvironments({ environments, query: "macOS" }).map(
        (m) => m.candidate.id,
      ),
    ).toEqual(["env-studio"]);
  });

  it("promotes the best-ranked reference section on non-empty queries", () => {
    expect(
      orderComposerMentionItems({
        query: "StudioMac",
        chats: [{ item: "chat:weak", rank: 4 }],
        projects: [],
        environments: [{ item: "env:studio", rank: 3 }],
        files: ["file:readme"],
      }),
    ).toEqual(["env:studio", "chat:weak", "file:readme"]);

    expect(
      orderComposerMentionItems({
        query: "src/app.ts",
        chats: [{ item: "chat:1", rank: 2 }],
        projects: [],
        environments: [{ item: "env:studio", rank: 1 }],
        files: ["file:src/app.ts"],
      }),
    ).toEqual(["file:src/app.ts", "env:studio", "chat:1"]);
  });

  it("formats privacy-safe environment descriptions without hostnames or IPs", () => {
    expect(
      formatEnvironmentReferenceDetail({
        isCurrent: true,
        platformOs: "darwin",
        phase: "connected",
      }),
    ).toBe("This computer · macOS");
    expect(
      formatEnvironmentReferenceDetail({
        isCurrent: false,
        platformOs: "linux",
        phase: "connected",
      }),
    ).toBe("Linux · Connected");
    expect(
      formatEnvironmentReferenceDetail({
        isCurrent: false,
        platformOs: "windows",
        phase: "offline",
      }),
    ).toBe("Windows · Offline");
  });
});
