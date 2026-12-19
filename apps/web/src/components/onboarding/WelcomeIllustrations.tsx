import {
  CheckIcon,
  ClockIcon,
  FileIcon,
  FolderIcon,
  ImageIcon,
  KanbanIcon,
  LayersIcon,
  LoaderCircleIcon,
  MessageSquareIcon,
  MicIcon,
  SearchIcon,
  SendHorizontalIcon,
  SettingsIcon,
  SmartphoneIcon,
  TerminalIcon,
} from "lucide-react";
import { type CSSProperties, type ReactNode } from "react";

import { AgentGlyph } from "../agents/AgentGlyph";
import { AntigravityIcon, ClaudeAI, Gemini, OpenAI } from "../Icons";
import { cn } from "../../lib/utils";
import { type WelcomeTourStepId } from "./welcomeTour.logic";

const at = (delayMs: number, extra?: Record<string, string>) =>
  ({ "--wt-d": `${delayMs}ms`, ...extra }) as CSSProperties;

function Stage({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      aria-hidden
      className={cn(
        "relative h-64 w-full overflow-hidden rounded-2xl border border-border/80 bg-surface-row/90 shadow-inner select-none",
        className,
      )}
    >
      {children}
    </div>
  );
}

/** Types out a short phrase word by word; its words must not repeat. */
function Words({
  text,
  startMs,
  stepMs = 110,
}: {
  text: string;
  startMs: number;
  stepMs?: number;
}) {
  return (
    <>
      {text.split(" ").map((word, index) => (
        <span key={word} className="wt-word me-[0.3em]" style={at(startMs + index * stepMs)}>
          {word}
        </span>
      ))}
    </>
  );
}

function ProjectScene() {
  const files = [
    { name: "index.html", Icon: FileIcon },
    { name: "styles.css", Icon: FileIcon },
    { name: "photo.png", Icon: ImageIcon },
  ];
  return (
    <Stage className="flex items-center justify-center gap-5 px-5">
      <div className="wt-pop relative flex shrink-0 flex-col items-center gap-2.5" style={at(80)}>
        <span className="flex size-24 items-center justify-center rounded-3xl border border-[var(--gold-line)] bg-gold-500/12 shadow-xs">
          <FolderIcon className="size-12 text-gold-600 dark:text-gold-400" />
        </span>
        <span className="text-sm font-medium text-foreground">my-app</span>
        <span
          className="wt-from absolute -top-2.5 -right-2.5 flex h-7 items-center rounded-full bg-gold-500 px-2.5 text-xs font-semibold text-black shadow-xs"
          style={at(1250, { "--wt-x": "110px", "--wt-y": "-30px" })}
        >
          AI
        </span>
      </div>
      <ul className="flex min-w-0 flex-col gap-2">
        {files.map(({ name, Icon }, index) => (
          <li
            key={name}
            className="wt-in flex h-10 items-center gap-2 rounded-xl border border-border/80 bg-[var(--card)] px-3 text-[13px] text-foreground shadow-2xs"
            style={at(420 + index * 170)}
          >
            <Icon className="size-4 shrink-0 text-muted-foreground" />
            <span className="truncate">{name}</span>
          </li>
        ))}
      </ul>
    </Stage>
  );
}

function MockComposer({ children, trailing }: { children: ReactNode; trailing?: ReactNode }) {
  return (
    <div className="absolute inset-x-3 bottom-3 flex h-12 items-center gap-2 rounded-xl border border-border/80 bg-[var(--card)] ps-3 pe-2 shadow-2xs">
      <span className="min-w-0 flex-1 truncate text-sm leading-5 text-foreground">{children}</span>
      {trailing}
    </div>
  );
}

function AskScene() {
  return (
    <Stage>
      {/* Side-by-side live preview and built-in terminal */}
      <div className="absolute inset-x-3 top-3 grid grid-cols-5 gap-2">
        <div className="col-span-3 rounded-xl border border-border/80 bg-[var(--card)] shadow-2xs">
          <div className="flex gap-1 px-2.5 pt-2">
            <span className="size-1.5 rounded-full bg-foreground/20" />
            <span className="size-1.5 rounded-full bg-foreground/20" />
            <span className="size-1.5 rounded-full bg-foreground/20" />
          </div>
          <div className="flex h-22 items-center justify-center px-2">
            <span className="relative">
              <span className="block rounded-lg bg-foreground/15 px-4 py-1.5 text-xs font-medium text-foreground">
                Buy now
              </span>
              <span
                className="wt-pop absolute inset-0 flex items-center justify-center rounded-lg bg-blue-500 text-xs font-medium text-white shadow-xs"
                style={at(1900)}
              >
                Buy now
              </span>
            </span>
          </div>
        </div>
        <div className="col-span-2 flex flex-col rounded-xl border border-border/80 bg-[var(--card)] p-2.5 shadow-2xs">
          <div className="flex items-center gap-1.5 text-[10px] font-medium text-muted-foreground">
            <TerminalIcon className="size-3" />
            Terminal
          </div>
          <div className="mt-2 space-y-1 font-mono text-[10px] leading-tight text-muted-foreground">
            <div className="wt-in truncate text-foreground" style={at(1200)}>
              $ pnpm test
            </div>
            <div className="wt-in text-emerald-600 dark:text-emerald-400" style={at(1800)}>
              ✓ 12 passed
            </div>
          </div>
        </div>
      </div>
      <div
        className="wt-in absolute inset-x-3 bottom-[4.1rem] flex items-center gap-1.5 px-1 text-[13px] text-foreground"
        style={at(2200)}
      >
        <CheckIcon className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
        Updated preview and verified tests.
      </div>
      <MockComposer
        trailing={
          <span
            className="wt-press flex size-8 shrink-0 items-center justify-center rounded-lg bg-gold-500 text-black"
            style={at(1350)}
          >
            <SendHorizontalIcon className="size-4" />
          </span>
        }
      >
        <span className="wt-flash block" style={at(200, { "--wt-t": "1400ms" })}>
          <Words text="Make the button blue" startMs={300} />
        </span>
      </MockComposer>
    </Stage>
  );
}

function ModelScene() {
  const models = [
    { name: "Claude", Icon: ClaudeAI },
    { name: "Codex", Icon: OpenAI },
    { name: "Antigravity", Icon: AntigravityIcon },
    { name: "Gemini", Icon: Gemini },
  ];
  return (
    <Stage>
      <div
        className="wt-in absolute start-3 end-3 bottom-[4.15rem] rounded-xl border border-border/80 bg-[var(--card)] p-1.5 shadow-xs sm:end-auto sm:w-56"
        style={at(450)}
      >
        <span
          className="wt-from absolute inset-x-1.5 top-[4.85rem] h-9 rounded-lg bg-gold-500/15"
          style={at(1250, { "--wt-x": "0", "--wt-y": "-4.4rem" })}
        />
        {models.map(({ name, Icon }) => (
          <div
            key={name}
            className="relative flex h-9 items-center gap-2.5 px-2.5 text-[13px] text-foreground"
          >
            <Icon className="size-4 shrink-0" />
            <span className="truncate">{name}</span>
          </div>
        ))}
      </div>
      <div
        className="wt-pop absolute top-3 end-3 hidden items-center gap-1.5 rounded-full border border-gold-500/40 bg-gold-500/12 px-2.5 py-1 text-[11px] font-medium text-gold-800 dark:text-gold-200 sm:inline-flex"
        style={at(1750)}
      >
        <LayersIcon className="size-3.5" />
        Shared Mode
      </div>
      <MockComposer>
        <span className="flex items-center gap-2 text-muted-foreground">
          <span
            className="wt-press relative flex size-8 items-center justify-center overflow-hidden rounded-lg border border-[var(--gold-line)]"
            style={at(180)}
          >
            <span className="wt-flash absolute" style={at(0, { "--wt-t": "1950ms" })}>
              <ClaudeAI className="size-4" />
            </span>
            <span className="wt-in" style={at(1900)}>
              <AntigravityIcon className="size-4" />
            </span>
          </span>
          Message
        </span>
      </MockComposer>
    </Stage>
  );
}

function VibeScene() {
  const lanes = [
    {
      name: "Queue",
      dot: "bg-muted-foreground/60",
      card: "Polish dark theme",
      badge: "Queued",
      delay: 150,
    },
    {
      name: "In review",
      dot: "bg-violet-500",
      card: "Auth sign-in flow",
      badge: "Grade A+",
      delay: 650,
    },
    {
      name: "Shipped",
      dot: "bg-emerald-500",
      card: "Mobile nav bar",
      badge: "Merged",
      delay: 1150,
    },
  ];
  return (
    <Stage className="flex flex-col gap-2.5 p-3">
      <div className="wt-in flex items-center justify-between px-1" style={at(60)}>
        <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <KanbanIcon className="size-3.5 text-gold-600 dark:text-gold-400" />
          Vibe board
        </span>
        <span className="rounded-full border border-emerald-500/35 bg-emerald-500/12 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
          Auto-review active
        </span>
      </div>
      <div className="grid min-h-0 flex-1 grid-cols-3 gap-2">
        {lanes.map((lane) => (
          <div
            key={lane.name}
            className="wt-in flex flex-col gap-2 rounded-xl border border-border/75 bg-[var(--card)]/85 p-2 shadow-2xs"
            style={at(lane.delay)}
          >
            <div className="flex items-center gap-1.5 text-[10px] font-semibold text-muted-foreground">
              <span className={cn("size-1.5 rounded-full", lane.dot)} />
              <span className="truncate">{lane.name}</span>
            </div>
            <div className="rounded-lg border border-border/70 bg-background/80 p-2">
              <p className="line-clamp-2 text-[11px] font-medium leading-snug text-foreground">
                {lane.card}
              </p>
              <span
                className={cn(
                  "wt-pop mt-1.5 inline-flex items-center rounded-md px-1.5 py-0.5 text-[9px] font-semibold",
                  lane.name === "Shipped"
                    ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                    : lane.name === "In review"
                      ? "bg-gold-500/15 text-gold-800 dark:text-gold-200"
                      : "bg-muted text-muted-foreground",
                )}
                style={at(lane.delay + 350)}
              >
                {lane.badge}
              </span>
            </div>
          </div>
        ))}
      </div>
    </Stage>
  );
}

function ThreadRow({
  title,
  status,
  titleClassName,
  className,
  style,
}: {
  title: string;
  status: ReactNode;
  titleClassName?: string;
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <div
      className={cn(
        "absolute inset-x-3 flex h-12 items-center justify-between gap-2 rounded-xl border border-border/80 bg-[var(--card)] ps-3 pe-2 text-sm text-foreground shadow-2xs",
        className,
      )}
      style={style}
    >
      <span
        className={cn("truncate", titleClassName)}
        style={{ "--wt-d": "1800ms" } as CSSProperties}
      >
        {title}
      </span>
      {status}
    </div>
  );
}

function ThreadsScene() {
  const working = (
    <span className="flex shrink-0 items-center gap-1 pe-1 text-xs text-gold-700 dark:text-gold-400">
      <LoaderCircleIcon className="size-3.5" />
      Working
    </span>
  );
  // Rows are 3.5rem apart. The finished one drops to the Settled group below the
  // other two, which move up into its place.
  return (
    <Stage>
      <ThreadRow
        title="Fix the login page"
        status={working}
        className="wt-from top-3"
        style={at(1700, { "--wt-x": "0", "--wt-y": "3.5rem" })}
      />
      <ThreadRow
        title="Write the help docs"
        status={working}
        className="wt-from top-[4.5rem]"
        style={at(1700, { "--wt-x": "0", "--wt-y": "3.5rem" })}
      />
      <div
        className="wt-in absolute inset-x-4 top-[8.2rem] flex items-center justify-between text-xs font-medium text-muted-foreground"
        style={at(1900)}
      >
        <span>Settled</span>
        <span className="inline-flex items-center gap-1 rounded-full border border-border/75 bg-[var(--card)] px-2 py-0.5 text-[10px] text-muted-foreground">
          <SmartphoneIcon className="size-2.5" />
          Synced on mobile
        </span>
      </div>
      <ThreadRow
        title="Add a contact page"
        titleClassName="wt-dim"
        status={
          <span className="relative flex h-7 shrink-0 items-center text-xs text-emerald-600 dark:text-emerald-400">
            {/* Makes room for Settle, then slides back when it has gone. */}
            <span
              className="wt-from flex items-center gap-1 pe-1"
              style={at(1500, { "--wt-x": "-4.25rem", "--wt-y": "0" })}
            >
              <CheckIcon className="size-3.5" />
              Done
            </span>
            <span
              className="wt-flash absolute inset-y-0 end-0 flex items-center rounded-md border border-[var(--gold-line)] bg-[var(--card)] px-2.5 text-foreground"
              style={at(400, { "--wt-t": "1200ms" })}
            >
              <span className="wt-press inline-block" style={at(1150)}>
                Settle
              </span>
            </span>
          </span>
        }
        className="wt-from top-[10.1rem] z-10"
        style={at(1700, { "--wt-x": "0", "--wt-y": "-9.25rem" })}
      />
    </Stage>
  );
}

function SearchScene({ shortcut }: { readonly shortcut: string | null }) {
  const results = [
    { title: "Add a dark theme", detail: "Chat", Icon: MessageSquareIcon },
    { title: "Theme", detail: "Setting", Icon: SettingsIcon },
    { title: "Change the theme colors", detail: "Chat", Icon: MessageSquareIcon },
  ];
  return (
    <Stage className="p-3">
      <div
        className="wt-pop flex h-12 items-center gap-2.5 rounded-xl border border-[var(--gold-line)] bg-[var(--card)] px-3 text-sm text-foreground shadow-2xs"
        style={at(100)}
      >
        <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1">
          <Words text="theme" startMs={600} />
        </span>
        {shortcut ? (
          <kbd className="wt-press rounded-md border border-border/80 px-1.5 py-0.5 font-sans text-xs text-muted-foreground">
            {shortcut}
          </kbd>
        ) : null}
      </div>
      <ul className="mt-2 flex flex-col gap-2">
        {results.map(({ title, detail, Icon }, index) => (
          <li
            key={title}
            className={cn(
              "wt-in flex h-12 items-center gap-2.5 rounded-xl border bg-[var(--card)] px-3 text-sm text-foreground shadow-2xs",
              index === 0 ? "border-[var(--gold-line)]" : "border-border/80",
            )}
            style={at(1000 + index * 220)}
          >
            <Icon className="size-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate">{title}</span>
            <span className="text-xs text-muted-foreground">{detail}</span>
          </li>
        ))}
      </ul>
    </Stage>
  );
}

function AgentsScene() {
  return (
    <Stage className="flex flex-col gap-2 p-3">
      <div className="wt-in flex h-14 items-center justify-between gap-3 px-1" style={at(80)}>
        <div className="flex min-w-0 items-center gap-3">
          <AgentGlyph agentId="welcome-tour" online avatarColor={3} className="size-11 shrink-0" />
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-sm font-medium text-foreground">Morning helper</span>
            <span className="flex items-center gap-1 text-xs text-muted-foreground">
              <ClockIcon className="size-3" />
              Every day at 9:00
            </span>
          </span>
        </div>
        <span
          className="wt-pop inline-flex shrink-0 items-center gap-1 rounded-full border border-gold-500/40 bg-gold-500/12 px-2.5 py-1 text-[11px] font-medium text-gold-800 dark:text-gold-200"
          style={at(350)}
        >
          <MicIcon className="size-3" />
          Voice ready
        </span>
      </div>
      {["Check overnight builds", "Draft your daily summary"].map((job, index) => (
        <div
          key={job}
          className="wt-in flex h-10 items-center gap-2 rounded-xl border border-border/80 bg-[var(--card)] px-3 text-sm text-foreground shadow-2xs"
          style={at(500 + index * 420)}
        >
          <span className="wt-pop" style={at(820 + index * 420)}>
            <CheckIcon className="size-4 text-emerald-600 dark:text-emerald-400" />
          </span>
          <span className="truncate">{job}</span>
        </div>
      ))}
      <div
        className="wt-in absolute inset-x-3 bottom-3 flex h-11 items-center rounded-xl border border-[var(--gold-line)] bg-gold-500/15 px-3 text-[13px] font-medium text-foreground"
        style={at(1800)}
      >
        Your morning summary is ready.
      </div>
    </Stage>
  );
}

/** A small silent picture of the step's idea. It plays once when the step opens. */
export function WelcomeIllustration({
  step,
  shortcut,
}: {
  readonly step: WelcomeTourStepId;
  /** The search shortcut, on devices that have a keyboard. */
  readonly shortcut: string | null;
}) {
  switch (step) {
    case "project":
      return <ProjectScene />;
    case "ask":
      return <AskScene />;
    case "model":
      return <ModelScene />;
    case "vibe":
      return <VibeScene />;
    case "threads":
      return <ThreadsScene />;
    case "search":
      return <SearchScene shortcut={shortcut} />;
    case "agents":
      return <AgentsScene />;
  }
}
