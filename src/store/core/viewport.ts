/** Clip the requested lines to resident lines, preserving the part of a negative start in view. */
export function viewportLines(start: number, count: number, resident: number, overscan = 0) {
  // NaN would defeat both comparisons in iterateLineRange and visit the entire tree.
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(count) ||
    !Number.isSafeInteger(overscan) ||
    count <= 0 ||
    overscan < 0
  ) {
    return { firstLine: 0, lastLine: -1 };
  }
  return {
    firstLine: Math.max(0, start - overscan),
    lastLine: Math.min(resident - 1, start + count - 1 + overscan),
  };
}
