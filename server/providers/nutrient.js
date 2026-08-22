/**
 * nutrient.js — Nutrient DWS: OCR, PII detection, redaction, flatten.
 *
 * ===========================================================================
 * WHY THIS STAGE IS LOAD-BEARING, NOT DECORATIVE
 * ===========================================================================
 * Handoff's argument is that a human should see a document before it becomes
 * legally binding. That argument is worth very little if what the human sees is
 * a draft quietly carrying an IBAN, a passport number or a home address that
 * nobody meant to circulate — approving a document is also consenting to
 * whatever is inside it.
 *
 * So the PII pass sits between drafting and staging, and it is a gate rather
 * than a report: `POST /api/stage` will not stage a document that has unhandled
 * high-severity findings. The reviewer approves a document that has already had
 * its secrets dealt with, and the audit trail records what was found and what
 * was done about it.
 *
 * ===========================================================================
 * THE FREE-TIER WATERMARK, AND HOW THIS PIPELINE AVOIDS LYING ABOUT IT
 * ===========================================================================
 * Nutrient's free DWS tier stamps an evaluation watermark across every document
 * its Processor API returns. That is entirely fair — it is a free tier — but it
 * means a naive pipeline (draft -> Nutrient redact -> stage -> sign) ends with a
 * legally binding contract that has "EVALUATION" printed diagonally across it.
 *
 * Handoff therefore uses Nutrient on an INTERMEDIATE stage only, and the shape
 * of the pipeline is the mitigation:
 *
 *      draft PDF ──► Nutrient: OCR + detect PII ──► FINDINGS (spans, types,
 *          │                                        confidence, page/offset)
 *          │                                              │
 *          │                                              ▼
 *          │                                   findings applied to the
 *          └──────────────────────────────────► SOURCE DRAFT, which is
 *                                               re-rendered clean by the
 *                                               generation provider
 *                                                        │
 *                                                        ▼
 *                                              staged for approval, signed
 *
 * What crosses into the final artefact is the FINDINGS — structured spans —
 * never Nutrient's rendered bytes. The watermarked render is kept and served
 * as a REVIEW COPY, clearly labelled `watermarked: true`, because it is
 * genuinely useful: it shows the reviewer exactly what the detector caught,
 * boxed in place. It is never the thing that gets signed.
 *
 * This is stated plainly in the README as well. It is a real constraint of a
 * real free tier, and the honest response is an architecture that accommodates
 * it — not a claim that the watermark does not exist.
 *
 * On a paid DWS tier the constraint disappears and `NUTRIENT_APPLY_TO_FINAL=1`
 * lets Nutrient's own redacted output become the staged artefact directly. The
 * code path is already there; only the flag is off.
 *
 * ===========================================================================
 * INFERRED API SHAPES
 * ===========================================================================
 * No Nutrient account exists for this project. The Processor API's multipart
 * `instructions` contract below is inferred from the published DWS
 * documentation and has NOT been observed against production. Tagged
 * `INFERRED:` at each point; all reads go through `pick()`.
 */

import { createHttpClient, resolveMode, ProviderError, ERROR_CODES, pick, asList, json, binary, RateLimiter } from './http.js';
import { renderPdf, draftToBlocks } from './minipdf.js';

/** INFERRED: the DWS Processor API host. Override with NUTRIENT_BASE_URL. */
export const DEFAULT_BASE_URL = 'https://api.nutrient.io';

/** INFERRED: the Build/Processor endpoint that takes an instruction set. */
export const BUILD_PATH = '/build';

/* ========================================================================== *
 * PII detection
 * ========================================================================== */

/**
 * The PII classes Handoff cares about in a contract, with severity.
 *
 * Severity drives policy: `high` findings block staging until handled, `medium`
 * raise the risk score the approver sees, `low` are recorded and no more. The
 * split reflects what actually matters in a contract — a bank account leaking
 * is a different category of problem from a business email address appearing,
 * and treating them identically trains reviewers to click through warnings.
 */
export const PII_TYPES = Object.freeze({
  iban: { label: 'Bank account (IBAN)', severity: 'high' },
  credit_card: { label: 'Payment card number', severity: 'high' },
  national_id: { label: 'National ID / tax number', severity: 'high' },
  passport: { label: 'Passport number', severity: 'high' },
  ssn: { label: 'Social security number', severity: 'high' },
  phone: { label: 'Phone number', severity: 'medium' },
  postal_address: { label: 'Postal address', severity: 'medium' },
  date_of_birth: { label: 'Date of birth', severity: 'medium' },
  email: { label: 'Email address', severity: 'low' },
});

/**
 * Local detectors, used to build the fixture's findings and to sanity-check
 * live results.
 *
 * These are deliberately conservative: a contract legitimately contains a
 * counterparty's email and often their address, so the goal is not to strip
 * every personal datum but to catch the categories that should never travel in
 * a draft nobody has read. False positives cost a reviewer one click; a missed
 * IBAN costs rather more.
 */
const DETECTORS = [
  {
    type: 'iban',
    // IBAN: two letters, two check digits, up to 30 alphanumerics, often spaced.
    re: /\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){2,7}(?:[ ]?[A-Z0-9]{1,4})?\b/g,
    validate: (m) => m.replace(/\s/g, '').length >= 15 && m.replace(/\s/g, '').length <= 34,
  },
  {
    type: 'credit_card',
    re: /\b(?:\d[ -]?){13,19}\b/g,
    // Luhn, so an invoice number that happens to be sixteen digits does not
    // trigger a high-severity block.
    validate: (m) => luhn(m.replace(/[^\d]/g, '')),
  },
  {
    type: 'national_id',
    // German Steuer-ID (11 digits) and similar national identifiers, when
    // introduced by a label. Requiring the label avoids matching phone numbers.
    re: /\b(?:tax(?:[ -]?id)?|steuer(?:-?id)?|steuernummer|national(?:[ -]?id)?|nino|tin)\b[:\s#]*([A-Z0-9][A-Z0-9 -]{6,14})/gi,
    group: 1,
  },
  {
    type: 'passport',
    re: /\b(?:passport|reisepass)\b[:\s#]*([A-Z0-9]{6,12})\b/gi,
    group: 1,
  },
  {
    type: 'ssn',
    re: /\b\d{3}-\d{2}-\d{4}\b/g,
  },
  {
    type: 'date_of_birth',
    re: /\b(?:d\.?o\.?b\.?|date of birth|geburtsdatum|born(?: on)?)\b[:\s]*([0-9]{1,2}[./-][0-9]{1,2}[./-][0-9]{2,4}|[0-9]{4}-[0-9]{2}-[0-9]{2})/gi,
    group: 1,
  },
  {
    type: 'phone',
    re: /(?:\+\d{1,3}[ -]?)?(?:\(\d{2,4}\)[ -]?)?\d{3,4}[ -]?\d{3,4}[ -]?\d{0,4}/g,
    validate: (m) => {
      const digits = m.replace(/[^\d]/g, '');
      return digits.length >= 9 && digits.length <= 15;
    },
    requireContext: /\b(?:tel|phone|mobile|telefon|handy|call|fax)\b/i,
  },
  {
    type: 'email',
    re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  },
  {
    type: 'postal_address',
    // A street line followed by a postcode+city line — the common European form.
    re: /\b\d{1,4}[a-zA-Z]?\s+[A-Z][\w.-]*(?:\s+[A-Z]?[\w.-]+){0,3}(?:stra(?:ss|ß)e|str\.|road|rd\.|street|st\.|avenue|ave\.|lane|weg|platz|gasse)\b[,\s]*(?:\d{4,5}\s+[A-Z][\w-]+)?/gi,
  },
];

/** Luhn check — keeps invoice numbers from masquerading as card numbers. */
function luhn(digits) {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = Number(digits[i]);
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

/**
 * Scan plain text for PII.
 *
 * @param {string} text
 * @returns {Array<{type,severity,label,match,start,end,confidence}>}
 */
export function detectPii(text) {
  const source = String(text ?? '');
  const findings = [];
  const seen = new Set();

  for (const detector of DETECTORS) {
    detector.re.lastIndex = 0;
    let match;
    while ((match = detector.re.exec(source)) !== null) {
      const raw = detector.group ? match[detector.group] : match[0];
      if (!raw) continue;
      const value = raw.trim();
      if (!value) continue;
      if (detector.validate && !detector.validate(value)) continue;

      // Context-gated detectors (phone numbers) only fire when a nearby word
      // says what the number is. Without this every date and reference number
      // in a contract reads as a phone number.
      if (detector.requireContext) {
        const window = source.slice(Math.max(0, match.index - 40), match.index + value.length + 10);
        if (!detector.requireContext.test(window)) continue;
      }

      const start = detector.group ? source.indexOf(value, match.index) : match.index;
      const end = start + value.length;
      const key = `${detector.type}:${start}:${end}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const meta = PII_TYPES[detector.type];
      findings.push({
        type: detector.type,
        label: meta.label,
        severity: meta.severity,
        match: value,
        preview: maskValue(value),
        start,
        end,
        // INFERRED: live DWS returns a model confidence. Local detection is
        // rule-based, so it reports a fixed high confidence for exact-format
        // matches and a lower one for the heuristic address detector.
        confidence: detector.type === 'postal_address' ? 0.72 : 0.95,
        detector: 'handoff-local',
      });
    }
  }

  return findings.sort((a, b) => a.start - b.start);
}

/** Show enough to be recognisable, not enough to be useful. */
function maskValue(value) {
  const v = String(value);
  if (v.length <= 4) return '•'.repeat(v.length);
  if (v.includes('@')) {
    const [user, domain] = v.split('@');
    return `${user.slice(0, 2)}${'•'.repeat(Math.max(1, user.length - 2))}@${domain}`;
  }
  return `${v.slice(0, 2)}${'•'.repeat(Math.max(2, v.length - 6))}${v.slice(-4)}`;
}

/* ========================================================================== *
 * Fixture transport
 * ========================================================================== */

/**
 * A mock DWS Processor.
 *
 * It runs the same local detectors the live path uses to cross-check results,
 * and — this is the important part — it stamps the evaluation watermark on the
 * rendered review copy, exactly as the real free tier does. Fixture mode
 * reproduces the constraint rather than hiding it, so the pipeline that avoids
 * the watermark is genuinely exercised offline.
 */
function createNutrientFixture() {
  return async function nutrientFixture(url, init = {}) {
    const method = (init.method ?? 'GET').toUpperCase();
    const path = String(url).replace(/^https?:\/\/[^/]+/, '');

    if (!path.startsWith(BUILD_PATH) || method !== 'POST') {
      return json({ error: { message: `fixture has no route for ${method} ${path}` } }, 404);
    }

    // The live call is multipart; the fixture receives the JSON side-channel
    // the client sends in fixture mode. See `runBuild` for the branch.
    let payload = null;
    try { payload = JSON.parse(typeof init.body === 'string' ? init.body : '{}'); } catch { payload = null; }

    const instructions = payload?.instructions ?? {};
    const actions = asList(instructions.actions);
    const text = String(payload?.__text ?? '');
    const draft = payload?.__draft ?? null;

    const wantsOcr = actions.some((a) => a?.type === 'ocr');
    const wantsRedact = actions.some((a) => String(a?.type ?? '').includes('edact'));
    const wantsFlatten = actions.some((a) => a?.type === 'flatten');

    const findings = detectPii(text);

    if (!wantsRedact && !wantsFlatten) {
      // A detect-only / OCR-only pass returns JSON, no document.
      // INFERRED: analysis responses are documented as returning an
      // `annotations`/`results` array; both spellings are emitted.
      return json({
        results: findings.map((f) => ({
          type: f.type,
          confidence: f.confidence,
          bbox: [64, 700 - f.start * 0.02, 180, 12],
          pageIndex: 0,
          text: f.match,
        })),
        annotations: findings.length,
        ocr: wantsOcr ? { pageCount: 1, characters: text.length } : undefined,
      });
    }

    // A redact/flatten pass returns a document — WITH THE EVALUATION WATERMARK,
    // because that is what the free tier does.
    const redactedDraft = draft ? applyFindingsToDraft(draft, findings) : null;
    const blocks = redactedDraft
      ? draftToBlocks(redactedDraft)
      : [{ kind: 'para', text: text || 'No text supplied.' }];

    const bytes = renderPdf({
      blocks,
      title: redactedDraft?.title ?? 'Redacted review copy',
      watermark: 'EVALUATION',
      footer: 'Nutrient DWS review copy - evaluation watermark - NOT the artefact that gets signed',
    });

    return binary(bytes, 'application/pdf', 200, {
      // INFERRED: the free tier is documented as signalling evaluation output
      // via a response header. The client does not rely on this header alone —
      // it assumes a watermark whenever the tier is free. See `isWatermarked`.
      'X-Nutrient-Evaluation': 'true',
    });
  };
}

/**
 * Apply findings to a structured draft, replacing matched runs with redaction
 * blocks.
 *
 * This is the function that makes the watermark problem go away: it works on
 * the STRUCTURED draft, so the clean re-render is produced by the generation
 * provider from redacted source, never by copying Nutrient's rendered bytes.
 *
 * @param {object} draft
 * @param {Array} findings
 * @param {object} [opts]
 * @param {string[]} [opts.types]  restrict to these PII types
 * @returns {object} a new draft
 */
export function applyFindingsToDraft(draft, findings, opts = {}) {
  const types = opts.types ? new Set(opts.types) : null;
  const active = findings.filter((f) => (types ? types.has(f.type) : f.severity === 'high' || f.severity === 'medium'));
  if (!active.length) return draft;

  const values = active.map((f) => f.match).filter(Boolean);
  const redactText = (text) => {
    let out = String(text ?? '');
    for (const value of values) {
      if (!value) continue;
      // Replace the literal run with a block-redaction marker. The characters
      // are removed from the source, not covered over — see the `redaction`
      // block in minipdf.js for why that distinction matters.
      out = out.split(value).join('█'.repeat(Math.min(value.length, 24)));
    }
    return out;
  };

  return {
    ...draft,
    preamble: draft.preamble ? redactText(draft.preamble) : draft.preamble,
    fields: (draft.fields ?? []).map((f) => ({ ...f, value: redactText(f.value) })),
    clauses: (draft.clauses ?? []).map((c) => {
      const body = c.body ? redactText(c.body) : c.body;
      return {
        ...c,
        body,
        bullets: (c.bullets ?? []).map(redactText),
        redacted: body !== c.body || undefined,
      };
    }),
  };
}

/* ========================================================================== *
 * Client
 * ========================================================================== */

export function createNutrientClient(options = {}) {
  const env = options.env ?? process.env;
  const apiKey = options.apiKey ?? env.NUTRIENT_API_KEY ?? null;

  const mode = resolveMode({
    forced: options.mode ?? env.NUTRIENT_MODE,
    hasKey: Boolean(apiKey),
    provider: 'nutrient',
  });

  const baseUrl = options.baseUrl ?? env.NUTRIENT_BASE_URL ?? DEFAULT_BASE_URL;

  /**
   * Whether this deployment's Nutrient output carries an evaluation watermark.
   *
   * Default TRUE, because the free tier is what a reviewer cloning this repo
   * will have, and defaulting to "clean" would make the pipeline silently wrong
   * for the common case. A paid tier sets NUTRIENT_PAID_TIER=1.
   */
  const watermarks = String(env.NUTRIENT_PAID_TIER ?? '').trim() !== '1';

  /**
   * Whether Nutrient's own rendered output may become the final staged artefact.
   * Off by default for exactly the watermark reason above.
   */
  const applyToFinal = String(env.NUTRIENT_APPLY_TO_FINAL ?? '').trim() === '1';

  const http = createHttpClient({
    provider: 'nutrient',
    baseUrl,
    mode,
    // INFERRED: DWS is documented as bearer-token authenticated.
    authHeaders: () => (apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    fixtureHandler: mode === 'fixture' ? createNutrientFixture() : null,
    limiter: new RateLimiter({ max: 60, windowMs: 60_000, minIntervalMs: 150 }),
    fixtureLatencyMs: Number(env.FIXTURE_LATENCY_MS ?? 140),
    timeoutMs: Number(options.timeoutMs ?? 40_000),
  });

  /**
   * Issue a Processor build.
   *
   * INFERRED: the Processor API is documented as multipart/form-data with an
   * `instructions` JSON part naming the actions and one or more file parts.
   * Live mode sends exactly that. Fixture mode sends the same instruction set
   * as JSON with a text side-channel, because the fixture has no PDF parser —
   * the instruction set itself is identical either way, so the part of the
   * request that could be wrong in production is the part fixtures exercise.
   */
  async function runBuild({ instructions, bytes, text, draft, expectBytes, step }) {
    if (http.isLive) {
      const form = new FormData();
      form.append('instructions', JSON.stringify(instructions));
      if (bytes) {
        form.append('document', new Blob([bytes], { type: 'application/pdf' }), 'document.pdf');
      }
      return http.request(BUILD_PATH, { method: 'POST', body: form }, step, { expectBytes, expectJson: !expectBytes });
    }
    return http.request(BUILD_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instructions, __text: text ?? '', __draft: draft ?? null }),
    }, step, { expectBytes, expectJson: !expectBytes });
  }

  return {
    provider: 'nutrient',
    mode,
    isLive: http.isLive,
    baseUrl: http.baseUrl,
    watermarks,
    applyToFinal,

    status() {
      return {
        ...http.status(),
        hasKey: Boolean(apiKey),
        tier: watermarks ? 'free (evaluation watermark on rendered output)' : 'paid',
        watermarksRenderedOutput: watermarks,
        rolesInPipeline: [
          'OCR + PII detection over the draft (findings feed the policy engine)',
          'redacted review copy for the approver (watermarked on the free tier)',
        ],
        finalArtefactTouchedByNutrient: applyToFinal && !watermarks,
      };
    },

    /**
     * OCR + PII detection over a draft. Returns findings only — no document.
     *
     * This is the call whose OUTPUT crosses into the rest of the pipeline, and
     * it is deliberately the one that returns structured data rather than
     * bytes. Nothing watermarked can leak through a list of spans.
     *
     * @param {object} params
     * @param {Buffer} [params.bytes]  the draft PDF
     * @param {string} params.text     the draft's plain text
     * @param {boolean} [params.ocr=true]
     */
    async scan({ bytes = null, text = '', ocr = true } = {}) {
      // INFERRED: action vocabulary. `ocr` and `detectPii` are the documented
      // spellings; if a live account rejects them the instruction set is the
      // first thing to check, and it is isolated here on purpose.
      const instructions = {
        parts: [{ file: 'document' }],
        actions: [
          ...(ocr ? [{ type: 'ocr', language: 'english' }] : []),
          { type: 'detectPii' },
        ],
      };

      const { body } = await runBuild({
        instructions, bytes, text, expectBytes: false, step: 'scan',
      });

      // INFERRED: results array spelling. Both `results` and `annotations`
      // appear in DWS documentation for different endpoints, and a keyed
      // object is possible too — `asList` handles all three.
      const raw = asList(pick(body, 'results', 'annotations', 'data.results', 'data', 'detections'));

      let findings = raw
        .map((r) => {
          const type = String(pick(r, 'type', 'piiType', 'category', 'label') ?? '').toLowerCase();
          const meta = PII_TYPES[type];
          if (!meta) return null;
          const value = pick(r, 'text', 'value', 'match', 'content') ?? '';
          return {
            type,
            label: meta.label,
            severity: meta.severity,
            match: String(value),
            preview: maskValue(String(value)),
            confidence: Number(pick(r, 'confidence', 'score') ?? 0.9),
            page: Number(pick(r, 'pageIndex', 'page', 'pageNumber') ?? 0),
            bbox: pick(r, 'bbox', 'boundingBox', 'rect') ?? null,
            detector: 'nutrient-dws',
          };
        })
        .filter(Boolean);

      // Cross-check with local detection. If the service returns nothing but
      // the text plainly contains an IBAN, that is worth surfacing rather than
      // trusting a possibly-misparsed response — the docs may well be wrong
      // about the field names, and a silent empty array is the failure mode
      // that would hurt most here.
      const local = detectPii(text);
      const seen = new Set(findings.map((f) => `${f.type}:${f.match}`));
      for (const f of local) {
        if (!seen.has(`${f.type}:${f.match}`)) findings.push(f);
      }

      findings = findings.sort((a, b) => severityRank(b.severity) - severityRank(a.severity));

      return {
        findings,
        counts: {
          high: findings.filter((f) => f.severity === 'high').length,
          medium: findings.filter((f) => f.severity === 'medium').length,
          low: findings.filter((f) => f.severity === 'low').length,
          total: findings.length,
        },
        ocr: pick(body, 'ocr', 'data.ocr') ?? null,
        mode,
      };
    },

    /**
     * Produce a redacted REVIEW COPY for the approver.
     *
     * ⚠ WATERMARK CAVEAT — THE CALL SITE, AS PROMISED IN THE BRIEF ⚠
     * On the free DWS tier the bytes this returns carry a diagonal "EVALUATION"
     * watermark. They are therefore flagged `watermarked: true` and are used
     * for ONE purpose: showing a human what the detector caught, in place, in
     * the review UI.
     *
     * They are never staged and never signed. The document that gets signed is
     * re-rendered from the redacted structured draft by the generation
     * provider — see `applyFindingsToDraft` above and `POST /api/redact` in
     * index.js. If you change this, the free-tier watermark lands on an
     * executed contract.
     */
    async redactReviewCopy({ bytes = null, text = '', draft = null, findings = null, types = null } = {}) {
      const active = findings ?? detectPii(text);
      const targets = types ?? [...new Set(active.filter((f) => f.severity !== 'low').map((f) => f.type))];

      const instructions = {
        parts: [{ file: 'document' }],
        actions: [
          // INFERRED: DWS models redaction as create-then-apply. Sending both
          // in one instruction set matches the documented batch form.
          { type: 'createRedactions', strategy: 'preset', preset: targets },
          { type: 'applyRedactions' },
        ],
      };

      const { bytes: out, res } = await runBuild({
        instructions, bytes, text, draft, expectBytes: true, step: 'redact',
      });

      const headerFlag = res?.headers?.get?.('x-nutrient-evaluation');
      return {
        bytes: out,
        contentType: 'application/pdf',
        // Trust the tier, not just the header: a missing header on a free
        // account would otherwise mislabel a watermarked file as clean.
        watermarked: watermarks || headerFlag === 'true',
        purpose: 'review-copy',
        usableAsFinalArtefact: applyToFinal && !watermarks,
        redactedTypes: targets,
        findingCount: active.length,
      };
    },

    /**
     * Flatten annotations and form fields into the page content.
     *
     * Load-bearing before signature for a real reason: an unflattened form
     * field or annotation can be edited after the fact, so "the reviewer
     * approved this" and "this is what gets signed" can quietly diverge. Same
     * watermark caveat applies, and the same rule — the flattened output is a
     * review artefact unless the tier is paid.
     */
    async flatten({ bytes = null, text = '', draft = null } = {}) {
      const instructions = {
        parts: [{ file: 'document' }],
        actions: [{ type: 'flatten' }],
      };
      const { bytes: out, res } = await runBuild({
        instructions, bytes, text, draft, expectBytes: true, step: 'flatten',
      });
      return {
        bytes: out,
        contentType: 'application/pdf',
        watermarked: watermarks || res?.headers?.get?.('x-nutrient-evaluation') === 'true',
        usableAsFinalArtefact: applyToFinal && !watermarks,
      };
    },

    /** Exposed so the server and policy engine share one definition. */
    detectPii,
    applyFindingsToDraft,
  };
}

function severityRank(severity) {
  return severity === 'high' ? 3 : severity === 'medium' ? 2 : 1;
}

export default { createNutrientClient, detectPii, applyFindingsToDraft, PII_TYPES, DEFAULT_BASE_URL };
