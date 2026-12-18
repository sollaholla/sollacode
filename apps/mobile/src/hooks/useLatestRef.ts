import { useLayoutEffect, useRef, type RefObject } from "react";

/**
 * Keeps the latest rendered value in a ref synchronized during the commit phase
 * so effects, listeners, and gesture callbacks read fresh values without mutating refs during render.
 */
export function useLatestRef<T>(value: T): RefObject<T> {
  const ref = useRef(value);
  useLayoutEffect(() => {
    ref.current = value;
  });
  return ref;
}
