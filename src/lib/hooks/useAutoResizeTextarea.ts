import { RefObject, useLayoutEffect } from 'react';

/**
 * Fits the textarea inside `containerRef` to its content whenever `message`
 * changes, whether typed or set from code. `onRows` opts in to row counting.
 */
export function useAutoResizeTextarea(
  containerRef: RefObject<HTMLElement | null>,
  message: string,
  onRows?: (rows: number) => void,
) {
  useLayoutEffect(() => {
    const textarea = containerRef.current?.querySelector('textarea');
    if (!textarea) return;
    // `rows` sets a floor on scrollHeight, so drop it before measuring.
    if (onRows) textarea.rows = 1;
    textarea.style.height = 'auto';
    if (onRows) {
      const rowHeight =
        parseFloat(getComputedStyle(textarea).lineHeight) || 20;
      const rows = Math.max(
        1,
        Math.ceil((textarea.scrollHeight - 16) / rowHeight),
      );
      textarea.rows = rows;
      onRows(rows);
    }
    textarea.style.height = `${textarea.scrollHeight}px`;
  }, [containerRef, message, onRows]);
}
