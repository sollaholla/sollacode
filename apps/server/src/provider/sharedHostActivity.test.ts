import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { chatsWorkedOn } from "./sharedHostActivity.ts";

const chat = (name: string) => ThreadId.make(name);
const folders = (entries: Record<string, string>) =>
  new Map(Object.entries(entries).map(([name, folder]) => [chat(name), folder] as const));
const command = (text: string) => ({ data: { item: { command: text, cwd: "/" } } });

describe("chatsWorkedOn", () => {
  const chats = folders({ app: "/work/app", app2: "/work/app-2", inner: "/work/app/tools/cli/" });

  it("names the chat whose folder the call mentions", () => {
    expect(chatsWorkedOn(command("cd /work/app && pnpm test"), chats)).toEqual([chat("app")]);
    expect(chatsWorkedOn({ data: { cwd: "/work/app-2" } }, chats)).toEqual([chat("app2")]);
    expect(chatsWorkedOn(command('cat "/work/app-2/src/a.ts"'), chats)).toEqual([chat("app2")]);
  });

  it("gives a folder inside another chat's folder to the inner chat", () => {
    expect(chatsWorkedOn(command("ls /work/app/tools/cli/src"), chats)).toEqual([chat("inner")]);
  });

  it("names every chat a call works on", () => {
    expect(
      chatsWorkedOn(command("diff /work/app/a.ts /work/app-2/a.ts"), chats).toSorted(),
    ).toEqual([chat("app"), chat("app2")]);
  });

  it("names nobody when the folder doesn't settle it", () => {
    expect(chatsWorkedOn(command("pnpm test"), chats)).toEqual([]);
    expect(chatsWorkedOn(command("ls /backup/work/app /work/apple"), chats)).toEqual([]);
    const shared = folders({ one: "/work/app", two: "/work/app/" });
    expect(chatsWorkedOn(command("cd /work/app"), shared)).toEqual([]);
    expect(chatsWorkedOn(command("ls /home/a"), folders({ one: "/", two: "/home" }))).toEqual([]);
  });

  it("reads Windows paths", () => {
    const windows = folders({ one: "C:\\work\\app", two: "C:\\work\\other" });
    expect(chatsWorkedOn(command("type C:\\work\\app\\a.ts"), windows)).toEqual([chat("one")]);
  });

  it("gives up on an oversized call instead of reading all of it", () => {
    const large = { content: "x".repeat(20_000), cwd: "/work/app" };
    expect(chatsWorkedOn(large, chats)).toEqual([]);
    const looped: Record<string, unknown> = { cwd: "/work/app" };
    looped.self = looped;
    expect(chatsWorkedOn(looped, chats)).toEqual([chat("app")]);
  });
});
