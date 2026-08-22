/**
 * diff.js — clause-level comparison of a draft against its approved template.
 *
 * This is the screen the human approver actually reads. Everything else in
 * Handoff exists to get them here with the right information, so a character
 * diff would be a failure of the product: nobody approves a wall of red and
 * green. What an approver needs to know is smaller and sharper —
 *
 *   1. which approved clauses survived untouched, so they can be skipped;
 *   2. which were modified, and *in what words*;
 *   3. what the agent added that no lawyer has ever seen;
 *   4. what it removed, which is the change most likely to be missed, because
 *      a deleted liability cap leaves no text behind to notice.
 *
 * ── How clauses are matched ──────────────────────────────────────────────────
 * A draft clause is not the same object as a template clause, so the two lists
 * have to be aligned before anything can be compared. Three passes, strongest
 * evidence first, each one-to-one:
 *
 *   Pass 1  explicit id       the draft says which template clause it came from
 *   Pass 2  heading           normalised heading equality, then near-equality
 *   Pass 3  text similarity   Dice coefficient over word bigrams, greedy, best
 *                             pair first, above MATCH_THRESHOLD
 *
 * Anything still unmatched is genuinely new (added) or genuinely gone (removed).
 * Pass 3 is what catches a renamed clause, and it is why deleting a clause and
 * writing a similar one further down reports as "modified" rather than as an
 * add/remove pair that hides the connection.
 *
 * ── Materiality, not size ────────────────────────────────────────────────────
 * "40% of the words changed" is not a decision input. `materiality` scores a
 * change by what it touches: a comma in a boilerplate clause scores near zero, a
 * single word in a non-negotiable liability clause scores near the top. SIGNALS
 * below adds the domain layer — an unresolved placeholder, a liability cap that
 * disappeared, a shortened notice period, a changed venue — each with its own
 * weight and its own sentence explaining itself.
 *
 * The signal detectors are regex-driven and live in a table, so a reviewer can
 * read the whole list in one screen and add to it without touching the engine.
 * They are heuristics and they are labelled as heuristics: a signal raises the
 * score and names itself in the explanation, it never silently decides.
 *
 * No dependencies, no network, deterministic. Same inputs, same diff, always —
 * which is what makes a diff hash worth recording in the audit trail.
 */

import { createHash } from 'node:crypto';

import { CRITICALITY_WEIGHT, getTemplate } from './templates/index.js';

/** Dice coefficient below which two clauses are not considered the same clause. */
export const MATCH_THRESHOLD = 0.42;

/** Headings this close are treated as the same heading. */
export const HEADING_THRESHOLD = 0.8;

/** Similarity at or above this, with no signals, is a cosmetic edit. */
export const COSMETIC_SIMILARITY = 0.97;

/** Materiality bands, high to low. `atLeast` is inclusive. */
export const MATERIALITY_BANDS = [
  { id: 'severe', label: 'Severe', atLeast: 75 },
  { id: 'material', label: 'Material', atLeast: 50 },
  { id: 'notable', label: 'Notable', atLeast: 25 },
  { id: 'minor', label: 'Minor', atLeast: 1 },
  { id: 'none', label: 'None', atLeast: 0 },
];

export function materialityBand(score) {
  return MATERIALITY_BANDS.find((b) => score >= b.atLeast) ?? MATERIALITY_BANDS.at(-1);
}

/* ========================================================================== *
 * Text handling
 * ========================================================================== */

/**
 * Normalise for comparison only — never for display.
 *
 * Collapses whitespace, unifies the quote and dash characters an LLM sprinkles
 * through prose, and lowercases. Without this, a draft that is byte-for-byte the
 * approved clause except that the model emitted a typographic apostrophe reports
 * as modified, and the approver learns to ignore the diff. Which is the failure
 * mode this whole product exists to avoid.
 */
export function normalizeText(text) {
  return String(text ?? '')
    .replace(/[‘’‛′]/g, "'")
    .replace(/[“”‟″]/g, '"')
    .replace(/[‐-―−]/g, '-')
    .replace(/ /g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Tokenise into words and punctuation, keeping both so a word diff can be rendered. */
export function tokenize(text) {
  return String(text ?? '').match(/[\p{L}\p{N}§€$%.,'-]*[\p{L}\p{N}§€$%]|[^\s]/gu) ?? [];
}

/** Word bigrams of the normalised text, for the Dice coefficient. */
function bigrams(text) {
  const words = normalizeText(text).split(' ').filter(Boolean);
  if (words.length < 2) return words.length ? [words[0]] : [];
  const out = [];
  for (let i = 0; i < words.length - 1; i += 1) out.push(`${words[i]} ${words[i + 1]}`);
  return out;
}

/**
 * Sørensen–Dice similarity over word bigrams, 0..1.
 *
 * Chosen over a character diff ratio because it is insensitive to clause
 * reordering within a sentence — which lawyers do constantly and which almost
 * never changes the meaning — while still collapsing when the substance moves.
 */
export function similarity(a, b) {
  const na = normalizeText(a);
  const nb = normalizeText(b);
  if (!na && !nb) return 1;
  if (!na || !nb) return 0;
  if (na === nb) return 1;

  const A = bigrams(na);
  const B = bigrams(nb);
  if (!A.length || !B.length) return na === nb ? 1 : 0;

  const counts = new Map();
  for (const g of A) counts.set(g, (counts.get(g) ?? 0) + 1);
  let overlap = 0;
  for (const g of B) {
    const n = counts.get(g) ?? 0;
    if (n > 0) {
      overlap += 1;
      counts.set(g, n - 1);
    }
  }
  return (2 * overlap) / (A.length + B.length);
}

/* ========================================================================== *
 * Word-level diff inside a clause
 * ========================================================================== */

/**
 * Longest-common-subsequence word diff, returned as runs.
 *
 * Runs rather than per-token entries because that is what a UI renders:
 * `[{op:'equal',text:'payable within '},{op:'delete',text:'30'},
 *   {op:'insert',text:'90'},{op:'equal',text:' days'}]`.
 *
 * The LCS table is O(n·m); clauses are a few hundred words at most, so this is
 * microseconds. Above LCS_LIMIT tokens it falls back to a whole-clause
 * replace rather than allocating a huge matrix — an annexe pasted into a clause
 * is a rewrite anyway, and saying so is more honest than a word-by-word diff
 * nobody would read.
 */
export const LCS_LIMIT = 1200;

export function wordDiff(before, after) {
  const a = tokenizeWithSpace(before);
  const b = tokenizeWithSpace(after);

  if (a.length > LCS_LIMIT || b.length > LCS_LIMIT) {
    const runs = [];
    if (a.length) runs.push({ op: 'delete', text: a.join('') });
    if (b.length) runs.push({ op: 'insert', text: b.join('') });
    return { runs, truncated: true };
  }

  // LCS lengths table over the comparison forms, so a case change or a curly
  // quote does not register as a word substitution.
  const ka = a.map((t) => normalizeText(t));
  const kb = b.map((t) => normalizeText(t));
  const n = a.length;
  const m = b.length;
  const table = new Uint32Array((n + 1) * (m + 1));
  const at = (i, j) => i * (m + 1) + j;

  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[at(i, j)] =
        ka[i] === kb[j]
          ? table[at(i + 1, j + 1)] + 1
          : Math.max(table[at(i + 1, j)], table[at(i, j + 1)]);
    }
  }

  const runs = [];
  const push = (op, text) => {
    const last = runs.at(-1);
    if (last && last.op === op) last.text += text;
    else runs.push({ op, text });
  };

  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (ka[i] === kb[j]) {
      // Emit the draft's spelling for equal runs: it is the text being approved.
      push('equal', b[j]);
      i += 1;
      j += 1;
    } else if (table[at(i + 1, j)] >= table[at(i, j + 1)]) {
      push('delete', a[i]);
      i += 1;
    } else {
      push('insert', b[j]);
      j += 1;
    }
  }
  while (i < n) push('delete', a[i++]);
  while (j < m) push('insert', b[j++]);

  return { runs, truncated: false };
}

/** Tokens carrying their trailing whitespace, so joining runs reproduces the text. */
function tokenizeWithSpace(text) {
  return String(text ?? '').match(/\S+\s*/g) ?? [];
}

/** Compact word-level summary: what came out, what went in. */
function changeSummary(runs) {
  const removed = runs.filter((r) => r.op === 'delete').map((r) => r.text.trim()).filter(Boolean);
  const added = runs.filter((r) => r.op === 'insert').map((r) => r.text.trim()).filter(Boolean);
  const wordsRemoved = removed.reduce((n, t) => n + t.split(/\s+/).filter(Boolean).length, 0);
  const wordsAdded = added.reduce((n, t) => n + t.split(/\s+/).filter(Boolean).length, 0);
  return { removed, added, wordsRemoved, wordsAdded };
}

/* ========================================================================== *
 * Numbers — the part of a clause change that is almost always the point
 * ========================================================================== */

const NUMBER_RE =
  /(?:(EUR|USD|GBP|CHF|€|\$|£)\s*)?(\d{1,3}(?:[.,]\d{3})*(?:[.,]\d+)?|\d+(?:[.,]\d+)?)\s*(%|per cent|percent|days?|working days?|weeks?|months?|years?|times|x|EUR|USD|GBP|CHF|€|\$|£)?/gi;

/** Units that mean the same thing, so `30 days` and `30 Days` pair up. */
function canonicalUnit(currency, unit) {
  const u = String(unit ?? '').toLowerCase().trim();
  const c = String(currency ?? '').toLowerCase().trim();
  const money = { eur: 'EUR', '€': 'EUR', usd: 'USD', $: 'USD', gbp: 'GBP', '£': 'GBP', chf: 'CHF' };
  if (money[c]) return money[c];
  if (money[u]) return money[u];
  if (!u) return 'plain';
  if (u === '%' || u.startsWith('per cent') || u.startsWith('percent')) return 'percent';
  if (u.startsWith('working day')) return 'working days';
  if (u.startsWith('day')) return 'days';
  if (u.startsWith('week')) return 'weeks';
  if (u.startsWith('month')) return 'months';
  if (u.startsWith('year')) return 'years';
  if (u === 'x' || u === 'times') return 'multiple';
  return u;
}

/**
 * Parse a German- or English-formatted number. `6.400` is six thousand four
 * hundred in Germany and six-point-four everywhere else; the rule used here is
 * that a dot or comma followed by exactly three digits, where the group repeats
 * or the separator appears more than once, is a thousands separator.
 * Documented because it is a guess, and a wrong guess turns EUR 6.400 into
 * EUR 6.40 — a hundred-fold error in a value threshold.
 */
function parseNumber(raw) {
  const s = String(raw).trim();
  if (/^\d{1,3}([.,]\d{3})+$/.test(s)) return Number(s.replace(/[.,]/g, ''));
  if (/^\d{1,3}([.,]\d{3})+[.,]\d{1,2}$/.test(s)) {
    const sep = s.slice(-3, -2);
    return Number(s.split(sep).join('#').replace(/[.,]/g, '').replace('#', '.'));
  }
  return Number(s.replace(',', '.'));
}

/** Every quantity in a piece of text, with the words around it for context. */
export function extractQuantities(text) {
  const src = String(text ?? '');
  const out = [];
  for (const m of src.matchAll(NUMBER_RE)) {
    const [, currency, digits, unit] = m;
    if (!currency && !unit && !/\d/.test(digits)) continue;
    const value = parseNumber(digits);
    if (!Number.isFinite(value)) continue;
    const u = canonicalUnit(currency, unit);
    // A bare number with no unit is usually a clause cross-reference ("§ 640
    // Abs. 2") or a paragraph number, not a quantity worth diffing.
    if (u === 'plain') continue;
    out.push({
      value,
      unit: u,
      raw: m[0].trim(),
      context: src.slice(Math.max(0, m.index - 40), m.index).trim().split(/\s+/).slice(-5).join(' '),
    });
  }
  return out;
}

/**
 * Pair up the quantities that changed.
 *
 * Quantities are grouped by unit and paired positionally within each unit. That
 * is a heuristic and it is stated as one: where a clause has three separate day
 * counts and the middle one moved, positional pairing can attribute the change
 * to the wrong one. It never invents a change that did not happen — the values
 * on both sides are real — so the worst case is an approver reading a correct
 * change with a slightly wrong label, and the full word diff sits next to it.
 */
export function quantityChanges(before, after) {
  const byUnit = (list) => {
    const map = new Map();
    for (const q of list) {
      if (!map.has(q.unit)) map.set(q.unit, []);
      map.get(q.unit).push(q);
    }
    return map;
  };
  const A = byUnit(extractQuantities(before));
  const B = byUnit(extractQuantities(after));
  const units = new Set([...A.keys(), ...B.keys()]);
  const changes = [];

  for (const unit of units) {
    const a = A.get(unit) ?? [];
    const b = B.get(unit) ?? [];
    const n = Math.max(a.length, b.length);
    for (let i = 0; i < n; i += 1) {
      const from = a[i] ?? null;
      const to = b[i] ?? null;
      if (from && to && from.value === to.value) continue;
      changes.push({
        unit,
        from: from ? from.value : null,
        to: to ? to.value : null,
        fromRaw: from?.raw ?? null,
        toRaw: to?.raw ?? null,
        context: to?.context || from?.context || '',
        direction:
          from && to ? (to.value > from.value ? 'increased' : 'decreased') : to ? 'added' : 'removed',
      });
    }
  }
  return changes;
}

/* ========================================================================== *
 * Signals — the domain layer over the word diff
 * ========================================================================== */

const has = (text, re) => re.test(String(text ?? ''));
const onlyAfter = (before, after, re) => !has(before, re) && has(after, re);
const onlyBefore = (before, after, re) => has(before, re) && !has(after, re);

/**
 * Per-alternative presence tests.
 *
 * A single alternation is the wrong tool for "did a new term appear?", and the
 * bug it causes is subtle enough to survive review: the third-country detector
 * originally matched `/third countr|United States|standard contractual clauses/`
 * in one regex, and the approved DSGVO clause already says "third country" — so
 * the whole alternation matched the template, `onlyAfter` was false, and a draft
 * introducing a US transfer with standard contractual clauses raised nothing at
 * all. A detector that cannot fire is worse than no detector, because the empty
 * signal list reads as reassurance.
 *
 * Testing each pattern separately asks the right question: is there ANY term
 * here that is new, rather than is the WHOLE SET new.
 */
const newTerm = (before, after, patterns) => patterns.some((re) => onlyAfter(before, after, re));
const lostTerm = (before, after, patterns) => patterns.some((re) => onlyBefore(before, after, re));

/**
 * Domain detectors, in a table so the whole set reads at a glance.
 *
 * `weight` is added to the clause's materiality score. `severity` is what the
 * policy engine reads: a rule can fire on `diff.signals` containing an id
 * without knowing anything about how the signal was detected.
 *
 * The regexes cover English drafting with the German terms that survive
 * translation (Vertragsstrafe, Gerichtsstand, unbeschränkt), because a German
 * contract in English keeps its German terms of art exactly where the meaning is
 * hardest to carry across.
 */
export const SIGNALS = [
  {
    id: 'unresolved-placeholder',
    label: 'Unresolved placeholder',
    weight: 45,
    severity: 'critical',
    scope: 'draft',
    describe: () =>
      'The draft still contains a fill-in marker. An agent that has not resolved every variable has not finished drafting, and this document must not reach a signature request.',
    detect: ({ after }) => has(after, /\{\{[^}]*\}\}|\[[A-Z][A-Z0-9 _/-]{2,}\]|_{4,}|\bTBD\b|\bXXX+\b|\bTODO\b/),
  },
  {
    id: 'unlimited-liability',
    label: 'Unlimited liability introduced',
    weight: 40,
    severity: 'critical',
    describe: () =>
      'The clause now exposes a party to unlimited liability. Under § 309 Nr. 7 BGB the unlimited heads cannot be excluded, but a cap that disappears leaves everything else uncapped too.',
    detect: ({ before, after }) =>
      newTerm(before, after, [
        /\bunlimited\s+liab/i,
        /\bliab\w*\s+(?:is|shall be)\s+unlimited/i,
        /unbeschr[äa]nkt/i,
      ]),
  },
  {
    id: 'liability-cap-removed',
    label: 'Liability cap removed',
    weight: 40,
    severity: 'critical',
    describe: () =>
      'The approved clause capped liability and the draft does not. This is the change least likely to be noticed by eye, because the words that mattered are the ones that are gone.',
    detect: ({ before, after }) =>
      lostTerm(before, after, [
        /\bcapped?\b/i,
        /\bcap\s+of\b/i,
        /\blimited to\b/i,
        /\bhaftungsh[öo]chstbetrag/i,
      ]),
  },
  {
    id: 'liability-cap-raised',
    label: 'Liability cap changed',
    weight: 22,
    severity: 'high',
    describe: ({ quantities }) => {
      const q = quantities.find((c) => c.unit === 'multiple' || c.unit === 'EUR');
      return q && q.from != null && q.to != null
        ? `The liability cap moved from ${q.fromRaw} to ${q.toRaw}.`
        : 'The liability cap was restated with different figures.';
    },
    detect: ({ before, after, quantities, clause }) =>
      (clause?.tags?.includes('liability') ?? false)
      && has(before, /\bcap/i)
      && has(after, /\bcap/i)
      && quantities.some((c) => c.from != null && c.to != null),
  },
  {
    id: 'jurisdiction-changed',
    label: 'Governing law or venue changed',
    weight: 38,
    severity: 'critical',
    describe: () =>
      'Governing law or place of jurisdiction moved. Every statutory reference in a German template — BGB, UrhG, DSGVO, ZPO — is a reference into the law being replaced, so the other clauses survive as text but not as meaning.',
    detect: ({ before, after, clause }) => {
      if (!(clause?.tags?.includes('jurisdiction') ?? false)) return false;
      const places = (t) =>
        new Set(
          (String(t).match(
            /\b(german[a-z]*|deutschland|berlin|munich|m[üu]nchen|hamburg|frankfurt|cologne|k[öo]ln|d[üu]sseldorf|stuttgart|england|wales|english|swiss|switzerland|zurich|z[üu]rich|austria|austrian|vienna|wien|new york|delaware|california|singapore|dubai|luxembourg|netherlands|dutch|amsterdam|ireland|irish|dublin)\b/gi,
          ) ?? []).map((s) => s.toLowerCase()),
        );
      const A = places(before);
      const B = places(after);
      if (!A.size && !B.size) return false;
      for (const p of B) if (!A.has(p)) return true;
      for (const p of A) if (!B.has(p)) return true;
      return false;
    },
  },
  {
    id: 'arbitration-introduced',
    label: 'Arbitration clause introduced',
    weight: 30,
    severity: 'high',
    describe: () =>
      'The draft routes disputes to arbitration. That removes the ordinary courts, and with them the fast interim injunction (einstweilige Verfügung) that is the practical value of a confidentiality obligation.',
    detect: ({ before, after }) =>
      newTerm(before, after, [/\barbitrat/i, /\bDIS\b/, /\bICC\b/, /\bSchiedsgericht/i]),
  },
  {
    id: 'contractual-penalty-added',
    label: 'Contractual penalty added',
    weight: 32,
    severity: 'high',
    describe: () =>
      'A contractual penalty (Vertragsstrafe) appears in the draft. In pre-formulated terms it is void against a consumer under § 309 Nr. 6 BGB and is reviewed strictly between businesses under § 307 BGB.',
    // "No contractual penalty is agreed" in the approved NDA means the phrase
    // itself is already present, so this reads the sentence around it: a penalty
    // that is *agreed* rather than one that is expressly excluded.
    detect: ({ before, after }) =>
      newTerm(before, after, [
        /\bcontractual penalty of\b/i,
        /\bpay(?:able)? a contractual penalt/i,
        /\bVertragsstrafe (?:in|von|of)\b/i,
        /\bliquidated damages\b/i,
        /\bpenalty of (?:EUR|USD|€|\$|\d)/i,
      ])
      || lostTerm(before, after, [/\bno contractual penalty is agreed\b/i]),
  },
  {
    id: 'auto-renewal-added',
    label: 'Automatic renewal added',
    weight: 28,
    severity: 'high',
    describe: () =>
      'The draft renews itself. A fixed-term engagement that quietly becomes evergreen is the most common source of unbudgeted spend in a contract portfolio, and nobody re-reads it after signature.',
    // The approved term clause says the agreement does NOT renew automatically,
    // so the phrase is in the template too. What matters is losing the negation.
    detect: ({ before, after }) =>
      newTerm(before, after, [
        /\bauto-renew/i,
        /\brenews? for (?:a )?(?:further|successive)/i,
        /verl[äa]ngert sich/i,
      ])
      || lostTerm(before, after, [/\bdoes not renew automatically\b/i, /\bno automatic (?:renewal|extension)\b/i])
      || (has(after, /\bautomatically (?:renew|extend)/i) && !has(after, /\b(?:not|never)\s+(?:renew|extend|automatically)/i)
        && !has(before, /\bautomatically (?:renew|extend)/i)),
  },
  {
    id: 'indemnity-added',
    label: 'Indemnity added',
    weight: 30,
    severity: 'high',
    describe: () =>
      'An indemnity appears that the approved template does not contain. An indemnity sits outside the liability cap unless it is expressly brought inside it, so it can defeat a cap without touching the liability clause.',
    detect: ({ before, after }) =>
      newTerm(before, after, [/\bindemnif/i, /\bhold harmless/i, /\bFreistellung/i]),
  },
  {
    id: 'exclusivity-added',
    label: 'Exclusivity or non-compete added',
    weight: 26,
    severity: 'high',
    describe: () =>
      'The draft introduces exclusivity or a non-compete. For a freelance engagement this is also a Scheinselbständigkeit indicator: a contractor who may not work for anyone else looks like an employee to the Deutsche Rentenversicherung.',
    detect: ({ before, after }) =>
      newTerm(before, after, [
        /\bexclusiv\w+ (?:to|for) the Client/i,
        /\bnon-compete/i,
        /\bshall not (?:work|provide services) for/i,
        /\bWettbewerbsverbot/i,
      ])
      // The independent-status clause affirms the freelancer is free to work for
      // third parties. Losing that sentence is the same event as adding a ban.
      || lostTerm(before, after, [/\bfree to work for third parties\b/i]),
  },
  {
    id: 'negation-flipped',
    label: 'Obligation inverted',
    weight: 34,
    severity: 'critical',
    describe: () =>
      'An obligation was inverted — a "shall not" became a "shall", or the reverse. Two characters of diff, the opposite contract.',
    detect: ({ runs }) => {
      const del = runs.filter((r) => r.op === 'delete').map((r) => r.text.toLowerCase()).join(' ');
      const ins = runs.filter((r) => r.op === 'insert').map((r) => r.text.toLowerCase()).join(' ');
      const neg = /\b(?:not|no|never|nicht|kein\w*)\b/;
      return (neg.test(del) && !neg.test(ins)) || (neg.test(ins) && !neg.test(del));
    },
  },
  {
    id: 'payment-term-extended',
    label: 'Payment term extended',
    weight: 18,
    severity: 'medium',
    describe: ({ quantities }) => {
      const q = quantities.find((c) => c.unit === 'days' && c.from != null && c.to != null && c.to > c.from);
      return q
        ? `Payment moved from ${q.from} to ${q.to} days. Beyond 60 days against an entrepreneur the term is unenforceable under § 271a BGB.`
        : 'The payment term was extended.';
    },
    detect: ({ quantities, clause }) =>
      (clause?.tags?.includes('money') ?? false)
      && quantities.some((c) => c.unit === 'days' && c.from != null && c.to != null && c.to > c.from),
  },
  {
    id: 'notice-period-shortened',
    label: 'Notice period shortened',
    weight: 20,
    severity: 'medium',
    describe: ({ quantities }) => {
      const q = quantities.find(
        (c) => ['days', 'weeks', 'months'].includes(c.unit) && c.from != null && c.to != null && c.to < c.from,
      );
      return q
        ? `Notice fell from ${q.from} to ${q.to} ${q.unit}, which shortens the time available to replace the engagement.`
        : 'The notice period was shortened.';
    },
    detect: ({ quantities, clause }) =>
      (clause?.tags?.includes('term') ?? false)
      && quantities.some(
        (c) => ['days', 'weeks', 'months'].includes(c.unit) && c.from != null && c.to != null && c.to < c.from,
      ),
  },
  {
    id: 'warranty-shortened',
    label: 'Warranty period shortened',
    weight: 24,
    severity: 'high',
    describe: ({ quantities }) => {
      const q = quantities.find((c) => c.unit === 'months' && c.from != null && c.to != null && c.to < c.from);
      return q
        ? `The warranty period fell from ${q.from} to ${q.to} months. The statutory period for a work result under § 634a BGB is 24 months.`
        : 'The warranty period was shortened.';
    },
    detect: ({ quantities, clause }) =>
      (clause?.tags?.includes('warranty') ?? false)
      && quantities.some((c) => c.unit === 'months' && c.from != null && c.to != null && c.to < c.from),
  },
  {
    id: 'acceptance-weakened',
    label: 'Acceptance weakened',
    weight: 26,
    severity: 'high',
    describe: () =>
      'The acceptance mechanism changed. Acceptance under § 640 BGB is the moment risk, warranty and the payment claim all move, and a deemed-acceptance clause without the express warning required by § 640 Abs. 2 BGB shifts all three by silence.',
    // The approved clause already mentions deemed acceptance in order to CONFINE
    // it, so the tell is losing the § 640 Abs. 2 BGB safeguards, not gaining the
    // phrase.
    detect: ({ before, after, clause, quantities }) =>
      (clause?.tags?.includes('acceptance') ?? false)
      && (newTerm(before, after, [/\bautomatically accept/i, /\bgilt als abgenommen/i, /\bwithout further notice\b/i])
        || lostTerm(before, after, [/\bexpress warning\b/i, /\breasonable deadline\b/i, /\binsignificant defects\b/i])
        || quantities.some(
          (c) => ['days', 'working days'].includes(c.unit) && c.from != null && c.to != null && c.to < c.from,
        )),
  },
  {
    id: 'ip-scope-broadened',
    label: 'IP grant broadened',
    weight: 24,
    severity: 'high',
    describe: () =>
      'The rights grant got wider. Note that under § 29 UrhG German copyright cannot be assigned at all, so a draft claiming an outright assignment is not a stronger grant — it is an unenforceable one.',
    detect: ({ before, after, clause }) =>
      (clause?.tags?.includes('ip') ?? false)
      && (newTerm(before, after, [
        /\bassigns? all\b/i,
        /\bhereby assigns\b/i,
        /\bunknown types of use\b/i,
        /\bperpetual and irrevocable\b/i,
        /\bmoral rights?\b[\s\S]{0,40}\bwaive/i,
      ])
        || lostTerm(before, after, [/\bremain with the Contractor\b/i, /\bremain with the Consultant\b/i])),
  },
  {
    id: 'data-transfer-third-country',
    label: 'Third-country data transfer',
    weight: 28,
    severity: 'high',
    describe: () =>
      'The draft contemplates moving personal data outside the EEA. That needs a Chapter V DSGVO transfer mechanism and, since Schrems II, a transfer impact assessment to go with it.',
    detect: ({ before, after, clause }) =>
      Boolean(clause?.tags?.includes('dsgvo') || clause?.tags?.includes('privacy'))
      && newTerm(before, after, [
        /\bUnited States\b/i,
        /\bUSA\b/,
        /\bstandard contractual clauses\b/i,
        /\bDrittland/i,
        /\btransfer\w* (?:personal data )?to a third country\b(?![\s\S]{0,60}without)/i,
      ]),
  },
  {
    id: 'dsgvo-obligation-removed',
    label: 'Data protection obligation removed',
    weight: 34,
    severity: 'critical',
    describe: () =>
      'Wording tying the engagement to Art. 28 DSGVO disappeared. Processing personal data without a data processing agreement in force is an infringement in its own right, whether or not anything goes wrong.',
    detect: ({ before, after, clause }) =>
      Boolean(clause?.tags?.includes('dsgvo'))
      && lostTerm(before, after, [
        /\bArt\.?\s*28\b/i,
        /\bdata processing agreement\b/i,
        /\bAuftragsverarbeitung/i,
      ]),
  },
];

/** Run every signal against one clause pair. */
function detectSignals(ctx) {
  const out = [];
  for (const sig of SIGNALS) {
    let fired = false;
    try {
      fired = Boolean(sig.detect(ctx));
    } catch {
      // A broken detector must not take the diff down with it. A diff that fails
      // to render is a diff nobody approves against, which is strictly worse
      // than a diff missing one heuristic signal.
      fired = false;
    }
    if (!fired) continue;
    out.push({
      id: sig.id,
      label: sig.label,
      severity: sig.severity,
      weight: sig.weight,
      because: safeDescribe(sig, ctx),
    });
  }
  return out;
}

function safeDescribe(sig, ctx) {
  try {
    return sig.describe(ctx);
  } catch {
    return sig.label;
  }
}

/* ========================================================================== *
 * Matching
 * ========================================================================== */

const normHeading = (h) => normalizeText(h).replace(/^[\d.§\s]+/, '').replace(/[^a-z0-9 ]/g, '').trim();

/**
 * Align draft clauses to template clauses.
 * @returns {{pairs:Array<{template:object,draft:object,how:string,similarity:number}>,
 *            removed:object[], added:object[]}}
 */
export function matchClauses(templateClauses, draftClauses) {
  const tpl = templateClauses.map((c, i) => ({ c, i, taken: false }));
  const dft = draftClauses.map((c, i) => ({ c, i, taken: false }));
  const pairs = [];

  const take = (t, d, how) => {
    t.taken = true;
    d.taken = true;
    pairs.push({ template: t.c, draft: d.c, how, similarity: similarity(t.c.text, d.c.text), order: t.i });
  };

  // Pass 1 — the draft says where it came from.
  for (const d of dft) {
    const ref = d.c.templateClauseId ?? d.c.clauseId ?? d.c.id;
    if (!ref) continue;
    const t = tpl.find((x) => !x.taken && x.c.id === ref);
    if (t) take(t, d, 'id');
  }

  // Pass 2 — headings, exact then near.
  for (const d of dft) {
    if (d.taken || !d.c.heading) continue;
    const key = normHeading(d.c.heading);
    if (!key) continue;
    const t = tpl.find((x) => !x.taken && normHeading(x.c.heading) === key);
    if (t) take(t, d, 'heading');
  }
  for (const d of dft) {
    if (d.taken || !d.c.heading) continue;
    let best = null;
    let bestScore = 0;
    for (const t of tpl) {
      if (t.taken) continue;
      const s = similarity(normHeading(t.c.heading), normHeading(d.c.heading));
      if (s > bestScore) {
        bestScore = s;
        best = t;
      }
    }
    if (best && bestScore >= HEADING_THRESHOLD) take(best, d, 'heading-fuzzy');
  }

  // Pass 3 — body text, best pair first so a strong match is never stolen by a
  // weaker one that happened to be earlier in the list.
  const candidates = [];
  for (const t of tpl) {
    if (t.taken) continue;
    for (const d of dft) {
      if (d.taken) continue;
      const s = similarity(t.c.text, d.c.text);
      if (s >= MATCH_THRESHOLD) candidates.push({ t, d, s });
    }
  }
  candidates.sort((a, b) => b.s - a.s);
  for (const { t, d } of candidates) {
    if (t.taken || d.taken) continue;
    take(t, d, 'text');
  }

  pairs.sort((a, b) => a.order - b.order);
  return {
    pairs: pairs.map(({ order, ...rest }) => rest),
    removed: tpl.filter((t) => !t.taken).map((t) => t.c),
    added: dft.filter((d) => !d.taken).map((d) => d.c),
  };
}

/* ========================================================================== *
 * Materiality
 * ========================================================================== */

/**
 * Score one clause change, 0..100.
 *
 * base by status, scaled by how critical the clause is, plus the weight of every
 * signal that fired. A non-negotiable clause that was touched at all has a floor
 * of NON_NEGOTIABLE_FLOOR, because "Legal approved this exact wording" is a fact
 * about the clause and not about the size of the edit.
 */
export const NON_NEGOTIABLE_FLOOR = 70;

function scoreMateriality({ status, sim, clause, signals }) {
  const weight = CRITICALITY_WEIGHT[clause?.criticality ?? 'medium'] ?? 1;
  let base;
  if (status === 'unchanged') base = 0;
  else if (status === 'added') base = 35;
  else if (status === 'removed') base = clause?.required === false ? 30 : 55;
  else base = Math.round((1 - sim) * 60);

  let score = base * weight + signals.reduce((n, s) => n + s.weight, 0);
  if (status !== 'unchanged' && clause && clause.negotiable === false) {
    score = Math.max(score, NON_NEGOTIABLE_FLOOR);
  }
  return Math.max(0, Math.min(100, Math.round(score)));
}

/**
 * Roll clause scores up to one document number.
 *
 * The worst single change dominates, because a contract is as risky as its worst
 * clause and averaging would let twelve clean clauses bury one catastrophic one.
 * The rest contribute at a quarter weight so that many small deviations still
 * add up to something an approver should look at.
 */
export function aggregateDeviation(scores) {
  if (!scores.length) return 0;
  const sorted = [...scores].sort((a, b) => b - a);
  const [worst, ...rest] = sorted;
  const tail = rest.reduce((n, s) => n + s, 0) * 0.25;
  return Math.max(0, Math.min(100, Math.round(worst + tail)));
}

/* ========================================================================== *
 * The diff
 * ========================================================================== */

/**
 * Compare a draft against an approved template.
 *
 * @param {object|string} template a template object, or an id/kind to resolve
 * @param {object|Array} draft     `{clauses:[...]}` or a bare clause array
 * @param {object} [options]
 * @param {boolean} [options.includeWordDiff=true] attach word-level runs
 * @returns {object} see `summary` for the shape an approver UI renders
 */
export function diffAgainstTemplate(template, draft, options = {}) {
  const tpl = typeof template === 'string' ? getTemplate(template) : template;
  const draftClauses = normalizeDraftClauses(draft);
  const includeWordDiff = options.includeWordDiff !== false;

  if (!tpl) {
    // A free-form draft with no approved baseline. This is not an error — it is
    // a state the policy engine has a rule for (`template-unknown`), and it is
    // the state every clause is maximally unreviewed in. Reporting every clause
    // as "added" is the honest description of that.
    const clauses = draftClauses.map((d, i) => ({
      status: 'added',
      clauseId: d.id ?? `draft-${i + 1}`,
      heading: d.heading ?? `Clause ${i + 1}`,
      criticality: 'medium',
      negotiable: true,
      tags: d.tags ?? [],
      legalBasis: null,
      guidance: null,
      matchedBy: null,
      similarity: 0,
      templateText: null,
      draftText: d.text,
      signals: detectSignals({
        before: '',
        after: d.text,
        runs: includeWordDiff ? wordDiff('', d.text).runs : [],
        quantities: [],
        clause: { tags: d.tags ?? [], criticality: 'medium' },
      }),
      quantityChanges: [],
      wordDiff: null,
      wordsAdded: d.text.split(/\s+/).filter(Boolean).length,
      wordsRemoved: 0,
      materiality: 0,
      materialityBand: null,
      headline: 'New clause with no approved baseline.',
    }));
    for (const c of clauses) {
      c.materiality = scoreMateriality({
        status: 'added',
        sim: 0,
        clause: { criticality: 'medium', negotiable: true },
        signals: c.signals,
      });
      c.materialityBand = materialityBand(c.materiality).id;
    }
    return finalize({
      template: null,
      clauses,
      baselineKnown: false,
      draftClauseCount: draftClauses.length,
    });
  }

  const { pairs, removed, added } = matchClauses(tpl.clauses, draftClauses);
  const clauses = [];

  for (const { template: t, draft: d, how, similarity: sim } of pairs) {
    const identical = normalizeText(t.text) === normalizeText(d.text);
    const wd = includeWordDiff && !identical ? wordDiff(t.text, d.text) : null;
    const runs = wd?.runs ?? [];
    const quantities = identical ? [] : quantityChanges(t.text, d.text);
    const signals = identical
      ? []
      : detectSignals({ before: t.text, after: d.text, runs, quantities, clause: t });
    const status = identical ? 'unchanged' : 'modified';
    const counts = runs.length ? changeSummary(runs) : { wordsAdded: 0, wordsRemoved: 0 };

    const entry = {
      status,
      clauseId: t.id,
      number: t.number,
      heading: d.heading ?? t.heading,
      templateHeading: t.heading,
      criticality: t.criticality,
      negotiable: t.negotiable,
      tags: t.tags,
      legalBasis: t.legalBasis,
      guidance: t.guidance,
      matchedBy: how,
      similarity: Number(sim.toFixed(3)),
      templateText: t.text,
      draftText: d.text,
      signals,
      quantityChanges: quantities,
      wordDiff: wd,
      wordsAdded: counts.wordsAdded,
      wordsRemoved: counts.wordsRemoved,
      materiality: 0,
      materialityBand: 'none',
      headline: '',
    };
    entry.materiality = scoreMateriality({ status, sim, clause: t, signals });
    entry.materialityBand = materialityBand(entry.materiality).id;
    entry.headline = headlineFor(entry);
    clauses.push(entry);
  }

  for (const t of removed) {
    const entry = {
      status: 'removed',
      clauseId: t.id,
      number: t.number,
      heading: t.heading,
      templateHeading: t.heading,
      criticality: t.criticality,
      negotiable: t.negotiable,
      tags: t.tags,
      legalBasis: t.legalBasis,
      guidance: t.guidance,
      matchedBy: null,
      similarity: 0,
      templateText: t.text,
      draftText: null,
      signals: [],
      quantityChanges: [],
      wordDiff: null,
      wordsAdded: 0,
      wordsRemoved: t.text.split(/\s+/).filter(Boolean).length,
      materiality: 0,
      materialityBand: 'none',
      headline: '',
    };
    entry.materiality = scoreMateriality({ status: 'removed', sim: 0, clause: t, signals: [] });
    entry.materialityBand = materialityBand(entry.materiality).id;
    entry.headline = headlineFor(entry);
    clauses.push(entry);
  }

  for (const [i, d] of added.entries()) {
    const signals = detectSignals({
      before: '',
      after: d.text,
      runs: includeWordDiff ? wordDiff('', d.text).runs : [],
      quantities: [],
      clause: { tags: d.tags ?? [], criticality: 'medium', negotiable: true },
    });
    const entry = {
      status: 'added',
      clauseId: d.id ?? `draft-added-${i + 1}`,
      number: d.number ?? null,
      heading: d.heading ?? `Added clause ${i + 1}`,
      templateHeading: null,
      criticality: 'medium',
      negotiable: true,
      tags: d.tags ?? [],
      legalBasis: null,
      guidance: null,
      matchedBy: null,
      similarity: 0,
      templateText: null,
      draftText: d.text,
      signals,
      quantityChanges: [],
      wordDiff: null,
      wordsAdded: d.text.split(/\s+/).filter(Boolean).length,
      wordsRemoved: 0,
      materiality: 0,
      materialityBand: 'none',
      headline: '',
    };
    entry.materiality = scoreMateriality({
      status: 'added',
      sim: 0,
      clause: { criticality: 'medium', negotiable: true },
      signals,
    });
    entry.materialityBand = materialityBand(entry.materiality).id;
    entry.headline = headlineFor(entry);
    clauses.push(entry);
  }

  return finalize({
    template: tpl,
    clauses,
    baselineKnown: true,
    draftClauseCount: draftClauses.length,
  });
}

/** One sentence naming what happened to this clause, for the list view. */
function headlineFor(entry) {
  if (entry.status === 'unchanged') return 'Unchanged from the approved template.';
  if (entry.status === 'removed') {
    return entry.negotiable === false
      ? `Removed. "${entry.templateHeading}" is a non-negotiable clause in the approved template.`
      : `Removed from the draft (${entry.wordsRemoved} words).`;
  }
  if (entry.status === 'added') {
    return `Added by the agent — no approved wording exists for this clause (${entry.wordsAdded} words).`;
  }

  const worst = [...entry.signals].sort((a, b) => b.weight - a.weight)[0];
  if (worst) return worst.because;

  const q = entry.quantityChanges.find((c) => c.from != null && c.to != null);
  if (q) return `${q.fromRaw} became ${q.toRaw}${q.context ? ` (${q.context}…)` : ''}.`;

  if (entry.similarity >= COSMETIC_SIMILARITY) {
    return `Reworded, ${entry.wordsRemoved} out for ${entry.wordsAdded} in, with no change this engine can identify as substantive.`;
  }
  return `Modified: ${entry.wordsRemoved} words removed, ${entry.wordsAdded} added, ${Math.round(entry.similarity * 100)}% of the approved wording retained.`;
}

/** Group, score and summarise. */
function finalize({ template, clauses, baselineKnown, draftClauseCount }) {
  const unchanged = clauses.filter((c) => c.status === 'unchanged');
  const modified = clauses.filter((c) => c.status === 'modified');
  const addedList = clauses.filter((c) => c.status === 'added');
  const removedList = clauses.filter((c) => c.status === 'removed');

  const changed = [...modified, ...addedList, ...removedList];
  const deviationScore = aggregateDeviation(changed.map((c) => c.materiality));

  const allSignals = clauses.flatMap((c) =>
    c.signals.map((s) => ({ ...s, clauseId: c.clauseId, heading: c.heading })),
  );
  const signalIds = [...new Set(allSignals.map((s) => s.id))];

  const criticalTouched = changed.filter((c) => c.criticality === 'high').map((c) => c.clauseId);
  const nonNegotiableTouched = changed.filter((c) => c.negotiable === false).map((c) => c.clauseId);
  const requiredRemoved = removedList.filter((c) => c.tags && c.negotiable !== undefined).map((c) => c.clauseId);

  const worst = changed.reduce((a, b) => (b.materiality > (a?.materiality ?? -1) ? b : a), null);

  const diff = {
    templateId: template?.id ?? null,
    templateName: template?.name ?? null,
    templateVersion: template?.version ?? null,
    templateHash: template?.contentHash ?? null,
    baselineKnown,
    comparedAt: new Date().toISOString(),
    clauses,
    unchanged,
    modified,
    added: addedList,
    removed: removedList,
    counts: {
      template: template?.clauses.length ?? 0,
      draft: draftClauseCount,
      unchanged: unchanged.length,
      modified: modified.length,
      added: addedList.length,
      removed: removedList.length,
      changed: changed.length,
    },
    deviationScore,
    deviationBand: materialityBand(deviationScore).id,
    maxClauseMateriality: worst?.materiality ?? 0,
    signals: allSignals,
    signalIds,
    criticalClausesTouched: criticalTouched,
    nonNegotiableClausesTouched: nonNegotiableTouched,
    requiredClausesRemoved: requiredRemoved,
    summary: '',
    highlights: [],
  };

  diff.summary = summarize(diff);
  diff.highlights = changed
    .filter((c) => c.materiality > 0)
    .sort((a, b) => b.materiality - a.materiality)
    .slice(0, 5)
    .map((c) => ({
      clauseId: c.clauseId,
      heading: c.heading,
      status: c.status,
      materiality: c.materiality,
      band: c.materialityBand,
      headline: c.headline,
    }));

  // Deterministic fingerprint of the comparison, minus the timestamp. Recorded
  // in the audit trail so that "this is the diff the approver saw" is provable
  // and not merely asserted.
  diff.fingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        t: diff.templateHash,
        c: clauses.map((c) => [c.clauseId, c.status, c.materiality, c.signals.map((s) => s.id)]),
      }),
    )
    .digest('hex')
    .slice(0, 32);

  return diff;
}

function summarize(diff) {
  if (!diff.baselineKnown) {
    return `Free-form draft: ${diff.counts.draft} clauses with no approved template to compare against. Nothing here has been reviewed before.`;
  }
  const { unchanged, modified, added, removed } = diff.counts;
  const parts = [`${unchanged} of ${diff.counts.template} approved clauses unchanged`];
  if (modified) parts.push(`${modified} modified`);
  if (added) parts.push(`${added} added`);
  if (removed) parts.push(`${removed} removed`);
  let text = `${parts.join(', ')}.`;

  if (diff.nonNegotiableClausesTouched.length) {
    text += ` ${diff.nonNegotiableClausesTouched.length} non-negotiable clause${diff.nonNegotiableClausesTouched.length === 1 ? '' : 's'} touched (${diff.nonNegotiableClausesTouched.join(', ')}).`;
  } else if (diff.criticalClausesTouched.length) {
    text += ` ${diff.criticalClausesTouched.length} high-criticality clause${diff.criticalClausesTouched.length === 1 ? '' : 's'} affected.`;
  }
  if (!modified && !added && !removed) text += ' The draft is the approved template.';
  return text;
}

/** Accept `{clauses:[…]}`, a bare array, or a body of text to be split up. */
function normalizeDraftClauses(draft) {
  const list = Array.isArray(draft) ? draft : (draft?.clauses ?? null);
  if (Array.isArray(list)) {
    return list.map((c, i) =>
      typeof c === 'string'
        ? { id: `draft-${i + 1}`, heading: `Clause ${i + 1}`, text: c }
        : {
            id: c.id ?? `draft-${i + 1}`,
            templateClauseId: c.templateClauseId ?? c.clauseId ?? null,
            number: c.number ?? null,
            heading: c.heading ?? c.title ?? `Clause ${i + 1}`,
            text: String(c.text ?? c.body ?? '').trim(),
            tags: Array.isArray(c.tags) ? c.tags : [],
          },
    );
  }
  const body = typeof draft === 'string' ? draft : (draft?.text ?? draft?.body ?? '');
  return body ? splitIntoClauses(body) : [];
}

/**
 * Split plain text into clauses on numbered or capitalised headings.
 *
 * Only used when an upstream stage hands over unstructured text. It is a
 * fallback, and a lossy one — the drafting agent is asked for structured clauses
 * precisely so this path is not the normal one. Where it does run, a heading it
 * fails to see becomes a longer clause rather than a lost one, so the diff
 * degrades to "modified" instead of dropping content.
 */
export function splitIntoClauses(text) {
  const lines = String(text).split(/\r?\n/);
  const clauses = [];
  let current = null;

  const isHeading = (line) => {
    const t = line.trim();
    if (!t || t.length > 90) return false;
    return /^(?:§\s*)?\d+(?:\.\d+)*[.)]?\s+\S/.test(t) || /^[A-Z][A-Za-z ,'’&/-]{2,60}$/.test(t);
  };

  for (const line of lines) {
    if (isHeading(line)) {
      if (current) clauses.push(current);
      const t = line.trim();
      const num = /^(?:§\s*)?(\d+(?:\.\d+)*)/.exec(t)?.[1] ?? null;
      current = {
        id: `draft-${clauses.length + 1}`,
        number: num,
        heading: t.replace(/^(?:§\s*)?\d+(?:\.\d+)*[.)]?\s*/, '').trim() || t,
        text: '',
        tags: [],
      };
    } else if (current) {
      current.text += (current.text ? ' ' : '') + line.trim();
    } else if (line.trim()) {
      current = { id: 'draft-1', number: null, heading: 'Preamble', text: line.trim(), tags: [] };
    }
  }
  if (current) clauses.push(current);
  return clauses.filter((c) => c.text);
}
