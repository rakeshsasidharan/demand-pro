import { useCallback, useState } from 'react';

/**
 * Whether an element's text is cut off, so that a tooltip with the whole text is worth showing
 * (UI spec §10.3). Pass the returned ref callback to the element, which must truncate with
 * `truncate` and a width limit. The answer follows the element's size as the window changes.
 */
export function useTruncated<T extends HTMLElement>(): readonly [
  (element: T | null) => void,
  boolean,
] {
  const [truncated, setTruncated] = useState(false);
  const ref = useCallback((element: T | null) => {
    if (element === null) {
      return;
    }
    const measure = (): void => setTruncated(element.scrollWidth > element.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, truncated] as const;
}
