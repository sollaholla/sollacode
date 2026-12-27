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
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
  type RefObject,
} from "react";

import { useIsomorphicLayoutEffect } from "../../hooks/useLatestRef";
import { Button } from "../ui/button";
import { ColumnEmptyState } from "./VibeColumnEmptyState";

/** The search bar's own state. It changes with every key, so only the bar reads it. */
interface LaneSearchBar {
  readonly lane: string;
  readonly text: string;
  readonly inputRef: RefObject<HTMLInputElement | null>;
  readonly setText: (text: string) => void;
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

  const bar = useMemo<LaneSearchBar>(() => ({ lane, text, inputRef, setText }), [lane, text]);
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

/**
 * The lane's search bar. In a wrapping lane header it takes a row of its own under the lane's name,
 * or on a phone, which shows no name there, the rest of the first row.
 */
export function VibeLaneSearchField() {
  const { lane, text, inputRef, setText } = useLaneSearchBar();
  const { matches, total, clear } = useLaneSearchResults();
  return (
    <div
      role="search"
      aria-label={`Search ${lane}`}
      data-slot="vibe-lane-search"
      className="relative flex h-7 min-w-0 flex-1 flex-nowrap items-center gap-1.5 rounded-lg border border-input/80 bg-background/90 pr-0.5 shadow-xs/4 transition-colors focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/24 md:basis-full dark:bg-input/32"
    >
      {/* On top of the input, so that a tap on the icon starts typing too. */}
      <SearchIcon
        className="pointer-events-none absolute left-2 z-1 size-3.5 text-muted-foreground"
        aria-hidden="true"
      />
      {/*
        Keep a 16px computed font size on mobile/coarse pointers so iOS WebKit does not auto-zoom on
        focus, scaled by 0.75 from top-left with inverse box dimensions so placeholder and typed
        text visually match text-xs (12px). overflow-clip keeps the unscaled layout box from
        widening the page without turning this wrapper into a scroll container.
      */}
      <div className="relative h-full min-w-0 flex-1 overflow-clip rounded-l-[inherit]">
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
            // With nothing to clear, Escape leaves the bar and still reaches the rest of the board.
            if (text === "") {
              event.currentTarget.blur();
              return;
            }
            event.preventDefault();
            event.stopPropagation();
            clear();
          }}
          className="absolute top-0 left-0 h-full w-full origin-top-left appearance-none bg-transparent py-0 pr-0 pl-7 text-xs text-foreground outline-none placeholder:text-muted-foreground/75 max-md:h-[calc(100%/0.75)] max-md:w-[calc(100%/0.75)] max-md:scale-75 max-md:pl-[calc(1.75rem/0.75)] max-md:text-base pointer-coarse:h-[calc(100%/0.75)] pointer-coarse:w-[calc(100%/0.75)] pointer-coarse:scale-75 pointer-coarse:pl-[calc(1.75rem/0.75)] pointer-coarse:text-base [&::-webkit-search-cancel-button]:appearance-none [&::-webkit-search-decoration]:appearance-none [&::-webkit-search-results-button]:appearance-none [&::-webkit-search-results-decoration]:appearance-none"
        />
      </div>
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
      {text === "" ? null : (
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label="Clear search"
          className="size-6 text-muted-foreground hover:text-foreground"
          onClick={clear}
        >
          <XIcon className="size-3.5" />
        </Button>
      )}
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
