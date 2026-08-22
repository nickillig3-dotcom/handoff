/**
 * diff.js — word-level diff, used only as a documented fallback.
 *
 * The server owns the clause diff: it holds both the approved template and the
 * draft, and computing the segments once server-side beats computing them in
 * every browser. When `clause.segments` arrives, this file is not used at all.
 *
 * But a backend that sends only `before` and `after` text is a legitimate
 * backend, and the reviewer screen must still show *what* changed rather than
 * two paragraphs side by side and a shrug. So this derives the segments from the
 * two server-supplied strings. That is derivation, not invention — every word
 * rendered came from the API. Nothing here is ever shown for a clause whose text
 * the server did not send.
 */

/**
 * Split into words while keeping whitespace attached, so re-joining the segments
 * reproduces the original string exactly.
 * @param {string} text
 * @returns {string[]}
 */
function tokenise(text) {
  return String(text ?? '').match(/\s*\S+\s*|\s+/g) ?? [];
}

/**
 * Longest-common-subsequence word diff.
 *
 * Clauses are paragraphs, not novels: the O(n·m) table is a few thousand cells.
 * Above `LIMIT` tokens the quadratic table stops being free, so the function
 * degrades to a single replace segment rather than locking the tab — a coarser
 * but still honest answer.
 */
const LIMIT = 1200;

/**
 * @param {string} before template text
 * @param {string} after draft text
 * @returns {Array<{op:'equal'|'insert'|'delete', text:string}>}
 */
export function wordDiff(before, after) {
  const a = tokenise(before);
  const b = tokenise(after);

  if (!a.length && !b.length) return [];
  if (!a.length) return [{ op: 'insert', text: b.join('') }];
  if (!b.length) return [{ op: 'delete', text: a.join('') }];

  if (a.length * b.length > LIMIT * LIMIT / 100) {
    return [{ op: 'delete', text: a.join('') }, { op: 'insert', text: b.join('') }];
  }

  // Trim the common head and tail first — clauses usually differ in the middle,
  // and this removes most of the table before it is ever allocated.
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;

  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);

  const segments = [];
  const push = (op, text) => {
    if (!text) return;
    const last = segments[segments.length - 1];
    if (last && last.op === op) last.text += text;
    else segments.push({ op, text });
  };

  if (head) push('equal', a.slice(0, head).join(''));

  if (midA.length && midB.length) {
    // Standard LCS length table, then walk it back.
    const n = midA.length;
    const m = midB.length;
    const table = new Uint32Array((n + 1) * (m + 1));
    const at = (i, j) => i * (m + 1) + j;

    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        table[at(i, j)] = midA[i] === midB[j]
          ? table[at(i + 1, j + 1)] + 1
          : Math.max(table[at(i + 1, j)], table[at(i, j + 1)]);
      }
    }

    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) { push('equal', midA[i]); i += 1; j += 1; }
      else if (table[at(i + 1, j)] >= table[at(i, j + 1)]) { push('delete', midA[i]); i += 1; }
      else { push('insert', midB[j]); j += 1; }
    }
    while (i < n) { push('delete', midA[i]); i += 1; }
    while (j < m) { push('insert', midB[j]); j += 1; }
  } else {
    if (midA.length) push('delete', midA.join(''));
    if (midB.length) push('insert', midB.join(''));
  }

  if (tail) push('equal', a.slice(a.length - tail).join(''));
  return segments;
}

/**
 * Segments for a clause: the server's if it sent them, otherwise derived.
 * Returns [] when there is nothing to diff, so callers can fall back to plain text.
 *
 * @param {{segments?:Array, before?:string, after?:string}} clause
 * @returns {{segments:Array, derived:boolean}}
 */
export function segmentsFor(clause) {
  if (Array.isArray(clause?.segments) && clause.segments.length) {
    return { segments: clause.segments, derived: false };
  }
  const before = clause?.before ?? '';
  const after = clause?.after ?? '';
  if (!before && !after) return { segments: [], derived: false };
  if (!before || !after) {
    return { segments: [{ op: before ? 'delete' : 'insert', text: before || after }], derived: false };
  }
  return { segments: wordDiff(before, after), derived: true };
}
