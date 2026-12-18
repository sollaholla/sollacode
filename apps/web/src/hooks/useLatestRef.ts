import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

/**
 * Runs synchronously after DOM commit in browsers/DOM test environments and falls
 * back to `useEffect` in non-DOM SSR passes so React does not emit layout-effect warnings.
 */
export const useIsomorphicLayoutEffect: typeof useEffect =
  typeof document !== "undefined" ? useLayoutEffect : useEffect;

/**
 * Keeps the latest rendered value in a ref synchronized during the commit phase
 * so effects, subscriptions, and callbacks read fresh values without mutating refs during render.
 */
export function useLatestRef<T>(value: T): RefObject<T> {
  const ref = useRef(value);
  useIsomorphicLayoutEffect(() => {
    ref.current = value;
  });
  return ref;
}
