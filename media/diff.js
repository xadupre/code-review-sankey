/**
 * Map a fractional line position through a sequence of changed blocks.
 * @param {number} position
 * @param {boolean} fromOld
 * @param {import("../src/types").DiffChange[]} changes
 */
export function mapLine(position, fromOld, changes) {
  let offset = 0;
  for (const change of changes) {
    const start = fromOld ? change.oldStart : change.newStart;
    const count = fromOld ? change.oldCount : change.newCount;
    const target = fromOld ? change.newStart : change.oldStart;
    const targetCount = fromOld ? change.newCount : change.oldCount;
    if (position < start) return position + offset;
    if (position <= start + count)
      return target + (count ? ((position - start) * targetCount) / count : 0);
    offset = target + targetCount - start - count;
  }
  return position + offset;
}

/** @param {string} oldText @param {string} newText */
export function changedRange(oldText, newText) {
  let start = 0;
  while (
    start < oldText.length &&
    start < newText.length &&
    oldText[start] === newText[start]
  )
    start++;
  let oldEnd = oldText.length;
  let newEnd = newText.length;
  while (
    oldEnd > start &&
    newEnd > start &&
    oldText[oldEnd - 1] === newText[newEnd - 1]
  ) {
    oldEnd--;
    newEnd--;
  }
  return { start, oldEnd, newEnd };
}
