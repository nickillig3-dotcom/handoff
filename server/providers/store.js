/**
 * store.js — the persistence layer. Xano is the backend of record.
 *
 * ===========================================================================
 * WHAT THIS HOLDS
 * ===========================================================================
 *   templates          the contract template library
 *   policy_rules       the rules the policy engine evaluates (data, not code —
 *                      see below, this matters)
 *   documents          drafts, their structured form, their bytes and hashes
 *   approvers          who may approve what
 *   approval_requests  one per staging, carrying the decision and the content
 *                      hash it was made against
 *   audit_events       append-only, hash-chained, per document
 *
 * ===========================================================================
 * TWO DRIVERS, ONE INTERFACE
 * ===========================================================================
 *   memory  — Maps. Default with no configuration. Seeded with a real template
 *             library and a real rule set, so a fresh clone is a working
 *             product rather than an empty database.
 *   xano    — REST against a Xano workspace.
 *
 * The Xano driver has its own fixture transport, which is the useful part: with
 * `STORE_DRIVER=xano` and no key, the full Xano REST client runs — URL
 * construction, auth headers, snake_case column mapping, pagination, error
 * mapping — against a simulated workspace that answers in Xano's response
 * shape. The code that will talk to a real Xano account is exercised today,
 * with no account. Set XANO_BASE_URL and XANO_API_KEY and the same code path
 * points at production.
 *
 * ===========================================================================
 * WHY POLICY RULES ARE ROWS AND NOT AN `if` STATEMENT
 * ===========================================================================
 * Xano's brief is "rebuild a SaaS tool you hate", and the tool being rebuilt
 * here is the contract-approval busywork layer — the one where the rule "any
 * contract over EUR 50k needs the finance lead" lives in someone's head, or in
 * a Slack thread, or hard-coded in a workflow nobody can read.
 *
 * Here it is a row: condition, points, required role, rationale, enabled flag.
 * That is what makes the approval defensible after the fact — the audit trail
 * records not just "approved" but which rules fired and why the document needed
 * that particular human. Rules being data is also what lets them be edited
 * without a deploy, which is the actual complaint people have about these
 * systems.
 *
 * ===========================================================================
 * INFERRED API SHAPES
 * ===========================================================================
 * No Xano workspace exists for this project. Endpoint paths, auth header and
 * response envelope below are inferred from Xano's published conventions and
 * have NOT been observed. Each inference is tagged `INFERRED:`. Xano generates
 * one CRUD endpoint group per table, so the paths follow the table names — but
 * the API-group prefix is workspace-specific and MUST come from XANO_BASE_URL.
 */

import { createHttpClient, resolveMode, ProviderError, ERROR_CODES, pick, asList, json, RateLimiter } from './http.js';
import { createHash, randomUUID } from 'node:crypto';

/* ========================================================================== *
 * Canonical JSON + hashing — the basis of the audit chain
 * ========================================================================== */

/**
 * Deterministic JSON: object keys sorted at every depth.
 *
 * The audit chain hashes event payloads, so two runs that produce equal data
 * must produce byte-identical input to the hash. `JSON.stringify` preserves
 * insertion order, which is not stable across code paths — one refactor that
 * builds an object's keys in a different order would silently invalidate every
 * previously written chain. Sorting removes that entire class of bug.
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

export const GENESIS_HASH = '0'.repeat(64);

/**
 * Hash one audit event.
 *
 * The chain covers everything that gives the event meaning — its position, the
 * document, the time, the actor, the action, the detail and the previous hash.
 * Changing any of them changes this hash and breaks every link after it, which
 * is precisely what `verify()` reports.
 */
export function hashAuditEvent(event) {
  const material = [
    String(event.seq),
    String(event.documentId),
    String(event.at),
    `${event.actorType}:${event.actor}`,
    String(event.action),
    canonicalJson(event.detail ?? null),
    String(event.prevHash ?? GENESIS_HASH),
  ].join('\n');
  return createHash('sha256').update(material, 'utf8').digest('hex');
}

/** sha256 of document bytes — what an approval binds to. */
export function sha256(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? '');
  return createHash('sha256').update(buf).digest('hex');
}

/* ========================================================================== *
 * Seed data — a real template library and a real rule set
 * ========================================================================== */

/**
 * Templates. Structured rather than prose blobs so that merge fields, optional
 * clauses and signature blocks are all addressable by the policy engine.
 */
export const SEED_TEMPLATES = [
  {
    id: 'freelance-services-de',
    name: 'Freelance Services Agreement (German law)',
    jurisdiction: 'DE',
    description: 'Independent contractor engagement under German law, with optional NDA and IP assignment clauses.',
    fieldSchema: [
      { key: 'contractorName', label: 'Contractor name', required: true },
      { key: 'contractorEmail', label: 'Contractor email', required: true, type: 'email' },
      { key: 'clientName', label: 'Client entity', required: true },
      { key: 'clientSignatory', label: 'Client signatory', required: true },
      { key: 'clientEmail', label: 'Client signatory email', required: true, type: 'email' },
      { key: 'termWeeks', label: 'Term (weeks)', required: true, type: 'number' },
      { key: 'monthlyFee', label: 'Monthly fee', required: true, type: 'number' },
      { key: 'currency', label: 'Currency', required: true, default: 'EUR' },
      { key: 'startDate', label: 'Start date', required: true, type: 'date' },
      { key: 'scope', label: 'Scope of services', required: true, type: 'text' },
      { key: 'noticeDays', label: 'Notice period (days)', default: '30', type: 'number' },
    ],
    title: 'Freelance Services Agreement',
    preamble:
      'This Freelance Services Agreement (the "Agreement") is entered into between {{clientName}} (the "Client") '
      + 'and {{contractorName}} (the "Contractor"), and takes effect on {{startDate}}.',
    fields: [
      { label: 'Contractor', value: '{{contractorName}}' },
      { label: 'Client', value: '{{clientName}}' },
      { label: 'Term', value: '{{termWeeks}} weeks from {{startDate}}' },
      { label: 'Fee', value: '{{currency}} {{monthlyFee}} per calendar month' },
      { label: 'Notice period', value: '{{noticeDays}} days' },
      { label: 'Governing law', value: 'Federal Republic of Germany' },
    ],
    clauses: [
      {
        heading: '1. Scope of Services',
        body:
          'The Contractor shall provide the following services to the Client: {{scope}}. The Contractor shall '
          + 'perform the services with reasonable skill and care and in accordance with generally accepted '
          + 'professional standards.',
        tags: ['scope'],
      },
      {
        heading: '2. Term and Termination',
        body:
          'This Agreement commences on {{startDate}} and continues for {{termWeeks}} weeks unless terminated '
          + 'earlier. Either party may terminate this Agreement on {{noticeDays}} days written notice. Either '
          + 'party may terminate immediately for material breach that remains uncured for fourteen days after '
          + 'written notice.',
        tags: ['term', 'termination'],
      },
      {
        heading: '3. Fees and Payment',
        body:
          'The Client shall pay the Contractor {{currency}} {{monthlyFee}} per calendar month, invoiced monthly '
          + 'in arrears and payable within thirty days of invoice date. Fees are exclusive of VAT, which shall '
          + 'be added where applicable.',
        tags: ['payment'],
      },
      {
        heading: '4. Independent Contractor Status',
        body:
          'The Contractor is an independent contractor and not an employee of the Client. The Contractor is '
          + 'responsible for their own taxes and social security contributions. Nothing in this Agreement '
          + 'creates an employment relationship, and the parties confirm that the Contractor is free to '
          + 'determine the manner and time of performance.',
        tags: ['status', 'scheinselbststaendigkeit'],
      },
      {
        heading: '5. Confidentiality',
        body:
          'Each party shall keep confidential all non-public information disclosed by the other party in '
          + 'connection with this Agreement, and shall not disclose it to any third party without prior written '
          + 'consent. This obligation survives termination for three years.',
        optional: true,
        tags: ['nda', 'confidentiality'],
      },
      {
        heading: '6. Intellectual Property',
        body:
          'To the extent permitted by law, the Contractor assigns to the Client all transferable rights in work '
          + 'product created under this Agreement, and grants the Client an exclusive, transferable, worldwide '
          + 'right of use for all known types of use in respect of rights that cannot be assigned.',
        optional: true,
        tags: ['ip'],
      },
      {
        heading: '7. Liability',
        body:
          'Each party is liable without limitation for damages arising from injury to life, body or health, and '
          + 'for intent and gross negligence. In cases of slight negligence liability is limited to foreseeable '
          + 'damage typical of the contract.',
        tags: ['liability'],
      },
      {
        heading: '8. Governing Law and Jurisdiction',
        body:
          'This Agreement is governed by the laws of the Federal Republic of Germany, excluding the UN '
          + 'Convention on Contracts for the International Sale of Goods. Exclusive place of jurisdiction is '
          + 'the registered seat of the Client, insofar as legally permissible.',
        tags: ['law'],
      },
    ],
    signatures: [
      { label: 'For {{clientName}}', name: '{{clientSignatory}}', role: 'client', email: '{{clientEmail}}' },
      { label: 'Contractor', name: '{{contractorName}}', role: 'contractor', email: '{{contractorEmail}}' },
    ],
  },
  {
    id: 'mutual-nda',
    name: 'Mutual Non-Disclosure Agreement',
    jurisdiction: 'DE',
    description: 'Two-way confidentiality agreement for commercial discussions.',
    fieldSchema: [
      { key: 'partyAName', label: 'Party A', required: true },
      { key: 'partyAEmail', label: 'Party A email', required: true, type: 'email' },
      { key: 'partyBName', label: 'Party B', required: true },
      { key: 'partyBEmail', label: 'Party B email', required: true, type: 'email' },
      { key: 'purpose', label: 'Purpose of disclosure', required: true, type: 'text' },
      { key: 'termYears', label: 'Confidentiality term (years)', default: '3', type: 'number' },
      { key: 'startDate', label: 'Effective date', required: true, type: 'date' },
    ],
    title: 'Mutual Non-Disclosure Agreement',
    preamble:
      'This Mutual Non-Disclosure Agreement is made between {{partyAName}} and {{partyBName}}, effective '
      + '{{startDate}}, for the purpose of {{purpose}}.',
    fields: [
      { label: 'Party A', value: '{{partyAName}}' },
      { label: 'Party B', value: '{{partyBName}}' },
      { label: 'Purpose', value: '{{purpose}}' },
      { label: 'Confidentiality term', value: '{{termYears}} years from disclosure' },
    ],
    clauses: [
      {
        heading: '1. Confidential Information',
        body:
          '"Confidential Information" means any non-public information disclosed by one party to the other, '
          + 'whether orally, in writing or in any other form, that is designated confidential or would '
          + 'reasonably be understood to be confidential given its nature and the circumstances of disclosure.',
        tags: ['definition'],
      },
      {
        heading: '2. Obligations',
        body:
          'Each party shall use the other party\'s Confidential Information solely for the Purpose, shall not '
          + 'disclose it to third parties without prior written consent, and shall protect it with no less than '
          + 'reasonable care. Disclosure to employees and advisers is permitted where they need to know it for '
          + 'the Purpose and are bound by equivalent obligations.',
        tags: ['obligation'],
      },
      {
        heading: '3. Exclusions',
        body:
          'These obligations do not apply to information that is or becomes public through no breach of this '
          + 'Agreement, was lawfully known to the receiving party before disclosure, is independently developed '
          + 'without use of the Confidential Information, or must be disclosed by law or court order, provided '
          + 'the disclosing party is notified where legally permitted.',
        tags: ['exclusion'],
      },
      {
        heading: '4. Term',
        body:
          'This Agreement takes effect on {{startDate}}. Confidentiality obligations survive for {{termYears}} '
          + 'years from the date of each disclosure.',
        tags: ['term'],
      },
      {
        heading: '5. No Licence',
        body:
          'Nothing in this Agreement grants either party any right, title, licence or interest in the other '
          + 'party\'s intellectual property. All Confidential Information remains the property of the '
          + 'disclosing party.',
        tags: ['ip'],
      },
      {
        heading: '6. Governing Law',
        body:
          'This Agreement is governed by the laws of the Federal Republic of Germany. Exclusive place of '
          + 'jurisdiction is the registered seat of {{partyAName}}, insofar as legally permissible.',
        tags: ['law'],
      },
    ],
    signatures: [
      { label: 'For {{partyAName}}', name: '{{partyAName}}', role: 'party-a', email: '{{partyAEmail}}' },
      { label: 'For {{partyBName}}', name: '{{partyBName}}', role: 'party-b', email: '{{partyBEmail}}' },
    ],
  },
  {
    id: 'statement-of-work',
    name: 'Statement of Work (fixed price)',
    jurisdiction: 'DE',
    description: 'Fixed-price deliverable schedule under an existing master agreement.',
    fieldSchema: [
      { key: 'clientName', label: 'Client entity', required: true },
      { key: 'clientSignatory', label: 'Client signatory', required: true },
      { key: 'clientEmail', label: 'Client signatory email', required: true, type: 'email' },
      { key: 'supplierName', label: 'Supplier', required: true },
      { key: 'supplierEmail', label: 'Supplier email', required: true, type: 'email' },
      { key: 'projectName', label: 'Project name', required: true },
      { key: 'totalFee', label: 'Total fixed fee', required: true, type: 'number' },
      { key: 'currency', label: 'Currency', required: true, default: 'EUR' },
      { key: 'deliverables', label: 'Deliverables', required: true, type: 'text' },
      { key: 'startDate', label: 'Start date', required: true, type: 'date' },
      { key: 'endDate', label: 'Completion date', required: true, type: 'date' },
    ],
    title: 'Statement of Work — {{projectName}}',
    preamble:
      'This Statement of Work is issued under the master services agreement between {{clientName}} and '
      + '{{supplierName}} and covers the project {{projectName}}.',
    fields: [
      { label: 'Client', value: '{{clientName}}' },
      { label: 'Supplier', value: '{{supplierName}}' },
      { label: 'Project', value: '{{projectName}}' },
      { label: 'Period', value: '{{startDate}} to {{endDate}}' },
      { label: 'Total fixed fee', value: '{{currency}} {{totalFee}}' },
    ],
    clauses: [
      {
        heading: '1. Deliverables',
        body: 'The Supplier shall deliver the following: {{deliverables}}.',
        tags: ['scope'],
      },
      {
        heading: '2. Schedule',
        body:
          'Work commences on {{startDate}} and shall be completed by {{endDate}}. Any change to the completion '
          + 'date requires a written change order signed by both parties.',
        tags: ['term'],
      },
      {
        heading: '3. Fees',
        body:
          'The total fixed fee is {{currency}} {{totalFee}}, exclusive of VAT, invoiced on acceptance of the '
          + 'deliverables and payable within thirty days.',
        tags: ['payment'],
      },
      {
        heading: '4. Acceptance',
        body:
          'The Client shall review each deliverable within ten business days of submission and either accept it '
          + 'or provide written notice of the respects in which it fails to conform. Deliverables not rejected '
          + 'within that period are deemed accepted.',
        tags: ['acceptance'],
      },
      {
        heading: '5. Precedence',
        body:
          'This Statement of Work is subject to the master services agreement. In the event of conflict, the '
          + 'master services agreement prevails except in respect of scope, schedule and fees.',
        tags: ['precedence'],
      },
    ],
    signatures: [
      { label: 'For {{clientName}}', name: '{{clientSignatory}}', role: 'client', email: '{{clientEmail}}' },
      { label: 'For {{supplierName}}', name: '{{supplierName}}', role: 'supplier', email: '{{supplierEmail}}' },
    ],
  },
];

/**
 * Policy rules.
 *
 * Each is a row with a condition, a point contribution, an optional required
 * approver role, and — the field that makes the whole thing defensible — a
 * `rationale` that gets copied into the audit trail when the rule fires. A
 * reviewer six months later can see not just that a contract needed the finance
 * lead, but why the system thought so.
 *
 * `blocks: true` means the document cannot be staged at all until the condition
 * clears. That is reserved for things no approval should be able to wave
 * through, like unredacted bank details.
 */
export const SEED_POLICY_RULES = [
  {
    id: 'pii-high-unredacted',
    name: 'Unredacted high-severity personal data',
    rationale:
      'A draft carrying a bank account, card number or national identifier must not be circulated for signature '
      + 'until it has been redacted. Approving a document is also consenting to what it contains.',
    severity: 'critical',
    enabled: true,
    sortOrder: 10,
    condition: { all: [{ fact: 'piiHighUnhandled', op: '>', value: 0 }] },
    points: 60,
    requiresRole: null,
    blocks: true,
  },
  {
    id: 'value-over-50k',
    name: 'Total contract value over 50,000',
    rationale: 'Commitments above 50,000 need the finance lead, not a team lead. This is the classic delegated-authority threshold.',
    severity: 'high',
    enabled: true,
    sortOrder: 20,
    condition: { all: [{ fact: 'totalValue', op: '>=', value: 50000 }] },
    points: 35,
    requiresRole: 'finance-lead',
    blocks: false,
  },
  {
    id: 'value-over-15k',
    name: 'Total contract value over 15,000',
    rationale: 'Mid-value commitments need a manager rather than the requester approving their own request.',
    severity: 'medium',
    enabled: true,
    sortOrder: 30,
    condition: {
      all: [
        { fact: 'totalValue', op: '>=', value: 15000 },
        { fact: 'totalValue', op: '<', value: 50000 },
      ],
    },
    points: 18,
    requiresRole: 'manager',
    blocks: false,
  },
  {
    id: 'unfilled-merge-fields',
    name: 'Template fields left unfilled',
    rationale:
      'A contract with {{placeholders}} still in it is not finished. Sending one for signature is the single '
      + 'most common embarrassing failure in contract automation.',
    severity: 'high',
    enabled: true,
    sortOrder: 40,
    condition: { all: [{ fact: 'missingFieldCount', op: '>', value: 0 }] },
    points: 40,
    requiresRole: null,
    blocks: true,
  },
  {
    id: 'llm-authored-clauses',
    name: 'Clauses written by the language model',
    rationale:
      'Free-form drafting means the legal text was generated, not drawn from a reviewed template. A human should '
      + 'read the actual words before they bind anyone.',
    severity: 'medium',
    enabled: true,
    sortOrder: 50,
    condition: { all: [{ fact: 'generatedBy', op: '==', value: 'llm-freeform' }] },
    points: 22,
    requiresRole: 'legal',
    blocks: false,
  },
  {
    id: 'long-term-commitment',
    name: 'Term longer than 26 weeks',
    rationale: 'Long engagements carry more exposure and, under German law, more misclassification risk.',
    severity: 'medium',
    enabled: true,
    sortOrder: 60,
    condition: { all: [{ fact: 'termWeeks', op: '>', value: 26 }] },
    points: 12,
    requiresRole: null,
    blocks: false,
  },
  {
    id: 'missing-liability-cap',
    name: 'No liability clause',
    rationale: 'A contract with no liability provision defaults to unlimited exposure. Legal should see it.',
    severity: 'high',
    enabled: true,
    sortOrder: 70,
    condition: { all: [{ fact: 'hasLiabilityClause', op: '==', value: false }] },
    points: 25,
    requiresRole: 'legal',
    blocks: false,
  },
  {
    id: 'foreign-jurisdiction',
    name: 'Governing law outside Germany',
    rationale: 'Non-German governing law takes the agreement outside the reviewed template set and standard advice.',
    severity: 'medium',
    enabled: true,
    sortOrder: 80,
    condition: { all: [{ fact: 'governingLaw', op: '!=', value: 'DE' }] },
    points: 20,
    requiresRole: 'legal',
    blocks: false,
  },
  {
    id: 'pii-medium-present',
    name: 'Personal contact data present',
    rationale: 'Addresses, phone numbers and dates of birth are expected in some contracts but should be a conscious choice.',
    severity: 'low',
    enabled: true,
    sortOrder: 90,
    condition: { all: [{ fact: 'piiMediumUnhandled', op: '>', value: 0 }] },
    points: 8,
    requiresRole: null,
    blocks: false,
  },
  {
    id: 'auto-renew',
    name: 'Automatic renewal clause',
    rationale: 'Evergreen clauses create commitments nobody revisits. Worth a deliberate decision each time.',
    severity: 'medium',
    enabled: true,
    sortOrder: 100,
    condition: { all: [{ fact: 'hasAutoRenew', op: '==', value: true }] },
    points: 15,
    requiresRole: 'manager',
    blocks: false,
  },
];

/**
 * Approvers. Roles here are the ones policy rules can demand.
 *
 * Seeded rather than empty because an approval queue with no one able to
 * approve is not a demo, it is a dead end.
 */
export const SEED_APPROVERS = [
  { id: 'app-1', name: 'Katrin Ostrowski', email: 'katrin.ostrowski@example.com', role: 'manager', active: true },
  { id: 'app-2', name: 'Daniel Reiter', email: 'daniel.reiter@example.com', role: 'finance-lead', active: true },
  { id: 'app-3', name: 'Priya Raman', email: 'priya.raman@example.com', role: 'legal', active: true },
  { id: 'app-4', name: 'Tom Vogel', email: 'tom.vogel@example.com', role: 'requester', active: true },
];

/**
 * Role seniority. A finance-lead can approve something that merely needs a
 * manager; the reverse is not true. Expressed as a rank so the check is a
 * comparison rather than a table of pairs.
 */
export const ROLE_RANK = Object.freeze({
  requester: 0,
  manager: 1,
  legal: 2,
  'finance-lead': 3,
});

/* ========================================================================== *
 * Collection definitions — the Xano column mapping
 * ========================================================================== */

/**
 * Each collection declares its Xano table, its external key, its scalar columns
 * and which columns hold JSON. The mapper turns app-side camelCase into Xano's
 * snake_case and back, in one place, so a column rename is a one-line change
 * instead of a search across the codebase.
 *
 * INFERRED: Xano generates `/{table}` CRUD endpoints from the table name and
 * uses snake_case columns by convention. Both are workspace-configurable, so
 * this map is the first thing to adjust against a real workspace.
 */
const COLLECTIONS = {
  templates: {
    table: 'template',
    key: 'id',
    columns: { id: 'template_id', name: 'name', jurisdiction: 'jurisdiction', description: 'description' },
    jsonColumns: { body: 'body_json' },
  },
  policyRules: {
    table: 'policy_rule',
    key: 'id',
    columns: {
      id: 'rule_id',
      name: 'name',
      rationale: 'rationale',
      severity: 'severity',
      enabled: 'enabled',
      points: 'points',
      requiresRole: 'requires_role',
      blocks: 'blocks',
      sortOrder: 'sort_order',
    },
    jsonColumns: { condition: 'condition_json' },
  },
  approvers: {
    table: 'approver',
    key: 'id',
    columns: { id: 'approver_id', name: 'name', email: 'email', role: 'role', active: 'active' },
    jsonColumns: {},
  },
  documents: {
    table: 'document',
    key: 'id',
    columns: {
      id: 'doc_id',
      title: 'title',
      kind: 'kind',
      status: 'status',
      templateId: 'template_id',
      generatedBy: 'generated_by',
      contentHash: 'content_sha256',
      filename: 'filename',
      byteSize: 'byte_size',
      pdfBase64: 'pdf_base64',
      riskScore: 'risk_score',
      riskBand: 'risk_band',
      createdAt: 'created_at',
      updatedAt: 'updated_at',
    },
    jsonColumns: { draft: 'draft_json', values: 'values_json', pii: 'pii_json' },
  },
  approvals: {
    table: 'approval_request',
    key: 'id',
    columns: {
      id: 'approval_id',
      documentId: 'doc_id',
      status: 'status',
      decision: 'decision',
      riskScore: 'risk_score',
      riskBand: 'risk_band',
      requiredRole: 'required_role',
      contentHash: 'content_sha256',
      requestedBy: 'requested_by',
      decidedBy: 'decided_by',
      decidedAt: 'decided_at',
      decisionNote: 'decision_note',
      expiresAt: 'expires_at',
      consumedAt: 'consumed_at',
      envelopeId: 'envelope_id',
      createdAt: 'created_at',
    },
    jsonColumns: { policy: 'policy_json' },
  },
  audit: {
    table: 'audit_event',
    key: 'id',
    columns: {
      id: 'event_id',
      documentId: 'doc_id',
      seq: 'seq',
      at: 'at',
      actor: 'actor',
      actorType: 'actor_type',
      action: 'action',
      prevHash: 'prev_hash',
      hash: 'hash',
    },
    jsonColumns: { detail: 'detail_json' },
  },
};

/** app record -> Xano row */
function toRow(def, record) {
  const row = {};
  for (const [appKey, column] of Object.entries(def.columns)) {
    if (record[appKey] !== undefined) row[column] = record[appKey];
  }
  for (const [appKey, column] of Object.entries(def.jsonColumns)) {
    if (record[appKey] !== undefined) row[column] = JSON.stringify(record[appKey] ?? null);
  }
  return row;
}

/** Xano row -> app record */
function fromRow(def, row) {
  if (!row || typeof row !== 'object') return null;
  const record = {};
  for (const [appKey, column] of Object.entries(def.columns)) {
    // Accept the mapped column, and fall back to the app-side name — Xano
    // workspaces are frequently configured with camelCase columns instead, and
    // guessing wrong should degrade to a missing field, not a crash.
    const value = row[column] !== undefined ? row[column] : row[appKey];
    if (value !== undefined) record[appKey] = value;
  }
  for (const [appKey, column] of Object.entries(def.jsonColumns)) {
    const raw = row[column] !== undefined ? row[column] : row[appKey];
    if (raw === undefined || raw === null) continue;
    // Xano may return a JSON column already parsed or as a string; both happen
    // depending on the column type chosen in the workspace.
    record[appKey] = typeof raw === 'string' ? safeParse(raw) : raw;
  }
  // Xano's own auto-increment id, kept for updates.
  if (row.id !== undefined && def.columns.id !== 'id') record._xanoId = row.id;
  return record;
}

function safeParse(text) {
  try { return JSON.parse(text); } catch { return null; }
}

/* ========================================================================== *
 * Memory driver
 * ========================================================================== */

function createMemoryDriver() {
  const tables = new Map();
  const tableFor = (name) => {
    if (!tables.has(name)) tables.set(name, new Map());
    return tables.get(name);
  };

  return {
    driver: 'memory',
    mode: 'memory',

    async list(collection, filter = {}) {
      const rows = [...tableFor(collection).values()];
      return rows.filter((row) => Object.entries(filter).every(([k, v]) => v === undefined || row[k] === v));
    },

    async get(collection, id) {
      return tableFor(collection).get(String(id)) ?? null;
    },

    async put(collection, record) {
      // Structured-clone on write so a caller holding the object cannot mutate
      // stored state by accident — the in-memory driver should not be laxer
      // about integrity than the REST one.
      const copy = structuredClone(record);
      tableFor(collection).set(String(record.id), copy);
      return copy;
    },

    async patch(collection, id, changes) {
      const table = tableFor(collection);
      const existing = table.get(String(id));
      if (!existing) return null;
      const updated = { ...existing, ...structuredClone(changes) };
      table.set(String(id), updated);
      return updated;
    },

    async count(collection) {
      return tableFor(collection).size;
    },

    status() {
      return {
        driver: 'memory',
        mode: 'memory',
        note: 'In-process. State is lost on restart — set XANO_BASE_URL for durable storage.',
        counts: Object.fromEntries([...tables].map(([name, table]) => [name, table.size])),
      };
    },
  };
}

/* ========================================================================== *
 * Xano driver
 * ========================================================================== */

/**
 * A fixture Xano workspace.
 *
 * It speaks Xano's REST conventions over in-memory tables, so the whole Xano
 * client — path building, auth, column mapping, error handling — runs without
 * an account. This is what makes `STORE_DRIVER=xano` meaningful with no key.
 */
function createXanoFixture() {
  const tables = new Map();
  let autoId = 1000;

  const tableFor = (name) => {
    if (!tables.has(name)) tables.set(name, new Map());
    return tables.get(name);
  };

  return async function xanoFixture(url, init = {}) {
    const method = (init.method ?? 'GET').toUpperCase();
    const parsed = new URL(String(url), 'https://fixture.xano.local');
    // Path shape: /{apiGroup}/{table}[/{id}]
    const segments = parsed.pathname.split('/').filter(Boolean);
    const table = segments[segments.length - 1];
    const maybeId = segments.length >= 2 ? segments[segments.length - 1] : null;
    const isIdPath = /^\d+$/.test(String(maybeId));
    const tableName = isIdPath ? segments[segments.length - 2] : table;
    const rows = tableFor(tableName);

    let payload = null;
    if (typeof init.body === 'string') {
      try { payload = JSON.parse(init.body); } catch { payload = null; }
    }

    if (method === 'GET' && !isIdPath) {
      let list = [...rows.values()];
      // INFERRED: Xano query params filter by column equality on generated
      // endpoints. Applied here so the client's filtering is exercised.
      for (const [key, value] of parsed.searchParams.entries()) {
        if (key.startsWith('_')) continue;
        list = list.filter((row) => String(row[key]) === String(value));
      }
      return json(list);
    }

    if (method === 'GET' && isIdPath) {
      const row = rows.get(String(maybeId));
      if (!row) return json({ code: 'ERROR_CODE_NOT_FOUND', message: 'Not Found' }, 404);
      return json(row);
    }

    if (method === 'POST' && !isIdPath) {
      autoId += 1;
      const row = { id: autoId, created_at: Date.now(), ...payload };
      rows.set(String(autoId), row);
      return json(row, 200);
    }

    if ((method === 'PATCH' || method === 'PUT' || method === 'POST') && isIdPath) {
      const existing = rows.get(String(maybeId));
      if (!existing) return json({ code: 'ERROR_CODE_NOT_FOUND', message: 'Not Found' }, 404);
      const updated = { ...existing, ...payload };
      rows.set(String(maybeId), updated);
      return json(updated);
    }

    if (method === 'DELETE' && isIdPath) {
      rows.delete(String(maybeId));
      return json({ deleted: true });
    }

    return json({ code: 'ERROR_CODE_NOT_FOUND', message: `no route for ${method} ${parsed.pathname}` }, 404);
  };
}

function createXanoDriver({ env, options }) {
  const apiKey = options.apiKey ?? env.XANO_API_KEY ?? null;
  const baseUrl = options.baseUrl ?? env.XANO_BASE_URL ?? 'https://fixture-workspace.xano.local/api:handoff';

  const mode = resolveMode({
    forced: options.mode ?? env.XANO_MODE,
    hasKey: Boolean(apiKey && env.XANO_BASE_URL),
    provider: 'xano',
  });

  const http = createHttpClient({
    provider: 'xano',
    baseUrl,
    mode,
    // INFERRED: Xano authenticates generated endpoints with a bearer token.
    authHeaders: () => (apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    fixtureHandler: mode === 'fixture' ? createXanoFixture() : null,
    // Xano's free tier documents a request-rate ceiling; this is deliberately
    // under any figure seen, for the reason given in http.js.
    limiter: new RateLimiter({ max: 100, windowMs: 60_000, minIntervalMs: 60 }),
    fixtureLatencyMs: Number(env.FIXTURE_LATENCY_MS ?? 60),
  });

  /**
   * Xano's generated endpoints key on its own auto-increment `id`, but Handoff
   * addresses records by its own external id (`doc_id`, `approval_id`, ...).
   * This resolves one to the other, caching the mapping — without the cache
   * every update would cost an extra list call.
   */
  const idCache = new Map();

  async function findRowId(def, externalId) {
    const cacheKey = `${def.table}:${externalId}`;
    if (idCache.has(cacheKey)) return idCache.get(cacheKey);
    const { body } = await http.request(
      `/${def.table}?${def.columns.id}=${encodeURIComponent(externalId)}`,
      { method: 'GET' },
      `${def.table}:lookup`,
    );
    const row = asList(body).find((r) => String(r[def.columns.id] ?? r.id) === String(externalId));
    const rowId = row?.id ?? null;
    if (rowId != null) idCache.set(cacheKey, rowId);
    return rowId;
  }

  return {
    driver: 'xano',
    mode: mode === 'live' ? 'xano-live' : 'xano-fixture',
    isLive: http.isLive,

    async list(collection, filter = {}) {
      const def = COLLECTIONS[collection];
      const params = new URLSearchParams();
      for (const [appKey, value] of Object.entries(filter)) {
        if (value === undefined || value === null) continue;
        const column = def.columns[appKey] ?? def.columns.id;
        params.set(column, String(value));
      }
      const qs = params.toString();
      const { body } = await http.request(`/${def.table}${qs ? `?${qs}` : ''}`, { method: 'GET' }, `${def.table}:list`);
      // INFERRED: generated list endpoints return a bare array; paginated ones
      // return `{items:[...]}`. `asList` accepts both plus a keyed object.
      return asList(body).map((row) => fromRow(def, row)).filter(Boolean);
    },

    async get(collection, id) {
      // Addressed by Handoff's external id, not Xano's auto-increment one, so
      // this is a filtered list rather than a /{table}/{id} fetch.
      const matches = await this.list(collection, { id });
      return matches[0] ?? null;
    },

    async put(collection, record) {
      const def = COLLECTIONS[collection];
      const row = toRow(def, record);
      const existingRowId = await findRowId(def, record.id);
      if (existingRowId != null) {
        const { body } = await http.request(`/${def.table}/${existingRowId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(row),
        }, `${def.table}:update`);
        return fromRow(def, body);
      }
      const { body } = await http.request(`/${def.table}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(row),
      }, `${def.table}:create`);
      const created = fromRow(def, body);
      if (body?.id != null) idCache.set(`${def.table}:${record.id}`, body.id);
      return created;
    },

    async patch(collection, id, changes) {
      const def = COLLECTIONS[collection];
      const rowId = await findRowId(def, id);
      if (rowId == null) return null;
      const { body } = await http.request(`/${def.table}/${rowId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(toRow(def, changes)),
      }, `${def.table}:patch`);
      return fromRow(def, body);
    },

    async count(collection) {
      return (await this.list(collection)).length;
    },

    status() {
      return {
        driver: 'xano',
        mode: mode === 'live' ? 'xano-live' : 'xano-fixture',
        baseUrl: http.baseUrl,
        hasKey: Boolean(apiKey),
        note:
          mode === 'live'
            ? 'Live Xano workspace.'
            : 'Xano REST client running against a simulated workspace — the same code path a live key would use.',
        requestsRemainingInWindow: http.limiter.remaining(),
      };
    },
  };
}

/* ========================================================================== *
 * The store
 * ========================================================================== */

/**
 * @param {object} [options]
 * @param {object} [options.env=process.env]
 * @returns {Promise<object>} a seeded store
 */
export async function createStore(options = {}) {
  const env = options.env ?? process.env;

  // Driver selection: explicit STORE_DRIVER wins; otherwise a configured Xano
  // workspace implies the Xano driver; otherwise memory.
  const requested = String(options.driver ?? env.STORE_DRIVER ?? '').trim().toLowerCase();
  const useXano = requested === 'xano' || (!requested && Boolean(env.XANO_BASE_URL));

  const driver = useXano ? createXanoDriver({ env, options }) : createMemoryDriver();

  /** Wrap a collection with the app-facing API. */
  const collection = (name) => ({
    list: (filter) => driver.list(name, filter),
    get: (id) => driver.get(name, id),
    put: (record) => driver.put(name, record),
    patch: (id, changes) => driver.patch(name, id, changes),
    count: () => driver.count(name),
  });

  const templates = collection('templates');
  const policyRules = collection('policyRules');
  const approvers = collection('approvers');
  const documents = collection('documents');
  const approvals = collection('approvals');
  const auditRaw = collection('audit');

  /* ---- Seeding --------------------------------------------------------- */

  async function seed() {
    if ((await templates.count()) === 0) {
      for (const template of SEED_TEMPLATES) {
        const { id, name, jurisdiction, description, ...body } = template;
        await templates.put({ id, name, jurisdiction, description, body });
      }
    }
    if ((await policyRules.count()) === 0) {
      for (const rule of SEED_POLICY_RULES) await policyRules.put({ ...rule });
    }
    if ((await approvers.count()) === 0) {
      for (const approver of SEED_APPROVERS) await approvers.put({ ...approver });
    }
  }

  await seed();

  /* ---- Audit trail ------------------------------------------------------ */

  /**
   * Serialise appends per document.
   *
   * The chain reads the current tail to compute the next `prevHash`. Two
   * concurrent appends that both read the same tail would both claim the same
   * sequence number and produce a fork — and with the Xano driver the read is a
   * network round trip, so the window is wide enough to hit in practice. A
   * per-document promise queue removes the race entirely without locking
   * anything else.
   */
  const appendQueues = new Map();

  function enqueue(documentId, task) {
    const key = String(documentId);
    const previous = appendQueues.get(key) ?? Promise.resolve();
    // The queue must survive a failed append: if one event throws, the next
    // one still gets its turn. `then(task, task)` runs the next task whichever
    // way the previous settled, and the stored tail swallows rejections so an
    // unhandled one cannot take the process down — while the caller still
    // receives the real error from the promise returned here.
    const next = previous.then(task, task);
    appendQueues.set(key, next.catch(() => {}));
    return next;
  }

  const audit = {
    /**
     * Append an event. Returns the stored event including its hash.
     *
     * There is deliberately no update and no delete on this collection. The
     * value of an audit trail is exactly that it cannot be revised, and an
     * append-only interface is the cheapest way to make that true rather than
     * merely intended.
     */
    async append({ documentId, action, actor = 'system', actorType = 'system', detail = null, at = null }) {
      if (!documentId) throw new ProviderError(ERROR_CODES.BAD_REQUEST, 'audit.append needs a documentId', { provider: 'xano', step: 'audit' });
      if (!action) throw new ProviderError(ERROR_CODES.BAD_REQUEST, 'audit.append needs an action', { provider: 'xano', step: 'audit' });

      return enqueue(documentId, async () => {
        const existing = await audit.list(documentId);
        const prev = existing[existing.length - 1] ?? null;
        const event = {
          id: `evt-${randomUUID()}`,
          documentId: String(documentId),
          seq: prev ? Number(prev.seq) + 1 : 1,
          at: at ?? new Date().toISOString(),
          actor: String(actor),
          actorType: String(actorType),
          action: String(action),
          detail,
          prevHash: prev?.hash ?? GENESIS_HASH,
        };
        event.hash = hashAuditEvent(event);
        await auditRaw.put(event);
        return event;
      });
    },

    /** Every event for a document, in sequence order. */
    async list(documentId) {
      const events = await auditRaw.list({ documentId: String(documentId) });
      return events
        .filter((e) => String(e.documentId) === String(documentId))
        .sort((a, b) => Number(a.seq) - Number(b.seq));
    },

    /**
     * Recompute the chain and report whether it holds.
     *
     * This is what `GET /api/audit/:docId/verify` serves, and it is a real
     * check: every event's hash is recomputed from its own contents and
     * compared, and every link is checked against its predecessor. Tampering
     * with a stored event — changing who approved, or when — breaks its hash;
     * removing one breaks the sequence and the link.
     */
    /**
     * Simulated alterations, per document, held only in this process.
     *
     * The UI needs a reviewer to press "corrupt an entry", then press "verify"
     * and watch it caught. That sequence needs the break to persist between two
     * requests — but writing to the audit table would mean shipping a write
     * path into the one collection whose entire value is that it has none.
     *
     * So the break lives here instead: an overlay `verify` applies on top of
     * the real events. The stored trail is never modified, `verify` says
     * plainly when an overlay is in play, and restarting the process clears it.
     */
    _simulated: new Map(),

    /** Record a simulated alteration. Returns what the UI needs to describe it. */
    async simulateTamper(documentId, targetSeq = 2) {
      const events = await audit.list(documentId);
      if (events.length < 2) {
        return { tampered: false, message: 'This document has too few events for a broken link to mean anything.' };
      }
      const target = events.find((e) => Number(e.seq) === Number(targetSeq)) ?? events[1];
      const before = target.detail ?? null;
      const after = { ...(before ?? {}), amount: 'SILENTLY CHANGED AFTER THE FACT' };

      audit._simulated.set(String(documentId), { eventId: target.id, seq: target.seq, detail: after });

      return {
        tampered: true,
        seq: target.seq,
        field: 'amount',
        before,
        after,
        message:
          `Entry ${target.seq} ("${target.action}") now carries a value nobody wrote. Its stored hash was not `
          + 'touched — which is exactly what an attacker with database access would leave behind. Verify the chain.',
      };
    },

    /** Drop the simulated alteration. */
    async clearSimulation(documentId) {
      const had = audit._simulated.delete(String(documentId));
      return {
        restored: true,
        message: had
          ? 'The simulated alteration was dropped. The chain verifies again — and the stored trail never changed.'
          : 'Nothing was simulated on this document.',
      };
    },

    /**
     * Prove the chain detects tampering, WITHOUT tampering with anything.
     *
     * An append-only trail nobody has watched fail is an assertion, not
     * evidence — so a reviewer needs to see a break. The obvious way is to
     * corrupt a stored event and re-verify, but that means shipping a write
     * path into the one collection whose whole value is that it has none.
     *
     * This does it arithmetically instead: it reads the real events, alters a
     * copy of one payload in memory, recomputes the chain over that copy, and
     * reports every link that breaks. Nothing is written, so it is safe to run
     * against live data, it needs no restore, and it behaves identically on the
     * Xano driver where we could not scribble on rows anyway.
     *
     * @param {string} documentId
     * @param {number} [targetSeq]  which event to alter; defaults to the second,
     *   because breaking the first is a duller demo — a mid-chain edit shows the
     *   damage cascading through every link that followed it.
     */
    async demonstrateTamperDetection(documentId, targetSeq = 2) {
      const events = await audit.list(documentId);
      if (events.length < 2) {
        return {
          documentId: String(documentId),
          ran: false,
          why: 'A chain needs at least two events before a broken link means anything.',
        };
      }

      const target = events.find((e) => Number(e.seq) === Number(targetSeq)) ?? events[1];
      const altered = events.map((e) =>
        e.id === target.id
          ? { ...e, detail: { ...(e.detail ?? {}), amount: 'SILENTLY CHANGED AFTER THE FACT' } }
          : e,
      );

      const problems = [];
      let prevHash = GENESIS_HASH;
      for (const event of altered) {
        const recomputed = hashAuditEvent({
          seq: event.seq,
          documentId: event.documentId,
          at: event.at,
          actor: event.actor,
          actorType: event.actorType,
          action: event.action,
          detail: event.detail ?? null,
          prevHash: event.prevHash,
        });
        if (recomputed !== event.hash) {
          problems.push({
            seq: event.seq,
            eventId: event.id,
            action: event.action,
            kind: 'content-altered',
            message: 'Contents do not match the stored hash — this event was modified after it was written.',
            expected: recomputed,
            found: event.hash,
          });
        }
        if (event.prevHash !== prevHash) {
          problems.push({
            seq: event.seq,
            eventId: event.id,
            action: event.action,
            kind: 'broken-link',
            message: 'This event no longer links to the one before it.',
          });
        }
        prevHash = event.hash;
      }

      return {
        documentId: String(documentId),
        ran: true,
        alteredEvent: { seq: target.seq, eventId: target.id, action: target.action },
        detected: problems.length > 0,
        firstBreakAtSeq: problems[0]?.seq ?? null,
        problems,
        storedTrailUntouched: true,
        note:
          'Nothing was written. One payload was altered in memory and the chain recomputed over it, '
          + 'which is precisely what an attacker with database access would achieve — and precisely what '
          + 'GET /api/audit/:docId/verify would then report.',
      };
    },

    async verify(documentId) {
      const stored = await audit.list(documentId);

      // A simulated alteration, if the demo control is in play. The stored rows
      // are untouched; this only changes what we verify AGAINST, and the result
      // says so, so a reader can never mistake a demo for a real breach.
      const sim = audit._simulated.get(String(documentId)) ?? null;
      const events = sim
        ? stored.map((e) => (e.id === sim.eventId ? { ...e, detail: sim.detail } : e))
        : stored;

      const problems = [];
      let prevHash = GENESIS_HASH;
      let expectedSeq = 1;

      for (const event of events) {
        const recomputed = hashAuditEvent({
          seq: event.seq,
          documentId: event.documentId,
          at: event.at,
          actor: event.actor,
          actorType: event.actorType,
          action: event.action,
          detail: event.detail ?? null,
          prevHash: event.prevHash,
        });

        if (Number(event.seq) !== expectedSeq) {
          problems.push({
            seq: event.seq, eventId: event.id, kind: 'sequence-gap',
            message: `Expected sequence ${expectedSeq}, found ${event.seq}. An event is missing or was reordered.`,
          });
        }
        if (event.prevHash !== prevHash) {
          problems.push({
            seq: event.seq, eventId: event.id, kind: 'broken-link',
            message: 'This event does not link to the previous one. The chain was cut or an event was removed.',
            expected: prevHash, found: event.prevHash,
          });
        }
        if (recomputed !== event.hash) {
          problems.push({
            seq: event.seq, eventId: event.id, kind: 'content-altered',
            message: 'This event\'s contents do not match its hash. It was modified after it was written.',
            expected: recomputed, found: event.hash,
          });
        }

        prevHash = event.hash;
        expectedSeq = Number(event.seq) + 1;
      }

      return {
        documentId: String(documentId),
        ok: problems.length === 0,
        simulated: Boolean(sim),
        simulationNote: sim
          ? 'A demo alteration is currently overlaid on entry ' + sim.seq + '. The stored trail is unchanged; '
            + 'POST .../audit/restore drops the overlay.'
          : null,
        eventCount: events.length,
        headHash: events.length ? events[events.length - 1].hash : GENESIS_HASH,
        genesisHash: GENESIS_HASH,
        problems,
        algorithm: 'sha256 over seq|documentId|at|actorType:actor|action|canonicalJson(detail)|prevHash',
      };
    },
  };

  /* ---- Approvals -------------------------------------------------------- */

  const approvalsApi = {
    ...approvals,

    /** Every approval for a document, newest first. */
    async forDocument(documentId) {
      const list = await approvals.list({ documentId: String(documentId) });
      return list
        .filter((a) => String(a.documentId) === String(documentId))
        .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
    },

    /**
     * The approval that would authorise signing this document right now, or
     * null. "Latest" is not enough: an old approved record must not be shadowed
     * by a newer pending one, and a consumed one must not count at all.
     */
    async effectiveFor(documentId) {
      const all = await approvalsApi.forDocument(documentId);
      const usable = all.find((a) => String(a.decision ?? '').toLowerCase() === 'approved' && !a.consumedAt);
      return usable ?? all[0] ?? null;
    },

    /** Pending queue, oldest first — a queue people work through in order. */
    async pending() {
      const list = await approvals.list({});
      return list
        .filter((a) => String(a.status ?? 'pending').toLowerCase() === 'pending')
        .sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')));
    },
  };

  /* ---- Templates -------------------------------------------------------- */

  const templatesApi = {
    ...templates,
    /** Templates are stored split (scalars + body); this reassembles them. */
    async getFull(id) {
      const record = await templates.get(id);
      if (!record) return null;
      return { id: record.id, name: record.name, jurisdiction: record.jurisdiction, description: record.description, ...(record.body ?? {}) };
    },
    async listFull() {
      const records = await templates.list({});
      return records.map((r) => ({
        id: r.id, name: r.name, jurisdiction: r.jurisdiction, description: r.description, ...(r.body ?? {}),
      }));
    },
  };

  return {
    driver: driver.driver,
    mode: driver.mode,
    templates: templatesApi,
    policyRules,
    approvers,
    documents,
    approvals: approvalsApi,
    audit,

    /** Health snapshot. */
    async status() {
      const base = driver.status();
      return {
        ...base,
        seeded: {
          templates: await templates.count(),
          policyRules: await policyRules.count(),
          approvers: await approvers.count(),
        },
        auditIsAppendOnly: true,
      };
    },
  };
}

export default { createStore, canonicalJson, hashAuditEvent, sha256, SEED_TEMPLATES, SEED_POLICY_RULES, ROLE_RANK };
