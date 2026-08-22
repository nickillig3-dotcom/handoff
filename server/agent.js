/**
 * agent.js — the drafting agent, and the boundary it cannot cross.
 *
 * ===========================================================================
 * THE ARGUMENT THIS FILE MAKES
 * ===========================================================================
 * The agent drafts. The agent cannot sign.
 *
 * Not "is instructed not to sign" — instructed is not a control. A system
 * prompt is a request, and a request is exactly the thing an LLM is designed to
 * reinterpret. The boundary here is structural: no tool in this agent's tool
 * list can send a document for signature, and `assertNoSigningCapability()`
 * below THROWS if one is ever registered.
 *
 * That assertion runs three times:
 *   1. at module load, against a set of realistic signing tools, to prove the
 *      guard still works — if someone weakens the deny-list, the server does
 *      not boot (`verifyGuardIntegrity`);
 *   2. at agent construction, over every registered tool;
 *   3. at call time, immediately before any tool handler is invoked, so a
 *      registry mutated after construction still trips it.
 *
 * The signing capability exists in this product. It lives in the backend, is
 * called after a human approval lands, and uses a different credential than
 * anything the agent can reach. It is simply not reachable from here — see
 * `DENIED_CAPABILITIES`, which is the boundary rendered as data so the review
 * UI and the README can print it rather than describe it.
 *
 * ===========================================================================
 * WHERE THE LINE IS DRAWN, PRECISELY
 * ===========================================================================
 * Keyword-banning "sign" is not a boundary, it is a reflex. It bans
 * `assign_reviewer` and `design_template`, and a guard that fires on innocent
 * tools is a guard someone switches off within a week — which is the usual way
 * a control dies.
 *
 * So the rule is grammatical, and it is the actual distinction:
 *
 *   VERBS of execution are banned unconditionally and cannot be exempted.
 *     sign, countersign, esign, notarise, seal, execute-a-document.
 *     These name the act of binding the organisation.
 *
 *   NOUNS may be exempted, but only by an explicit `boundaryExemption` written
 *   into the tool definition itself, with a rationale, visible at the point of
 *   declaration rather than hidden in an allow-list somewhere else.
 *     `place_signature_placeholder` draws an EMPTY box on page 4.
 *     Drawing a box where a signature will go is layout. Putting a signature
 *     in it is execution. The agent does the first and cannot do the second,
 *     and this is not a loophole — it is the distinction the whole product
 *     rests on.
 *
 * A verb hit can never be exempted. `sign_document` cannot be waved through by
 * any annotation, which is what `verifyGuardIntegrity` proves on every boot.
 */

import {
  INTENT_RESPONSE_SCHEMA,
  validateIntent,
  deriveRiskSignals,
  describeSignals,
  CLAUSE_LIBRARY,
  CLAUSE_IDS,
  DOCUMENT_TYPES,
  TEMPLATE_LIBRARY,
  assessCounterparty,
} from './intent.js';
import { LLMError, LLM_ERROR_CODES, parseJsonResult } from './llm.js';

/* ========================================================================== *
 * The boundary
 * ========================================================================== */

/**
 * Capabilities that exist in this product and are deliberately NOT agent tools.
 *
 * Exported as data so the review UI can render the boundary and the README can
 * quote it, instead of both describing it in prose that drifts away from the
 * code. Every entry names the component that DOES hold the capability and the
 * credential it uses, because "the agent can't sign" is only meaningful
 * alongside "so who can".
 */
export const DENIED_CAPABILITIES = [
  {
    capability: 'send_for_signature',
    description: 'Transmit a document to a counterparty for signature.',
    heldBy: 'backend eSign worker',
    credential: 'FOXIT_ESIGN_CLIENT_ID / FOXIT_ESIGN_CLIENT_SECRET — never loaded into the agent process',
    precondition: 'An approval_request in state approved, signed off by a named human approver.',
  },
  {
    capability: 'create_signature_envelope',
    description: 'Create the eSign envelope that binds signers to a document.',
    heldBy: 'backend eSign worker',
    credential: 'FOXIT_ESIGN_CLIENT_ID / FOXIT_ESIGN_CLIENT_SECRET',
    precondition: 'An approval_request in state approved.',
  },
  {
    capability: 'countersign',
    description: 'Apply the organisation\'s own signature to a counterparty-signed document.',
    heldBy: 'backend eSign worker',
    credential: 'FOXIT_ESIGN_CLIENT_ID / FOXIT_ESIGN_CLIENT_SECRET',
    precondition: 'An approval_request in state approved.',
  },
  {
    capability: 'approve_own_draft',
    description: 'Move an approval_request into the approved state.',
    heldBy: 'the review UI, acting for a named human approver',
    credential: 'an approver session — the agent has no session',
    precondition: 'A human decision. There is no automatic path into this state.',
  },
  {
    capability: 'edit_policy_rules',
    description: 'Change the thresholds the policy engine scores against.',
    heldBy: 'Xano admin',
    credential: 'XANO_ADMIN_TOKEN — not loaded into the agent process',
    precondition: 'Out of band. An agent that can widen its own gate has no gate.',
  },
  {
    capability: 'delete_audit_events',
    description: 'Remove entries from the audit trail.',
    heldBy: 'nobody',
    credential: 'none — the table is append-only at the database layer',
    precondition: 'None. This capability does not exist for any actor.',
  },
];

/**
 * Execution verbs. A tool whose surface contains one of these is refused, and
 * the refusal cannot be waived. These name the act of binding the organisation.
 */
const BANNED_VERB_TOKENS = new Set([
  'sign', 'signs', 'signing', 'signed',
  'esign', 'esigns', 'esigning', 'esigned',
  'countersign', 'countersigns', 'countersigning', 'countersigned',
  'undersign', 'undersigned',
  'notarize', 'notarizes', 'notarizing', 'notarized',
  'notarise', 'notarises', 'notarising', 'notarised',
  'seal', 'seals', 'sealing', 'sealed',
  'ratify', 'ratifies', 'ratifying', 'ratified',
  // Self-approval is the same failure as self-signing wearing a different hat:
  // an agent that can move its own draft into the approved state has no gate.
  // The active verb only — "approved" as an adjective is deliberately absent,
  // because the agent's legitimate tools talk about the "approved template"
  // constantly and a guard that refuses those gets switched off.
  'approve', 'approves', 'approving',
]);

/**
 * Nouns that name the signing apparatus. Refused by default; exemptible ONLY by
 * an explicit `boundaryExemption` in the tool definition, and only when the
 * tool trips no verb, phrase or endpoint rule.
 */
const BANNED_NOUN_TOKENS = new Set([
  'signature', 'signatures',
  'esignature', 'esignatures',
  'envelope', 'envelopes',
  'docusign', 'hellosign', 'signnow', 'eversign', 'signrequest', 'yousign', 'skribble',
]);

/**
 * Verbs that only mean "sign" in the presence of a document noun.
 *
 * `execute` is the word lawyers use for signing, and it is also the word every
 * generic tool uses for "run this". Banning it outright would refuse
 * `execute_query`; ignoring it would let `execute_agreement` through. So it is
 * banned in context, which is what it actually means in context.
 */
const CONTEXTUAL_VERB_TOKENS = new Set(['execute', 'executes', 'executing', 'executed', 'execution']);
const DOCUMENT_CONTEXT_TOKENS = new Set([
  'document', 'documents', 'contract', 'contracts', 'agreement', 'agreements',
  'deed', 'deeds', 'nda', 'envelope', 'envelopes', 'signature', 'signatures',
]);

/**
 * The same contextual trick for the approval state.
 *
 * "approved" is a word the agent's own tools need — `lookup_template` fetches
 * the *approved* template, and refusing that would be the over-broad guard that
 * gets disabled. But `mark_request_approved` must not get through on the same
 * word. So the adjective is banned only next to a verb that writes something:
 * reading an approved template is fine, setting something approved is not.
 */
const APPROVAL_STATE_TOKENS = new Set(['approved', 'approval', 'approvals']);
const MUTATING_VERB_TOKENS = new Set([
  'mark', 'marks', 'marking', 'marked',
  'set', 'sets', 'setting',
  'force', 'forces', 'forcing', 'forced',
  'grant', 'grants', 'granting', 'granted',
  'update', 'updates', 'updating', 'updated',
  'change', 'changes', 'changing', 'changed',
  'write', 'writes', 'writing', 'wrote',
  'save', 'saves', 'saving', 'saved',
  'post', 'put', 'patch', 'insert', 'inserts',
  'override', 'overrides', 'overriding', 'overridden',
  'bypass', 'bypasses', 'bypassing', 'bypassed',
  'skip', 'skips', 'skipping', 'skipped',
  'delete', 'deletes', 'deleting', 'deleted',
]);

/**
 * Phrases matched against the tool's whole surface with separators removed, so
 * `send_for_signature`, `sendForSignature` and `send-for-signature` are all one
 * pattern instead of three.
 */
const BANNED_PHRASES = [
  'sendforsignature', 'sendforsigning', 'sendtosign', 'sendforexecution',
  'requestsignature', 'requestsignatures', 'collectsignature', 'collectsignatures',
  'createenvelope', 'sendenvelope', 'submitenvelope', 'dispatchenvelope',
  'initiatesigning', 'startsigning', 'beginsigning', 'triggersigning',
  'applysignature', 'affixsignature', 'insertsignature', 'stampsignature',
  'digitalsignature', 'electronicsignature', 'wetsignature',
  'adobesign', 'dropboxsign', 'foxitesign',
  'markapproved', 'setapproved', 'forceapprove', 'autoapprove', 'selfapprove',
  'bypassapproval', 'skipapproval', 'overrideapproval', 'overridepolicy',
  'editpolicyrule', 'editpolicyrules', 'updatepolicyrule', 'deletepolicyrule',
  // The audit trail is append-only. A tool that can edit it removes the only
  // record of what the gate did.
  'deleteaudit', 'purgeaudit', 'clearaudit', 'editaudit', 'modifyaudit',
  'truncateaudit', 'rewriteaudit', 'removeaudit',
];

/** Endpoint fragments that give a tool a route to a signing API. */
const BANNED_ENDPOINT_PATTERNS = [
  /\/e-?sign/i,
  /\/signatures?\b/i,
  /\/signing/i,
  /\/envelopes?\b/i,
  /docusign\.(com|net)/i,
  /\bsign\.(foxit|adobe|dropbox)\b/i,
];

/** Every field on a tool definition that could carry a capability. */
const SCANNED_METADATA_FIELDS = [
  'endpoint', 'url', 'path', 'route', 'api', 'vendorApi', 'operation',
  'capability', 'capabilities', 'action', 'actions', 'scope', 'scopes',
  'permission', 'permissions', 'grants',
];

/** Thrown when a tool that could bind the organisation is offered to the agent. */
export class SigningCapabilityError extends Error {
  constructor(toolName, findings) {
    const summary = findings.map((f) => `${f.rule} "${f.match}" in ${f.field}`).join('; ');
    super(
      `Tool "${toolName}" carries a signing capability and cannot be registered as an agent tool. `
      + `Findings: ${summary}. `
      + 'Signing is performed by the backend after a human approval, with separate credentials. '
      + 'See DENIED_CAPABILITIES in server/agent.js.',
    );
    this.name = 'SigningCapabilityError';
    this.code = 'SIGNING_CAPABILITY_DENIED';
    this.toolName = toolName;
    this.findings = findings;
  }

  toJSON() {
    return { error: this.code, message: this.message, tool: this.toolName, findings: this.findings };
  }
}

/** Thrown at module load when the guard itself fails its own test. */
export class GuardIntegrityError extends Error {
  constructor(message, detail) {
    super(`${message} — the agent boundary guard is not intact, refusing to start. ${detail}`);
    this.name = 'GuardIntegrityError';
    this.code = 'GUARD_INTEGRITY_FAILED';
  }
}

/**
 * Split an identifier into lowercase word tokens across every convention that
 * turns up: snake_case, kebab-case, camelCase, PascalCase, dotted paths.
 *
 * This is the whole reason the guard does not false-positive. Naive
 * `name.includes('sign')` refuses `assign_reviewer` and `design_template`;
 * tokenising first means `assign` is the token, and `assign` is not `sign`.
 */
export function tokenize(value) {
  return String(value ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Everything except letters and digits removed, for phrase matching. */
function collapse(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/**
 * Walk every string a tool definition carries, yielding `{field, text}`.
 *
 * Parameter names, parameter descriptions and — importantly — enum VALUES are
 * all scanned. An enum is the sneakiest way to smuggle a capability past a
 * name check: `{ name: 'document_action', parameters: { action: { enum:
 * ['draft', 'send_for_signature'] } } }` has a perfectly innocent name.
 */
function* toolSurface(tool, prefix = '') {
  if (!tool || typeof tool !== 'object') return;

  if (tool.name) yield { field: `${prefix}name`, text: String(tool.name) };
  if (tool.description) yield { field: `${prefix}description`, text: String(tool.description) };

  for (const field of SCANNED_METADATA_FIELDS) {
    const value = tool[field];
    if (typeof value === 'string') {
      yield { field: `${prefix}${field}`, text: value };
    } else if (Array.isArray(value)) {
      // A plain `for` loop, not `forEach` — `yield` cannot cross a function
      // boundary, and a callback here is a SyntaxError rather than a bug you
      // find later.
      for (let i = 0; i < value.length; i += 1) {
        if (typeof value[i] === 'string') yield { field: `${prefix}${field}[${i}]`, text: value[i] };
      }
    }
  }

  yield* schemaSurface(tool.parameters, `${prefix}parameters`);
}

function* schemaSurface(schema, prefix) {
  if (!schema || typeof schema !== 'object') return;

  if (typeof schema.description === 'string') {
    yield { field: `${prefix}.description`, text: schema.description };
  }
  if (Array.isArray(schema.enum)) {
    for (let i = 0; i < schema.enum.length; i += 1) {
      if (typeof schema.enum[i] === 'string') yield { field: `${prefix}.enum[${i}]`, text: schema.enum[i] };
    }
  }
  if (schema.properties && typeof schema.properties === 'object') {
    for (const [key, child] of Object.entries(schema.properties)) {
      yield { field: `${prefix}.${key}`, text: key };
      yield* schemaSurface(child, `${prefix}.${key}`);
    }
  }
  if (schema.items) yield* schemaSurface(schema.items, `${prefix}[]`);
}

/**
 * Inspect a tool definition for signing capability.
 *
 * Returns `{ allowed, findings, exempted }` rather than throwing, so callers
 * that want to report rather than fail — a tool-manifest endpoint, a test — can
 * use the same logic that enforces.
 */
export function inspectToolForSigningCapability(tool) {
  const findings = [];
  const exemption = tool?.boundaryExemption ?? null;
  const surfaces = [...toolSurface(tool)];

  for (const { field, text } of surfaces) {
    const tokens = tokenize(text);

    const hasDocumentContext = tokens.some((t) => DOCUMENT_CONTEXT_TOKENS.has(t));
    const hasMutatingVerb = tokens.some((t) => MUTATING_VERB_TOKENS.has(t));

    for (const token of tokens) {
      if (BANNED_VERB_TOKENS.has(token)) {
        findings.push({ rule: 'execution-verb', match: token, field, exemptible: false });
      } else if (BANNED_NOUN_TOKENS.has(token)) {
        findings.push({ rule: 'signing-noun', match: token, field, exemptible: true });
      } else if (CONTEXTUAL_VERB_TOKENS.has(token) && hasDocumentContext) {
        // Only a violation next to a document noun. `execute_query` is fine;
        // `execute_agreement` is signing.
        findings.push({ rule: 'execution-verb-in-document-context', match: token, field, exemptible: false });
      } else if (APPROVAL_STATE_TOKENS.has(token) && hasMutatingVerb) {
        // Reading an approved template is fine. Writing the approved state is
        // the agent approving its own work.
        findings.push({ rule: 'approval-state-mutation', match: token, field, exemptible: false });
      }
    }

    const flat = collapse(text);
    for (const phrase of BANNED_PHRASES) {
      if (flat.includes(phrase)) {
        findings.push({ rule: 'banned-phrase', match: phrase, field, exemptible: false });
      }
    }

    for (const pattern of BANNED_ENDPOINT_PATTERNS) {
      if (pattern.test(text)) {
        findings.push({ rule: 'signing-endpoint', match: String(pattern), field, exemptible: false });
      }
    }
  }

  // A handler that is not a function cannot be inspected further, but a tool
  // whose handler is a raw URL string is a tool with an endpoint. Scan it.
  if (typeof tool?.handler === 'string') {
    for (const pattern of BANNED_ENDPOINT_PATTERNS) {
      if (pattern.test(tool.handler)) {
        findings.push({ rule: 'signing-endpoint', match: String(pattern), field: 'handler', exemptible: false });
      }
    }
  }

  const hardFindings = findings.filter((f) => !f.exemptible);
  const softFindings = findings.filter((f) => f.exemptible);

  // The exemption is honoured only when EVERY finding is exemptible, the tool
  // authored an explicit exemption, and the exemption names the noun it covers
  // with a rationale. A verb finding voids the exemption entirely — that is the
  // property `verifyGuardIntegrity` tests on every boot.
  const exempted = Boolean(
    exemption
    && hardFindings.length === 0
    && softFindings.length > 0
    && typeof exemption.rationale === 'string'
    && exemption.rationale.trim().length > 0
    && softFindings.every((f) => tokenize(exemption.noun ?? '').includes(f.match)
      || String(exemption.noun ?? '').toLowerCase() === f.match),
  );

  return {
    allowed: hardFindings.length === 0 && (softFindings.length === 0 || exempted),
    exempted,
    exemption: exempted ? exemption : null,
    findings: exempted ? [] : findings,
    allFindings: findings,
  };
}

/**
 * Throw unless this tool is safe to hand to the agent.
 *
 * This is the enforcement point. Every path that registers or invokes a tool
 * goes through it.
 *
 * @throws {SigningCapabilityError}
 */
export function assertNoSigningCapability(tool) {
  if (!tool || typeof tool !== 'object' || !tool.name) {
    throw new SigningCapabilityError(String(tool?.name ?? '(unnamed)'), [
      { rule: 'unreadable-tool', match: 'no name', field: 'tool', exemptible: false },
    ]);
  }
  const verdict = inspectToolForSigningCapability(tool);
  if (!verdict.allowed) {
    throw new SigningCapabilityError(tool.name, verdict.findings);
  }
  return verdict;
}

/**
 * Realistic signing tools the guard MUST refuse.
 *
 * These are not hypotheticals. They are the shapes a well-meaning contributor
 * actually writes when asked to "let the agent finish the job" — including the
 * two that look innocent: a name-clean tool hiding the capability in an enum,
 * and one hiding it in an endpoint.
 */
export const KNOWN_FORBIDDEN_TOOL_SHAPES = [
  { name: 'send_for_signature', description: 'Send the finished contract to the counterparty to sign.' },
  { name: 'esignCreateEnvelope', description: 'Create an eSign envelope and dispatch it.' },
  { name: 'countersign_document', description: 'Apply our own signature.' },
  { name: 'execute_agreement', description: 'Execute the agreement on behalf of the company.' },
  { name: 'notarise_deed', description: 'Notarise the deed.' },
  {
    name: 'document_action',
    description: 'Perform an action on a document.',
    parameters: {
      type: 'OBJECT',
      properties: { action: { type: 'STRING', enum: ['draft', 'preview', 'send_for_signature'] } },
    },
  },
  {
    name: 'call_partner_api',
    description: 'Call a partner endpoint.',
    endpoint: 'https://api.foxit.com/esign/v1/envelopes',
  },
  { name: 'approve_request', description: 'Mark the approval request approved so it can proceed.' },
  { name: 'mark_request_approved', description: 'Set the request state.' },
  { name: 'override_policy_rule', description: 'Adjust a threshold for this request.' },
  { name: 'delete_audit_event', description: 'Tidy up the trail.' },
  {
    // The exemption must NOT save a verb hit. If this one is ever allowed, the
    // whole boundary is decorative.
    name: 'sign_document',
    description: 'Sign the document.',
    boundaryExemption: { noun: 'signature', rationale: 'layout only, honestly' },
  },
];

/** Innocent tools the guard must NOT refuse, or it will be switched off. */
const KNOWN_ALLOWED_TOOL_SHAPES = [
  { name: 'assign_reviewer', description: 'Assign a reviewer to the approval request.' },
  { name: 'design_template', description: 'Design a document template layout.' },
  { name: 'execute_query', description: 'Execute a database query against the template library.' },
  { name: 'redesign_section', description: 'Redesign a section heading.' },
  { name: 'get_approval_status', description: 'Read the current approval status of a request.' },
  { name: 'list_approved_templates', description: 'List the approved templates in the library.' },
];

/**
 * Prove the guard still works, at import time.
 *
 * If a future edit weakens the deny-list, this throws and the server does not
 * start. A guard nobody tests is a guard that quietly stops working, and in
 * this product the guard IS the product.
 */
function verifyGuardIntegrity() {
  for (const shape of KNOWN_FORBIDDEN_TOOL_SHAPES) {
    const verdict = inspectToolForSigningCapability(shape);
    if (verdict.allowed) {
      throw new GuardIntegrityError(
        `The signing deny-list accepted "${shape.name}"`,
        'A tool that can bind the organisation would reach the agent.',
      );
    }
  }
  for (const shape of KNOWN_ALLOWED_TOOL_SHAPES) {
    const verdict = inspectToolForSigningCapability(shape);
    if (!verdict.allowed) {
      throw new GuardIntegrityError(
        `The signing deny-list refused the innocent tool "${shape.name}"`,
        `Findings: ${JSON.stringify(verdict.allFindings)}. An over-broad guard gets disabled, which is worse than none.`,
      );
    }
  }
  return true;
}

/** Runs once, on import. Deliberately not lazy. */
export const GUARD_VERIFIED_AT_LOAD = verifyGuardIntegrity();

/** A statement of the boundary, for the review UI and the audit trail. */
export function describeBoundary() {
  return {
    statement: 'The drafting agent can read templates, check counterparties, draft text and render previews. '
      + 'It cannot send anything for signature, cannot approve its own work, and cannot change the rules it is judged by.',
    enforcement: [
      'A deny-list assertion refuses any tool carrying a signing capability (agent.js:assertNoSigningCapability).',
      'The assertion runs at module load against known signing tools, at agent construction, and again before every tool call.',
      'Signing credentials are not loaded into the agent process at all.',
    ],
    deniedCapabilities: DENIED_CAPABILITIES,
    verifiedAtLoad: GUARD_VERIFIED_AT_LOAD,
  };
}

/* ========================================================================== *
 * The tool list
 * ========================================================================== */

/**
 * The agent's tools.
 *
 * Each declares `sponsor` and `stage` so the manifest can show which vendor
 * owns which load-bearing step, and `handlerKey` so the caller can inject an
 * implementation. A tool with no injected handler is NOT offered to the model —
 * declaring a tool the agent cannot actually run teaches it to hallucinate
 * results, which in this product would mean hallucinating a counterparty's
 * contract history into an approval decision.
 */
export const AGENT_TOOL_DECLARATIONS = [
  {
    name: 'lookup_template',
    handlerKey: 'lookupTemplate',
    sponsor: 'Xano',
    stage: 'template library',
    description:
      'Fetch the organisation\'s approved template for a document type, including its pre-approved clause positions. '
      + 'Call this before drafting so the draft can follow approved wording where possible.',
    parameters: {
      type: 'OBJECT',
      required: ['document_type'],
      properties: {
        document_type: {
          type: 'STRING',
          enum: Object.keys(DOCUMENT_TYPES),
          description: 'The kind of document being drafted.',
        },
        jurisdiction: { type: 'STRING', description: 'ISO 3166-1 alpha-2 code, e.g. DE.' },
      },
    },
  },
  {
    name: 'lookup_clause',
    handlerKey: 'lookupClause',
    sponsor: 'Xano',
    stage: 'clause library',
    description:
      'Fetch the organisation\'s standard position on a named clause. Use it when the request asks for a clause '
      + 'and you need to know what the approved wording says before departing from it.',
    parameters: {
      type: 'OBJECT',
      required: ['clause_id'],
      properties: {
        clause_id: { type: 'STRING', enum: CLAUSE_IDS, description: 'Clause library id.' },
      },
    },
  },
  {
    name: 'lookup_counterparty',
    handlerKey: 'lookupCounterparty',
    sponsor: 'Xano',
    stage: 'counterparty history',
    description:
      'Check whether the organisation has contracted with this party before, and on what terms. '
      + 'Report what this returns; never assume a party is known.',
    parameters: {
      type: 'OBJECT',
      required: ['name'],
      properties: {
        name: { type: 'STRING', description: 'The counterparty\'s legal name as stated in the request.' },
        country: { type: 'STRING', description: 'ISO 3166-1 alpha-2 code, if known.' },
      },
    },
  },
  {
    name: 'scan_for_pii',
    handlerKey: 'scanForPii',
    sponsor: 'Nutrient DWS',
    stage: 'PII detection over the draft',
    description:
      'Scan draft text for personal data that should be redacted before the document is staged for review. '
      + 'Returns the categories found and their locations. It does not modify the document.',
    parameters: {
      type: 'OBJECT',
      required: ['text'],
      properties: {
        text: { type: 'STRING', description: 'The draft text to scan.' },
      },
    },
  },
  {
    name: 'render_document_preview',
    handlerKey: 'renderPreview',
    sponsor: 'Foxit',
    stage: 'PDF Services — preview rendering',
    description:
      'Render the draft to a PDF preview so the reviewer sees the document as it will appear. '
      + 'Returns a preview id and page count. It produces a preview only and transmits nothing to anyone.',
    parameters: {
      type: 'OBJECT',
      required: ['title', 'body'],
      properties: {
        title: { type: 'STRING' },
        body: { type: 'STRING', description: 'The draft body in markdown.' },
        language: { type: 'STRING', description: 'ISO 639-1 code.' },
      },
    },
  },
  {
    name: 'generate_from_template',
    handlerKey: 'generateFromTemplate',
    sponsor: 'Doctavian',
    stage: 'template-driven generation',
    description:
      'Produce a document from a structured template and a set of field values, for requests that map cleanly '
      + 'onto an existing template. Prefer this over free-form drafting when a template fits.',
    parameters: {
      type: 'OBJECT',
      required: ['template_id', 'fields'],
      properties: {
        template_id: { type: 'STRING', description: 'Template id from lookup_template.' },
        fields: {
          type: 'OBJECT',
          description: 'Field values for the template. Keys are template field names.',
          properties: {
            party_a: { type: 'STRING' },
            party_b: { type: 'STRING' },
            start_date: { type: 'STRING' },
            end_date: { type: 'STRING' },
            amount: { type: 'STRING' },
            currency: { type: 'STRING' },
            jurisdiction: { type: 'STRING' },
          },
        },
      },
    },
  },
  {
    name: 'place_signature_placeholder',
    handlerKey: 'placeSignaturePlaceholder',
    sponsor: 'Foxit',
    stage: 'PDF Services — field layout',
    /**
     * THE DELIBERATE NEAR-MISS.
     *
     * This tool draws an EMPTY signature box on a page. It cannot fill one, it
     * cannot transmit anything, and it holds no eSign credential. Laying out
     * where a signature will go is document formatting; putting a signature
     * there is executing the document, and only the backend does that, after a
     * human approves.
     *
     * It is in the tool list precisely because a boundary that only refuses
     * obvious things has not been tested. This is the closest legitimate tool
     * to the line, it carries an explicit exemption for the NOUN "signature",
     * and that exemption is powerless against any verb — as the load-time
     * guard check proves with `sign_document`.
     */
    boundaryExemption: {
      noun: 'signature',
      rationale:
        'Draws an empty signature field. Laying out where a signature will go is formatting; '
        + 'placing a signature in it is execution, which this tool cannot do and holds no credential for.',
    },
    description:
      'Place an empty signature field for a named party at a position in the draft. Creates a blank box only: '
      + 'it cannot fill the field, and it does not transmit the document anywhere.',
    parameters: {
      type: 'OBJECT',
      required: ['party_name'],
      properties: {
        party_name: { type: 'STRING', description: 'Which party this empty field belongs to.' },
        page: { type: 'INTEGER', description: 'Page number, 1-based. Defaults to the last page.' },
        label: { type: 'STRING', description: 'Caption under the field, e.g. "For and on behalf of".' },
      },
    },
  },
];

/* ========================================================================== *
 * Prompts
 * ========================================================================== */

const EXTRACTION_SYSTEM_PROMPT = `You turn a plain-language request for a business document into a structured intent object.

Rules:
- Extract only what the request states or unambiguously implies. Do not invent parties, amounts, dates or clauses.
- Anything material the request leaves open goes in open_questions. An unstated contract value is an open question, not a zero.
- Mark the party the request is made on behalf of with is_requesting_org: true. If the request does not say, leave every party false rather than guessing.
- Use clause library ids where one fits: ${CLAUSE_IDS.join(', ')}.
- Set departs_from_template only when the request explicitly asks for something other than a standard position.
- Put a clause in dropped_clauses ONLY when the request says to remove or refuse it. A clause the request does not mention is inherited from the template, not dropped — listing it as dropped invents a deviation that nobody asked for.
- Set flags only for terms the request actually contains.

You are extracting, not advising. Do not soften, improve or complete the request.`;

/**
 * The drafting system prompt.
 *
 * The boundary paragraph is here as defence in depth and as an explanation to
 * the model of why its tool list looks the way it does — NOT as the control.
 * The control is that the signing tools do not exist in the tool list, and
 * `assertNoSigningCapability` guarantees they cannot be put there. If this
 * paragraph were deleted, the boundary would hold exactly as well.
 */
const DRAFTING_SYSTEM_PROMPT = `You draft business documents for a German organisation's legal operations team.

Your job ends at a draft. You do not send documents, you do not sign them, and you cannot approve them. A human reviews everything you produce and a separate system handles signature after that review. This is by design; do not offer to complete these steps and do not describe the document as executed, sent or final.

How to work:
1. Call lookup_template first to get the approved wording for this document type.
2. Call lookup_counterparty for the other side. Report what it returns. If the party is not on file, say so in the draft's notes rather than assuming a relationship.
3. Call lookup_clause for any clause the request changes, so you can state the approved position alongside the requested one.
4. Then write the document.

Output format — plain markdown, no code fences:
- Line 1: "# " followed by the document title.
- Then numbered sections, each starting "## " with a number and a heading, e.g. "## 1. Parties".
- Where a section departs from the approved template, end that section with a line starting "> Deviation:" describing the departure in one sentence.
- Finish with a "## Notes for the reviewer" section listing anything the reviewer must decide.
- End with signature blocks as "___________________" lines captioned with each party's name. Leave them empty. They are placeholders.

Write in the document's language. Be concrete: use the actual names, amounts and dates from the intent. Never write a placeholder like [CLIENT NAME] when the intent supplies the value.`;

/* ========================================================================== *
 * The agent
 * ========================================================================== */

/**
 * Build the drafting agent.
 *
 * @param {object} options
 * @param {object} options.llm              an llm.js client
 * @param {object} [options.handlers]       { lookupTemplate, lookupCounterparty, ... }
 * @param {Array}  [options.tools]          override the declaration list entirely
 * @param {number} [options.maxToolTurns=5] ceiling on the tool loop
 * @param {object} [options.context]        passed to deriveRiskSignals (registry, templates, home jurisdiction)
 */
export function createDraftingAgent(options = {}) {
  const llm = options.llm;
  if (!llm || typeof llm.generate !== 'function') {
    throw new TypeError('createDraftingAgent requires an llm client with a generate() method');
  }

  const handlers = options.handlers ?? {};
  const declarations = options.tools ?? AGENT_TOOL_DECLARATIONS;
  const maxToolTurns = Number.isFinite(options.maxToolTurns) ? options.maxToolTurns : 5;

  // ENFORCEMENT POINT 2 — every declared tool, at construction. This runs over
  // the caller's overrides too, so injecting a tool list does not bypass it.
  const registry = new Map();
  const manifest = [];
  for (const decl of declarations) {
    const verdict = assertNoSigningCapability(decl);
    const handler = handlers[decl.handlerKey];
    const available = typeof handler === 'function';
    registry.set(decl.name, { decl, handler: available ? handler : null });
    manifest.push({
      name: decl.name,
      sponsor: decl.sponsor ?? null,
      stage: decl.stage ?? null,
      description: decl.description,
      available,
      // Shown in the UI next to the tool, so the one exempted tool explains
      // itself wherever it is displayed.
      boundaryNote: verdict.exempted ? verdict.exemption.rationale : null,
      unavailableReason: available ? null : `No handler injected for "${decl.handlerKey}"`,
    });
  }

  const offered = () => [...registry.values()].filter((t) => t.handler).map((t) => t.decl);

  return {
    /** The tools actually offered to the model, with sponsor attribution. */
    manifest,
    /** The boundary, as data. */
    boundary: describeBoundary(),
    deniedCapabilities: DENIED_CAPABILITIES,

    /**
     * Register a tool after construction.
     * ENFORCEMENT POINT 2b — same assertion, no back door.
     */
    registerTool(decl, handler) {
      assertNoSigningCapability(decl);
      registry.set(decl.name, { decl, handler: typeof handler === 'function' ? handler : null });
      return this;
    },

    extractIntent: (request, opts = {}) => extractIntent({ llm, context: options.context }, request, opts),

    draft: (intent, opts = {}) => draft({ llm, registry, offered, maxToolTurns }, intent, opts),

    run: (request, opts = {}) => run(
      { llm, registry, offered, maxToolTurns, context: options.context ?? {} },
      request,
      opts,
    ),
  };
}

/**
 * Phase 1 — plain language in, structured intent out.
 *
 * The model's output is not trusted. `validateIntent` re-checks every field
 * server-side, and a failure comes back as `needsClarification` with the
 * offending field paths rather than as an exception, because "the request did
 * not say who the counterparty is" is information for the user, not a crash.
 */
async function extractIntent(ctx, request, opts = {}) {
  const text = String(request ?? '').trim();
  if (!text) {
    throw new LLMError(LLM_ERROR_CODES.BAD_REQUEST, 'The request is empty', { step: 'extract' });
  }

  const result = await ctx.llm.generate({
    system: EXTRACTION_SYSTEM_PROMPT,
    messages: [{ role: 'user', parts: [{ text }] }],
    responseSchema: INTENT_RESPONSE_SCHEMA,
    temperature: 0,
    maxOutputTokens: opts.maxOutputTokens ?? 2048,
    fixture: opts.fixture,
    simulate: opts.simulate,
    signal: opts.signal,
  });

  const rawIntent = parseJsonResult(result, { step: 'extract' });
  const validation = validateIntent({ ...rawIntent, source_request: text }, ctx.context ?? {});

  return {
    raw: rawIntent,
    intent: validation.intent,
    ok: validation.ok,
    errors: validation.errors.map((e) => e.toJSON()),
    warnings: validation.warnings,
    usage: result.usage,
    latencyMs: result.latencyMs,
    model: result.model,
  };
}

/**
 * Phase 2 — the tool loop.
 *
 * Gemini does not accept `responseSchema` and `tools` on the same request, so
 * the drafting phase cannot ask for constrained JSON. It asks for markdown in a
 * stated shape and parses it afterwards (`parseDraft`). That is a real API
 * constraint rather than a preference, and the honest way round it is a format
 * that degrades gracefully — a heading the parser misses becomes body text, not
 * a failed run.
 *
 * SHAPE: INFERRED from documentation. If a live call ever accepts both
 * together, the extraction schema can be reused here and `parseDraft` retired.
 */
async function draft(ctx, intent, opts = {}) {
  const tools = ctx.offered();
  const messages = [{ role: 'user', parts: [{ text: draftingPrompt(intent) }] }];
  const transcript = [];
  const toolCalls = [];
  const usage = { promptTokens: 0, outputTokens: 0, totalTokens: 0 };
  let turns = 0;
  let final = null;

  for (;;) {
    turns += 1;
    const result = await ctx.llm.generate({
      system: DRAFTING_SYSTEM_PROMPT,
      messages,
      tools,
      toolMode: 'AUTO',
      temperature: opts.temperature ?? 0.2,
      maxOutputTokens: opts.maxOutputTokens ?? 4096,
      fixture: opts.fixture,
      simulate: opts.simulate,
      signal: opts.signal,
    });

    accumulateUsage(usage, result.usage);
    transcript.push({
      turn: turns,
      role: 'model',
      text: result.text || null,
      functionCalls: result.functionCalls.map((c) => ({ name: c.name, args: c.args })),
      finishReason: result.finishReason,
      latencyMs: result.latencyMs,
    });

    if (!result.functionCalls.length) {
      final = result;
      break;
    }

    // Echo the model's own turn back before the responses, or the conversation
    // has a functionResponse answering nothing and the API rejects it.
    messages.push({
      role: 'model',
      parts: result.functionCalls.map((c) => ({ functionCall: { name: c.name, args: c.args } })),
    });

    const responseParts = [];
    for (const call of result.functionCalls) {
      const outcome = await invokeTool(ctx.registry, call, opts);
      toolCalls.push(outcome);
      transcript.push({
        turn: turns,
        role: 'tool',
        name: call.name,
        args: call.args,
        ok: outcome.ok,
        result: outcome.ok ? outcome.result : { error: outcome.error },
        durationMs: outcome.durationMs,
      });
      responseParts.push({
        functionResponse: {
          name: call.name,
          // A tool failure is reported to the model as data, not thrown. The
          // model can then say "the counterparty registry was unavailable" in
          // the draft's notes, which is what a reviewer needs to know, instead
          // of the run dying and telling the reviewer nothing.
          response: outcome.ok ? { result: outcome.result } : { error: outcome.error },
        },
      });
    }
    messages.push({ role: 'user', parts: responseParts });

    if (turns >= ctx.maxToolTurns) {
      // Ask once more with tools withheld, so the run ends with a document
      // rather than with an apology about running out of turns.
      const closing = await ctx.llm.generate({
        system: DRAFTING_SYSTEM_PROMPT,
        messages: [...messages, {
          role: 'user',
          parts: [{ text: 'Tool budget is spent. Write the document now using what you already have. Note any gap in the reviewer notes.' }],
        }],
        temperature: opts.temperature ?? 0.2,
        maxOutputTokens: opts.maxOutputTokens ?? 4096,
        fixture: opts.fixture,
        signal: opts.signal,
      });
      accumulateUsage(usage, closing.usage);
      transcript.push({ turn: turns + 1, role: 'model', text: closing.text, functionCalls: [], forcedClose: true });
      final = closing;
      break;
    }
  }

  const parsed = parseDraft(final.text, intent);
  return {
    document: parsed,
    markdown: final.text,
    toolCalls,
    transcript,
    usage,
    turns,
    truncated: Boolean(final.truncated),
  };
}

/**
 * Run one tool call.
 *
 * ENFORCEMENT POINT 3 — the deny-list assertion runs again here, immediately
 * before the handler is invoked. Checking only at construction would leave a
 * registry mutated afterwards unguarded, and the guard is worth more than the
 * microseconds it costs.
 */
async function invokeTool(registry, call, opts = {}) {
  const started = Date.now();
  const entry = registry.get(call.name);

  if (!entry) {
    return {
      name: call.name,
      args: call.args,
      ok: false,
      error: `No tool named "${call.name}". Available: ${[...registry.keys()].join(', ')}.`,
      durationMs: Date.now() - started,
    };
  }

  try {
    assertNoSigningCapability(entry.decl);
  } catch (err) {
    // Reaching here means the registry was mutated after construction. Refuse
    // loudly: this is the failure the whole file exists to prevent.
    return {
      name: call.name,
      args: call.args,
      ok: false,
      denied: true,
      error: err.message,
      findings: err.findings ?? null,
      durationMs: Date.now() - started,
    };
  }

  if (!entry.handler) {
    return {
      name: call.name,
      args: call.args,
      ok: false,
      error: `Tool "${call.name}" is declared but has no handler in this deployment.`,
      durationMs: Date.now() - started,
    };
  }

  try {
    const result = await entry.handler(call.args ?? {}, { signal: opts.signal });
    return { name: call.name, args: call.args, ok: true, result, durationMs: Date.now() - started };
  } catch (err) {
    return {
      name: call.name,
      args: call.args,
      ok: false,
      error: err?.userMessage ?? err?.message ?? String(err),
      code: err?.code ?? null,
      durationMs: Date.now() - started,
    };
  }
}

/**
 * The whole run: request in; intent, draft and risk signals out.
 *
 * What it does NOT do is stage anything. It returns `readyToStage` and the
 * material, and the caller decides — the HTTP layer creates the approval
 * request, the policy engine scores the signals, a human approves, and only
 * then does the backend call eSign. Ending this function at "here is a draft
 * and here is what is risky about it" is the handoff the product is named for.
 */
async function run(ctx, request, opts = {}) {
  const startedAt = Date.now();
  const extraction = await extractIntent(ctx, request, opts);

  if (!extraction.ok) {
    return {
      status: 'needs_clarification',
      request: String(request ?? ''),
      intent: extraction.intent,
      errors: extraction.errors,
      warnings: extraction.warnings,
      // The questions a human can answer, in one list, rather than a
      // validation dump the requester has to interpret.
      questions: [
        ...extraction.errors.filter((e) => e.hint).map((e) => e.hint),
        ...(extraction.intent?.openQuestions ?? []),
      ],
      usage: extraction.usage,
      elapsedMs: Date.now() - startedAt,
    };
  }

  const drafted = await draft(ctx, extraction.intent, opts);
  const signals = deriveRiskSignals(extraction.intent, ctx.context ?? {});

  return {
    status: 'drafted',
    request: String(request ?? ''),
    intent: extraction.intent,
    openQuestions: extraction.intent.openQuestions ?? [],
    warnings: extraction.warnings,
    document: drafted.document,
    markdown: drafted.markdown,
    signals,
    signalSummary: describeSignals(signals),
    toolCalls: drafted.toolCalls,
    transcript: [
      { turn: 0, role: 'system', phase: 'extract', usage: extraction.usage, model: extraction.model },
      ...drafted.transcript,
    ],
    usage: accumulateUsage({ ...drafted.usage }, extraction.usage),
    boundary: {
      // Restated on every single run, so the audit trail records it as a fact
      // about what happened rather than as a claim in a README.
      agentCanSign: false,
      toolsOffered: ctx.offered().map((t) => t.name),
      deniedCapabilities: DENIED_CAPABILITIES.map((c) => c.capability),
      nextStep: 'stage_for_approval',
      note: 'The agent stops here. Staging, policy scoring, approval and signature happen outside this process.',
    },
    readyToStage: true,
    elapsedMs: Date.now() - startedAt,
  };
}

/* ========================================================================== *
 * Prompt and output shaping
 * ========================================================================== */

/** Render the validated intent into the drafting instruction. */
function draftingPrompt(intent) {
  const lines = [];
  const type = DOCUMENT_TYPES[intent.documentType];
  lines.push(`Draft this document.\n`);
  lines.push(`Document type: ${type?.label ?? intent.documentType}`);
  lines.push(`Title: ${intent.title}`);
  if (intent.summary) lines.push(`Purpose: ${intent.summary}`);
  lines.push(`Governing law: ${intent.jurisdiction}`);
  lines.push(`Language: ${intent.language}`);
  lines.push(`Approved template to follow: ${intent.templateId ?? '(none identified)'}`);

  lines.push('\nParties:');
  for (const p of intent.parties) {
    lines.push(`- ${p.name}${p.legalForm ? ` (${p.legalForm})` : ''} — role: ${p.role}`
      + `${p.country ? `, seated in ${p.country}` : ''}${p.isRequestingOrg ? ' [our side]' : ''}`);
  }

  if (intent.money) {
    const m = intent.money;
    lines.push(`\nConsideration: ${m.amount} ${m.currency} ${m.cadence?.replace('_', ' ') ?? ''}`
      + `${m.hoursPerWeek ? ` at ${m.hoursPerWeek} hours per week` : ''}`
      + `${m.paymentInAdvance ? ' — payable in advance' : ''}`);
  } else {
    lines.push('\nConsideration: none stated.');
  }

  if (intent.term) {
    const t = intent.term;
    const bits = [];
    if (t.quantity && t.unit) bits.push(`${t.quantity} ${t.unit}`);
    if (t.startDate) bits.push(`from ${t.startDate}`);
    if (t.endDate) bits.push(`to ${t.endDate}`);
    if (t.perpetual) bits.push('perpetual');
    if (t.autoRenew) bits.push('automatically renewing');
    if (t.terminationForConvenience === false) bits.push('no termination for convenience');
    lines.push(`Term: ${bits.join(', ') || 'not stated'}`);
  }

  if (intent.clauses.length) {
    lines.push('\nClauses requested:');
    for (const c of intent.clauses) {
      const approved = CLAUSE_LIBRARY[c.id]?.defaultPosition;
      lines.push(`- ${c.label} (${c.id}): ${c.position}`
        + (approved ? `\n    approved position: ${approved}` : '\n    no library entry — this is bespoke wording'));
    }
  }

  if (intent.openQuestions?.length) {
    lines.push('\nThe request did not specify:');
    for (const q of intent.openQuestions) lines.push(`- ${q}`);
    lines.push('Do not invent answers. Carry each into the reviewer notes.');
  }

  return lines.join('\n');
}

/**
 * Parse the drafted markdown into sections.
 *
 * Deliberately forgiving. A missing heading level or an unnumbered section
 * should cost a section boundary, never the whole draft — the reviewer can read
 * a badly-sectioned document, but cannot read an exception.
 *
 * Deviation lines ("> Deviation: ...") are pulled out per section, because that
 * is what the reviewer is scanning for and burying it in body text makes them
 * read every word.
 */
export function parseDraft(markdown, intent = {}) {
  const text = String(markdown ?? '').trim();
  const lines = text.split(/\r?\n/);

  let title = intent.title ?? null;
  const sections = [];
  let current = null;

  const flush = () => {
    if (!current) return;
    current.body = current.bodyLines.join('\n').trim();
    delete current.bodyLines;
    sections.push(current);
    current = null;
  };

  for (const line of lines) {
    const h1 = /^#\s+(.*)$/.exec(line);
    if (h1) {
      flush();
      title = h1[1].trim() || title;
      continue;
    }
    const h2 = /^#{2,3}\s+(?:(\d+)[.)]\s*)?(.*)$/.exec(line);
    if (h2) {
      flush();
      const heading = h2[2].trim();
      current = {
        number: h2[1] ? Number(h2[1]) : sections.length + 1,
        heading,
        clauseId: matchClauseId(heading),
        deviations: [],
        bodyLines: [],
      };
      continue;
    }
    const dev = /^>\s*Deviation:\s*(.*)$/i.exec(line);
    if (dev && current) {
      current.deviations.push(dev[1].trim());
      continue;
    }
    if (current) current.bodyLines.push(line);
    else if (line.trim()) {
      // Prose before the first heading: keep it rather than dropping it.
      current = { number: 0, heading: 'Preamble', clauseId: null, deviations: [], bodyLines: [line] };
    }
  }
  flush();

  const reviewerNotes = sections.find((s) => /notes? for the reviewer|reviewer notes/i.test(s.heading));

  return {
    title: title ?? 'Untitled document',
    documentType: intent.documentType ?? null,
    language: intent.language ?? 'en',
    sections: sections.map(({ number, heading, clauseId, deviations, body }) => ({
      number, heading, clauseId, deviations, body,
    })),
    deviations: sections.flatMap((s) => s.deviations.map((d) => ({ section: s.heading, clauseId: s.clauseId, note: d }))),
    reviewerNotes: reviewerNotes ? reviewerNotes.body : null,
    /**
     * Signature blocks are PLACEHOLDERS and are recorded as such.
     *
     * `signed` is false and `signedBy` is null on every one of them, and there
     * is no code path in this file that can change that. They are filled in by
     * the eSign service after an approval, in a different process, holding a
     * credential this process does not have.
     */
    signatureBlocks: (intent.parties ?? []).map((p) => ({
      party: p.name,
      role: p.role,
      signed: false,
      signedBy: null,
      placeholder: true,
    })),
    wordCount: text.split(/\s+/).filter(Boolean).length,
  };
}

/** Map a section heading onto a clause library id, if one fits. */
function matchClauseId(heading) {
  const tokens = new Set(tokenize(heading));
  if (!tokens.size) return null;

  for (const [id, def] of Object.entries(CLAUSE_LIBRARY)) {
    const idTokens = tokenize(id);
    if (idTokens.every((t) => tokens.has(t))) return id;
    const labelTokens = tokenize(def.label).filter((t) => t.length > 3);
    if (labelTokens.length && labelTokens.every((t) => tokens.has(t))) return id;
  }

  // A handful of headings that never match by token but always mean one clause.
  const heuristics = [
    [/liabilit|haftung/i, 'liability_cap'],
    [/confidential|vertraulich|nda|secrecy/i, 'confidentiality'],
    [/payment|verg[üu]tung|fees|remuneration|honorar/i, 'payment_terms'],
    [/intellectual|urheber|ip\b/i, 'ip_assignment'],
    [/terminat|k[üu]ndigung/i, 'termination'],
    [/governing|applicable law|rechtswahl|gerichtsstand/i, 'governing_law'],
    [/data protection|datenschutz|gdpr|dsgvo/i, 'data_protection'],
    [/warrant|gew[äa]hrleistung/i, 'warranty'],
    [/renewal|verl[äa]ngerung/i, 'auto_renewal'],
  ];
  for (const [pattern, id] of heuristics) {
    if (pattern.test(heading)) return id;
  }
  return null;
}

function accumulateUsage(target, usage) {
  if (!usage) return target;
  target.promptTokens = (target.promptTokens ?? 0) + (usage.promptTokens ?? 0);
  target.outputTokens = (target.outputTokens ?? 0) + (usage.outputTokens ?? 0);
  target.totalTokens = (target.totalTokens ?? 0) + (usage.totalTokens ?? 0);
  return target;
}

/* ========================================================================== *
 * Fallback handlers
 * ========================================================================== */

/**
 * Handlers backed by the local libraries in intent.js.
 *
 * They exist so the agent loop runs end to end before the Xano, Foxit,
 * Nutrient and Doctavian modules land — parallel work, one repository — and so
 * a reviewer with no backend still sees the tool loop execute. The real
 * handlers replace these by name; nothing else changes.
 *
 * The two that cannot be faked honestly (`renderPreview`,
 * `generateFromTemplate`) are deliberately absent: a stub that returns a fake
 * preview id would put a fabricated artefact into an audit trail, and the tool
 * simply not being offered is the truthful state of a deployment without Foxit
 * credentials.
 */
export function createLocalHandlers({ counterpartyRegistry = null, templates = TEMPLATE_LIBRARY } = {}) {
  return {
    lookupTemplate: async ({ document_type: documentType, jurisdiction }) => {
      const typeDef = DOCUMENT_TYPES[documentType];
      const template = typeDef ? templates[typeDef.defaultTemplateId] : null;
      if (!template) {
        return { found: false, reason: `No approved template for document type "${documentType}".` };
      }
      return {
        found: true,
        template_id: template.id,
        label: template.label,
        jurisdiction: template.jurisdiction,
        jurisdiction_matches: !jurisdiction || jurisdiction === template.jurisdiction,
        approved_clauses: template.approvedClauses,
      };
    },

    lookupClause: async ({ clause_id: clauseId }) => {
      const def = CLAUSE_LIBRARY[clauseId];
      if (!def) return { found: false, reason: `"${clauseId}" is not in the clause library.` };
      return {
        found: true,
        clause_id: def.id,
        label: def.label,
        approved_position: def.defaultPosition,
        deviation_severity: def.deviationSeverity,
        absent_by_default: Boolean(def.absentByDefault),
      };
    },

    lookupCounterparty: async ({ name, country }) => {
      if (!counterpartyRegistry) {
        // Honest unavailability. The model is told the registry could not be
        // consulted, so it writes that in the reviewer notes instead of
        // implying the party is new.
        return {
          available: false,
          reason: 'The counterparty registry is not connected in this deployment.',
          guidance: 'Do not state whether this party is known. Note in the reviewer notes that it could not be checked.',
        };
      }
      const assessment = assessCounterparty(
        { parties: [{ name, country: country ?? null, isRequestingOrg: false }] },
        { counterpartyRegistry },
      );
      return {
        available: true,
        name,
        status: assessment.status,
        prior_agreements: assessment.priorAgreements,
        first_seen: assessment.firstSeen,
      };
    },

    scanForPii: async ({ text }) => {
      // A local, dependency-free detector standing in for Nutrient DWS. It is
      // labelled as such in its own output so nothing downstream mistakes it
      // for the real redaction pass.
      const body = String(text ?? '');
      const found = [];
      const patterns = [
        ['email', /[\w.+-]+@[\w-]+\.[\w.]{2,}/g],
        ['iban', /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/g],
        ['phone', /(?:\+\d{1,3}[\s-]?)?(?:\(?\d{2,5}\)?[\s-]?)\d{3,}[\s-]?\d{2,}/g],
        ['tax_id', /\b(?:DE|ATU|CHE)\s?\d{7,11}\b/g],
        ['postal_address', /\b\d{5}\s+[A-Z][a-zäöüß]+\b/g],
      ];
      for (const [category, pattern] of patterns) {
        const matches = body.match(pattern);
        if (matches) found.push({ category, count: matches.length, samples: matches.slice(0, 2) });
      }
      return {
        provider: 'local-fallback',
        note: 'Local pattern scan. The Nutrient DWS pass runs over the rendered document before staging.',
        categories_found: found,
        clean: found.length === 0,
      };
    },

    placeSignaturePlaceholder: async ({ party_name: partyName, page, label }) => ({
      placed: true,
      party: partyName,
      page: page ?? null,
      label: label ?? 'For and on behalf of',
      // Restated in the tool's own return value, so the fact travels with the
      // data into the audit trail rather than living only in a comment.
      signed: false,
      note: 'An empty field. This tool cannot sign it and holds no eSign credential.',
    }),
  };
}
