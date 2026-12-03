// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  OfflineOutboxChip,
  OfflineOutboxDetails,
  type OfflineOutboxChipPhase,
  type OfflineOutboxMessage,
  outboxShowDelayMs,
  useOfflineOutboxChipPhase,
} from "./OfflineOutbox";

const NOW = Date.parse("2026-09-26T14:05:00.000Z");

const message = (overrides: Partial<OfflineOutboxMessage> = {}): OfflineOutboxMessage => ({
  id: "command-1",
  text: "Ship the fix tonight",
  attachmentCount: 0,
  savedAt: new Date(NOW).toISOString(),
  error: undefined,
  sent: false,
  ...overrides,
});

const noop = () => undefined;
const noopRemove = async () => undefined;

describe("outbox chip timing", () => {
  let phase: OfflineOutboxChipPhase = "hidden";
  let root: ReturnType<typeof createRoot>;
  let container: HTMLDivElement;

  function Probe(props: {
    readonly messages: ReadonlyArray<OfflineOutboxMessage>;
    readonly removedIds?: ReadonlySet<string>;
  }) {
    phase = useOfflineOutboxChipPhase(props.messages, props.removedIds);
    return null;
  }

  const render = async (
    messages: ReadonlyArray<OfflineOutboxMessage>,
    removedIds?: ReadonlySet<string>,
  ) => {
    await act(async () => {
      root.render(<Probe messages={messages} {...(removedIds ? { removedIds } : {})} />);
    });
  };
  const wait = async (ms: number) => {
    await act(async () => {
      vi.advanceTimersByTime(ms);
    });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("stays out of sight for a message that goes out within a moment", async () => {
    await render([message()]);
    await wait(2_000);
    expect(phase).toBe("hidden");
    await render([]);
    await wait(10_000);
    expect(phase).toBe("hidden");
  });

  it("appears once a message has been waiting, and lingers as Sent", async () => {
    await render([message()]);
    await wait(3_000);
    expect(phase).toBe("waiting");

    await render([]);
    expect(phase).toBe("sent");
    // A drop during the linger picks up where it was instead of flashing.
    await wait(2_000);
    await render([message({ id: "command-2", savedAt: new Date(NOW + 5_000).toISOString() })]);
    expect(phase).toBe("waiting");

    await render([]);
    await wait(4_000);
    expect(phase).toBe("hidden");
  });

  it("leaves without saying Sent when the user cancelled the last message", async () => {
    await render([message()]);
    await wait(3_000);
    expect(phase).toBe("waiting");
    await render([], new Set(["command-1"]));
    expect(phase).toBe("hidden");
  });

  it("shows a refused message at once", async () => {
    await render([message({ error: "The thread was deleted." })]);
    expect(phase).toBe("failed");
  });

  it("counts the wait from when the message was saved", () => {
    expect(outboxShowDelayMs(new Date(NOW).toISOString(), NOW + 1_000)).toBe(2_000);
    expect(outboxShowDelayMs(new Date(NOW).toISOString(), NOW + 60_000)).toBe(0);
    expect(outboxShowDelayMs("not a date", NOW)).toBe(3_000);
  });
});

describe("OfflineOutboxChip", () => {
  const renderChip = (
    phase: Exclude<OfflineOutboxChipPhase, "hidden">,
    messages: ReadonlyArray<OfflineOutboxMessage>,
  ) =>
    renderToStaticMarkup(
      <OfflineOutboxChip
        phase={phase}
        messages={messages}
        timestampFormat="24-hour"
        onRetry={noop}
        onRemove={noopRemove}
      />,
    );

  it("is one short chip that opens the details", () => {
    const markup = renderChip("waiting", [message(), message({ id: "command-2" })]);
    expect(markup).toContain('data-offline-outbox="waiting"');
    expect(markup).toContain('aria-label="2 messages waiting to send. Show details."');
    expect(markup).not.toContain(">Waiting to send<");
    expect(markup).not.toContain(">Waiting<");
    expect(markup).not.toContain(">2<");
    expect(markup).toContain("h-7 min-w-7");
    // The list stays behind the tap.
    expect(markup).not.toContain("Ship the fix tonight");
  });

  it("turns red when a saved message was refused", () => {
    const markup = renderChip("failed", [message({ error: "Refused" })]);
    expect(markup).toContain('data-offline-outbox="failed"');
    expect(markup).toContain("couldn&#x27;t be sent");
    expect(markup).not.toContain(">Not sent<");
    expect(markup).toContain("text-destructive");
  });

  it("announces Sent without visible text or anything to open", () => {
    const markup = renderChip("sent", []);
    expect(markup).toContain('aria-label="Saved messages sent"');
    expect(markup).not.toContain(">Sent</span>");
    expect(markup).not.toContain("<button");
  });
});

describe("OfflineOutboxDetails", () => {
  it("lists each waiting message with when it was saved, to edit or cancel", () => {
    const markup = renderToStaticMarkup(
      <OfflineOutboxDetails
        messages={[
          message(),
          message({ id: "command-2", text: "And the docs", attachmentCount: 2 }),
        ]}
        timestampFormat="24-hour"
        onRetry={noop}
        onRemove={noopRemove}
      />,
    );
    expect(markup).toContain("2 messages waiting to send");
    expect(markup).toContain("Ship the fix tonight");
    expect(markup).toContain("Saved ");
    expect(markup).toContain("2 attachments");
    expect(markup).not.toContain("Retry");
    expect(markup.match(/>Edit</g)).toHaveLength(2);
    expect(markup.match(/>Cancel</g)).toHaveLength(2);
  });

  it("offers nothing to change once a message may already have arrived", () => {
    const markup = renderToStaticMarkup(
      <OfflineOutboxDetails
        messages={[message({ sent: true })]}
        timestampFormat="24-hour"
        onRetry={noop}
        onRemove={noopRemove}
      />,
    );
    expect(markup).toContain("the chat may have it");
    expect(markup).not.toContain(">Cancel<");
    expect(markup).not.toContain(">Edit<");
  });

  it("offers Retry and Discard for a refused message", () => {
    const markup = renderToStaticMarkup(
      <OfflineOutboxDetails
        messages={[message({ error: "The thread was deleted." }), message({ id: "b" })]}
        timestampFormat="24-hour"
        onRetry={noop}
        onRemove={noopRemove}
      />,
    );
    expect(markup).toContain("A saved message couldn&#x27;t be sent");
    expect(markup).toContain("The thread was deleted.");
    expect(markup.match(/>Retry</g)).toHaveLength(1);
    expect(markup.match(/>Discard</g)).toHaveLength(1);
    // The refused one can be edited; the one waiting behind it can be cancelled.
    expect(markup.match(/>Edit</g)).toHaveLength(2);
    expect(markup.match(/>Cancel</g)).toHaveLength(1);
  });
});
