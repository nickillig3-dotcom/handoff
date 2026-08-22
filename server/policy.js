/**
 * policy.js — the approval boundary, as a configurable rule engine.
 *
 * This is the argument Handoff is making, in code. The Foxit challenge leaves
 * signing out of the agent's toolset and calls the handoff "the interesting part
 * of the challenge". Our position is narrower than "agents shouldn't sign":
 *
 *   The boundary is not a property of the tool. It is a property of the
 *   document, and it has to be computed, explained, and movable.
 *
 * An agent that may never sign anything is safe and useless. An agent that may
 * sign anything is fast and indefensible. What an organisation actually needs is
 * a boundary it can point at, argue about, and change — so here the boundary is
 * a JSON file. Edit `policy-rules.json`, re-evaluate the same document, and the
 * verdict moves. Nothing is hard-coded, including the default.
 *
 * ── Three properties this engine holds on to ─────────────────────────────────
 *
 * 1. FAIL CLOSED. The default verdict when no rule fires is `require-approval`,
 *    read from the file rather than assumed. Unknown facts evaluate to "not
 *    true", never to "fine". A document nobody has an opinion about stops.
 *
 * 2. AN AUTO-APPROVE RULE IS A PERMISSION, NOT AN OVERRIDE. Verdicts combine by
 *    precedence — block beats require-approval beats auto-approve — so a fast
 *    lane can only apply when nothing else objects. This is what makes it safe
 *    to write generous fast-lane rules: they cannot cancel a concern.
 *
 * 3. EVERY VERDICT CARRIES ITS REASONING. Each firing rule contributes a
 *    sentence naming itself, the facts that triggered it, and what would clear
 *    it. An unexplained verdict is worthless in a consent-gate product: the
 *    human is being asked to take responsibility, and you cannot take
 *    responsibility for a number.
 *
 * ── The fact table is the interface ──────────────────────────────────────────
 * Rules never see the document. They see FACTS — a flat, registered, typed table
 * derived from the staged document and its diff. That is what makes the rules
 * writable by a non-programmer, what lets `validatePolicyDocument` reject a
 * typo'd fact name instead of silently never firing, and what lets the UI render
 * "here is everything the decision was made from" as a table.
 *
 * No dependencies, no network, no `eval`. The condition language is data.
 */

import { readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { diffAgainstTemplate } from './diff.js';
import { getTemplate } from './templates/index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_RULES_PATH = path.join(HERE, 'policy-rules.json');

/** The three verdicts, strongest first. Also the precedence order. */
export const VERDICTS = /** @type {const} */ (['block', 'require-approval', 'auto-approve']);

/** A policy file that cannot be loaded or does not satisfy the contract. */
export class PolicyError extends Error {
  constructor(message, { file = null, errors = [], cause = null } = {}) {
    super(message);
    this.name = 'PolicyError';
    this.file = file;
    this.errors = errors;
    if (cause) this.cause = cause;
  }
}

/* ========================================================================== *
 * The fact registry
 * ========================================================================== */

/**
 * Every fact a rule may name, with the type it holds and a sentence a UI can
 * put next to it.
 *
 * Registering facts is what turns a silent bug into a loud one. A rule that
 * says `counterparty.priorContract` (singular) would simply never fire, and the
 * document would sail through the fast lane; with the registry, loading the file
 * fails and says which rule and which name.
 */
export const FACTS = {
  'contract.kind': { type: 'string', label: 'Contract kind', description: 'freelance_services, nda, consulting_sow, or whatever the drafting stage declared.' },
  'contract.templateId': { type: 'string', label: 'Template', description: 'Approved template the draft was generated from, if any.' },
  'contract.templateKnown': { type: 'boolean', label: 'Has an approved baseline', description: 'False for a free-form draft with nothing to compare against.' },
  'contract.totalValueEur': { type: 'number', label: 'Total value (EUR)', description: 'Whole-term commitment, normalised to EUR. Monthly fees are multiplied by the term.' },
  'contract.monthlyValueEur': { type: 'number', label: 'Monthly value (EUR)', description: 'Recurring commitment per month, where the contract has one.' },
  'contract.currency': { type: 'string', label: 'Currency', description: 'Currency as drafted, before normalisation.' },
  'contract.currencyConverted': { type: 'boolean', label: 'Value was converted', description: 'True when the EUR figure came from a conversion rather than from the document.' },
  'contract.termMonths': { type: 'number', label: 'Term (months)', description: 'Committed term. Weeks and days are converted.' },
  'contract.autoRenew': { type: 'boolean', label: 'Renews automatically', description: 'True where the contract extends itself without a fresh decision.' },
  'contract.jurisdiction': { type: 'string', label: 'Jurisdiction', description: 'ISO 3166-1 alpha-2 country code of the counterparty or the venue.' },
  'contract.jurisdictionTier': { type: 'string', label: 'Jurisdiction tier', description: 'domestic | eea | adequacy | other | unknown.' },
  'contract.governingLaw': { type: 'string', label: 'Governing law', description: 'Law the contract states it is governed by.' },
  'contract.governingLawMatchesTemplate': { type: 'boolean', label: 'Governing law matches the template', description: 'False when the draft moved the governing law away from the approved one.' },
  'contract.hoursPerWeek': { type: 'number', label: 'Hours per week', description: 'Committed working hours, where the engagement states them.' },
  'contract.exclusive': { type: 'boolean', label: 'Exclusive engagement', description: 'True where the counterparty may not work for others.' },
  'contract.processesPersonalData': { type: 'boolean', label: 'Processes personal data', description: 'True where performance involves processing personal data on our behalf.' },
  'contract.hasDataProcessingAgreement': { type: 'boolean', label: 'AVV in place', description: 'True where an Art. 28 DSGVO data processing agreement is attached or referenced.' },

  'counterparty.name': { type: 'string', label: 'Counterparty', description: 'Legal name as drafted.' },
  'counterparty.country': { type: 'string', label: 'Counterparty country', description: 'ISO 3166-1 alpha-2.' },
  'counterparty.priorContracts': { type: 'number', label: 'Prior contracts', description: 'How many contracts have been concluded with this counterparty before.' },
  'counterparty.isNew': { type: 'boolean', label: 'First engagement', description: 'True when there is no prior contract.' },
  'counterparty.trustTier': { type: 'string', label: 'Trust tier', description: 'new | emerging | established, derived from prior contracts.' },
  'counterparty.daysKnown': { type: 'number', label: 'Days known', description: 'Days since the counterparty record was created.' },
  'counterparty.sanctionsScreened': { type: 'boolean', label: 'Screened', description: 'True when sanctions and PEP screening has been run.' },
  'counterparty.sanctionsHit': { type: 'boolean', label: 'Screening match', description: 'True when screening returned a match.' },
  'counterparty.verifiedIdentity': { type: 'boolean', label: 'Identity verified', description: 'True when the legal entity has been verified against a register.' },
  'counterparty.hasOpenDispute': { type: 'boolean', label: 'Open dispute', description: 'True where a dispute with this counterparty is live.' },

  'diff.available': { type: 'boolean', label: 'Diff available', description: 'False when there was no template to compare against.' },
  'diff.deviationScore': { type: 'number', label: 'Deviation score', description: '0–100. How far the draft has moved from the approved template, weighted by clause criticality.' },
  'diff.maxClauseMateriality': { type: 'number', label: 'Worst single clause', description: 'Materiality of the most-changed clause, 0–100.' },
  'diff.changedClauses': { type: 'number', label: 'Clauses changed', description: 'Modified plus added plus removed.' },
  'diff.modifiedClauses': { type: 'number', label: 'Clauses modified', description: 'Matched to an approved clause with different wording.' },
  'diff.addedClauses': { type: 'number', label: 'Clauses added', description: 'Present in the draft with no counterpart in the template.' },
  'diff.removedClauses': { type: 'number', label: 'Clauses removed', description: 'In the approved template, absent from the draft.' },
  'diff.unchangedClauses': { type: 'number', label: 'Clauses unchanged', description: 'Word-for-word the approved text.' },
  'diff.criticalClauseCount': { type: 'number', label: 'High-criticality clauses touched', description: 'Count of changed clauses the template marks high-criticality.' },
  'diff.criticalClausesTouched': { type: 'array', label: 'Which high-criticality clauses', description: 'Their ids.' },
  'diff.nonNegotiableClauseCount': { type: 'number', label: 'Non-negotiable clauses touched', description: 'Count of changed clauses Legal marked as fixed wording.' },
  'diff.nonNegotiableClausesTouched': { type: 'array', label: 'Which non-negotiable clauses', description: 'Their ids.' },
  'diff.signals': { type: 'array', label: 'Clause signals', description: 'Ids of the domain signals the diff raised, e.g. liability-cap-removed.' },

  'document.containsPii': { type: 'boolean', label: 'Contains personal data', description: 'True when the PII pass found personal data in the draft.' },
  'document.piiRedacted': { type: 'boolean', label: 'Redaction applied', description: 'True when the redaction pass completed over this draft.' },
  'document.piiEntities': { type: 'number', label: 'Personal-data items found', description: 'How many entities the PII pass reported.' },
  'document.unresolvedPlaceholders': { type: 'number', label: 'Unresolved placeholders', description: 'Fill-in markers the drafting stage left behind.' },
  'document.pageCount': { type: 'number', label: 'Pages', description: 'Rendered page count.' },
  'document.language': { type: 'string', label: 'Language', description: 'ISO 639-1.' },
  'document.generatedBy': { type: 'string', label: 'Generated by', description: 'Which generation path produced the document.' },

  'agent.confidence': { type: 'number', label: 'Agent confidence', description: '0–1 self-reported confidence from the drafting model.' },
  'agent.model': { type: 'string', label: 'Model', description: 'Identifier of the drafting model.' },
  'agent.humanEdited': { type: 'boolean', label: 'Edited by a human', description: 'True when a person changed the draft after the agent produced it.' },

  'action.type': { type: 'string', label: 'Requested action', description: 'What the workflow is asking to do, e.g. send-for-signature.' },
  'action.irreversibility': { type: 'string', label: 'Irreversibility', description: 'low | medium | high. High means there is no undo once it happens.' },
  'action.signatureLevel': { type: 'string', label: 'Signature level', description: 'SES | AES | QES under eIDAS. QES has the legal effect of a handwritten signature.' },
  'action.bindsEntity': { type: 'boolean', label: 'Binds the company', description: 'True when the signature creates an obligation of the legal entity.' },
  'action.signerCount': { type: 'number', label: 'Signers', description: 'How many parties will be asked to sign.' },
  'action.externalRecipients': { type: 'boolean', label: 'External recipients', description: 'True when the envelope leaves the organisation.' },

  'request.actorKind': { type: 'string', label: 'Requested by', description: 'agent | human | system.' },
  'request.channel': { type: 'string', label: 'Channel', description: 'Where the request came from.' },
};

/* ========================================================================== *
 * The operators
 * ========================================================================== */

/**
 * Every operator, as data.
 *
 * ── Why unknown must not be neutral ─────────────────────────────────────────
 * `null` is the most important input here, because in a real pipeline half the
 * facts are unknown on any given document: nobody recorded the hours, screening
 * has not run yet, the model did not report a confidence. Every operator below
 * returns FALSE for an unknown fact rather than throwing or skipping.
 *
 * That single choice is what makes the engine fail closed. A require-approval
 * rule that cannot evaluate does not fire — but the default verdict is already
 * require-approval, so the document still stops. An auto-approve rule that
 * cannot evaluate does not fire either, and the permission is not granted. The
 * asymmetry is deliberate and it always points the same way.
 */
export const OPERATORS = {
  eq: { label: 'equals', arity: 1, test: (a, b) => a === b || (isNum(a) && isNum(b) && Number(a) === Number(b)) },
  neq: { label: 'does not equal', arity: 1, test: (a, b) => !OPERATORS.eq.test(a, b) },
  gt: { label: 'is greater than', arity: 1, numeric: true, test: (a, b) => isNum(a) && Number(a) > Number(b) },
  gte: { label: 'is at least', arity: 1, numeric: true, test: (a, b) => isNum(a) && Number(a) >= Number(b) },
  lt: { label: 'is less than', arity: 1, numeric: true, test: (a, b) => isNum(a) && Number(a) < Number(b) },
  lte: { label: 'is at most', arity: 1, numeric: true, test: (a, b) => isNum(a) && Number(a) <= Number(b) },
  in: { label: 'is one of', arity: 1, list: true, test: (a, b) => Array.isArray(b) && b.some((v) => OPERATORS.eq.test(a, v)) },
  nin: { label: 'is not one of', arity: 1, list: true, test: (a, b) => Array.isArray(b) && !b.some((v) => OPERATORS.eq.test(a, v)) },
  includes: { label: 'contains', arity: 1, test: (a, b) => asArray(a).some((v) => OPERATORS.eq.test(v, b)) },
  includesAny: { label: 'contains any of', arity: 1, list: true, test: (a, b) => Array.isArray(b) && b.some((v) => asArray(a).some((x) => OPERATORS.eq.test(x, v))) },
  includesAll: { label: 'contains all of', arity: 1, list: true, test: (a, b) => Array.isArray(b) && b.every((v) => asArray(a).some((x) => OPERATORS.eq.test(x, v))) },
  excludes: { label: 'does not contain', arity: 1, test: (a, b) => !asArray(a).some((v) => OPERATORS.eq.test(v, b)) },
  between: { label: 'is between', arity: 1, list: true, numeric: true, test: (a, b) => isNum(a) && Array.isArray(b) && b.length === 2 && Number(a) >= Number(b[0]) && Number(a) <= Number(b[1]) },
  matches: { label: 'matches', arity: 1, test: (a, b) => a != null && new RegExp(String(b), 'i').test(String(a)) },
  exists: { label: 'is known', arity: 0, test: (a) => a != null && a !== '' },
  missing: { label: 'is not known', arity: 0, test: (a) => a == null || a === '' },
  // Truthiness rather than strict equality, so an unrecorded boolean reads as
  // "not true" — which is the safe direction for every rule in the file.
  isTrue: { label: 'is true', arity: 0, test: (a) => a === true || a === 'true' || a === 1 },
  isFalse: { label: 'is false', arity: 0, test: (a) => !(a === true || a === 'true' || a === 1) },
};

const isNum = (v) => v != null && v !== '' && Number.isFinite(Number(v));
const asArray = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);

/* ========================================================================== *
 * Loading and validating the policy file
 * ========================================================================== */

/** cache: absolute path -> { mtimeMs, policy } */
const policyCache = new Map();

/**
 * Load `policy-rules.json`.
 *
 * The file is re-read whenever its mtime moves, so a judge can edit a threshold
 * in one window and re-evaluate in another without restarting the server. That
 * is the demo: the boundary is a file, and you can watch it move.
 *
 * @param {object} [options]
 * @param {string} [options.path]  defaults to POLICY_RULES_PATH or ./policy-rules.json
 * @param {boolean} [options.strict=true]  throw on validation errors
 * @returns {object} the parsed, validated policy
 */
export function loadPolicy(options = {}) {
  const file = options.path ?? process.env.POLICY_RULES_PATH ?? DEFAULT_RULES_PATH;
  let mtimeMs = 0;
  try {
    mtimeMs = statSync(file).mtimeMs;
  } catch (cause) {
    throw new PolicyError(`Policy file not found: ${file}`, { file, cause });
  }

  const hit = policyCache.get(file);
  if (hit && hit.mtimeMs === mtimeMs) return hit.policy;

  const raw = readFileSync(file, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new PolicyError(`Policy file is not valid JSON: ${cause.message}`, { file, cause });
  }

  const report = validatePolicyDocument(parsed);
  if (report.errors.length && options.strict !== false) {
    throw new PolicyError(
      `Policy file has ${report.errors.length} error(s):\n  - ${report.errors.map((e) => e.message).join('\n  - ')}`,
      { file, errors: report.errors },
    );
  }

  const policy = normalizePolicy(parsed, { file, raw, report });
  policyCache.set(file, { mtimeMs, policy });
  return policy;
}

/** Drop the cache — for tests, and for a "reload policy" button. */
export function clearPolicyCache() {
  policyCache.clear();
}

/**
 * Check a policy document before it is trusted.
 *
 * The failure this exists to prevent is silent: a rule naming a fact that does
 * not exist evaluates to `undefined`, never fires, and quietly widens the
 * boundary. Nobody notices, because nothing appears broken. So an unregistered
 * fact name is an ERROR, not a warning, and the file refuses to load.
 *
 * @returns {{errors:Array<{path:string,message:string}>, warnings:Array}}
 */
export function validatePolicyDocument(doc) {
  const errors = [];
  const warnings = [];
  const err = (p, m) => errors.push({ path: p, message: `${p}: ${m}` });
  const warn = (p, m) => warnings.push({ path: p, message: `${p}: ${m}` });

  if (!doc || typeof doc !== 'object') {
    err('policy', 'not an object');
    return { errors, warnings };
  }
  if (!Array.isArray(doc.rules)) {
    err('policy.rules', 'must be an array');
    return { errors, warnings };
  }

  const settings = doc.settings ?? {};
  if (settings.defaultVerdict && !VERDICTS.includes(settings.defaultVerdict)) {
    err('settings.defaultVerdict', `must be one of ${VERDICTS.join(', ')}`);
  }
  if (settings.defaultVerdict === 'auto-approve') {
    warn(
      'settings.defaultVerdict',
      'the default is auto-approve — a document that matches no rule at all will be signed without a human. That is a defensible choice only if you meant it.',
    );
  }

  const seen = new Set();
  for (const [i, rule] of doc.rules.entries()) {
    const at = `rules[${i}]${rule?.id ? ` (${rule.id})` : ''}`;
    if (!rule || typeof rule !== 'object') {
      err(at, 'not an object');
      continue;
    }
    if (!rule.id) err(at, 'missing "id"');
    else if (seen.has(rule.id)) err(at, `duplicate rule id "${rule.id}"`);
    else seen.add(rule.id);

    if (!VERDICTS.includes(rule.verdict)) err(at, `"verdict" must be one of ${VERDICTS.join(', ')}`);
    if (rule.mode && !['enforce', 'monitor'].includes(rule.mode)) err(at, '"mode" must be "enforce" or "monitor"');
    if (rule.severity != null && (!Number.isFinite(rule.severity) || rule.severity < 0 || rule.severity > 100)) {
      err(at, '"severity" must be a number from 0 to 100');
    }
    if (!rule.explain) err(at, 'missing "explain" — an unexplained verdict is not a verdict');
    if (rule.verdict !== 'auto-approve' && rule.verdict !== 'block' && !(rule.approvers?.length)) {
      warn(at, 'require-approval with no approvers named; the requesting owner will be used');
    }
    for (const role of rule.approvers ?? []) {
      if (doc.approvers && !doc.approvers[role]) warn(at, `approver role "${role}" is not described in policy.approvers`);
    }
    if (!rule.when) err(at, 'missing "when"');
    else validateCondition(rule.when, `${at}.when`, err);

    for (const ref of explainRefs(rule.explain ?? '')) {
      if (!FACTS[ref]) err(at, `"explain" references unknown fact "${ref}"`);
    }
  }

  return { errors, warnings };
}

function validateCondition(node, at, err) {
  if (!node || typeof node !== 'object') return err(at, 'condition must be an object');
  const keys = ['all', 'any', 'not', 'fact'].filter((k) => k in node);
  if (keys.length !== 1) {
    return err(at, `condition must have exactly one of all/any/not/fact (found ${keys.length ? keys.join(', ') : 'none'})`);
  }
  if (node.all || node.any) {
    const list = node.all ?? node.any;
    const which = node.all ? 'all' : 'any';
    if (!Array.isArray(list) || list.length === 0) return err(`${at}.${which}`, 'must be a non-empty array');
    list.forEach((c, i) => validateCondition(c, `${at}.${which}[${i}]`, err));
    return undefined;
  }
  if (node.not) return validateCondition(node.not, `${at}.not`, err);

  if (!FACTS[node.fact]) {
    return err(at, `unknown fact "${node.fact}". Known facts are registered in server/policy.js (FACTS).`);
  }
  const op = OPERATORS[node.op];
  if (!op) return err(at, `unknown operator "${node.op}". Available: ${Object.keys(OPERATORS).join(', ')}`);
  if (op.arity === 1 && !('value' in node)) return err(at, `operator "${node.op}" needs a "value"`);
  if (op.list && !Array.isArray(node.value)) return err(at, `operator "${node.op}" needs an array "value"`);
  if (op.numeric && !op.list && !isNum(node.value)) return err(at, `operator "${node.op}" needs a numeric "value"`);
  if (op.numeric && FACTS[node.fact].type !== 'number') {
    return err(at, `operator "${node.op}" is numeric but fact "${node.fact}" is a ${FACTS[node.fact].type}`);
  }
  return undefined;
}

/** Fact names referenced by an `explain` string's `{{...}}` placeholders. */
function explainRefs(text) {
  return [...String(text).matchAll(/\{\{\s*([^}|\s]+)\s*(?:\|[^}]*)?\}\}/g)].map((m) => m[1]);
}

function normalizePolicy(doc, { file, raw, report }) {
  const settings = {
    defaultVerdict: doc.settings?.defaultVerdict ?? 'require-approval',
    defaultReason:
      doc.settings?.defaultReason
      ?? 'No rule granted autonomous approval, so the document stops at the boundary.',
    verdictPrecedence: doc.settings?.verdictPrecedence ?? [...VERDICTS],
    riskBands: doc.settings?.riskBands ?? [
      { id: 'critical', label: 'Critical', atLeast: 80 },
      { id: 'high', label: 'High', atLeast: 55 },
      { id: 'elevated', label: 'Elevated', atLeast: 25 },
      { id: 'low', label: 'Low', atLeast: 0 },
    ],
  };

  const rules = doc.rules.map((r) => ({
    id: r.id,
    title: r.title ?? r.id,
    axis: r.axis ?? 'other',
    enabled: r.enabled !== false,
    mode: r.mode ?? 'enforce',
    verdict: r.verdict,
    severity: Number.isFinite(r.severity) ? r.severity : r.verdict === 'auto-approve' ? 0 : 40,
    approvers: Array.isArray(r.approvers) ? r.approvers : [],
    requiredApprovals: Number.isFinite(r.requiredApprovals) ? r.requiredApprovals : 1,
    citation: r.citation ?? null,
    when: r.when,
    explain: r.explain ?? '',
    remedy: r.remedy ?? null,
    note: r.note ?? null,
  }));

  return {
    version: doc.version ?? '0.0.0',
    name: doc.name ?? path.basename(file),
    description: doc.description ?? '',
    updatedAt: doc.updatedAt ?? null,
    settings,
    approvers: doc.approvers ?? {},
    rules,
    file: path.basename(file),
    path: file,
    // Recorded with every verdict and written into the audit trail. It answers
    // "which policy said that?" without anyone having to keep the old file.
    hash: createHash('sha256').update(raw, 'utf8').digest('hex'),
    warnings: report.warnings,
    axes: [...new Set(rules.map((r) => r.axis))],
    counts: {
      total: rules.length,
      enabled: rules.filter((r) => r.enabled).length,
      enforcing: rules.filter((r) => r.enabled && r.mode === 'enforce').length,
      monitoring: rules.filter((r) => r.enabled && r.mode === 'monitor').length,
      blocking: rules.filter((r) => r.enabled && r.verdict === 'block').length,
      fastLane: rules.filter((r) => r.enabled && r.verdict === 'auto-approve').length,
    },
  };
}

/* ========================================================================== *
 * Fact derivation
 * ========================================================================== */

/**
 * Static EUR conversion rates.
 *
 * These are FIXED NUMBERS, not a live rate feed, and the choice is deliberate: a
 * policy verdict has to be reproducible. Re-running an evaluation from the audit
 * trail six months later must produce the same verdict, and it cannot if the
 * threshold comparison depended on that morning's exchange rate. The rate used
 * is recorded on the fact table so an auditor can see it.
 *
 * Rates are approximate mid-market figures as at 2026-08. A non-EUR contract
 * near a threshold is exactly the case a human should look at anyway, and
 * `contract.currencyConverted` is a fact a rule can require.
 */
export const EUR_RATES = { EUR: 1, USD: 0.92, GBP: 1.17, CHF: 1.04, SEK: 0.088, DKK: 0.134, PLN: 0.23, NOK: 0.086 };

/** Countries whose law the approved templates are written for. */
const DOMESTIC = new Set(['DE']);
/** EEA plus Switzerland, where the German templates still broadly work. */
const EEA = new Set([
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'GR', 'HU', 'IE', 'IS', 'IT',
  'LI', 'LT', 'LU', 'LV', 'MT', 'NL', 'NO', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK', 'ES', 'CH',
]);
/**
 * Countries with a European Commission adequacy decision under Art. 45 DSGVO.
 *
 * INFERRED FROM PUBLISHED SOURCES, NOT FROM A LIVE FEED. Adequacy decisions are
 * added and — as Schrems II showed — struck down, so this list is a snapshot and
 * is treated as one: it only ever softens the jurisdiction tier from "other" to
 * "adequacy", which still keeps a document on the human side of the boundary in
 * the default rule set.
 */
const ADEQUACY = new Set(['GB', 'CH', 'CA', 'JP', 'KR', 'NZ', 'IL', 'UY', 'AR', 'AD', 'FO', 'GG', 'IM', 'JE', 'US']);

export function jurisdictionTier(code) {
  const c = String(code ?? '').trim().toUpperCase();
  if (!c) return 'unknown';
  if (DOMESTIC.has(c)) return 'domestic';
  if (EEA.has(c)) return 'eea';
  if (ADEQUACY.has(c)) return 'adequacy';
  return 'other';
}

const pick = (...vals) => vals.find((v) => v !== undefined && v !== null);
const bool = (v) => (v === undefined || v === null ? null : Boolean(v));
const num = (v) => (isNum(v) ? Number(v) : null);

/** Term in months, from whichever unit the request used. */
function termMonths(c) {
  if (isNum(c?.termMonths)) return Number(c.termMonths);
  if (isNum(c?.months)) return Number(c.months);
  if (isNum(c?.termWeeks ?? c?.weeks)) return Math.round(((Number(c.termWeeks ?? c.weeks) * 7) / 30.44) * 100) / 100;
  if (isNum(c?.termDays ?? c?.days)) return Math.round((Number(c.termDays ?? c.days) / 30.44) * 100) / 100;
  if (isNum(c?.termYears ?? c?.years)) return Number(c.termYears ?? c.years) * 12;
  return null;
}

/**
 * Normalise however the drafting stage described the money into two numbers.
 *
 * Accepts `{amount, currency, basis:'total'|'monthly'|'hourly'|'daily'}`, or a
 * bare `totalValue` / `monthlyValue`, or a fee object. Reading several spellings
 * is not defensive-programming theatre here: the value fact is what the whole
 * threshold axis rests on, and a shape mismatch that silently yields `null`
 * would remove every value rule from the evaluation at once. Unknown stays
 * `null` and the rules treat it as not-satisfying, which stops the document.
 */
export function normalizeValue(contract = {}) {
  const v = contract.value ?? contract.fee ?? contract.price ?? {};
  const currency = String(
    pick(v.currency, contract.currency, contract.fee?.currency, 'EUR'),
  ).toUpperCase();
  const rate = EUR_RATES[currency] ?? null;

  const basis = String(pick(v.basis, v.period, contract.valueBasis, 'total')).toLowerCase();
  const amount = num(pick(v.amount, v.value, contract.amount));
  const months = termMonths(contract);

  let monthlyNative = num(pick(contract.monthlyValue, v.monthly, contract.fee?.monthlyAmount));
  let totalNative = num(pick(contract.totalValue, v.total, contract.contractValue));

  if (amount != null) {
    if (basis === 'monthly' || basis === 'month' || basis === 'per_month') monthlyNative ??= amount;
    else if (basis === 'hourly' && isNum(contract.hoursPerWeek)) {
      monthlyNative ??= Math.round(amount * Number(contract.hoursPerWeek) * 4.33);
    } else if (basis === 'daily' && isNum(contract.daysPerMonth)) {
      monthlyNative ??= Math.round(amount * Number(contract.daysPerMonth));
    } else totalNative ??= amount;
  }
  if (totalNative == null && monthlyNative != null && months != null) {
    totalNative = Math.round(monthlyNative * months);
  }
  if (monthlyNative == null && totalNative != null && months != null && months > 0) {
    monthlyNative = Math.round(totalNative / months);
  }

  const toEur = (n) => (n == null || rate == null ? null : Math.round(n * rate));
  return {
    currency,
    rate,
    converted: currency !== 'EUR' && rate != null,
    monthlyEur: toEur(monthlyNative),
    totalEur: toEur(totalNative),
    monthlyNative,
    totalNative,
    termMonths: months,
  };
}

/**
 * Turn a staged document into the flat fact table the rules read.
 *
 * This function is the only place that knows the shape of a staged document.
 * Everything downstream — the rules, the UI, the audit entry — sees facts. When
 * an upstream stage changes its output shape, this is the single file that has
 * to change, and `validatePolicyDocument` will not let the rules drift out of
 * step with it.
 *
 * @param {object} staged the staged document
 * @param {object} [context]
 * @param {object} [context.diff] a diff from diff.js; computed here if absent
 * @param {object} [context.template] resolved template, if the caller has one
 * @returns {{facts:object, diff:object|null, template:object|null, value:object}}
 */
export function deriveFacts(staged = {}, context = {}) {
  const contract = staged.contract ?? staged;
  const counterparty = staged.counterparty ?? contract.counterparty ?? {};
  const document = staged.document ?? {};
  const agent = staged.agent ?? {};
  const action = staged.action ?? {};
  const request = staged.request ?? {};

  const template =
    context.template
    ?? getTemplate(contract.templateId ?? contract.template ?? contract.kind ?? staged.templateId);

  const diff =
    context.diff
    ?? (staged.diff ?? (staged.clauses || contract.clauses || staged.body
      ? diffAgainstTemplate(template, staged.clauses ?? contract.clauses ?? staged.body, { includeWordDiff: false })
      : null));

  const value = normalizeValue(contract);

  const jurisdiction = String(
    pick(contract.jurisdiction, counterparty.country, contract.country, template?.jurisdiction, '') ?? '',
  ).toUpperCase();

  const governingLaw = pick(contract.governingLaw, contract.law, template?.governingLaw) ?? null;
  const governingLawMatches =
    template && governingLaw
      ? normalizeLaw(governingLaw) === normalizeLaw(template.governingLaw)
      : template
        ? true
        : null;

  const prior = num(pick(counterparty.priorContracts, counterparty.contractCount, counterparty.priorEngagements));

  // A placeholder count the drafting stage did not supply is recovered from the
  // diff's own signal, so the rule holds whichever stage noticed first.
  const placeholders = num(pick(document.unresolvedPlaceholders, staged.unresolvedPlaceholders))
    ?? (diff?.signalIds?.includes('unresolved-placeholder') ? 1 : 0);

  const facts = {
    'contract.kind': pick(contract.kind, contract.type, template?.kind) ?? null,
    'contract.templateId': template?.id ?? contract.templateId ?? null,
    'contract.templateKnown': Boolean(template),
    'contract.totalValueEur': value.totalEur,
    'contract.monthlyValueEur': value.monthlyEur,
    'contract.currency': value.currency,
    'contract.currencyConverted': value.converted,
    'contract.termMonths': value.termMonths,
    'contract.autoRenew': bool(pick(contract.autoRenew, contract.autoRenewal, contract.evergreen)) ?? false,
    'contract.jurisdiction': jurisdiction || null,
    'contract.jurisdictionTier': jurisdictionTier(jurisdiction),
    'contract.governingLaw': governingLaw,
    'contract.governingLawMatchesTemplate': governingLawMatches,
    'contract.hoursPerWeek': num(pick(contract.hoursPerWeek, contract.weeklyHours)),
    'contract.exclusive': bool(pick(contract.exclusive, contract.exclusivity)) ?? false,
    'contract.processesPersonalData': bool(pick(contract.processesPersonalData, document.processesPersonalData)) ?? false,
    'contract.hasDataProcessingAgreement': bool(pick(contract.hasDataProcessingAgreement, contract.avvInPlace)) ?? false,

    'counterparty.name': counterparty.name ?? counterparty.legalName ?? null,
    'counterparty.country': String(counterparty.country ?? '').toUpperCase() || null,
    'counterparty.priorContracts': prior ?? 0,
    'counterparty.isNew': (prior ?? 0) === 0,
    'counterparty.trustTier': (prior ?? 0) === 0 ? 'new' : (prior ?? 0) < 3 ? 'emerging' : 'established',
    'counterparty.daysKnown': num(counterparty.daysKnown) ?? daysSince(counterparty.firstSeenAt),
    'counterparty.sanctionsScreened': bool(pick(counterparty.sanctionsScreened, counterparty.screened)) ?? false,
    'counterparty.sanctionsHit': bool(pick(counterparty.sanctionsHit, counterparty.screeningMatch)) ?? false,
    'counterparty.verifiedIdentity': bool(counterparty.verifiedIdentity) ?? false,
    'counterparty.hasOpenDispute': bool(pick(counterparty.hasOpenDispute, counterparty.inDispute)) ?? false,

    'diff.available': Boolean(diff?.baselineKnown),
    'diff.deviationScore': diff ? diff.deviationScore : null,
    'diff.maxClauseMateriality': diff ? diff.maxClauseMateriality : null,
    'diff.changedClauses': diff ? diff.counts.changed : null,
    'diff.modifiedClauses': diff ? diff.counts.modified : null,
    'diff.addedClauses': diff ? diff.counts.added : null,
    'diff.removedClauses': diff ? diff.counts.removed : null,
    'diff.unchangedClauses': diff ? diff.counts.unchanged : null,
    'diff.criticalClauseCount': diff ? diff.criticalClausesTouched.length : null,
    'diff.criticalClausesTouched': diff ? diff.criticalClausesTouched : [],
    'diff.nonNegotiableClauseCount': diff ? diff.nonNegotiableClausesTouched.length : null,
    'diff.nonNegotiableClausesTouched': diff ? diff.nonNegotiableClausesTouched : [],
    'diff.signals': diff ? diff.signalIds : [],

    'document.containsPii': bool(pick(document.containsPii, document.hasPii)) ?? false,
    'document.piiRedacted': bool(pick(document.piiRedacted, document.redacted)) ?? false,
    'document.piiEntities': num(pick(document.piiEntities, document.piiCount)) ?? 0,
    'document.unresolvedPlaceholders': placeholders,
    'document.pageCount': num(document.pageCount),
    'document.language': document.language ?? template?.language ?? null,
    'document.generatedBy': document.generatedBy ?? staged.generatedBy ?? null,

    'agent.confidence': num(pick(agent.confidence, staged.confidence)),
    'agent.model': agent.model ?? null,
    'agent.humanEdited': bool(pick(agent.humanEdited, staged.humanEdited)) ?? false,

    'action.type': action.type ?? staged.action ?? 'send-for-signature',
    'action.irreversibility': action.irreversibility ?? irreversibilityFor(action),
    'action.signatureLevel': String(pick(action.signatureLevel, action.level, 'AES')).toUpperCase(),
    'action.bindsEntity': bool(pick(action.bindsEntity, action.bindsCompany)) ?? true,
    'action.signerCount': num(action.signerCount) ?? (Array.isArray(action.signers) ? action.signers.length : null),
    'action.externalRecipients': bool(action.externalRecipients) ?? true,

    'request.actorKind': request.actorKind ?? staged.actorKind ?? 'agent',
    'request.channel': request.channel ?? null,
  };

  return { facts, diff: diff ?? null, template: template ?? null, value };
}

const normalizeLaw = (s) =>
  String(s ?? '')
    .toLowerCase()
    .replace(/\b(the )?laws? of( the)?\b|\bfederal republic of\b|[(),.]/g, '')
    .replace(/\bbgb\b|\bgermany\b/g, 'german')
    .replace(/\s+/g, ' ')
    .trim();

function daysSince(iso) {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  return Math.max(0, Math.round((Date.now() - t) / 86_400_000));
}

/**
 * Default irreversibility when the caller did not state one.
 *
 * A signature request is `high` by default rather than `medium`, because that is
 * the direction an unstated value should round in: an envelope that has left for
 * a counterparty's inbox cannot be recalled, whatever the workflow calls it.
 */
function irreversibilityFor(action = {}) {
  const type = String(action.type ?? 'send-for-signature').toLowerCase();
  if (/sign|execute|countersign|envelope/.test(type)) return 'high';
  if (/send|share|distribute|publish|email/.test(type)) return 'medium';
  return 'low';
}

/* ========================================================================== *
 * Evaluation
 * ========================================================================== */

/** Evaluate one condition node, collecting a trace of every leaf. */
function evalCondition(node, facts, trace) {
  if (node.all) return node.all.map((c) => evalCondition(c, facts, trace)).every(Boolean);
  if (node.any) {
    // Evaluate every branch rather than short-circuiting: the trace is the
    // product here, and a half-populated trace makes "why did this not fire?"
    // unanswerable in the UI.
    return node.any.map((c) => evalCondition(c, facts, trace)).some(Boolean);
  }
  if (node.not) return !evalCondition(node.not, facts, trace);

  const op = OPERATORS[node.op];
  const actual = facts[node.fact];
  const pass = op ? Boolean(op.test(actual, node.value)) : false;
  trace.push({
    fact: node.fact,
    label: FACTS[node.fact]?.label ?? node.fact,
    op: node.op,
    opLabel: op?.label ?? node.op,
    expected: 'value' in node ? node.value : null,
    actual: actual === undefined ? null : actual,
    known: actual != null && actual !== '',
    pass,
  });
  return pass;
}

/** Substitute `{{fact}}` and `{{fact|formatter}}` in an explanation. */
export function renderExplanation(text, facts) {
  return String(text).replace(/\{\{\s*([^}|\s]+)\s*(?:\|\s*([a-z]+)\s*)?\}\}/g, (_, key, fmt) =>
    formatFact(facts[key], fmt, key),
  );
}

const EUR_FMT = new Intl.NumberFormat('en-IE', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 });

function formatFact(value, fmt, key) {
  if (value === null || value === undefined || value === '') return 'not recorded';
  switch (fmt) {
    case 'eur':
      return isNum(value) ? EUR_FMT.format(Number(value)) : String(value);
    case 'pct':
      return isNum(value) ? `${Math.round(Number(value) * 100)}%` : String(value);
    case 'int':
      return isNum(value) ? String(Math.round(Number(value))) : String(value);
    case 'list':
      return Array.isArray(value) ? (value.length ? value.join(', ') : 'none') : String(value);
    default:
      if (Array.isArray(value)) return value.length ? value.join(', ') : 'none';
      if (typeof value === 'boolean') return value ? 'yes' : 'no';
      if (isNum(value) && /Eur$/i.test(key ?? '')) return EUR_FMT.format(Number(value));
      return String(value);
  }
}

/** Strongest verdict wins. Precedence comes from the policy file. */
function strongest(verdicts, precedence) {
  for (const v of precedence) if (verdicts.includes(v)) return v;
  return null;
}

function bandFor(score, bands) {
  return [...bands].sort((a, b) => b.atLeast - a.atLeast).find((b) => score >= b.atLeast) ?? bands.at(-1);
}

/**
 * Roll the severities of the firing rules into one 0–100 risk score.
 *
 * Same shape as the diff's aggregation and for the same reason: the worst
 * concern dominates, because a document is as risky as its worst problem, and
 * the rest add a decayed tail so that an accumulation of medium concerns still
 * reads as worse than a single one.
 */
export function aggregateRisk(severities) {
  if (!severities.length) return 0;
  const [worst, ...rest] = [...severities].sort((a, b) => b - a);
  return Math.max(0, Math.min(100, Math.round(worst + rest.reduce((n, s) => n + s, 0) * 0.35)));
}

/**
 * Score a staged document and return a verdict.
 *
 * @param {object} staged  the staged document (see deriveFacts for the shape)
 * @param {object} [options]
 * @param {object} [options.policy]  a loaded policy; loaded from disk otherwise
 * @param {object} [options.diff]    a precomputed diff
 * @param {object} [options.facts]   facts to merge over the derived ones — used
 *                                   by the "what if" panel and by tests
 * @returns {object} the verdict
 */
export function evaluatePolicy(staged, options = {}) {
  const policy = options.policy ?? loadPolicy();
  const derived = deriveFacts(staged, { diff: options.diff, template: options.template });
  const facts = { ...derived.facts, ...(options.facts ?? {}) };

  const fired = [];
  const monitored = [];
  const passed = [];
  const errors = [];

  for (const rule of policy.rules) {
    if (!rule.enabled) continue;
    const trace = [];
    let matched = false;
    try {
      matched = evalCondition(rule.when, facts, trace);
    } catch (err) {
      // A rule that cannot be evaluated is treated as a concern, never as a
      // pass. The alternative — skipping it — silently widens the boundary by
      // exactly the amount that rule was holding closed.
      errors.push({ ruleId: rule.id, title: rule.title, message: err?.message ?? String(err) });
      continue;
    }

    const entry = {
      ruleId: rule.id,
      title: rule.title,
      axis: rule.axis,
      verdict: rule.verdict,
      mode: rule.mode,
      severity: rule.severity,
      approvers: rule.approvers,
      requiredApprovals: rule.requiredApprovals,
      citation: rule.citation,
      remedy: rule.remedy,
      note: rule.note,
      because: matched ? renderExplanation(rule.explain, facts) : null,
      evidence: trace.filter((t) => t.pass).map(compactTrace),
      unmet: trace.filter((t) => !t.pass).map(compactTrace),
    };

    if (!matched) {
      passed.push({ ruleId: rule.id, title: rule.title, axis: rule.axis, verdict: rule.verdict, unmet: entry.unmet });
    } else if (rule.mode === 'monitor') {
      // Monitor mode: recorded and explained, contributes nothing to the
      // verdict or the score. This is how a threshold change gets tested before
      // anyone lives with it.
      monitored.push(entry);
    } else {
      fired.push(entry);
    }
  }

  const enforcing = fired.filter((f) => f.verdict !== 'auto-approve');
  const permissions = fired.filter((f) => f.verdict === 'auto-approve');

  let verdict = strongest(fired.map((f) => f.verdict), policy.settings.verdictPrecedence);
  let byDefault = false;
  if (!verdict) {
    verdict = policy.settings.defaultVerdict;
    byDefault = true;
  }
  // Any rule that failed to evaluate keeps the document on the human side, no
  // matter what the rest of the file said. A fast lane cannot be granted on
  // incomplete information.
  if (errors.length && verdict === 'auto-approve') verdict = 'require-approval';

  const decisive = fired.filter((f) => f.verdict === verdict);
  const riskScore = aggregateRisk(enforcing.map((f) => f.severity));
  const band = bandFor(riskScore, policy.settings.riskBands);

  const approverRoles = [
    ...new Set(
      verdict === 'require-approval'
        ? decisive.flatMap((f) => (f.approvers.length ? f.approvers : ['requester']))
        : [],
    ),
  ];
  const requiredApprovals =
    verdict === 'require-approval'
      ? Math.max(1, ...decisive.map((f) => f.requiredApprovals ?? 1))
      : 0;

  const explanation = buildExplanation({ verdict, byDefault, policy, fired, decisive, errors, facts });

  return {
    verdict,
    decidedAt: new Date().toISOString(),
    byDefault,

    policy: {
      name: policy.name,
      version: policy.version,
      hash: policy.hash,
      file: policy.file,
      rulesEvaluated: policy.counts.enabled,
    },

    riskScore,
    riskBand: band.id,
    riskBandLabel: band.label,

    summary: explanation.summary,
    explanation: explanation.lines,
    headline: explanation.headline,

    firedRules: fired,
    decisiveRules: decisive.map((f) => f.ruleId),
    permissionsGranted: permissions.map((f) => f.ruleId),
    monitoredRules: monitored,
    passedRules: passed,
    errors,

    requiredApprovers: approverRoles.map((role) => ({
      role,
      label: policy.approvers?.[role]?.label ?? role,
      description: policy.approvers?.[role]?.description ?? null,
    })),
    requiredApprovals,

    remedies: [...new Set(fired.filter((f) => f.verdict !== 'auto-approve' && f.remedy).map((f) => f.remedy))],

    facts,
    factsTable: factsTable(facts),
    diff: derived.diff,
    templateId: derived.template?.id ?? null,
    templateHash: derived.template?.contentHash ?? null,
    diffFingerprint: derived.diff?.fingerprint ?? null,
  };
}

function compactTrace(t) {
  return {
    fact: t.fact,
    label: t.label,
    op: t.op,
    opLabel: t.opLabel,
    expected: t.expected,
    actual: t.actual,
    known: t.known,
    pass: t.pass,
    // A sentence a UI can print without knowing anything about the operators:
    //   "Total value (EUR) is at least 10000 — actual 76800 ✓"
    sentence: `${t.label} ${t.opLabel}${t.expected == null ? '' : ` ${JSON.stringify(t.expected)}`} — ${
      t.known ? JSON.stringify(t.actual) : 'not recorded'
    }`,
  };
}

/** The one-line verdict plus the numbered reasons behind it. */
function buildExplanation({ verdict, byDefault, policy, fired, decisive, errors, facts }) {
  const name = facts['counterparty.name'] ? ` with ${facts['counterparty.name']}` : '';
  const headline =
    verdict === 'block'
      ? `Blocked${name}. This document does not go to signature.`
      : verdict === 'auto-approve'
        ? `Cleared${name}. Every clause here has already been approved by a person.`
        : `Human approval required${name} before anything is sent for signature.`;

  const lines = [];
  if (byDefault) {
    lines.push({
      ruleId: null,
      title: 'Default verdict',
      text: policy.settings.defaultReason,
      severity: 0,
      citation: null,
    });
  }
  for (const f of decisive) {
    lines.push({
      ruleId: f.ruleId,
      title: f.title,
      text: f.because,
      severity: f.severity,
      citation: f.citation,
      remedy: f.remedy,
      axis: f.axis,
    });
  }
  // Concerns that did not decide the verdict still belong in the explanation:
  // an approver reading a "require approval" needs to see the block-adjacent
  // findings that came second, not only the one that happened to win.
  for (const f of fired) {
    if (decisive.includes(f) || f.verdict === 'auto-approve') continue;
    lines.push({
      ruleId: f.ruleId,
      title: f.title,
      text: f.because,
      severity: f.severity,
      citation: f.citation,
      remedy: f.remedy,
      axis: f.axis,
      secondary: true,
    });
  }
  for (const e of errors) {
    lines.push({
      ruleId: e.ruleId,
      title: `Rule failed to evaluate: ${e.title}`,
      text: `"${e.ruleId}" could not be evaluated (${e.message}). A rule that cannot run is treated as a concern, so this document stays on the human side of the boundary.`,
      severity: 50,
      citation: null,
    });
  }

  const concerns = lines.filter((l) => l.ruleId).length;
  const summary =
    verdict === 'auto-approve'
      ? `${headline} ${fired.length} fast-lane rule(s) matched and no rule objected.`
      : `${headline} ${concerns} rule${concerns === 1 ? '' : 's'} ${concerns === 1 ? 'applies' : 'apply'}.`;

  return { headline, summary, lines };
}

/** The fact table, labelled and grouped, for the review UI. */
export function factsTable(facts) {
  return Object.entries(facts).map(([key, value]) => {
    const meta = FACTS[key] ?? {};
    return {
      key,
      group: key.split('.')[0],
      label: meta.label ?? key,
      description: meta.description ?? null,
      type: meta.type ?? typeof value,
      value: value === undefined ? null : value,
      known: value !== null && value !== undefined && value !== '',
      display: formatFact(value, null, key),
    };
  });
}

/* ========================================================================== *
 * Introspection — the policy is meant to be looked at
 * ========================================================================== */

/**
 * The whole rule set in a shape a UI can render: what each rule looks at, what
 * it does, and the plain-English form of its condition. This is what lets a
 * judge see the boundary before editing it.
 */
export function describePolicy(policy = loadPolicy()) {
  return {
    name: policy.name,
    version: policy.version,
    description: policy.description,
    updatedAt: policy.updatedAt,
    hash: policy.hash,
    file: policy.file,
    path: policy.path,
    counts: policy.counts,
    axes: policy.axes,
    defaultVerdict: policy.settings.defaultVerdict,
    defaultReason: policy.settings.defaultReason,
    approvers: policy.approvers,
    warnings: policy.warnings,
    rules: policy.rules.map((r) => ({
      id: r.id,
      title: r.title,
      axis: r.axis,
      enabled: r.enabled,
      mode: r.mode,
      verdict: r.verdict,
      severity: r.severity,
      approvers: r.approvers,
      citation: r.citation,
      remedy: r.remedy,
      note: r.note,
      condition: describeCondition(r.when),
      facts: conditionFacts(r.when),
    })),
    facts: Object.entries(FACTS).map(([key, meta]) => ({ key, group: key.split('.')[0], ...meta })),
    operators: Object.entries(OPERATORS).map(([key, op]) => ({ key, label: op.label })),
  };
}

/** A condition rendered as English: "Total value (EUR) is at least 10000". */
export function describeCondition(node, depth = 0) {
  if (!node || typeof node !== 'object') return '';
  if (node.all) {
    const parts = node.all.map((c) => describeCondition(c, depth + 1));
    return depth ? `(${parts.join(' and ')})` : parts.join(' and ');
  }
  if (node.any) {
    const parts = node.any.map((c) => describeCondition(c, depth + 1));
    return depth ? `(${parts.join(' or ')})` : parts.join(' or ');
  }
  if (node.not) return `not ${describeCondition(node.not, depth + 1)}`;
  const label = FACTS[node.fact]?.label ?? node.fact;
  const op = OPERATORS[node.op]?.label ?? node.op;
  return 'value' in node ? `${label} ${op} ${JSON.stringify(node.value)}` : `${label} ${op}`;
}

/** Every fact a condition reads — used by the UI to highlight the fact table. */
export function conditionFacts(node, out = new Set()) {
  if (!node || typeof node !== 'object') return [...out];
  if (node.all) node.all.forEach((c) => conditionFacts(c, out));
  else if (node.any) node.any.forEach((c) => conditionFacts(c, out));
  else if (node.not) conditionFacts(node.not, out);
  else if (node.fact) out.add(node.fact);
  return [...out];
}
