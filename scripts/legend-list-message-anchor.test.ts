// @effect-diagnostics nodeBuiltinImport:off - Exercises the installed list runtime as a fixture.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

const webRequire = NodeModule.createRequire(new URL("../apps/web/package.json", import.meta.url));
const mobileRequire = NodeModule.createRequire(
  new URL("../apps/mobile/package.json", import.meta.url),
);
const builds = [
  { file: "react.mjs", directory: NodePath.dirname(webRequire.resolve("@legendapp/list/react")) },
  { file: "react.js", directory: NodePath.dirname(webRequire.resolve("@legendapp/list/react")) },
  {
    file: "react-native.mjs",
    directory: NodePath.dirname(mobileRequire.resolve("@legendapp/list/react-native")),
  },
  {
    file: "react-native.js",
    directory: NodePath.dirname(mobileRequire.resolve("@legendapp/list/react-native")),
  },
];
type Row = { id: string; kind: "message" | "tool" };
type Layout = ReadonlyArray<{ row: Row; top: number }>;

function createList(
  build: (typeof builds)[number],
  layout: Layout,
  shouldRestorePosition?: (row: Row) => boolean,
) {
  const source = NodeFS.readFileSync(NodePath.join(build.directory, build.file), "utf8");
  const coreStart = source.indexOf("// src/core/mvcp.ts");
  const coreEnd = source.indexOf("\n// src/", source.indexOf("function prepareMVCP("));
  const optionsStart = source.indexOf("function normalizeMaintainVisibleContentPosition(");
  const optionsEnd = source.indexOf("\n}", optionsStart) + 2;
  const positions = layout.map(({ top }) => top);
  const idsInView = layout.map(({ row }) => row.id);
  const indexByKey = new Map(idsInView.map((key, index) => [key, index]));
  const preferRestorePosition = (row: Row) => row.kind === "message";
  const state = {
    scroll: 1_000,
    scrollLength: 600,
    didContainersLayout: true,
    idsInView,
    indexByKey,
    positions,
    props: { data: layout.map(({ row }) => row), maintainVisibleContentPosition: {} },
  };
  // Use the distributed core on both platforms and module formats. Only the
  // native offset write and content extent are stubbed.
  const checkLayout = new Function(
    "Platform",
    "getContentSize",
    "requestAdjust",
    `
    ${source.slice(coreStart, coreEnd)}
    ${source.slice(optionsStart, optionsEnd)}
    return (ctx, options) => {
      ctx.state.props.maintainVisibleContentPosition = normalizeMaintainVisibleContentPosition(options);
      return (dataChanged) => prepareMVCP(ctx, dataChanged);
    };
    `,
  )(
    { OS: build.file.startsWith("react-native") ? "ios" : "web" },
    () => 8_000,
    ({ state }: { state: { scroll: number } }, delta: number) => {
      state.scroll += delta;
    },
  )({ state }, { data: true, size: true, preferRestorePosition, shouldRestorePosition }) as (
    dataChanged: boolean,
  ) => () => void;
  return {
    relativeTop(id: string) {
      return state.positions[indexByKey.get(id)!]! - state.scroll;
    },
    update(next: Layout, dataChanged: boolean) {
      const reconcile = checkLayout(dataChanged);
      state.props.data = next.map(({ row }) => row);
      state.positions.splice(0, state.positions.length, ...next.map(({ top }) => top));
      indexByKey.clear();
      next.forEach(({ row }, index) => indexByKey.set(row.id, index));
      reconcile();
    },
  };
}

describe.each(builds)("message anchoring in $file", (build) => {
  const tool = { id: "tool", kind: "tool" } as const;
  const message = { id: "message", kind: "message" } as const;
  const nextMessage = { id: "next-message", kind: "message" } as const;
  const layout = [
    { row: tool, top: 980 },
    { row: message, top: 1_120 },
    { row: nextMessage, top: 1_500 },
  ];

  it("keeps the same message offset through measurement and history insertion", () => {
    const list = createList(build, layout);
    const readingTop = list.relativeTop(message.id);
    list.update(
      [
        { row: tool, top: 980 },
        { row: message, top: 1_300 },
        { row: nextMessage, top: 1_680 },
      ],
      false,
    );
    expect(list.relativeTop(message.id)).toBe(readingTop);

    list.update(
      [
        { row: { id: "older-message", kind: "message" }, top: 800 },
        { row: tool, top: 1_450 },
        { row: message, top: 1_600 },
        { row: nextMessage, top: 1_980 },
      ],
      true,
    );
    expect(list.relativeTop(message.id)).toBe(readingTop);
  });

  it("uses another visible message when the selected message is removed", () => {
    const list = createList(build, layout);
    const readingTop = list.relativeTop(nextMessage.id);
    list.update(
      [
        { row: tool, top: 980 },
        { row: nextMessage, top: 1_100 },
      ],
      true,
    );
    expect(list.relativeTop(nextMessage.id)).toBe(readingTop);
  });

  it("keeps the explicitly selected disclosure eligible even with a message in view", () => {
    const list = createList(build, layout, (row) => row.id === tool.id);
    const disclosureTop = list.relativeTop(tool.id);
    list.update(
      [
        { row: tool, top: 1_040 },
        { row: message, top: 1_500 },
      ],
      false,
    );
    expect(list.relativeTop(tool.id)).toBe(disclosureTop);
  });
});
