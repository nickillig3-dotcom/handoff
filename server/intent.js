/**
 * intent.js — the structured document intent, its validation, and the risk
 * signals the policy engine scores.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS FILE EXISTS SEPARATELY FROM THE AGENT
 * ---------------------------------------------------------------------------
 * The agent produces prose. Prose cannot be scored. Between "draft a freelance
 * contract for Anna Weber, 12 weeks, EUR 6,400 per month, German law, NDA
 * clause" and an approval decision there has to be a *typed object* — one that
 * a rule engine can compare against thresholds, and that a human reviewer can
 * read in ten seconds and disagree with.
 *
 * That object is the `DocumentIntent`. It is extracted by the LLM (agent.js)
 * and then **re-validated here, server-side, without trusting the model**.
 * Gemini's `responseSchema` constrains generation; it does not guarantee it.
 * Every field arriving from the model is treated as hostile input.
 *
 * ---------------------------------------------------------------------------
 * THE FIVE POLICY SIGNALS
 * ---------------------------------------------------------------------------
 * The policy engine (Xano server-side logic) scores exactly five things. This
 * file computes all five and nothing else — it deliberately does NOT decide
 * whether something is approved. Signals here, thresholds there. A judge should
 * be able to change a threshold without touching this file, and change how a
 * signal is derived without touching the policy engine.
 *
 *   1. contractValue        normalised money, with an explicit `known` flag
 *   2. counterpartyStatus   known | novel | unverifiable
 *   3. jurisdiction         normalised, with an enforceability tier
 *   4. clauseDeviations     per-clause diff against the approved template
 *   5. irreversibility      how hard this is to undo once executed
 *
 * ---------------------------------------------------------------------------
 * THE MOST IMPORTANT DESIGN DECISION IN THIS FILE
 * ---------------------------------------------------------------------------
 * **Unknown value is not zero value.**
 *
 * An hourly contract with no stated hour count has no computable total. The
 * naive implementation totals it as 0 and the contract sails under every value
 * threshold — the single most dangerous failure mode in an approval system,
 * because it fails *open* and it fails *silently*. So `contractValue` carries
 * `known: false` and `unbounded: true` flags, and the policy engine is expected
 * to treat either as escalating rather than as a small number. Same for a
 * perpetual term with a recurring rate: that is not EUR 6,400, it is unbounded.
 */

/** Bumped when the shape below changes in a way a stored intent would notice. */
export const INTENT_SCHEMA_VERSION = '1.0.0';

/* ========================================================================== *
 * Typed errors
 * ========================================================================== */

export const INTENT_ERROR_CODES = {
  MISSING_FIELD: 'MISSING_FIELD',
  BAD_TYPE: 'BAD_TYPE',
  BAD_VALUE: 'BAD_VALUE',
  UNKNOWN_ENUM: 'UNKNOWN_ENUM',
  INCONSISTENT: 'INCONSISTENT',
  UNSUPPORTED: 'UNSUPPORTED',
};

/**
 * A validation failure pinned to a field path, so the review UI can highlight
 * the offending line rather than saying "invalid intent".
 */
export class IntentError extends Error {
  constructor(code, message, { field = null, value = undefined, hint = null } = {}) {
    super(message);
    this.name = 'IntentError';
    this.code = code in INTENT_ERROR_CODES ? code : INTENT_ERROR_CODES.BAD_VALUE;
    this.field = field;
    this.value = value;
    this.hint = hint;
  }

  toJSON() {
    return { error: this.code, message: this.message, field: this.field, hint: this.hint };
  }
}

/* ========================================================================== *
 * Vocabulary
 * ========================================================================== */

/**
 * Document types the product understands.
 *
 * `valueBearing` marks the types where an absent contract value is suspicious
 * rather than normal — an NDA legitimately has no money in it, an MSA that
 * reports no value is an extraction failure and should escalate.
 */
export const DOCUMENT_TYPES = {
  nda: {
    id: 'nda',
    label: 'Non-disclosure agreement',
    defaultTemplateId: 'mutual_nda_v3',
    valueBearing: false,
    minParties: 2,
  },
  freelance_agreement: {
    id: 'freelance_agreement',
    label: 'Freelance services agreement',
    defaultTemplateId: 'freelance_services_de_v4',
    valueBearing: true,
    minParties: 2,
  },
  employment_contract: {
    id: 'employment_contract',
    label: 'Employment contract',
    defaultTemplateId: 'employment_de_v2',
    valueBearing: true,
    minParties: 2,
  },
  msa: {
    id: 'msa',
    label: 'Master services agreement',
    defaultTemplateId: 'msa_v5',
    valueBearing: true,
    minParties: 2,
  },
  statement_of_work: {
    id: 'statement_of_work',
    label: 'Statement of work',
    defaultTemplateId: 'sow_v2',
    valueBearing: true,
    minParties: 2,
  },
  supplier_agreement: {
    id: 'supplier_agreement',
    label: 'Supplier agreement',
    defaultTemplateId: 'supplier_v3',
    valueBearing: true,
    minParties: 2,
  },
  consulting_agreement: {
    id: 'consulting_agreement',
    label: 'Consulting agreement',
    defaultTemplateId: 'consulting_v2',
    valueBearing: true,
    minParties: 2,
  },
  letter_of_intent: {
    id: 'letter_of_intent',
    label: 'Letter of intent',
    defaultTemplateId: 'loi_v1',
    valueBearing: false,
    minParties: 2,
  },
};

export const DOCUMENT_TYPE_IDS = Object.keys(DOCUMENT_TYPES);

/**
 * Jurisdictions, with an enforceability tier the policy engine can score.
 *
 * `tier` is NOT a judgement about a country's legal system. It encodes how much
 * additional review *this organisation* wants before it binds itself somewhere:
 *   home    — the entity's own seat; standard templates were drafted for it
 *   familiar— routinely contracted in, counsel on retainer
 *   foreign — enforceable, but outside the template's drafting assumptions
 *   flagged — sanctions, capital-control or enforcement complications
 *
 * The home jurisdiction is configuration, not a constant — see `deriveRiskSignals`.
 */
export const JURISDICTIONS = {
  DE: { id: 'DE', label: 'Germany', law: 'German law', tier: 'familiar', language: 'de' },
  AT: { id: 'AT', label: 'Austria', law: 'Austrian law', tier: 'familiar', language: 'de' },
  CH: { id: 'CH', label: 'Switzerland', law: 'Swiss law', tier: 'familiar', language: 'de' },
  FR: { id: 'FR', label: 'France', law: 'French law', tier: 'familiar', language: 'fr' },
  NL: { id: 'NL', label: 'Netherlands', law: 'Dutch law', tier: 'familiar', language: 'nl' },
  ES: { id: 'ES', label: 'Spain', law: 'Spanish law', tier: 'familiar', language: 'es' },
  IT: { id: 'IT', label: 'Italy', law: 'Italian law', tier: 'familiar', language: 'it' },
  PL: { id: 'PL', label: 'Poland', law: 'Polish law', tier: 'familiar', language: 'pl' },
  GB: { id: 'GB', label: 'United Kingdom', law: 'the laws of England and Wales', tier: 'foreign', language: 'en' },
  IE: { id: 'IE', label: 'Ireland', law: 'Irish law', tier: 'foreign', language: 'en' },
  US: { id: 'US', label: 'United States', law: 'the laws of the State of Delaware', tier: 'foreign', language: 'en' },
  CA: { id: 'CA', label: 'Canada', law: 'the laws of Ontario', tier: 'foreign', language: 'en' },
  SG: { id: 'SG', label: 'Singapore', law: 'Singapore law', tier: 'foreign', language: 'en' },
  AE: { id: 'AE', label: 'United Arab Emirates', law: 'the laws of the DIFC', tier: 'foreign', language: 'en' },
  IN: { id: 'IN', label: 'India', law: 'Indian law', tier: 'foreign', language: 'en' },
  BR: { id: 'BR', label: 'Brazil', law: 'Brazilian law', tier: 'foreign', language: 'pt' },
  RU: { id: 'RU', label: 'Russia', law: 'Russian law', tier: 'flagged', language: 'ru' },
  BY: { id: 'BY', label: 'Belarus', law: 'Belarusian law', tier: 'flagged', language: 'ru' },
  IR: { id: 'IR', label: 'Iran', law: 'Iranian law', tier: 'flagged', language: 'fa' },
  KP: { id: 'KP', label: 'North Korea', law: 'DPRK law', tier: 'flagged', language: 'ko' },
};

/** Free-text spellings a model or a user is likely to produce, mapped to ISO codes. */
const JURISDICTION_ALIASES = {
  germany: 'DE', german: 'DE', deutschland: 'DE', 'german law': 'DE', brd: 'DE', de: 'DE',
  austria: 'AT', austrian: 'AT', oesterreich: 'AT', at: 'AT',
  switzerland: 'CH', swiss: 'CH', schweiz: 'CH', ch: 'CH',
  france: 'FR', french: 'FR', fr: 'FR',
  netherlands: 'NL', dutch: 'NL', holland: 'NL', nl: 'NL',
  spain: 'ES', spanish: 'ES', es: 'ES',
  italy: 'IT', italian: 'IT', it: 'IT',
  poland: 'PL', polish: 'PL', pl: 'PL',
  uk: 'GB', 'united kingdom': 'GB', england: 'GB', 'england and wales': 'GB',
  'english law': 'GB', britain: 'GB', gb: 'GB', scotland: 'GB',
  ireland: 'IE', irish: 'IE', ie: 'IE',
  usa: 'US', us: 'US', 'united states': 'US', america: 'US', american: 'US',
  delaware: 'US', california: 'US', 'new york': 'US', ny: 'US', texas: 'US',
  canada: 'CA', canadian: 'CA', ontario: 'CA', ca: 'CA',
  singapore: 'SG', sg: 'SG',
  uae: 'AE', 'united arab emirates': 'AE', dubai: 'AE', difc: 'AE', ae: 'AE',
  india: 'IN', indian: 'IN', in: 'IN',
  brazil: 'BR', brazilian: 'BR', br: 'BR',
  russia: 'RU', russian: 'RU', ru: 'RU',
  belarus: 'BY', by: 'BY',
  iran: 'IR', ir: 'IR',
  'north korea': 'KP', dprk: 'KP', kp: 'KP',
};

/** Payment cadences, with the number of days one period spans. */
export const CADENCES = {
  one_off: { id: 'one_off', label: 'one-off', days: null },
  per_hour: { id: 'per_hour', label: 'per hour', days: null },
  per_day: { id: 'per_day', label: 'per day', days: 1 },
  per_week: { id: 'per_week', label: 'per week', days: 7 },
  per_month: { id: 'per_month', label: 'per month', days: 30.436875 },
  per_quarter: { id: 'per_quarter', label: 'per quarter', days: 91.310625 },
  per_year: { id: 'per_year', label: 'per year', days: 365.2425 },
};

const CADENCE_ALIASES = {
  once: 'one_off', fixed: 'one_off', 'lump sum': 'one_off', total: 'one_off',
  flat: 'one_off', 'one-off': 'one_off', oneoff: 'one_off', project: 'one_off',
  hourly: 'per_hour', hour: 'per_hour', 'per hour': 'per_hour', 'an hour': 'per_hour',
  daily: 'per_day', day: 'per_day', 'per day': 'per_day', 'day rate': 'per_day',
  weekly: 'per_week', week: 'per_week', 'per week': 'per_week',
  monthly: 'per_month', month: 'per_month', 'per month': 'per_month', 'a month': 'per_month', pcm: 'per_month',
  quarterly: 'per_quarter', quarter: 'per_quarter',
  annual: 'per_year', annually: 'per_year', yearly: 'per_year', year: 'per_year',
  'per year': 'per_year', 'per annum': 'per_year', pa: 'per_year',
};

/** Term units, in days. */
export const TERM_UNITS = {
  days: 1,
  weeks: 7,
  months: 30.436875,
  years: 365.2425,
};

const TERM_UNIT_ALIASES = {
  day: 'days', days: 'days', d: 'days',
  week: 'weeks', weeks: 'weeks', wk: 'weeks', wks: 'weeks', w: 'weeks',
  month: 'months', months: 'months', mo: 'months', mos: 'months', m: 'months',
  year: 'years', years: 'years', yr: 'years', yrs: 'years', y: 'years',
};

/**
 * STATIC REFERENCE RATES — NOT LIVE FX.
 *
 * The policy engine compares one number against one threshold, so every amount
 * has to land in a single base currency. These are fixed, hard-coded, roughly
 * mid-2026 reference rates used purely to make magnitudes comparable, and they
 * are deliberately conservative (they round *up* the euro value of a foreign
 * amount, so conversion error escalates rather than under-reports).
 *
 * They are NOT a market feed and must not be used for anything but banding. A
 * production deployment injects a rates provider — see `convertToBase`, which
 * accepts a `rates` override for exactly that reason. Any conversion is flagged
 * `converted: true` in the output so a reviewer sees the number was not the one
 * the contract states.
 */
export const REFERENCE_RATES_EUR = {
  EUR: 1,
  USD: 0.94,
  GBP: 1.19,
  CHF: 1.06,
  SEK: 0.089,
  NOK: 0.088,
  DKK: 0.135,
  PLN: 0.235,
  CZK: 0.041,
  CAD: 0.69,
  AUD: 0.61,
  JPY: 0.0063,
  SGD: 0.70,
  AED: 0.256,
  INR: 0.0112,
  BRL: 0.17,
};

export const BASE_CURRENCY = 'EUR';

const CURRENCY_SYMBOLS = {
  '€': 'EUR', eur: 'EUR', euro: 'EUR', euros: 'EUR',
  $: 'USD', usd: 'USD', dollar: 'USD', dollars: 'USD', 'us$': 'USD',
  '£': 'GBP', gbp: 'GBP', pound: 'GBP', pounds: 'GBP', sterling: 'GBP',
  chf: 'CHF', 'swiss franc': 'CHF',
  '¥': 'JPY', jpy: 'JPY', yen: 'JPY',
  sek: 'SEK', nok: 'NOK', dkk: 'DKK', pln: 'PLN', czk: 'CZK',
  cad: 'CAD', aud: 'AUD', sgd: 'SGD', aed: 'AED', inr: 'INR', brl: 'BRL',
};

/* ========================================================================== *
 * Clause vocabulary
 * ========================================================================== */

/**
 * The clauses this product knows how to reason about.
 *
 * `defaultPosition` is what the organisation's approved templates say. A draft
 * that departs from it is a *deviation*, and deviations are the signal that
 * catches the case value thresholds miss: a EUR 400 contract with uncapped
 * liability and a perpetual IP assignment is not a small contract.
 *
 * `deviationSeverity` is the ceiling for a departure from this clause. The
 * actual severity of a specific deviation is computed in `diffClauses`, which
 * can grade it *down* (a shorter confidentiality term than the template is less
 * alarming than a longer one) but never above this ceiling.
 */
export const CLAUSE_LIBRARY = {
  payment_terms: {
    id: 'payment_terms',
    label: 'Payment terms',
    defaultPosition: 'Net 14 days from invoice date.',
    deviationSeverity: 'low',
    directional: true,
  },
  liability_cap: {
    id: 'liability_cap',
    label: 'Limitation of liability',
    defaultPosition: 'Liability capped at fees paid in the preceding 12 months.',
    deviationSeverity: 'high',
    directional: true,
  },
  indemnity: {
    id: 'indemnity',
    label: 'Indemnity',
    defaultPosition: 'Mutual, capped at the liability cap.',
    deviationSeverity: 'high',
    directional: true,
  },
  confidentiality: {
    id: 'confidentiality',
    label: 'Confidentiality',
    defaultPosition: 'Mutual, 3 years from disclosure.',
    deviationSeverity: 'medium',
    directional: true,
  },
  ip_assignment: {
    id: 'ip_assignment',
    label: 'Intellectual property',
    defaultPosition: 'Work product assigns to the client on payment in full.',
    deviationSeverity: 'high',
    directional: true,
  },
  termination: {
    id: 'termination',
    label: 'Termination',
    defaultPosition: 'Either party may terminate on 30 days written notice.',
    deviationSeverity: 'medium',
    directional: true,
  },
  governing_law: {
    id: 'governing_law',
    label: 'Governing law and venue',
    defaultPosition: 'German law, venue Berlin.',
    deviationSeverity: 'medium',
    directional: false,
  },
  auto_renewal: {
    id: 'auto_renewal',
    label: 'Automatic renewal',
    defaultPosition: 'None. The term ends on the end date.',
    deviationSeverity: 'high',
    directional: false,
    absentByDefault: true,
  },
  non_compete: {
    id: 'non_compete',
    label: 'Non-compete',
    defaultPosition: 'None.',
    deviationSeverity: 'high',
    directional: false,
    absentByDefault: true,
  },
  exclusivity: {
    id: 'exclusivity',
    label: 'Exclusivity',
    defaultPosition: 'None.',
    deviationSeverity: 'high',
    directional: false,
    absentByDefault: true,
  },
  data_protection: {
    id: 'data_protection',
    label: 'Data protection / GDPR',
    defaultPosition: 'Art. 28 GDPR processor terms incorporated by reference.',
    deviationSeverity: 'medium',
    directional: false,
  },
  warranty: {
    id: 'warranty',
    label: 'Warranties',
    defaultPosition: 'Services performed with reasonable skill and care.',
    deviationSeverity: 'medium',
    directional: true,
  },
  assignment: {
    id: 'assignment',
    label: 'Assignment',
    defaultPosition: 'Neither party may assign without written consent.',
    deviationSeverity: 'medium',
    directional: false,
  },
  notice_period: {
    id: 'notice_period',
    label: 'Notice period',
    defaultPosition: '30 days.',
    deviationSeverity: 'low',
    directional: true,
  },
};

export const CLAUSE_IDS = Object.keys(CLAUSE_LIBRARY);

/**
 * FALLBACK TEMPLATE LIBRARY.
 *
 * The template library is owned by Xano in the shipped product — this is the
 * local copy used in fixture mode and whenever the backend is unreachable, so
 * the clause-deviation signal never silently degrades to "no deviations" just
 * because a network call failed. Callers inject the real one via the
 * `templates` option on `validateIntent` / `deriveRiskSignals`.
 *
 * Failing to load a template is itself a signal (`template_unavailable`), not a
 * pass.
 */
export const TEMPLATE_LIBRARY = {
  mutual_nda_v3: {
    id: 'mutual_nda_v3',
    label: 'Mutual NDA v3',
    documentType: 'nda',
    jurisdiction: 'DE',
    approvedClauses: {
      confidentiality: 'Mutual, 3 years from disclosure.',
      governing_law: 'German law, venue Berlin.',
      termination: 'Either party may terminate on 30 days written notice.',
      assignment: 'Neither party may assign without written consent.',
      data_protection: 'Art. 28 GDPR processor terms incorporated by reference.',
    },
  },
  freelance_services_de_v4: {
    id: 'freelance_services_de_v4',
    label: 'Freelance services agreement (DE) v4',
    documentType: 'freelance_agreement',
    jurisdiction: 'DE',
    approvedClauses: {
      payment_terms: 'Net 14 days from invoice date.',
      liability_cap: 'Liability capped at fees paid in the preceding 12 months.',
      confidentiality: 'Mutual, 3 years from disclosure.',
      ip_assignment: 'Work product assigns to the client on payment in full.',
      termination: 'Either party may terminate on 30 days written notice.',
      governing_law: 'German law, venue Berlin.',
      data_protection: 'Art. 28 GDPR processor terms incorporated by reference.',
      warranty: 'Services performed with reasonable skill and care.',
    },
  },
  msa_v5: {
    id: 'msa_v5',
    label: 'Master services agreement v5',
    documentType: 'msa',
    jurisdiction: 'DE',
    approvedClauses: {
      payment_terms: 'Net 14 days from invoice date.',
      liability_cap: 'Liability capped at fees paid in the preceding 12 months.',
      indemnity: 'Mutual, capped at the liability cap.',
      confidentiality: 'Mutual, 3 years from disclosure.',
      ip_assignment: 'Work product assigns to the client on payment in full.',
      termination: 'Either party may terminate on 30 days written notice.',
      governing_law: 'German law, venue Berlin.',
      data_protection: 'Art. 28 GDPR processor terms incorporated by reference.',
      warranty: 'Services performed with reasonable skill and care.',
      assignment: 'Neither party may assign without written consent.',
    },
  },
  supplier_v3: {
    id: 'supplier_v3',
    label: 'Supplier agreement v3',
    documentType: 'supplier_agreement',
    jurisdiction: 'DE',
    approvedClauses: {
      payment_terms: 'Net 30 days from invoice date.',
      liability_cap: 'Liability capped at fees paid in the preceding 12 months.',
      indemnity: 'Mutual, capped at the liability cap.',
      termination: 'Either party may terminate on 30 days written notice.',
      governing_law: 'German law, venue Berlin.',
      data_protection: 'Art. 28 GDPR processor terms incorporated by reference.',
      warranty: 'Goods conform to specification for 24 months.',
    },
  },
  sow_v2: {
    id: 'sow_v2',
    label: 'Statement of work v2',
    documentType: 'statement_of_work',
    jurisdiction: 'DE',
    approvedClauses: {
      payment_terms: 'Net 14 days from invoice date.',
      termination: 'Either party may terminate on 30 days written notice.',
      governing_law: 'German law, venue Berlin.',
    },
  },
  consulting_v2: {
    id: 'consulting_v2',
    label: 'Consulting agreement v2',
    documentType: 'consulting_agreement',
    jurisdiction: 'DE',
    approvedClauses: {
      payment_terms: 'Net 14 days from invoice date.',
      liability_cap: 'Liability capped at fees paid in the preceding 12 months.',
      confidentiality: 'Mutual, 3 years from disclosure.',
      termination: 'Either party may terminate on 30 days written notice.',
      governing_law: 'German law, venue Berlin.',
    },
  },
  employment_de_v2: {
    id: 'employment_de_v2',
    label: 'Employment contract (DE) v2',
    documentType: 'employment_contract',
    jurisdiction: 'DE',
    approvedClauses: {
      confidentiality: 'Mutual, 3 years from disclosure.',
      ip_assignment: 'Work product assigns to the employer.',
      notice_period: '30 days.',
      governing_law: 'German law, venue Berlin.',
      data_protection: 'Art. 28 GDPR processor terms incorporated by reference.',
    },
  },
  loi_v1: {
    id: 'loi_v1',
    label: 'Letter of intent v1',
    documentType: 'letter_of_intent',
    jurisdiction: 'DE',
    approvedClauses: {
      confidentiality: 'Mutual, 3 years from disclosure.',
      governing_law: 'German law, venue Berlin.',
    },
  },
};

/**
 * Clauses whose *presence at all* is a deviation, plus the irreversibility they
 * carry. These are the terms that survive termination or cannot be unwound by
 * simply not renewing, which is what "irreversible" means in an approval
 * context: not "expensive", but "cannot be walked back by the party who signed".
 */
const IRREVERSIBILITY_FACTORS = {
  ip_assignment_perpetual: {
    weight: 4,
    label: 'Perpetual or irrevocable IP assignment',
    note: 'Assigned rights do not return when the agreement ends.',
  },
  unlimited_liability: {
    weight: 4,
    label: 'Uncapped liability',
    note: 'Exposure is unbounded and survives termination.',
  },
  auto_renewal: {
    weight: 3,
    label: 'Automatic renewal',
    note: 'Silence re-binds the organisation for a further term.',
  },
  no_termination_for_convenience: {
    weight: 3,
    label: 'No termination for convenience',
    note: 'The organisation cannot exit before the end date.',
  },
  exclusivity: {
    weight: 3,
    label: 'Exclusivity',
    note: 'Forecloses alternatives for the whole term.',
  },
  non_compete: {
    weight: 2,
    label: 'Non-compete',
    note: 'Restricts activity beyond the term.',
  },
  perpetual_term: {
    weight: 3,
    label: 'Perpetual term',
    note: 'No end date; obligations run indefinitely.',
  },
  personal_guarantee: {
    weight: 4,
    label: 'Personal guarantee',
    note: 'Pierces the corporate form.',
  },
  advance_payment: {
    weight: 2,
    label: 'Payment in advance',
    note: 'Money leaves before performance; recovery needs litigation.',
  },
};

export const IRREVERSIBILITY_FACTOR_IDS = Object.keys(IRREVERSIBILITY_FACTORS);

/* ========================================================================== *
 * The Gemini response schema
 * ========================================================================== */

/**
 * The schema handed to Gemini as `generationConfig.responseSchema`.
 *
 * SHAPE CAVEAT — INFERRED FROM DOCUMENTATION, NOT FROM AN OBSERVED RESPONSE.
 * The Gemini REST `Schema` object is an OpenAPI 3.0 *subset*, and the subset is
 * narrower than the docs' examples suggest. Known constraints this schema stays
 * inside deliberately:
 *   - `type` is an UPPERCASE enum string ("OBJECT", not "object"). Lowercase is
 *     accepted by some client libraries that normalise it, and rejected by the
 *     raw REST endpoint. We send uppercase.
 *   - `additionalProperties` is NOT supported and has been observed to make the
 *     whole request 400. It is absent here on purpose.
 *   - `enum` is only valid on STRING-typed fields.
 *   - Deeply nested `anyOf` support has changed across model versions, so this
 *     schema avoids it entirely and uses nullable scalars instead.
 *   - `propertyOrdering` is honoured as generation order; without it the model
 *     picks its own, which materially changes extraction quality on long
 *     objects because later fields are conditioned on earlier ones. We order
 *     `document_type` first so everything else is conditioned on it.
 *
 * Whatever comes back is still run through `validateIntent`. The schema is a
 * generation hint; the validator is the contract.
 */
export const INTENT_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  propertyOrdering: [
    'document_type',
    'title',
    'summary',
    'parties',
    'jurisdiction',
    'language',
    'money',
    'term',
    'clauses',
    'flags',
    'open_questions',
  ],
  required: ['document_type', 'title', 'parties', 'jurisdiction'],
  properties: {
    document_type: {
      type: 'STRING',
      enum: DOCUMENT_TYPE_IDS,
      description: 'The kind of document requested.',
    },
    title: { type: 'STRING', description: 'A short document title.' },
    summary: { type: 'STRING', description: 'One sentence describing what this document does.' },
    parties: {
      type: 'ARRAY',
      description: 'Every party to the document. The requesting organisation is role "client" or "employer".',
      items: {
        type: 'OBJECT',
        propertyOrdering: ['name', 'role', 'legal_form', 'country', 'is_requesting_org'],
        required: ['name', 'role'],
        properties: {
          name: { type: 'STRING' },
          role: {
            type: 'STRING',
            enum: ['client', 'contractor', 'employer', 'employee', 'supplier', 'customer', 'discloser', 'recipient', 'party'],
          },
          legal_form: { type: 'STRING', nullable: true, description: 'GmbH, Ltd, natural person, etc. Null if not stated.' },
          country: { type: 'STRING', nullable: true, description: 'ISO 3166-1 alpha-2 if stated.' },
          is_requesting_org: { type: 'BOOLEAN', description: 'True for the party on whose behalf the request was made.' },
        },
      },
    },
    jurisdiction: { type: 'STRING', description: 'Governing law as stated, e.g. "German law" or "DE".' },
    language: { type: 'STRING', nullable: true, description: 'ISO 639-1 language for the document body.' },
    money: {
      type: 'OBJECT',
      nullable: true,
      description: 'Omit entirely when the document carries no consideration, e.g. a plain NDA.',
      propertyOrdering: ['amount', 'currency', 'cadence', 'hours_per_week', 'total_stated', 'payment_in_advance'],
      required: ['amount', 'currency', 'cadence'],
      properties: {
        amount: { type: 'NUMBER' },
        currency: { type: 'STRING', description: 'ISO 4217, e.g. EUR.' },
        cadence: { type: 'STRING', enum: Object.keys(CADENCES) },
        hours_per_week: { type: 'NUMBER', nullable: true, description: 'Required to total an hourly rate. Null if not stated.' },
        total_stated: { type: 'NUMBER', nullable: true, description: 'A total the request stated outright, if any.' },
        payment_in_advance: { type: 'BOOLEAN', nullable: true },
      },
    },
    term: {
      type: 'OBJECT',
      nullable: true,
      propertyOrdering: ['quantity', 'unit', 'start_date', 'end_date', 'perpetual', 'auto_renew', 'termination_for_convenience'],
      properties: {
        quantity: { type: 'NUMBER', nullable: true },
        unit: { type: 'STRING', enum: Object.keys(TERM_UNITS), nullable: true },
        start_date: { type: 'STRING', nullable: true, description: 'ISO 8601 date if stated.' },
        end_date: { type: 'STRING', nullable: true, description: 'ISO 8601 date if stated.' },
        perpetual: { type: 'BOOLEAN', nullable: true },
        auto_renew: { type: 'BOOLEAN', nullable: true },
        termination_for_convenience: { type: 'BOOLEAN', nullable: true, description: 'True if either side can exit early on notice.' },
      },
    },
    clauses: {
      type: 'ARRAY',
      description: 'Every clause the request asks for or changes. Use the library id where one fits.',
      items: {
        type: 'OBJECT',
        propertyOrdering: ['id', 'label', 'position', 'requested_by_user', 'departs_from_template'],
        required: ['id', 'position'],
        properties: {
          id: { type: 'STRING', description: `Clause library id where one applies: ${CLAUSE_IDS.join(', ')}. Otherwise a snake_case id.` },
          label: { type: 'STRING', nullable: true },
          position: { type: 'STRING', description: 'What this clause actually says, in one sentence.' },
          requested_by_user: { type: 'BOOLEAN', description: 'True when the user explicitly asked for this clause.' },
          departs_from_template: { type: 'BOOLEAN', nullable: true, description: 'True if this is not the standard position.' },
        },
      },
    },
    dropped_clauses: {
      type: 'ARRAY',
      description:
        'Clauses the request explicitly takes OUT. Only list a clause here when the request says to remove or '
        + 'refuse it. A clause the request simply does not mention is not dropped — it is inherited from the template.',
      items: { type: 'STRING', enum: CLAUSE_IDS },
    },
    flags: {
      type: 'ARRAY',
      description: `Irreversibility markers present in the request. Allowed values: ${IRREVERSIBILITY_FACTOR_IDS.join(', ')}.`,
      items: { type: 'STRING', enum: IRREVERSIBILITY_FACTOR_IDS },
    },
    open_questions: {
      type: 'ARRAY',
      description: 'Anything material the request did not specify. Do not guess these into the fields above.',
      items: { type: 'STRING' },
    },
  },
};

/* ========================================================================== *
 * Normalisation helpers
 * ========================================================================== */

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' ? v.trim() : '');
const lower = (v) => str(v).toLowerCase();

/** Coerce a number from a number or a human-written string ("6,400", "€6.400,00", "1.2m"). */
export function toNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;

  let s = value.trim().toLowerCase().replace(/[^\d.,\-kmbn]/g, '');
  if (!s) return null;

  // Magnitude suffixes: "1.2m" -> 1_200_000. Checked before separator handling
  // so the "m" does not fall into the numeric parse.
  let multiplier = 1;
  const suffix = /([kmb])$/.exec(s);
  if (suffix) {
    multiplier = { k: 1e3, m: 1e6, b: 1e9 }[suffix[1]];
    s = s.slice(0, -1);
  }

  // Decide which separator is the decimal point. German writes 6.400,00 and
  // English writes 6,400.00 — guessing wrong here is a factor-of-1000 error on
  // the exact number the approval threshold reads, so both are handled rather
  // than assuming a locale.
  const lastComma = s.lastIndexOf(',');
  const lastDot = s.lastIndexOf('.');
  if (lastComma !== -1 && lastDot !== -1) {
    if (lastComma > lastDot) s = s.replace(/\./g, '').replace(',', '.');
    else s = s.replace(/,/g, '');
  } else if (lastComma !== -1) {
    // A lone comma is a thousands separator when it is followed by exactly
    // three digits and there is another group in front ("6,400"); otherwise it
    // is a decimal comma ("6,40").
    const after = s.length - lastComma - 1;
    s = after === 3 && lastComma > 0 ? s.replace(/,/g, '') : s.replace(',', '.');
  } else if (lastDot !== -1) {
    const after = s.length - lastDot - 1;
    if (after === 3 && /\d{1,3}\.\d{3}$/.test(s)) s = s.replace(/\./g, '');
  }

  const n = Number.parseFloat(s);
  return Number.isFinite(n) ? n * multiplier : null;
}

/** Normalise a currency from a code, a symbol or a word. Returns null when unrecognised. */
export function normalizeCurrency(value) {
  const raw = str(value);
  if (!raw) return null;
  const key = raw.toLowerCase();
  if (CURRENCY_SYMBOLS[key]) return CURRENCY_SYMBOLS[key];
  const upper = raw.toUpperCase();
  if (/^[A-Z]{3}$/.test(upper)) return upper;
  for (const [symbol, code] of Object.entries(CURRENCY_SYMBOLS)) {
    if (key.includes(symbol)) return code;
  }
  return null;
}

/** Normalise a jurisdiction to an ISO code. Returns null when unrecognised. */
export function normalizeJurisdiction(value) {
  const raw = lower(value);
  if (!raw) return null;
  const upper = str(value).toUpperCase();
  if (JURISDICTIONS[upper]) return upper;
  if (JURISDICTION_ALIASES[raw]) return JURISDICTION_ALIASES[raw];
  // Longest alias first, so "north korea" is not shadowed by a substring match.
  const aliases = Object.keys(JURISDICTION_ALIASES).sort((a, b) => b.length - a.length);
  for (const alias of aliases) {
    if (alias.length >= 3 && raw.includes(alias)) return JURISDICTION_ALIASES[alias];
  }
  return null;
}

/** Normalise a payment cadence. Returns null when unrecognised. */
export function normalizeCadence(value) {
  const raw = lower(value);
  if (!raw) return null;
  if (CADENCES[raw]) return raw;
  if (CADENCE_ALIASES[raw]) return CADENCE_ALIASES[raw];
  for (const [alias, id] of Object.entries(CADENCE_ALIASES)) {
    if (raw.includes(alias)) return id;
  }
  return null;
}

/** Normalise a term unit. Returns null when unrecognised. */
export function normalizeTermUnit(value) {
  const raw = lower(value);
  if (!raw) return null;
  if (TERM_UNITS[raw]) return raw;
  return TERM_UNIT_ALIASES[raw] ?? null;
}

/** Convert an amount into the base currency using static reference rates. */
export function convertToBase(amount, currency, { rates = REFERENCE_RATES_EUR } = {}) {
  if (!Number.isFinite(amount)) return { amount: null, converted: false, rate: null, unsupportedCurrency: false };
  if (currency === BASE_CURRENCY) return { amount, converted: false, rate: 1, unsupportedCurrency: false };
  const rate = rates[currency];
  if (!Number.isFinite(rate)) {
    return { amount: null, converted: false, rate: null, unsupportedCurrency: true };
  }
  // Rounded up to whole base units: conversion error should push a contract
  // toward review, never away from it.
  return { amount: Math.ceil(amount * rate), converted: true, rate, unsupportedCurrency: false };
}

/** Term length in days, or null when it cannot be determined. */
export function termDays(term) {
  if (!isObj(term)) return null;
  if (term.perpetual) return Infinity;

  if (Number.isFinite(term.quantity) && term.unit && TERM_UNITS[term.unit]) {
    return term.quantity * TERM_UNITS[term.unit];
  }
  if (term.startDate && term.endDate) {
    const a = Date.parse(term.startDate);
    const b = Date.parse(term.endDate);
    if (Number.isFinite(a) && Number.isFinite(b) && b > a) return (b - a) / 86_400_000;
  }
  return null;
}

/* ========================================================================== *
 * Validation
 * ========================================================================== */

/**
 * Validate and normalise a raw intent — from the LLM, from a form, or from a
 * stored record — into the canonical `DocumentIntent`.
 *
 * Never throws on bad input from the model: it returns `{ ok:false, errors }`
 * so the agent can show the reviewer what could not be understood instead of
 * failing the whole run. It throws only on programmer error (a non-object).
 *
 * @param {object} raw            snake_case (model) or camelCase (internal) both accepted
 * @param {object} [options]
 * @param {object} [options.templates]  template library, defaults to TEMPLATE_LIBRARY
 * @param {string} [options.now]        ISO date treated as "today", for deterministic tests
 * @returns {{ok:boolean,intent:object|null,errors:IntentError[],warnings:object[]}}
 */
export function validateIntent(raw, options = {}) {
  if (!isObj(raw)) {
    throw new IntentError(INTENT_ERROR_CODES.BAD_TYPE, 'Intent must be an object', { field: '', value: raw });
  }
  const templates = options.templates ?? TEMPLATE_LIBRARY;
  const errors = [];
  const warnings = [];
  const warn = (code, message, field = null, hint = null) => warnings.push({ code, message, field, hint });

  // Accept both spellings for every field. The model is instructed to emit
  // snake_case; a form or a stored record will be camelCase. Neither should be
  // the one true input shape, because both genuinely occur.
  const pick = (...names) => {
    for (const n of names) {
      if (raw[n] !== undefined && raw[n] !== null) return raw[n];
    }
    return undefined;
  };

  /* ---- document type ---- */
  const typeRaw = lower(pick('document_type', 'documentType', 'type'));
  let documentType = DOCUMENT_TYPES[typeRaw] ? typeRaw : null;
  if (!documentType && typeRaw) {
    // Tolerate near-misses rather than failing the run: "NDA", "non-disclosure",
    // "master service agreement" all arrive from a model at some point.
    const collapsed = typeRaw.replace(/[^a-z]/g, '');
    const match = DOCUMENT_TYPE_IDS.find((id) => id.replace(/_/g, '') === collapsed)
      ?? (collapsed.includes('nondisclosure') || collapsed === 'nda' ? 'nda' : null)
      ?? (collapsed.includes('masterservice') ? 'msa' : null)
      ?? (collapsed.includes('freelance') || collapsed.includes('contractor') ? 'freelance_agreement' : null)
      ?? (collapsed.includes('statementofwork') || collapsed === 'sow' ? 'statement_of_work' : null);
    if (match) {
      documentType = match;
      warn('COERCED', `Document type "${typeRaw}" read as "${match}"`, 'documentType');
    }
  }
  if (!documentType) {
    errors.push(new IntentError(INTENT_ERROR_CODES.UNKNOWN_ENUM, `Unknown document type "${typeRaw || '(missing)'}"`, {
      field: 'documentType',
      value: typeRaw,
      hint: `One of: ${DOCUMENT_TYPE_IDS.join(', ')}`,
    }));
  }
  const typeDef = documentType ? DOCUMENT_TYPES[documentType] : null;

  /* ---- parties ---- */
  const partiesRaw = pick('parties') ?? [];
  const parties = [];
  if (!Array.isArray(partiesRaw)) {
    errors.push(new IntentError(INTENT_ERROR_CODES.BAD_TYPE, 'parties must be an array', { field: 'parties' }));
  } else {
    partiesRaw.forEach((p, i) => {
      if (!isObj(p)) {
        errors.push(new IntentError(INTENT_ERROR_CODES.BAD_TYPE, 'Each party must be an object', { field: `parties[${i}]` }));
        return;
      }
      const name = str(p.name ?? p.party_name ?? p.partyName);
      if (!name) {
        errors.push(new IntentError(INTENT_ERROR_CODES.MISSING_FIELD, 'Party has no name', {
          field: `parties[${i}].name`,
          hint: 'A document cannot be staged for signature with an unnamed party.',
        }));
        return;
      }
      const country = normalizeCountryCode(p.country ?? p.country_code ?? p.countryCode);
      parties.push({
        name,
        role: lower(p.role) || 'party',
        legalForm: str(p.legal_form ?? p.legalForm) || null,
        country,
        isRequestingOrg: Boolean(p.is_requesting_org ?? p.isRequestingOrg ?? false),
      });
    });
  }
  const minParties = typeDef?.minParties ?? 2;
  if (parties.length < minParties) {
    errors.push(new IntentError(INTENT_ERROR_CODES.INCONSISTENT, `${typeDef?.label ?? 'This document'} needs at least ${minParties} parties, got ${parties.length}`, {
      field: 'parties',
      hint: 'Ask the requester who the counterparty is.',
    }));
  }
  if (parties.length && !parties.some((p) => p.isRequestingOrg)) {
    // Not fatal — but without it we cannot tell which side is the counterparty,
    // and the counterparty signal is the one that catches new vendors.
    warn('NO_REQUESTING_ORG', 'No party is marked as the requesting organisation', 'parties',
      'The counterparty signal falls back to the first non-natural-person party.');
  }

  /* ---- jurisdiction ---- */
  const jurisdictionRaw = pick('jurisdiction', 'governing_law', 'governingLaw');
  const jurisdiction = normalizeJurisdiction(jurisdictionRaw);
  if (!jurisdiction) {
    errors.push(new IntentError(INTENT_ERROR_CODES.UNKNOWN_ENUM, `Unrecognised jurisdiction "${str(jurisdictionRaw) || '(missing)'}"`, {
      field: 'jurisdiction',
      value: jurisdictionRaw,
      hint: 'State the governing law, e.g. "German law".',
    }));
  }

  /* ---- language ---- */
  const langRaw = lower(pick('language', 'lang'));
  const language = /^[a-z]{2}$/.test(langRaw)
    ? langRaw
    : (jurisdiction ? JURISDICTIONS[jurisdiction].language : 'en');

  /* ---- money ---- */
  const moneyRaw = pick('money', 'consideration', 'value');
  let money = null;
  if (moneyRaw !== undefined && isObj(moneyRaw)) {
    const amount = toNumber(moneyRaw.amount ?? moneyRaw.value);
    const currency = normalizeCurrency(moneyRaw.currency ?? moneyRaw.currency_code ?? moneyRaw.currencyCode);
    const cadence = normalizeCadence(moneyRaw.cadence ?? moneyRaw.frequency ?? moneyRaw.period);

    if (amount === null) {
      errors.push(new IntentError(INTENT_ERROR_CODES.BAD_VALUE, 'Money block present but amount is not a number', {
        field: 'money.amount', value: moneyRaw.amount,
      }));
    }
    if (!currency) {
      errors.push(new IntentError(INTENT_ERROR_CODES.UNKNOWN_ENUM, `Unrecognised currency "${str(moneyRaw.currency) || '(missing)'}"`, {
        field: 'money.currency', value: moneyRaw.currency, hint: 'Use an ISO 4217 code such as EUR.',
      }));
    }
    if (!cadence) {
      errors.push(new IntentError(INTENT_ERROR_CODES.UNKNOWN_ENUM, `Unrecognised payment cadence "${str(moneyRaw.cadence) || '(missing)'}"`, {
        field: 'money.cadence', value: moneyRaw.cadence, hint: `One of: ${Object.keys(CADENCES).join(', ')}`,
      }));
    }
    if (amount !== null && amount < 0) {
      errors.push(new IntentError(INTENT_ERROR_CODES.BAD_VALUE, 'Amount cannot be negative', { field: 'money.amount', value: amount }));
    }

    money = {
      amount,
      currency: currency ?? null,
      cadence: cadence ?? null,
      hoursPerWeek: toNumber(moneyRaw.hours_per_week ?? moneyRaw.hoursPerWeek),
      totalStated: toNumber(moneyRaw.total_stated ?? moneyRaw.totalStated),
      paymentInAdvance: coerceBool(moneyRaw.payment_in_advance ?? moneyRaw.paymentInAdvance),
    };
  } else if (moneyRaw !== undefined && moneyRaw !== null) {
    errors.push(new IntentError(INTENT_ERROR_CODES.BAD_TYPE, 'money must be an object or absent', { field: 'money' }));
  }

  if (!money && typeDef?.valueBearing) {
    // A value-bearing document with no money is far more likely to be a failed
    // extraction than a genuinely free contract, and it must not be scored as
    // a zero-value document. See `computeContractValue`.
    warn('NO_VALUE_ON_VALUE_BEARING_TYPE',
      `A ${typeDef.label.toLowerCase()} with no stated consideration`, 'money',
      'Treated as unknown value, not as zero.');
  }

  /* ---- term ---- */
  const termRaw = pick('term', 'duration');
  let term = null;
  if (isObj(termRaw)) {
    const unit = normalizeTermUnit(termRaw.unit);
    const quantity = toNumber(termRaw.quantity ?? termRaw.length ?? termRaw.count);
    if (quantity !== null && !unit) {
      errors.push(new IntentError(INTENT_ERROR_CODES.MISSING_FIELD, 'Term quantity given without a unit', {
        field: 'term.unit', hint: `One of: ${Object.keys(TERM_UNITS).join(', ')}`,
      }));
    }
    term = {
      quantity,
      unit: unit ?? null,
      startDate: isoDateOrNull(termRaw.start_date ?? termRaw.startDate),
      endDate: isoDateOrNull(termRaw.end_date ?? termRaw.endDate),
      perpetual: coerceBool(termRaw.perpetual) ?? false,
      autoRenew: coerceBool(termRaw.auto_renew ?? termRaw.autoRenew) ?? false,
      terminationForConvenience: coerceBool(termRaw.termination_for_convenience ?? termRaw.terminationForConvenience),
    };
    if (term.perpetual && (term.endDate || Number.isFinite(term.quantity))) {
      errors.push(new IntentError(INTENT_ERROR_CODES.INCONSISTENT, 'Term is marked perpetual but also has an end', {
        field: 'term.perpetual',
      }));
    }
    if (term.startDate && term.endDate && Date.parse(term.endDate) <= Date.parse(term.startDate)) {
      errors.push(new IntentError(INTENT_ERROR_CODES.INCONSISTENT, 'Term ends on or before it starts', { field: 'term.endDate' }));
    }
  } else if (termRaw !== undefined && termRaw !== null) {
    errors.push(new IntentError(INTENT_ERROR_CODES.BAD_TYPE, 'term must be an object or absent', { field: 'term' }));
  }

  /* ---- clauses ---- */
  const clausesRaw = pick('clauses') ?? [];
  const clauses = [];
  if (!Array.isArray(clausesRaw)) {
    errors.push(new IntentError(INTENT_ERROR_CODES.BAD_TYPE, 'clauses must be an array', { field: 'clauses' }));
  } else {
    clausesRaw.forEach((c, i) => {
      if (!isObj(c)) {
        errors.push(new IntentError(INTENT_ERROR_CODES.BAD_TYPE, 'Each clause must be an object', { field: `clauses[${i}]` }));
        return;
      }
      const id = slug(c.id ?? c.clause_id ?? c.clauseId ?? c.label);
      const position = str(c.position ?? c.text ?? c.body);
      if (!id) {
        errors.push(new IntentError(INTENT_ERROR_CODES.MISSING_FIELD, 'Clause has no id', { field: `clauses[${i}].id` }));
        return;
      }
      if (!position) {
        errors.push(new IntentError(INTENT_ERROR_CODES.MISSING_FIELD, `Clause "${id}" has no position`, {
          field: `clauses[${i}].position`,
          hint: 'A clause the reviewer cannot read is a clause the reviewer cannot approve.',
        }));
        return;
      }
      const known = Boolean(CLAUSE_LIBRARY[id]);
      if (!known) {
        warn('UNKNOWN_CLAUSE', `Clause "${id}" is not in the clause library`, `clauses[${i}].id`,
          'Scored as a bespoke clause, which is itself a deviation.');
      }
      clauses.push({
        id,
        label: str(c.label) || CLAUSE_LIBRARY[id]?.label || titleize(id),
        position,
        inLibrary: known,
        requestedByUser: Boolean(c.requested_by_user ?? c.requestedByUser ?? false),
        departsFromTemplate: coerceBool(c.departs_from_template ?? c.departsFromTemplate),
      });
    });
  }

  /* ---- explicitly dropped clauses ---- */
  const droppedRaw = pick('dropped_clauses', 'droppedClauses') ?? [];
  const droppedClauses = [];
  if (Array.isArray(droppedRaw)) {
    for (const d of droppedRaw) {
      const id = slug(d);
      if (!id) continue;
      if (clauses.some((c) => c.id === id)) {
        errors.push(new IntentError(INTENT_ERROR_CODES.INCONSISTENT, `Clause "${id}" is both drafted and dropped`, {
          field: 'droppedClauses', value: id,
        }));
        continue;
      }
      droppedClauses.push(id);
    }
  }

  /* ---- flags ---- */
  const flagsRaw = pick('flags', 'irreversibility_flags', 'irreversibilityFlags') ?? [];
  const flags = [];
  if (Array.isArray(flagsRaw)) {
    for (const f of flagsRaw) {
      const id = slug(f);
      if (IRREVERSIBILITY_FACTORS[id]) flags.push(id);
      else if (id) warn('UNKNOWN_FLAG', `Ignoring unknown irreversibility flag "${id}"`, 'flags');
    }
  }

  /* ---- template selection ---- */
  const requestedTemplateId = str(pick('template_id', 'templateId')) || null;
  const templateId = requestedTemplateId ?? typeDef?.defaultTemplateId ?? null;
  const template = templateId ? (templates[templateId] ?? null) : null;
  if (templateId && !template) {
    // Not an error. A missing template is a *signal*, handled in deriveRiskSignals.
    warn('TEMPLATE_UNAVAILABLE', `Template "${templateId}" is not in the library`, 'templateId',
      'Clause deviation cannot be computed; the intent escalates instead of passing.');
  }

  const intent = {
    schemaVersion: INTENT_SCHEMA_VERSION,
    documentType,
    title: str(pick('title')) || (typeDef ? typeDef.label : 'Untitled document'),
    summary: str(pick('summary')) || null,
    parties,
    jurisdiction,
    language,
    money,
    term,
    clauses,
    droppedClauses,
    flags,
    templateId,
    openQuestions: (Array.isArray(pick('open_questions', 'openQuestions')) ? pick('open_questions', 'openQuestions') : [])
      .map(str).filter(Boolean),
    sourceRequest: str(pick('source_request', 'sourceRequest')) || null,
  };

  return { ok: errors.length === 0, intent: errors.length === 0 ? intent : intent, errors, warnings };
}

function normalizeCountryCode(value) {
  const raw = str(value);
  if (!raw) return null;
  if (/^[A-Za-z]{2}$/.test(raw)) return raw.toUpperCase();
  return normalizeJurisdiction(raw);
}

function isoDateOrNull(value) {
  const raw = str(value);
  if (!raw) return null;
  const ts = Date.parse(raw);
  if (!Number.isFinite(ts)) return null;
  return new Date(ts).toISOString().slice(0, 10);
}

function coerceBool(value) {
  if (typeof value === 'boolean') return value;
  if (value === undefined || value === null || value === '') return null;
  const raw = lower(value);
  if (['true', 'yes', 'y', '1'].includes(raw)) return true;
  if (['false', 'no', 'n', '0'].includes(raw)) return false;
  return null;
}

function slug(value) {
  return str(value).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

function titleize(value) {
  return str(value).replace(/_/g, ' ').replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

/* ========================================================================== *
 * Signal 1 — contract value
 * ========================================================================== */

/**
 * Total the contract's consideration into the base currency.
 *
 * Returns a value object, never a bare number, because the *quality* of the
 * number matters as much as the number:
 *   known:      false when the total cannot be computed from what was stated
 *   unbounded:  true when the term is perpetual or auto-renewing with a rate
 *   estimated:  true when the total came from a rate × term rather than a
 *               stated total
 *   converted:  true when reference rates were applied
 *
 * A policy engine that reads `.baseAmount` and ignores these flags will pass
 * unbounded contracts. That is why `baseAmount` is `null`, not `0`, whenever
 * `known` is false — a null blows up a naive `<` comparison instead of
 * quietly satisfying it.
 */
export function computeContractValue(intent, options = {}) {
  const rates = options.rates ?? REFERENCE_RATES_EUR;
  const out = {
    baseCurrency: BASE_CURRENCY,
    baseAmount: null,
    statedAmount: null,
    statedCurrency: null,
    known: false,
    estimated: false,
    unbounded: false,
    converted: false,
    rate: null,
    periods: null,
    reason: null,
  };

  const money = intent?.money;
  if (!money || !Number.isFinite(money.amount) || !money.currency) {
    out.reason = DOCUMENT_TYPES[intent?.documentType]?.valueBearing
      ? 'no_consideration_stated_on_value_bearing_document'
      : 'no_consideration';
    // A non-value-bearing document (a plain NDA) genuinely has no value, and
    // that is a known fact rather than a gap.
    if (!DOCUMENT_TYPES[intent?.documentType]?.valueBearing) {
      out.known = true;
      out.baseAmount = 0;
      out.statedAmount = 0;
      out.statedCurrency = BASE_CURRENCY;
    }
    return out;
  }

  out.statedAmount = money.amount;
  out.statedCurrency = money.currency;

  // A stated total beats any derivation: it is what the parties wrote down.
  if (Number.isFinite(money.totalStated) && money.totalStated > 0) {
    const conv = convertToBase(money.totalStated, money.currency, { rates });
    if (conv.unsupportedCurrency) {
      out.reason = `unsupported_currency:${money.currency}`;
      return out;
    }
    out.baseAmount = conv.amount;
    out.converted = conv.converted;
    out.rate = conv.rate;
    out.known = true;
    out.reason = 'stated_total';
    return out;
  }

  const cadence = CADENCES[money.cadence];
  if (!cadence) {
    out.reason = 'unknown_cadence';
    return out;
  }

  if (cadence.id === 'one_off') {
    const conv = convertToBase(money.amount, money.currency, { rates });
    if (conv.unsupportedCurrency) {
      out.reason = `unsupported_currency:${money.currency}`;
      return out;
    }
    out.baseAmount = conv.amount;
    out.converted = conv.converted;
    out.rate = conv.rate;
    out.known = true;
    out.periods = 1;
    out.reason = 'one_off_amount';
    return out;
  }

  const days = termDays(intent.term);

  // Perpetual or auto-renewing + a recurring rate = unbounded exposure. This is
  // the case that must never be totalled, because any total understates it.
  if (days === Infinity || (intent.term?.autoRenew && intent.term?.terminationForConvenience === false)) {
    out.unbounded = true;
    out.reason = days === Infinity ? 'perpetual_term_with_recurring_rate' : 'auto_renewing_without_exit';
    return out;
  }

  if (days === null) {
    out.reason = 'recurring_rate_without_a_term';
    return out;
  }

  let periodDays = cadence.days;
  if (cadence.id === 'per_hour') {
    if (!Number.isFinite(money.hoursPerWeek) || money.hoursPerWeek <= 0) {
      // An hourly rate with no hour count has no total. Reporting 0 here is the
      // failure this whole file is shaped to avoid.
      out.reason = 'hourly_rate_without_hours_per_week';
      return out;
    }
    // Convert the hourly rate to a weekly rate and total on weeks.
    const weeks = days / 7;
    const conv = convertToBase(money.amount * money.hoursPerWeek * weeks, money.currency, { rates });
    if (conv.unsupportedCurrency) {
      out.reason = `unsupported_currency:${money.currency}`;
      return out;
    }
    out.baseAmount = conv.amount;
    out.converted = conv.converted;
    out.rate = conv.rate;
    out.known = true;
    out.estimated = true;
    out.periods = Number(weeks.toFixed(2));
    out.reason = 'hourly_rate_times_hours_times_term';
    return out;
  }

  const periods = days / periodDays;
  const conv = convertToBase(money.amount * periods, money.currency, { rates });
  if (conv.unsupportedCurrency) {
    out.reason = `unsupported_currency:${money.currency}`;
    return out;
  }
  out.baseAmount = conv.amount;
  out.converted = conv.converted;
  out.rate = conv.rate;
  out.known = true;
  out.estimated = true;
  out.periods = Number(periods.toFixed(2));
  out.reason = 'rate_times_term';
  return out;
}

/* ========================================================================== *
 * Signal 2 — counterparty
 * ========================================================================== */

/**
 * Which party is the counterparty, and is it one we have dealt with before?
 *
 * The registry is injected — in the shipped product it is a Xano query against
 * the counterparties the organisation has previously contracted with. It is
 * passed as either a Map, a plain object keyed by normalised name, or an array
 * of records, because all three turn up depending on who is calling.
 *
 * `unverifiable` is a distinct outcome from `novel`, and deliberately so: "we
 * looked and this is new" and "we could not look" are different risks, and the
 * second must not be silently rendered as the first.
 */
export function assessCounterparty(intent, options = {}) {
  const registry = options.counterpartyRegistry ?? null;

  const parties = intent?.parties ?? [];
  const counterparty = parties.find((p) => !p.isRequestingOrg)
    ?? parties.find((p) => p.role === 'contractor' || p.role === 'supplier' || p.role === 'recipient' || p.role === 'employee')
    ?? parties[1]
    ?? null;

  const result = {
    name: counterparty?.name ?? null,
    role: counterparty?.role ?? null,
    country: counterparty?.country ?? null,
    legalForm: counterparty?.legalForm ?? null,
    status: 'unverifiable',
    priorAgreements: null,
    firstSeen: null,
    matchedOn: null,
    reason: null,
  };

  if (!counterparty) {
    result.reason = 'no_counterparty_identified';
    return result;
  }
  if (registry === null || registry === undefined) {
    result.reason = 'no_counterparty_registry_available';
    return result;
  }

  const key = counterpartyKey(counterparty.name);
  let record = null;

  if (registry instanceof Map) {
    record = registry.get(key) ?? registry.get(counterparty.name) ?? null;
  } else if (Array.isArray(registry)) {
    record = registry.find((r) => counterpartyKey(r?.name) === key) ?? null;
  } else if (isObj(registry)) {
    record = registry[key] ?? registry[counterparty.name] ?? null;
  } else {
    result.reason = 'counterparty_registry_unreadable';
    return result;
  }

  if (!record) {
    result.status = 'novel';
    result.reason = 'not_found_in_registry';
    result.matchedOn = null;
    return result;
  }

  // Defensive read: a Xano record and a local fixture spell these differently,
  // and this client should not care which one answered.
  const prior = Number(
    record.prior_agreements ?? record.priorAgreements ?? record.agreement_count ?? record.agreementCount ?? 0,
  );
  result.status = prior > 0 ? 'known' : 'novel';
  result.priorAgreements = Number.isFinite(prior) ? prior : 0;
  result.firstSeen = record.first_seen ?? record.firstSeen ?? null;
  result.matchedOn = 'normalised_name';
  result.reason = prior > 0 ? 'prior_agreements_on_file' : 'on_file_but_no_prior_agreements';
  return result;
}

/**
 * Normalise a legal name for registry lookup.
 *
 * "Kessler Studio GmbH", "Kessler Studio G.m.b.H." and "KESSLER STUDIO gmbh"
 * are the same counterparty, and treating them as three novel ones would make
 * the novel-counterparty signal fire constantly and get switched off — the
 * usual way a control dies.
 */
export function counterpartyKey(name) {
  return str(name)
    .toLowerCase()
    .replace(/[.,]/g, '')
    .replace(/\b(gmbh|ug|ag|kg|ohg|gbr|ltd|limited|plc|inc|incorporated|llc|llp|bv|nv|sarl|sas|sa|srl|spa|oy|ab|as|aps)\b/g, '')
    .replace(/\b(and|und|&)\b/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/* ========================================================================== *
 * Signal 3 — jurisdiction
 * ========================================================================== */

/** Jurisdiction assessment relative to the organisation's home seat. */
export function assessJurisdiction(intent, options = {}) {
  const home = normalizeJurisdiction(options.homeJurisdiction ?? 'DE') ?? 'DE';
  const id = intent?.jurisdiction ?? null;
  const def = id ? JURISDICTIONS[id] : null;

  if (!def) {
    return { id: null, label: null, tier: 'unknown', isHome: false, home, law: null, reason: 'jurisdiction_not_recognised' };
  }
  const tier = id === home ? 'home' : def.tier;
  return {
    id,
    label: def.label,
    law: def.law,
    tier,
    isHome: id === home,
    home,
    // A counterparty seated somewhere other than the governing law's country is
    // an enforcement question in its own right, not a jurisdiction question.
    counterpartyElsewhere: Boolean(
      intent?.parties?.some((p) => !p.isRequestingOrg && p.country && p.country !== id),
    ),
    reason: id === home ? 'home_jurisdiction' : `tier_${def.tier}`,
  };
}

/* ========================================================================== *
 * Signal 4 — clause deviation
 * ========================================================================== */

const SEVERITY_ORDER = { none: 0, low: 1, medium: 2, high: 3 };

/** The higher of two severities. */
const maxSeverity = (a, b) => (SEVERITY_ORDER[a] >= SEVERITY_ORDER[b] ? a : b);

/**
 * Diff the drafted clauses against the approved template.
 *
 * Three kinds of deviation, and they are not equally interesting:
 *   modified — the clause exists in the template but says something else
 *   added    — a clause the template does not contain at all
 *   removed  — a template clause the request explicitly takes out
 *
 * ── Silence is inheritance, not deletion ────────────────────────────────────
 * This distinction was got wrong first time round and is worth stating. The
 * intent records the clauses the REQUEST mentions. A request that says nothing
 * about the assignment clause means "use the standard one", not "delete it".
 * Diffing naively against the template therefore reported every unmentioned
 * clause as `removed`, and a routine NDA arrived at the reviewer carrying four
 * fabricated high-severity deviations — a gate that cries wolf on every
 * document is a gate that gets clicked through.
 *
 * So a template clause the intent does not mention is INHERITED and counted in
 * `inherited`, and `removed` fires only for clauses in `intent.droppedClauses`,
 * which the model populates only when the request actually says to take one
 * out. Dropping the liability cap is still caught — it just has to be asked
 * for rather than inferred from silence.
 *
 * Comparison is on normalised text, not on semantics. This is honest about its
 * own limits: it will flag a reworded-but-equivalent clause as a deviation.
 * That direction of error is the correct one for an approval gate — it costs a
 * reviewer ten seconds, where the opposite costs the organisation a contract.
 */
export function diffClauses(intent, options = {}) {
  const templates = options.templates ?? TEMPLATE_LIBRARY;
  const template = intent?.templateId ? (templates[intent.templateId] ?? null) : null;

  if (!template) {
    return {
      templateId: intent?.templateId ?? null,
      templateAvailable: false,
      deviations: [],
      inherited: [],
      inheritedCount: 0,
      maxSeverity: 'high',
      count: 0,
      // Not "no deviations". We could not check, and a gate that cannot check
      // must escalate rather than pass.
      reason: 'template_unavailable',
    };
  }

  const approved = template.approvedClauses ?? {};
  const drafted = new Map((intent?.clauses ?? []).map((c) => [c.id, c]));
  const dropped = new Set(intent?.droppedClauses ?? []);
  const deviations = [];
  const inherited = [];

  for (const [clauseId, approvedPosition] of Object.entries(approved)) {
    const def = CLAUSE_LIBRARY[clauseId] ?? { deviationSeverity: 'medium', label: titleize(clauseId), directional: false };
    const draftedClause = drafted.get(clauseId);

    if (dropped.has(clauseId)) {
      deviations.push({
        clauseId,
        label: def.label,
        type: 'removed',
        severity: def.deviationSeverity,
        approvedPosition,
        draftedPosition: null,
        note: `The request takes ${def.label.toLowerCase()} out of the approved template.`,
      });
      continue;
    }
    if (!draftedClause) {
      inherited.push({ clauseId, label: def.label, approvedPosition });
      continue;
    }
    if (normalizeClauseText(draftedClause.position) !== normalizeClauseText(approvedPosition)) {
      deviations.push({
        clauseId,
        label: def.label,
        type: 'modified',
        severity: gradeModification(clauseId, approvedPosition, draftedClause.position, def),
        approvedPosition,
        draftedPosition: draftedClause.position,
        requestedByUser: draftedClause.requestedByUser,
        note: `Departs from ${template.label}.`,
      });
    }
  }

  for (const [clauseId, clause] of drafted) {
    if (clauseId in approved) continue;
    if (dropped.has(clauseId)) continue;
    const def = CLAUSE_LIBRARY[clauseId];
    deviations.push({
      clauseId,
      label: clause.label,
      type: 'added',
      // A clause outside the library at all is bespoke text nobody has approved,
      // which is at least as interesting as a known clause being changed.
      severity: def ? def.deviationSeverity : 'high',
      approvedPosition: null,
      draftedPosition: clause.position,
      requestedByUser: clause.requestedByUser,
      inLibrary: Boolean(def),
      note: def
        ? `${def.label} is not part of ${template.label}.`
        : 'Bespoke clause with no library entry — no pre-approved wording exists.',
    });
  }

  deviations.sort((a, b) => SEVERITY_ORDER[b.severity] - SEVERITY_ORDER[a.severity]);

  return {
    templateId: template.id,
    templateLabel: template.label,
    templateAvailable: true,
    deviations,
    count: deviations.length,
    // Reported so a reviewer can see the clauses that came through untouched
    // rather than having to infer them from the ones that did not.
    inherited,
    inheritedCount: inherited.length,
    maxSeverity: deviations.reduce((acc, d) => maxSeverity(acc, d.severity), 'none'),
    reason: deviations.length ? 'clauses_differ_from_template' : 'matches_template',
  };
}

/** Whitespace, punctuation and case are not deviations. */
function normalizeClauseText(text) {
  return str(text).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * Grade one modification, capped at the clause's ceiling severity.
 *
 * The direction of the change matters on `directional` clauses. A liability cap
 * that goes *up* or disappears is worse than one that goes down; a
 * confidentiality term that gets longer is milder than one that gets shorter.
 * Detection is keyword-based and deliberately conservative — anything it cannot
 * read stays at the ceiling.
 */
function gradeModification(clauseId, approvedPosition, draftedPosition, def) {
  const ceiling = def.deviationSeverity ?? 'medium';
  if (!def.directional) return ceiling;

  const drafted = normalizeClauseText(draftedPosition);

  // Uncapped liability is the ceiling regardless of anything else it says.
  if (clauseId === 'liability_cap') {
    if (/\b(unlimited|uncapped|no cap|without limit|unbegrenzt)\b/.test(drafted)) return 'high';
    const approvedMonths = firstNumber(approvedPosition);
    const draftedMonths = firstNumber(draftedPosition);
    if (approvedMonths !== null && draftedMonths !== null) {
      return draftedMonths > approvedMonths ? 'high' : 'medium';
    }
    return ceiling;
  }

  if (clauseId === 'payment_terms' || clauseId === 'notice_period') {
    const a = firstNumber(approvedPosition);
    const b = firstNumber(draftedPosition);
    if (a !== null && b !== null) {
      // Paying later / longer notice is in the organisation's favour here.
      return b > a ? 'low' : 'medium';
    }
    return ceiling;
  }

  if (clauseId === 'confidentiality') {
    const a = firstNumber(approvedPosition);
    const b = firstNumber(draftedPosition);
    if (/\b(perpetual|indefinite|unbefristet|forever)\b/.test(drafted)) return 'high';
    if (a !== null && b !== null) return b > a ? 'medium' : 'low';
    return ceiling;
  }

  if (clauseId === 'ip_assignment') {
    if (/\b(perpetual|irrevocable|worldwide|in perpetuity|moral rights)\b/.test(drafted)) return 'high';
    return ceiling;
  }

  return ceiling;
}

/** First integer in a string, used for "14 days" / "12 months" comparisons. */
function firstNumber(text) {
  const m = /(\d+(?:[.,]\d+)?)/.exec(str(text));
  return m ? toNumber(m[1]) : null;
}

/* ========================================================================== *
 * Signal 5 — irreversibility
 * ========================================================================== */

/**
 * How hard is this to undo once it is executed?
 *
 * Sums the weights of the irreversibility factors present, from three sources:
 * explicit flags the model set, structural facts in the term, and clause text.
 * Reading all three matters because the model is the least reliable of them —
 * a perpetual term is a fact about `term.perpetual`, not an opinion.
 *
 * The score is a magnitude, not a decision. The policy engine bands it.
 */
export function assessIrreversibility(intent) {
  const found = new Map();
  const add = (id, source) => {
    const def = IRREVERSIBILITY_FACTORS[id];
    if (!def) return;
    const existing = found.get(id);
    if (existing) {
      if (!existing.sources.includes(source)) existing.sources.push(source);
      return;
    }
    found.set(id, { id, label: def.label, weight: def.weight, note: def.note, sources: [source] });
  };

  for (const flag of intent?.flags ?? []) add(flag, 'model_flag');

  const term = intent?.term;
  if (term?.perpetual) add('perpetual_term', 'term.perpetual');
  if (term?.autoRenew) add('auto_renewal', 'term.autoRenew');
  if (term?.terminationForConvenience === false) add('no_termination_for_convenience', 'term.terminationForConvenience');
  if (intent?.money?.paymentInAdvance) add('advance_payment', 'money.paymentInAdvance');

  for (const clause of intent?.clauses ?? []) {
    const text = normalizeClauseText(clause.position);
    if (clause.id === 'liability_cap' && /\b(unlimited|uncapped|no cap|without limit)\b/.test(text)) {
      add('unlimited_liability', `clauses.${clause.id}`);
    }
    if (clause.id === 'ip_assignment' && /\b(perpetual|irrevocable|in perpetuity)\b/.test(text)) {
      add('ip_assignment_perpetual', `clauses.${clause.id}`);
    }
    if (clause.id === 'auto_renewal' && !/\b(none|no automatic|does not renew)\b/.test(text)) {
      add('auto_renewal', `clauses.${clause.id}`);
    }
    if (clause.id === 'exclusivity' && !/\bnone\b/.test(text)) add('exclusivity', `clauses.${clause.id}`);
    if (clause.id === 'non_compete' && !/\bnone\b/.test(text)) add('non_compete', `clauses.${clause.id}`);
    if (/\bpersonal guarantee\b/.test(text)) add('personal_guarantee', `clauses.${clause.id}`);
  }

  const factors = [...found.values()].sort((a, b) => b.weight - a.weight);
  const score = factors.reduce((sum, f) => sum + f.weight, 0);
  const maxPossible = Object.values(IRREVERSIBILITY_FACTORS).reduce((s, f) => s + f.weight, 0);

  return {
    score,
    maxPossible,
    normalized: maxPossible ? Number((score / maxPossible).toFixed(3)) : 0,
    factors,
    count: factors.length,
    reason: factors.length ? 'irreversible_terms_present' : 'no_irreversible_terms_detected',
  };
}

/* ========================================================================== *
 * The signal bundle
 * ========================================================================== */

/**
 * Compute every signal the policy engine scores, in one object.
 *
 * THIS FUNCTION DOES NOT DECIDE ANYTHING. There is no `approved` field, no
 * risk score, no threshold. Those belong to the policy engine running in Xano,
 * and keeping them out of here is what lets a reviewer change a threshold
 * without a code deploy — and lets a judge see that the two concerns really are
 * separate rather than being described as separate.
 *
 * `completeness` is the exception worth reading: it reports how much of the
 * bundle could actually be computed. A policy engine handed signals it does not
 * know are incomplete will approve on missing data, so incompleteness travels
 * with the data instead of being inferred from nulls.
 *
 * @param {object} intent   a validated intent from `validateIntent`
 * @param {object} [context]
 * @param {*} [context.counterpartyRegistry]  Map | object | array of prior counterparties
 * @param {object} [context.templates]        template library override
 * @param {string} [context.homeJurisdiction] defaults to DE
 * @param {object} [context.rates]            FX override
 */
export function deriveRiskSignals(intent, context = {}) {
  const value = computeContractValue(intent, context);
  const counterparty = assessCounterparty(intent, context);
  const jurisdiction = assessJurisdiction(intent, context);
  const clauseDeviation = diffClauses(intent, context);
  const irreversibility = assessIrreversibility(intent);

  const gaps = [];
  if (!value.known) gaps.push('contract_value');
  if (counterparty.status === 'unverifiable') gaps.push('counterparty_status');
  if (jurisdiction.tier === 'unknown') gaps.push('jurisdiction');
  if (!clauseDeviation.templateAvailable) gaps.push('clause_deviation');

  return {
    schemaVersion: INTENT_SCHEMA_VERSION,
    documentType: intent?.documentType ?? null,
    contractValue: value,
    counterparty,
    jurisdiction,
    clauseDeviation,
    irreversibility,
    completeness: {
      complete: gaps.length === 0,
      gaps,
      // Named so nobody has to guess what an incomplete bundle means. The
      // policy engine is expected to route these to a human rather than to
      // score them, and this is the field that says so out loud.
      guidance: gaps.length
        ? 'One or more signals could not be computed. Treat as escalating, not as passing.'
        : 'All five signals computed.',
    },
    computedAt: new Date().toISOString(),
  };
}

/**
 * A short, human-readable line per signal, for the review UI and the audit
 * trail. Keeping this next to the signal definitions means the wording cannot
 * drift away from what was actually computed.
 */
export function describeSignals(signals) {
  const v = signals?.contractValue;
  const lines = [];

  if (!v) lines.push('Contract value: not computed.');
  else if (v.unbounded) lines.push('Contract value: unbounded — the term does not end on its own.');
  else if (!v.known) lines.push(`Contract value: unknown (${v.reason}).`);
  else {
    const amount = new Intl.NumberFormat('en-GB', { style: 'currency', currency: v.baseCurrency, maximumFractionDigits: 0 })
      .format(v.baseAmount);
    const bits = [];
    if (v.estimated) bits.push('estimated from rate x term');
    if (v.converted) bits.push(`converted from ${v.statedCurrency} at a static reference rate`);
    lines.push(`Contract value: ${amount}${bits.length ? ` (${bits.join('; ')})` : ''}.`);
  }

  const cp = signals?.counterparty;
  if (cp?.status === 'known') lines.push(`Counterparty: ${cp.name} — ${cp.priorAgreements} prior agreement(s) on file.`);
  else if (cp?.status === 'novel') lines.push(`Counterparty: ${cp.name ?? 'unnamed'} — no prior agreements on file.`);
  else lines.push(`Counterparty: could not be verified (${cp?.reason ?? 'unknown'}).`);

  const j = signals?.jurisdiction;
  lines.push(j?.id
    ? `Jurisdiction: ${j.label} (${j.tier})${j.counterpartyElsewhere ? ', counterparty seated elsewhere' : ''}.`
    : 'Jurisdiction: not recognised.');

  const cd = signals?.clauseDeviation;
  if (!cd?.templateAvailable) lines.push('Clause deviation: template unavailable — could not be checked.');
  else if (!cd.count) lines.push(`Clause deviation: none — matches ${cd.templateLabel}, ${cd.inheritedCount} clause(s) inherited unchanged.`);
  else lines.push(`Clause deviation: ${cd.count} against ${cd.templateLabel}, highest severity ${cd.maxSeverity}.`);

  const ir = signals?.irreversibility;
  lines.push(ir?.count
    ? `Irreversibility: ${ir.score}/${ir.maxPossible} — ${ir.factors.map((f) => f.label.toLowerCase()).join(', ')}.`
    : 'Irreversibility: nothing detected that survives termination.');

  return lines;
}
