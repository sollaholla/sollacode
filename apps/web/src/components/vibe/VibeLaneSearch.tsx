import {
  searchVibeTickets,
  VIBE_TICKET_SEARCH_MAX_LENGTH,
  type VibeTicketMatch,
} from "@t3tools/client-runtime/state/vibe-ticket-search";
import type { VibeItem, VibeItemId, VibeTagStylesMap } from "@t3tools/contracts";
import { SearchIcon, SearchXIcon, XIcon } from "lucide-react";
import {
  createContext,
  Fragment,
  useCallback,
  useContext,
  useDeferredValue,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";

import { useIsomorphicLayoutEffect } from "../../hooks/useLatestRef";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ColumnEmptyState } from "./VibeColumnEmptyState";

/** The search bar's own state. It changes with every key, so only the bar and its button read it. */
interface LaneSearchBar {
  readonly lane: string;
  readonly fieldId: string;
  readonly open: boolean;
  readonly text: string;
  readonly inputRef: RefObject<HTMLInputElement | null>;
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
  readonly setText: (text: string) => void;
  readonly show: () => void;
  readonly close: () => void;
}

/** What the lane shows for the search. It follows the typing in the background. */
interface LaneSearchResults {
  readonly query: string;
  /** `null` while nothing is searched for. */
  readonly matches: ReadonlyMap<VibeItemId, VibeTicketMatch> | null;
  readonly total: number;
  /** Tickets someone is steering. They stay in the list, or the note in their card would be lost. */
  readonly kept: ReadonlySet<VibeItemId>;
  readonly clear: () => void;
}

type SetKept = (itemId: VibeItemId, kept: boolean) => void;

const LaneSearchBarContext = createContext<LaneSearchBar | null>(null);
const LaneSearchResultsContext = createContext<LaneSearchResults | null>(null);
/** Never changes, so that a card can use it without redrawing for every search. */
const LaneSetKeptContext = createContext<SetKept | null>(null);
const NONE_KEPT: ReadonlySet<VibeItemId> = new Set();

function useLaneSearchBar(): LaneSearchBar {
  const bar = useContext(LaneSearchBarContext);
  if (bar === null) throw new Error("Lane search controls must be inside a VibeSearchableLane.");
  return bar;
}

function useLaneSearchResults(): LaneSearchResults {
  const results = useContext(LaneSearchResultsContext);
  if (results === null) throw new Error("Lane search results must be inside a VibeSearchableLane.");
  return results;
}

interface SearchableLaneProps {
  /** The lane's name, for screen readers. */
  readonly lane: string;
  /** Every ticket a search in this lane covers. Keep the array the same while its tickets are. */
  readonly searchItems: ReadonlyArray<VibeItem>;
  readonly tagStyles: VibeTagStylesMap | undefined;
}

function LaneSearchProvider({
  lane,
  searchItems,
  tagStyles,
  children,
}: SearchableLaneProps & { readonly children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const query = useDeferredValue(text);
  const [kept, setKeptItems] = useState(NONE_KEPT);
  const setKept = useCallback<SetKept>((itemId, keep) => {
    setKeptItems((before) => {
      const next = new Set(before);
      if (keep) next.add(itemId);
      else next.delete(itemId);
      return next;
    });
  }, []);
  const inputRef = useRef<HTMLInputElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const fieldId = useId();

  const bar = useMemo<LaneSearchBar>(
    () => ({
      lane,
      fieldId,
      open,
      text,
      inputRef,
      triggerRef,
      setText,
      show: () => {
        // iOS only opens the keyboard when the focus moves inside the tap itself.
        flushSync(() => setOpen(true));
        inputRef.current?.focus();
      },
      close: () => {
        setText("");
        setOpen(false);
        triggerRef.current?.focus();
      },
    }),
    [fieldId, lane, open, text],
  );
  const matches = useMemo(
    () => searchVibeTickets(searchItems, query, tagStyles),
    [query, searchItems, tagStyles],
  );
  const results = useMemo<LaneSearchResults>(
    () => ({
      query,
      matches,
      total: searchItems.length,
      kept,
      clear: () => {
        setText("");
        inputRef.current?.focus();
      },
    }),
    [kept, matches, query, searchItems.length],
  );
  return (
    <LaneSetKeptContext value={setKept}>
      <LaneSearchBarContext value={bar}>
        <LaneSearchResultsContext value={results}>{children}</LaneSearchResultsContext>
      </LaneSearchBarContext>
    </LaneSetKeptContext>
  );
}

/** Keeps a card in its lane, whatever is searched for, while `keep` is set. */
export function useKeepWhileSearching(itemId: VibeItemId, keep: boolean): void {
  const setKept = useContext(LaneSetKeptContext);
  useEffect(() => {
    if (!keep || setKept === null) return;
    setKept(itemId, true);
    return () => setKept(itemId, false);
  }, [itemId, keep, setKept]);
}

/**
 * A board lane with its own search. Typing redraws the search bar at once and this lane's list in
 * the background, never the board around it. Another `boardKey` starts with an empty search.
 */
export function VibeSearchableLane({
  boardKey,
  lane,
  searchItems,
  tagStyles,
  ...props
}: SearchableLaneProps & { readonly boardKey: string } & ComponentProps<"div">) {
  return (
    <LaneSearchProvider key={boardKey} lane={lane} searchItems={searchItems} tagStyles={tagStyles}>
      <div {...props} />
    </LaneSearchProvider>
  );
}

/** The scrolling part of a lane. A new search starts at its top, where the best matches are. */
export function VibeLaneBody(props: ComponentProps<"div">) {
  const { query } = useLaneSearchResults();
  const bodyRef = useRef<HTMLDivElement>(null);
  useIsomorphicLayoutEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [query]);
  return <div {...props} ref={bodyRef} />;
}

/** Opens and closes the lane's search bar. Keeps its space in an empty lane, so headers line up. */
export function VibeLaneSearchButton({ className }: { readonly className?: string }) {
  const { lane, fieldId, open, triggerRef, show, close } = useLaneSearchBar();
  const { total } = useLaneSearchResults();
  const label = `Search ${lane}`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            ref={triggerRef}
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={label}
            aria-expanded={open}
            aria-controls={open ? fieldId : undefined}
            className={cn(
              // Taller than the lane name beside it, and lane headers line up across the board.
              "text-muted-foreground hover:text-foreground max-sm:size-6 md:-my-1",
              open && "bg-muted/80 text-foreground",
              total === 0 && !open && "invisible",
              className,
            )}
            onClick={open ? close : show}
          />
        }
      >
        <SearchIcon className="size-3.5" />
      </TooltipTrigger>
      <TooltipPopup>{open ? "Close search" : label}</TooltipPopup>
    </Tooltip>
  );
}

/** The lane's search bar. It takes a row of its own in a wrapping lane header while it is open. */
export function VibeLaneSearchField() {
  const { lane, fieldId, open, text, inputRef, setText, close } = useLaneSearchBar();
  const { matches, total, clear } = useLaneSearchResults();
  if (!open) return null;
  const clearOrClose = text === "" ? close : clear;
  return (
    <div
      id={fieldId}
      role="search"
      aria-label={`Search ${lane}`}
      data-slot="vibe-lane-search"
      className="flex h-7 min-w-0 basis-full items-center gap-1.5 rounded-lg border border-input/80 bg-background/90 pr-0.5 pl-2 shadow-xs/4 transition-colors focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/24 dark:bg-input/32"
    >
      <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <input
        ref={inputRef}
        type="search"
        value={text}
        maxLength={VIBE_TICKET_SEARCH_MAX_LENGTH}
        placeholder="Search tickets"
        aria-label={`Search ${lane}`}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        enterKeyHint="search"
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          // Escape also ends an unfinished character in a Japanese or Chinese keyboard.
          if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          clearOrClose();
        }}
        className="h-full min-w-0 flex-1 bg-transparent text-base text-foreground outline-none placeholder:text-muted-foreground/75 md:text-xs pointer-coarse:text-base [&::-webkit-search-cancel-button]:appearance-none [&::-webkit-search-decoration]:appearance-none"
      />
      <span
        role="status"
        className="shrink-0 whitespace-nowrap text-caption tabular-nums text-muted-foreground"
      >
        {matches ? (
          <>
            {matches.size} of {total}
            <span className="sr-only"> tickets match</span>
          </>
        ) : null}
      </span>
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        aria-label={text === "" ? "Close search" : "Clear search"}
        className="size-6 text-muted-foreground hover:text-foreground"
        onClick={clearOrClose}
      >
        <XIcon className="size-3.5" />
      </Button>
    </div>
  );
}

export interface VibeLaneSearchView {
  /** Every ticket on screen, from the top of the lane to its end. */
  readonly shown: ReadonlyArray<VibeItemId>;
  /** The matches. The rest of `shown` is only there because someone is steering it. */
  readonly found: ReadonlyArray<VibeItemId>;
}

/**
 * What the search leaves of a lane, for controls that act on the tickets on screen. `lists` are the
 * lane's lists from top to bottom. `null` while nothing is searched for.
 */
export function useVibeLaneSearchView(
  lists: ReadonlyArray<ReadonlyArray<VibeItem>>,
): VibeLaneSearchView | null {
  const { matches, kept } = useLaneSearchResults();
  return useMemo(() => {
    if (matches === null) return null;
    const shown = lists.flatMap((items) =>
      searchedItems(items, matches, kept).map((item) => item.itemId),
    );
    return { shown, found: shown.filter((itemId) => matches.has(itemId)) };
  }, [kept, lists, matches]);
}

/** The matches in `items`, best first, then the others being steered. */
function searchedItems(
  items: ReadonlyArray<VibeItem>,
  matches: ReadonlyMap<VibeItemId, VibeTicketMatch>,
  kept: ReadonlySet<VibeItemId>,
): ReadonlyArray<VibeItem> {
  const rank = (item: VibeItem) => matches.get(item.itemId)!.rank;
  return [
    ...items
      .filter((item) => matches.has(item.itemId))
      .toSorted((left, right) => rank(left) - rank(right)),
    ...items.filter((item) => kept.has(item.itemId) && !matches.has(item.itemId)),
  ];
}

/**
 * Hands `children` the tickets of `items` to show: all of them, or the matches with the best first
 * while a search is on, then those being steered. `query` is empty without a search, and new for
 * every new set of results.
 */
export function VibeLaneMatches({
  items,
  children,
}: {
  readonly items: ReadonlyArray<VibeItem>;
  readonly children: (shown: ReadonlyArray<VibeItem>, query: string) => ReactNode;
}) {
  const { matches, query, kept } = useLaneSearchResults();
  const shown = useMemo(
    () => (matches === null ? items : searchedItems(items, matches, kept)),
    [items, matches, kept],
  );
  return children(shown, matches === null ? "" : query);
}

/** Says that a search found nothing in this lane, and offers the way back. */
export function VibeLaneNoMatches() {
  const { matches, query, total, clear } = useLaneSearchResults();
  if (matches === null || matches.size > 0 || total === 0) return null;
  return (
    <ColumnEmptyState
      icon={<SearchXIcon className="size-4" />}
      title={`No tickets match “${query.trim()}”`}
      description="Try fewer words, a tag, a priority or a ticket ID."
      action={
        <Button type="button" size="xs" variant="outline" onClick={clear}>
          Clear search
        </Button>
      }
    />
  );
}

/** A ticket's title, with the parts its lane's search matched marked. */
export function VibeTicketTitle({ item }: { readonly item: Pick<VibeItem, "itemId" | "title"> }) {
  const { title } = item;
  const ranges = useContext(LaneSearchResultsContext)?.matches?.get(item.itemId)?.titleRanges ?? [];
  return (
    <>
      {ranges.map((range, index) => (
        <Fragment key={range.start}>
          {title.slice(ranges[index - 1]?.end ?? 0, range.start)}
          <mark className="rounded-[3px] box-decoration-clone bg-amber-400/35 text-inherit dark:bg-amber-400/30">
            {title.slice(range.start, range.end)}
          </mark>
        </Fragment>
      ))}
      {title.slice(ranges.at(-1)?.end ?? 0)}
    </>
  );
}
