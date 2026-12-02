/** Rows to render for a fixed-row-height list: [start, end), with overscan on both sides. */
export function visibleRange(
  scrollTop: number,
  viewportHeight: number,
  rowHeight: number,
  count: number,
  overscan: number,
): { start: number; end: number } {
  const viewport = Math.max(0, viewportHeight);
  // The scroll offset can lag behind a list that just shrank; clamp it to the list.
  const top = Math.min(Math.max(0, scrollTop), Math.max(0, count * rowHeight - viewport));
  const first = Math.floor(top / rowHeight);
  const last = Math.ceil((top + viewport) / rowHeight);
  return { start: Math.max(0, first - overscan), end: Math.max(0, Math.min(count, last + overscan)) };
}
