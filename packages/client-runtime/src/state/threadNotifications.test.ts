import {
  ApprovalRequestId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type VmAgentAttentionStreamItem,
  VmAgentId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/unstable/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { PrimaryConnectionTarget } from "../connection/model.ts";
import type { EnvironmentCatalogState } from "./connections.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import {
  combineInboxAttention,
  countUnloadedInboxItems,
  createInboxNotificationAtoms,
  getThreadNotifications,
  isThreadNotificationHighlightActive,
  loadOlderInboxItems,
  notificationDisplayText,
  prioritizeNotificationRequest,
  usageLimitNotificationKey,
} from "./threadNotifications.ts";

const environmentId = EnvironmentId.make("studio");
const time = "2026-10-01T00:00:00.000Z";
const base: EnvironmentThreadShell = {
  environmentId,
  id: ThreadId.make("main"),
  projectId: ProjectId.make("project"),
  title: "Review",
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "a-model" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  latestTurn: null,
  createdAt: time,
  updatedAt: time,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  session: null,
  latestUserMessageAt: null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  hasActionableProposedPlan: false,
};

describe("thread notifications", () => {
  it("puts the linked call request first without dropping other pending requests", () => {
    const first = { requestId: ApprovalRequestId.make("first") };
    const linked = { requestId: ApprovalRequestId.make("linked") };
    const last = { requestId: ApprovalRequestId.make("last") };
    const pending = [first, linked, last];

    expect(prioritizeNotificationRequest(pending, linked.requestId)).toEqual([linked, first, last]);
    expect(prioritizeNotificationRequest(pending, ApprovalRequestId.make("resolved"))).toBe(
      pending,
    );
    expect(pending).toEqual([first, linked, last]);
  });

  it("includes approval, input, and usage limits, leaving resolved flags and archived chats out", () => {
    const failedSession: NonNullable<EnvironmentThreadShell["session"]> = {
      status: "error",
      threadId: base.id,
      providerName: "codex",
      runtimeMode: "full-access",
      activeTurnId: null,
      lastError: "You've hit your usage limit",
      updatedAt: time,
    };
    const entries = getThreadNotifications(
      [
        { ...base, hasPendingApprovals: true, hasPendingUserInput: true },
        { ...base, id: ThreadId.make("usage"), session: failedSession },
        {
          ...base,
          id: ThreadId.make("outage"),
          session: { ...failedSession, lastError: "Provider unavailable" },
        },
        {
          ...base,
          id: ThreadId.make("vibe-deploy:release-1"),
          session: { ...failedSession, threadId: ThreadId.make("vibe-deploy:release-1") },
        },
        {
          ...base,
          id: ThreadId.make("vibe-item:item-1:worker"),
          session: { ...failedSession, threadId: ThreadId.make("vibe-item:item-1:worker") },
        },
        {
          ...base,
          id: ThreadId.make("settled"),
          settledOverride: "settled",
          settledAt: time,
          session: { ...failedSession, threadId: ThreadId.make("settled") },
        },
        { ...base, id: ThreadId.make("archived"), archivedAt: time, hasPendingUserInput: true },
      ],
      new Map(),
    );
    expect(entries.map((entry) => entry.kind)).toEqual(["approval", "input", "usage"]);
  });

  it("keeps usage-limit notifications after the idle reaper stops the subprocess and preserves dismissal key stability", () => {
    const turn = {
      turnId: TurnId.make("turn-1"),
      state: "error" as const,
      requestedAt: time,
      startedAt: time,
      completedAt: time,
      assistantMessageId: null,
    };
    const beforeReap: EnvironmentThreadShell = {
      ...base,
      id: ThreadId.make("reaped"),
      latestTurn: turn,
      session: {
        status: "error",
        threadId: ThreadId.make("reaped"),
        providerName: "claudeAgent",
        runtimeMode: "full-access",
        activeTurnId: null,
        lastError: "You've hit your weekly limit · resets Dec 5 at 1am · out of usage credits",
        updatedAt: "2026-10-01T00:05:00.000Z",
      },
    };
    const afterReap: EnvironmentThreadShell = {
      ...beforeReap,
      session: {
        ...beforeReap.session!,
        status: "stopped",
        updatedAt: "2026-10-01T00:35:00.000Z",
      },
    };
    const afterRetryFailure: EnvironmentThreadShell = {
      ...beforeReap,
      latestTurn: { ...turn, turnId: TurnId.make("turn-2") },
    };

    const [beforeNotice] = getThreadNotifications([beforeReap], new Map());
    const [afterNotice] = getThreadNotifications([afterReap], new Map());
    const [retryNotice] = getThreadNotifications([afterRetryFailure], new Map());

    expect(beforeNotice?.kind).toBe("usage");
    expect(afterNotice?.kind).toBe("usage");
    expect(afterNotice?.key).toBe(beforeNotice?.key);
    expect(beforeNotice?.key).toBe(usageLimitNotificationKey(beforeReap));
    expect(retryNotice?.key).not.toBe(beforeNotice?.key);
  });

  it("keeps a side chat's target scoped to the host and gives a new input a new identity", () => {
    const child = {
      ...base,
      id: ThreadId.make("child"),
      isSideChat: true,
      sideChatParentThreadId: base.id,
    };
    const secondHost = EnvironmentId.make("other-studio");
    const input = (turnId: string) => ({
      ...child,
      hasPendingUserInput: true,
      session: {
        status: "running" as const,
        threadId: child.id,
        providerName: "codex",
        runtimeMode: "full-access" as const,
        activeTurnId: TurnId.make(turnId),
        lastError: null,
        updatedAt: time,
      },
    });
    const [first] = getThreadNotifications([input("first")], new Map());
    const next = getThreadNotifications(
      [input("second"), { ...input("second"), environmentId: secondHost }],
      new Map(),
    );
    expect(next.every((entry) => entry.threadId === child.id)).toBe(true);
    expect(new Set([first?.key, ...next.map((entry) => entry.key)]).size).toBe(3);
  });

  it("uses the agent's chat target, keeps blockers and alerts distinct, and strips control tokens", () => {
    const agent = VmAgentId.make("agent");
    const entries = getThreadNotifications(
      [base],
      new Map([
        [
          environmentId,
          [
            {
              id: "alert",
              threadId: base.id,
              vmAgentId: agent,
              occurredAt: time,
              kind: "agent-alert",
              title: "Report ready",
              preview: "Ready for you. AGENT_STOP",
            },
            {
              id: "blocker",
              threadId: base.id,
              vmAgentId: agent,
              occurredAt: time,
              kind: "blocker",
              title: "Sign-in needed",
              preview: "",
            },
          ],
        ],
      ]),
    );
    expect(entries.map((entry) => [entry.kind, entry.threadId, entry.preview])).toEqual([
      ["agent-alert", base.id, "Ready for you."],
      ["blocker", base.id, ""],
    ]);
  });

  it("removes sensitive contact and connection information from previews", () => {
    const preview =
      "Contact support@example.com via https://workspace.example.ts.net:3773/ or 192.0.2.5.";
    expect(notificationDisplayText(preview)).toBe(
      "Contact [email hidden] via https://•••••:3773/ or [address hidden].",
    );
    expect(notificationDisplayText("Use ::1 or 2001:db8::5 at 10:45:00")).toBe(
      "Use [address hidden] or [address hidden] at 10:45:00",
    );
    expect(
      notificationDisplayText(
        "Hosts: mac.home.arpa, box.home, api.corp, app.intranet, IP:2001:db8::1, bind:::1",
      ),
    ).toBe(
      "Hosts: [address hidden], [address hidden], [address hidden], [address hidden], IP:[address hidden], bind:[address hidden]",
    );
    expect(
      notificationDisplayText(
        "Visit _http://10.0.0.1_ or **http://mybox.ts.net** or _mybox.local_ or _fe80::1_",
      ),
    ).toBe(
      "Visit _http://•••••/_ or **http://•••••/** or _[address hidden]_ or _[address hidden]_",
    );
    expect(
      notificationDisplayText(
        "https://auth.example.com/login?redirect_uri=http%3A%2F%2F10.0.0.1%3A5733%2Fcallback&email=alice%40example.com",
      ),
    ).toBe(
      "https://auth.example.com/login?redirect_uri=http://•••••:5733/callback&email=[email hidden]",
    );
    expect(
      notificationDisplayText(
        "Email **alice@example.com** and _alice@example.com_ for release_1.0.0.0",
      ),
    ).toBe("Email **[email hidden]** and _[email hidden]_ for release_1.0.0.0");
    expect(notificationDisplayText("Connect to fe80::1%40 or fe80::1%40eth0 or fe80::1%400")).toBe(
      "Connect to [address hidden] or [address hidden] or [address hidden]",
    );
    expect(
      notificationDisplayText(
        "メール：alice@example.com 「alice@example.com」 https://auth.example.com/?next=https%3A%2F%2Fapp.example.com%3Femail%3Dalice%2540example.com",
      ),
    ).toBe(
      "メール：[email hidden] 「[email hidden]」 https://auth.example.com/?next=https%3A%2F%2Fapp.example.com%3Femail%3D[email hidden]",
    );
    expect(
      notificationDisplayText(
        "alice@example.com%20bob%40example.com https://docs.example.com/?q=10.0.0.1%20alice@example.com&v=fe80::1%26email%3Dalice%40example.com",
      ),
    ).toBe(
      "[email hidden]%20[email hidden] https://docs.example.com/?q=[address hidden]%20[email hidden]&v=[address hidden]%26email%3D[email hidden]",
    );
    expect(
      notificationDisplayText(
        "https://docs.example.com/?q=foo%252010.0.0.1%2520fe80::1%2520box.local",
      ),
    ).toBe(
      "https://docs.example.com/?q=foo%2520[address hidden]%2520[address hidden]%2520[address hidden]",
    );
    expect(
      notificationDisplayText(
        "https://docs.example.com/?email=alice%2Btag@example.com&q=corp%5C10.0.0.1%2Bbox.local",
      ),
    ).toBe(
      "https://docs.example.com/?email=[email hidden]&q=corp%5C[address hidden]%2B[address hidden]",
    );
    expect(
      notificationDisplayText(
        "http://10.0.0.1/proxy/http%3A%2F%2F10.0.0.2%3Fnext%3Dhttp%3A%2F%2Fdocs.example.com%2Fcb%26api_key%3DSUPERSECRET git@prod-box:/api/assets%2FSECRET_TOKEN",
      ),
    ).toBe("http://•••••/proxy/http://•••••/ •••••:/api/assets/•••••");
    expect(
      notificationDisplayText(
        "| col1 | /api/assets/SECRET1|/api/assets%2FSECRET2|\necho ok | curl http://10.0.0.1/admin?a=1|secret=SUPERSECRET",
      ),
    ).toBe("| col1 | /api/assets/•••••|/api/assets/•••••|\necho ok | curl http://•••••/admin");
    expect(
      notificationDisplayText(
        "https://docs.example.com/?q=foo%5E10.0.0.1%2Dbox.local%5Efe80::1&e=first%2Dlast@example.com",
      ),
    ).toBe(
      "https://docs.example.com/?q=foo%5E[address hidden]%2D[address hidden]%5E[address hidden]&e=[email hidden]",
    );
    expect(
      notificationDisplayText(
        "/api/assets/SECRET1/foo/api/assets%2FSECRET2 /api/assets/SECRET1/foo/api/assets%252FSECRET2",
      ),
    ).toBe("/api/assets/•••••/foo/api/assets/••••• /api/assets/•••••/foo/api/assets/•••••");
    expect(
      notificationDisplayText(
        "https://docs.example.com/proxy/a=%2F%2F10.0.0.2%3Fnext%3D1&api_key=SUPERSECRET https://docs.example.com/proxy/next=http%3A%2F%2F10.0.0.2%23frag&api_key=SUPERSECRET",
      ),
    ).toBe(
      "https://docs.example.com/proxy/a=//•••••/ https://docs.example.com/proxy/next=http://•••••/",
    );
    expect(
      notificationDisplayText(
        "https://docs.example.com/login?next=%2F%2F10.0.0.2%3Fnext%3D1&state=public\ncol1 | /api/assets/SECRET1|/api/assets%2FSECRET2",
      ),
    ).toBe(
      "https://docs.example.com/login?next=//•••••/&state=public\ncol1 | /api/assets/•••••/api/assets/•••••",
    );
    expect(notificationDisplayText("| col1 | /api/assets/SECRET1\\\\|/api/assets%2FSECRET2|")).toBe(
      "| col1 | /api/assets/•••••|/api/assets/•••••|",
    );
    expect(
      notificationDisplayText(
        "https://docs.example.com/a?x=1,https://docs.example.com/proxy/a=%2F%2F10.0.0.2%3Fnext%3D1&api_key=SUPERSECRET href=/proxy/a=%2F%2F10.0.0.2%3Fnext%3D1&api_key=SUPERSECRET",
      ),
    ).toBe(
      "https://docs.example.com/a?x=1,https://docs.example.com/proxy/a=//•••••/ href=/proxy/a=//•••••/",
    );
    expect(
      notificationDisplayText(
        "https://docs.example.com/foo,next=%2F%2F10.0.0.2%3Fnext%3D1&state=public a=https://docs.example.com/foo&next=%2F%2F10.0.0.2%3Fnext%3D1&state=public",
      ),
    ).toBe(
      "https://docs.example.com/foo,next=//•••••/&state=public a=https://docs.example.com/foo&next=//•••••/&state=public",
    );
    expect(
      notificationDisplayText(
        "/api/assets/SECRET1/doc%23v2.pdf git@10.0.0.1:/api/assets/SECRET1/foo/api/assets%2FSECRET2%3Ft%3D1&api_key=SUPERSECRET",
      ),
    ).toBe("/api/assets/•••••/doc%23v2.pdf •••••:/api/assets/•••••/foo/api/assets/•••••");
    expect(
      notificationDisplayText(
        "open(https://docs.example.com/proxy/a=%2F%2F10.0.0.2%3Fnext%3D1&api_key=SUPERSECRET) xlink:href=/proxy/a=%2F%2F10.0.0.2%3Ft%3D1&api_key=SUPERSECRET git@[::1]:/proxy/a=%2F%2F10.0.0.2%3Ft%3D1&api_key=SUPERSECRET",
      ),
    ).toBe(
      "open(https://docs.example.com/proxy/a=//•••••/) xlink:href=/proxy/a=//•••••/ •••••:/proxy/a=//•••••/",
    );
    expect(
      notificationDisplayText(
        "https://docs.example.com/proxy/a=%2F%2F10.0.0.2%3Fnext%3D1&api_key=SUPERSECRET,https://docs.example.com/public git@10.0.0.1:/api/assets%2FSECRET2%3Ft%3D1&api_key=SUPERSECRET,next_item",
      ),
    ).toBe(
      "https://docs.example.com/proxy/a=//•••••/,https://docs.example.com/public •••••:/api/assets/•••••,next_item",
    );

    // Linear-time guard against ReDoS on large pathological non-matching previews.
    notificationDisplayText("warmup");
    const startedAt = performance.now();
    expect(notificationDisplayText(`${"a".repeat(50_000)}!`)).toHaveLength(50_001);
    expect(notificationDisplayText(`${"a.".repeat(25_000)}!`)).toHaveLength(50_001);
    expect(notificationDisplayText(`${":a".repeat(25_000)}!`)).toHaveLength(50_001);
    expect(performance.now() - startedAt).toBeLessThan(1_000);
  });

  it("anchors older pages to the last item and lets live updates remove items from the first page", async () => {
    const current = {
      id: "a",
      kind: "agent-alert" as const,
      vmAgentId: VmAgentId.make("agent"),
      threadId: base.id,
      title: "Newer update",
      preview: "",
      occurredAt: time,
    };
    const next = { ...current, id: "b", title: "Older update" };
    const live = new Map([[environmentId, { items: [current], total: 2 }]]);
    const older = new Map();
    const loaded = combineInboxAttention(live, older);
    expect(countUnloadedInboxItems(live, loaded)).toBe(1);
    const result = await loadOlderInboxItems(live, loaded, older, (host, cursor) => {
      expect(host).toBe(environmentId);
      expect(cursor).toEqual({ id: current.id, kind: current.kind, occurredAt: time });
      return Promise.resolve([next]);
    });
    expect(result.failed).toBe(false);
    expect(result.pages.get(environmentId)).toEqual([next]);
    expect(countUnloadedInboxItems(live, combineInboxAttention(live, result.pages))).toBe(0);
    const refreshed = new Map([[environmentId, { items: [next], total: 1 }]]);
    expect(combineInboxAttention(refreshed, result.pages).get(environmentId)).toEqual([next]);
  });

  it("auto-dismisses highlighted input, approval, usage, and blocker banners once resolved", () => {
    const inputThread: EnvironmentThreadShell = {
      ...base,
      hasPendingUserInput: true,
    };
    const [inputNotification] = getThreadNotifications([inputThread], new Map());
    expect(inputNotification?.kind).toBe("input");

    // Active while the thread still has pending user input.
    expect(
      isThreadNotificationHighlightActive({
        selected: inputNotification!,
        liveNotifications: [inputNotification!],
        pendingInputRequestId: ApprovalRequestId.make("response-approval:msg-1"),
      }),
    ).toBe(true);

    // Dismissed once the user answers and pending user input clears.
    expect(
      isThreadNotificationHighlightActive({
        selected: inputNotification!,
        liveNotifications: [],
        pendingInputRequestId: null,
      }),
    ).toBe(false);

    // Scoped agent-call input highlight hides when another request replaces it or input clears.
    const targetedInput = {
      ...inputNotification!,
      key: `${environmentId}:${base.id}:input:req-1`,
      kind: "input" as const,
      requestId: ApprovalRequestId.make("req-1"),
    };
    expect(
      isThreadNotificationHighlightActive({
        selected: targetedInput,
        liveNotifications: [inputNotification!],
        pendingInputRequestId: ApprovalRequestId.make("req-1"),
      }),
    ).toBe(true);
    expect(
      isThreadNotificationHighlightActive({
        selected: targetedInput,
        liveNotifications: [inputNotification!],
        pendingInputRequestId: ApprovalRequestId.make("req-2"),
      }),
    ).toBe(false);
    expect(
      isThreadNotificationHighlightActive({
        selected: targetedInput,
        liveNotifications: [],
        pendingInputRequestId: null,
      }),
    ).toBe(false);

    // Agent alerts stay visible until explicitly dismissed/archived, even outside live pages.
    const alert = {
      key: `${environmentId}:${base.id}:agent-alert:alert-1`,
      environmentId,
      threadId: base.id,
      chatTitle: base.title,
      kind: "agent-alert" as const,
      title: "Report ready",
      preview: "Done",
      occurredAt: time,
      attention: {
        id: "alert-1",
        kind: "agent-alert" as const,
        vmAgentId: VmAgentId.make("agent"),
        threadId: base.id,
        title: "Report ready",
        preview: "Done",
        occurredAt: time,
      },
    };
    expect(
      isThreadNotificationHighlightActive({
        selected: alert,
        liveNotifications: [],
        pendingInputRequestId: null,
      }),
    ).toBe(true);
  });

  it("derives inbox attention and notifications across catalog environments via createInboxNotificationAtoms", () => {
    const secondHost = EnvironmentId.make("other-studio");
    const agent = VmAgentId.make("agent");
    const alertItem = {
      id: "alert-1",
      kind: "agent-alert" as const,
      vmAgentId: agent,
      threadId: base.id,
      title: "Build done",
      preview: "Ready to review.",
      occurredAt: time,
    };

    const catalogAtom = Atom.make<EnvironmentCatalogState>({
      isReady: true,
      entries: new Map([
        [
          environmentId,
          {
            target: new PrimaryConnectionTarget({
              environmentId,
              label: "Studio Mac",
              httpBaseUrl: "https://example.test",
              wsBaseUrl: "wss://example.test",
            }),
            profile: Option.none(),
          },
        ],
        [
          secondHost,
          {
            target: new PrimaryConnectionTarget({
              environmentId: secondHost,
              label: "Acme Host",
              httpBaseUrl: "https://acme.example.test",
              wsBaseUrl: "wss://acme.example.test",
            }),
            profile: Option.none(),
          },
        ],
      ]),
    });

    const primaryAttentionAtom = Atom.make<
      AsyncResult.AsyncResult<VmAgentAttentionStreamItem, never>
    >(
      AsyncResult.success<VmAgentAttentionStreamItem>({
        type: "snapshot",
        agents: [],
        items: [alertItem],
        inboxTotal: 3,
      }),
    );
    const secondaryAttentionAtom = Atom.make<
      AsyncResult.AsyncResult<VmAgentAttentionStreamItem, never>
    >(
      AsyncResult.success<VmAgentAttentionStreamItem>({
        type: "resync-required",
        reason: "slow-consumer",
      }),
    );

    const { inboxAttentionAtom, inboxNotificationsAtom } = createInboxNotificationAtoms({
      labelPrefix: "mobileInbox",
      catalogValueAtom: catalogAtom,
      threadShellsAtom: Atom.make<ReadonlyArray<EnvironmentThreadShell>>([base]),
      attentionAtom: (id) => (id === environmentId ? primaryAttentionAtom : secondaryAttentionAtom),
    });

    expect(inboxAttentionAtom.label?.[0]).toBe("mobileInbox-attention");
    expect(inboxNotificationsAtom.label?.[0]).toBe("mobileInbox-notifications");

    const registry = AtomRegistry.make();
    try {
      const attention = registry.get(inboxAttentionAtom);
      expect(attention.get(environmentId)).toEqual({
        items: [alertItem],
        total: 3,
      });
      expect(attention.has(secondHost)).toBe(false);

      const notifications = registry.get(inboxNotificationsAtom);
      expect(notifications.map((entry) => [entry.kind, entry.title, entry.chatTitle])).toEqual([
        ["agent-alert", "Build done", "Review"],
      ]);

      // Falls back to items.length when inboxTotal is omitted.
      registry.set(
        primaryAttentionAtom,
        AsyncResult.success<VmAgentAttentionStreamItem>({
          type: "snapshot",
          agents: [],
          items: [alertItem],
        }),
      );
      expect(registry.get(inboxAttentionAtom).get(environmentId)?.total).toBe(1);
    } finally {
      registry.dispose();
    }
  });

  it("redacts host-relative signed asset tokens, non-HTTP credentialed/SCP URLs, and preserves closing quotes on sensitive URLs", () => {
    const assetOut = notificationDisplayText("Preview ![shot](/api/assets/secret-token-xyz123)");
    expect(assetOut).not.toContain("secret-token-xyz123");
    expect(assetOut).toContain("/api/assets/•••••");

    const quotedOut = notificationDisplayText('Check "https://user:pass@10.0.0.1/panel" now');
    expect(quotedOut).not.toContain("10.0.0.1");
    expect(quotedOut).not.toContain("pass");
    expect(quotedOut).not.toContain("%22");
    expect(quotedOut).toContain('/panel" now');

    const sshOut = notificationDisplayText("SSH ssh://root:secretpass@prod-server:22/app ok");
    expect(sshOut).not.toContain("secretpass");
    expect(sshOut).not.toContain("prod-server");
    expect(sshOut).not.toContain("root");

    const redisOut = notificationDisplayText("Redis redis://:supersecret@cache-node:6379/0 ok");
    expect(redisOut).not.toContain("supersecret");
    expect(redisOut).not.toContain("cache-node");

    const pgOut = notificationDisplayText("DB postgres://admin:supersecret@10.0.0.5:5432/prod ok");
    expect(pgOut).not.toContain("admin");
    expect(pgOut).not.toContain("supersecret");
    expect(pgOut).not.toContain("10.0.0.5");

    const scpOut = notificationDisplayText("SCP git@prod-box:org/repo.git ok");
    expect(scpOut).not.toContain("prod-box");
    expect(scpOut).not.toContain("git@");

    const ipv6PgOut = notificationDisplayText(
      "postgres://admin:supersecret@[2001:db8::1]:5432/prod ok",
    );
    expect(ipv6PgOut).not.toContain("admin");
    expect(ipv6PgOut).not.toContain("supersecret");
    expect(ipv6PgOut).not.toContain("2001:db8");

    const ipv6QueryOut = notificationDisplayText("https://[::1]:8443/api?token=secret123 ok");
    expect(ipv6QueryOut).not.toContain("::1");
    expect(ipv6QueryOut).not.toContain("secret123");

    const bracketRedisOut = notificationDisplayText("redis://:my[pass]@cache-node:6379/0 ok");
    expect(bracketRedisOut).not.toContain("my[pass]");
    expect(bracketRedisOut).not.toContain("cache-node");

    const scpAssetOut = notificationDisplayText("git@prod-box:/api/assets/secret-token-xyz ok");
    expect(scpAssetOut).not.toContain("prod-box");
    expect(scpAssetOut).not.toContain("secret-token-xyz");

    const prefixedScpOut = notificationDisplayText("ssh:git@prod-box:org/repo.git ok");
    expect(prefixedScpOut).not.toContain("prod-box");
    expect(prefixedScpOut).not.toContain("git@");

    // Path-embedded emails keep URL structure intact instead of wiping `//•••••/users/`.
    expect(notificationDisplayText("https://10.0.0.5/users/alice@example.com/profile")).toBe(
      "https://•••••/users/[email hidden]/profile",
    );
    expect(notificationDisplayText("http://10.0.0.1:8080/users/bob@corp.example/info")).toBe(
      "http://•••••:8080/users/[email hidden]/info",
    );
    expect(notificationDisplayText("https://public.example.org/path?email=alice@example.com")).toBe(
      "https://public.example.org/path?email=[email hidden]",
    );
    expect(notificationDisplayText("https://user:p[w@10.0.0.1/secret?tok=1")).toBe(
      "https://•••••/secret",
    );
    expect(notificationDisplayText("postgres://admin:999999/db?token=abc")).toBe(
      "postgres://•••••/db",
    );
    expect(notificationDisplayText("git@[2001:db8::1]:org/repo.git")).toBe("•••••:org/repo.git");
    expect(notificationDisplayText("git@[fe80::1%eth0]:org/repo.git?token=secret")).toBe(
      "•••••:org/repo.git",
    );
    expect(notificationDisplayText("http://localhost.:5733/secret?tok=supersecret")).toBe(
      "http://•••••:5733/secret",
    );
    expect(notificationDisplayText("http://mybox.ts.net.:3000/api?key=supersecret")).toBe(
      "http://•••••:3000/api",
    );
    expect(
      notificationDisplayText(
        "https://public.example.org/login?next=https://admin:SuperSecretPass@prod-box/panel?token=xyz",
      ),
    ).toBe("https://public.example.org/login?next=https://•••••/panel");
  });
});
