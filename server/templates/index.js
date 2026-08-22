/**
 * templates/index.js — the approved template library.
 *
 * These are the documents Legal has already signed off. They are the baseline
 * `diff.js` compares a draft against, and therefore the reason the policy engine
 * can say something more useful than "a contract was produced": it can say
 * *which* clauses the agent moved away from what a human already approved.
 *
 * Everything here is DATA. A judge can open one of the JSON files, change a
 * clause's `criticality` from "medium" to "high" or flip `negotiable` to false,
 * reload, and watch the same draft cross the approval boundary. That is the
 * point of the demo, so the loader re-reads a file whose mtime has changed
 * instead of caching it for the life of the process.
 *
 * ── The German market is not decoration ──────────────────────────────────────
 * The templates carry statutory references (§ 611a BGB, § 309 Nr. 7 BGB,
 * Art. 28 DSGVO, § 640 BGB, § 31 UrhG) because those are what make a clause
 * critical rather than cosmetic. A liability clause that drops its unlimited
 * heads is not "reworded" — under § 309 Nr. 7 BGB it risks taking the whole
 * limitation down with it. The policy rules reason over exactly these tags, so
 * the legal detail is load-bearing, not flavour text.
 *
 * ── A disclaimer that belongs in the code, not only the README ───────────────
 * This corpus was written for a demonstration. It is realistic in structure and
 * its statutory references are real, but it is not legal advice and no lawyer
 * has reviewed it. `TEMPLATE_DISCLAIMER` is exported so the UI can say so where
 * a user might otherwise assume otherwise.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const TEMPLATE_DISCLAIMER =
  'Demonstration templates. Structure and statutory references are realistic, but this corpus '
  + 'was written for a hackathon project, is not legal advice, and has not been reviewed by a lawyer.';

/** Clause criticality, ordered. Used for diff weighting and by policy rules. */
export const CRITICALITY = /** @type {const} */ (['low', 'medium', 'high']);

/** Weight applied to a clause change, by the clause's criticality. */
export const CRITICALITY_WEIGHT = { low: 0.6, medium: 1, high: 1.6 };

/** cache: absolute path -> { mtimeMs, template } */
const cache = new Map();

/**
 * Every `*.json` in this directory is a template. `index.js` is the only file
 * here that is not one, and it is excluded by extension rather than by name so
 * adding a second helper module does not silently become a fourth template.
 */
function templateFiles() {
  return readdirSync(HERE)
    .filter((f) => f.toLowerCase().endsWith('.json'))
    .map((f) => path.join(HERE, f))
    .sort();
}

/** Read one template file, re-reading only when its mtime moved. */
function readTemplateFile(file) {
  let mtimeMs = 0;
  try {
    mtimeMs = statSync(file).mtimeMs;
  } catch {
    cache.delete(file);
    return null;
  }
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === mtimeMs) return hit.template;

  const raw = readFileSync(file, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new TemplateError(`Template "${path.basename(file)}" is not valid JSON: ${cause.message}`, {
      file,
      cause,
    });
  }
  const template = normalizeTemplate(parsed, { file, rawText: raw });
  cache.set(file, { mtimeMs, template });
  return template;
}

/** A template that could not be read or does not satisfy the contract below. */
export class TemplateError extends Error {
  constructor(message, { file = null, cause = null } = {}) {
    super(message);
    this.name = 'TemplateError';
    this.file = file;
    if (cause) this.cause = cause;
  }
}

/**
 * Fill in the optional fields and reject a template that cannot be compared
 * against. A template with two clauses sharing an id would make the diff's
 * id-matching pass ambiguous, and the failure would surface much later as a
 * clause reported both "unchanged" and "removed".
 */
function normalizeTemplate(raw, { file, rawText }) {
  const where = path.basename(file);
  if (!raw || typeof raw !== 'object') throw new TemplateError(`${where}: not an object`, { file });
  if (!raw.id) throw new TemplateError(`${where}: missing "id"`, { file });
  if (!Array.isArray(raw.clauses) || raw.clauses.length === 0) {
    throw new TemplateError(`${where}: "clauses" must be a non-empty array`, { file });
  }

  const seen = new Set();
  const clauses = raw.clauses.map((clause, index) => {
    if (!clause?.id) throw new TemplateError(`${where}: clause ${index + 1} has no "id"`, { file });
    if (seen.has(clause.id)) {
      throw new TemplateError(`${where}: duplicate clause id "${clause.id}"`, { file });
    }
    seen.add(clause.id);
    const criticality = CRITICALITY.includes(clause.criticality) ? clause.criticality : 'medium';
    return {
      id: clause.id,
      number: clause.number ?? String(index + 1),
      heading: clause.heading ?? clause.id,
      text: String(clause.text ?? '').trim(),
      criticality,
      // `negotiable: false` means Legal approved this exact wording and any edit
      // is a policy event in its own right, independent of how large the edit is.
      negotiable: clause.negotiable !== false,
      required: clause.required !== false,
      tags: Array.isArray(clause.tags) ? clause.tags : [],
      legalBasis: clause.legalBasis ?? null,
      guidance: clause.guidance ?? null,
      weight: CRITICALITY_WEIGHT[criticality],
    };
  });

  return {
    ...raw,
    clauses,
    file: where,
    // Recorded in the audit trail alongside a verdict: it pins which revision of
    // the approved text a decision was actually taken against, so "the template
    // changed afterwards" is a checkable claim rather than an argument.
    contentHash: sha256(rawText ?? JSON.stringify(raw)),
    clauseCount: clauses.length,
    criticalClauseIds: clauses.filter((c) => c.criticality === 'high').map((c) => c.id),
    nonNegotiableClauseIds: clauses.filter((c) => !c.negotiable).map((c) => c.id),
    disclaimer: TEMPLATE_DISCLAIMER,
  };
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Every approved template, in id order. */
export function listTemplates() {
  const out = [];
  for (const file of templateFiles()) {
    const t = readTemplateFile(file);
    if (t) out.push(t);
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

/** A compact listing for a picker or a policy-editor sidebar. */
export function templateSummaries() {
  return listTemplates().map((t) => ({
    id: t.id,
    kind: t.kind,
    name: t.name,
    nameDe: t.nameDe ?? null,
    version: t.version,
    summary: t.summary,
    jurisdiction: t.jurisdiction,
    governingLaw: t.governingLaw,
    contractForm: t.contractForm ?? null,
    clauseCount: t.clauseCount,
    criticalClauseCount: t.criticalClauseIds.length,
    nonNegotiableClauseCount: t.nonNegotiableClauseIds.length,
    contentHash: t.contentHash,
  }));
}

/**
 * Resolve a template by id, by kind, or by either spelling of the id with the
 * version suffix dropped.
 *
 * A draft that names `de-freelance-services` should still find
 * `de-freelance-services-v2`, because the agent writes the family name and the
 * library holds the revision. Returning null rather than throwing is deliberate:
 * "no approved template for this draft" is a legitimate state that the policy
 * engine has a rule for, not an error.
 *
 * @param {string} idOrKind
 * @returns {object|null}
 */
export function getTemplate(idOrKind) {
  if (!idOrKind) return null;
  const key = String(idOrKind).trim().toLowerCase();
  const all = listTemplates();

  const byId = all.find((t) => t.id.toLowerCase() === key);
  if (byId) return byId;

  const byFamily = all.find((t) => t.id.toLowerCase().replace(/-v\d+(\.\d+)?$/, '') === key);
  if (byFamily) return byFamily;

  const byKind = all.find((t) => String(t.kind).toLowerCase() === key);
  if (byKind) return byKind;

  const byName = all.find((t) => String(t.name).toLowerCase() === key);
  return byName ?? null;
}

/** One clause of one template. */
export function getClause(templateId, clauseId) {
  const t = getTemplate(templateId);
  if (!t) return null;
  return t.clauses.find((c) => c.id === clauseId) ?? null;
}

/**
 * The contract kinds the library covers, for the drafting agent's prompt and
 * for the request form.
 */
export function templateKinds() {
  return [...new Set(listTemplates().map((t) => t.kind))];
}
