import { it, expect } from "vite-plus/test";
import { EnvironmentId, ProjectId, ThreadId, VibeItemId } from "@t3tools/contracts";
import { resolveChatNavigation } from "@t3tools/client-runtime/state/chat-navigation";
import { groupVibeItemChats, projectVibeChat } from "./vibeItemChats";

const projectId = ProjectId.make("p");
const make = (id: string, createdAt = "2026-01-01T00:00:00.000Z") => ({
  id: ThreadId.make(id),
  title: id,
  projectId,
  createdAt,
  archivedAt: null,
});
const first = make("vibe-item:first:new");
const second = make("vibe-item:second:new");
const previous = make("vibe-item:first:old");
const audit = make("vibe-release:p:e1");
const deploy = make("vibe-deploy:release:second");
const normal = make("unrelated");
const other = { ...make("vibe-advisor:first"), projectId: ProjectId.make("elsewhere") };
const threads = [
  first,
  second,
  previous,
  make("vibe-review:first"),
  make("vibe-advisor:second"),
  audit,
  deploy,
  normal,
  other,
];
const link = (item: string, t: typeof first) => ({ itemId: VibeItemId.make(item), threadId: t.id });
const boards = [
  {
    projectId,
    itemChatLinks: [
      link("first", first),
      link("first", audit),
      link("second", audit),
      link("first", deploy),
      link("second", deploy),
      link("first", deploy),
      link("first", normal),
    ],
  },
];

it("keeps one assigned worker per item across reconnect and shares original histories", () => {
  for (const shells of [threads, threads.toReversed()]) {
    const groups = groupVibeItemChats(shells, boards);
    expect(shells.filter((t) => !groups.has(t.id))).toEqual(
      shells.filter((t) => [first, second, normal, other].includes(t)),
    );
    expect(groups.get(previous.id)).toEqual(new Set([first.id]));
    expect(groups.get(ThreadId.make("vibe-review:first"))).toEqual(new Set([first.id]));
    expect(groups.get(ThreadId.make("vibe-advisor:second"))).toEqual(new Set([second.id]));
    for (const target of [audit, deploy]) {
      expect(groups.get(target.id)).toEqual(new Set([first.id, second.id]));
      for (const preferred of [first.id, second.id, null, normal.id]) {
        const resolved = resolveChatNavigation({
          targetRef: { environmentId: EnvironmentId.make("env"), threadId: target.id },
          getThread: (ref) => {
            const thread = shells.find((t) => t.id === ref.threadId);
            return thread ? projectVibeChat(thread, groups, preferred) : null;
          },
        });
        expect(resolved.owningRef.threadId).toBe(preferred === second.id ? second.id : first.id);
        expect(resolved.sideChat?.threadId).toBe(target.id);
      }
    }
  }
});
it("groups new replacement and recovery chats and leaves orphaned histories reachable", () => {
  const newer = make("vibe-item:first:replacement", "2026-02-01T00:00:00.000Z");
  const recovery = make("vibe-release:first:recovery");
  const groups = groupVibeItemChats([previous, newer, recovery, normal, deploy], []);
  expect(groups.get(previous.id)).toEqual(new Set([newer.id]));
  expect(groups.get(recovery.id)).toEqual(new Set([newer.id]));
  expect(projectVibeChat(deploy, groups)).toBe(deploy);
  expect(groupVibeItemChats([{ ...newer, archivedAt: newer.createdAt }, recovery], []).size).toBe(
    0,
  );
});

it("keeps one role chat reachable before the first worker arrives", () => {
  const advisor = make("vibe-advisor:first");
  const review = make("vibe-review:first");
  const initial = groupVibeItemChats([advisor, review], []);
  expect(initial.size).toBe(1);
  const assigned = groupVibeItemChats([advisor, review, first], []);
  expect(assigned.get(advisor.id)).toEqual(new Set([first.id]));
  expect(assigned.get(review.id)).toEqual(new Set([first.id]));
});
