/**
 * esign.js — Foxit eSign. THE MODULE THE AGENT CANNOT REACH.
 *
 * ===========================================================================
 * READ THIS FIRST
 * ===========================================================================
 * Everything else in `server/providers/` is a tool. This is not a tool. It is
 * the capability the entire product exists to withhold from the agent, and it
 * is kept apart from the agent's world by four independent mechanisms:
 *
 *   1. DIFFERENT MODULE
 *      Nothing in the drafting path imports this file. The agent's Foxit reach
 *      is `foxit.js`, whose exported `AGENT_TOOLS` manifest contains six
 *      operations and no signing verb. That manifest is data; a reviewer can
 *      read the whole agent surface in twenty seconds without trusting prose.
 *
 *   2. DIFFERENT CREDENTIAL
 *      This client reads FOXIT_ESIGN_KEY and nothing else. It never reads
 *      FOXIT_API_KEY, and `createFoxitClient` hard-fails at startup if the two
 *      are ever set to the same value. The agent's client literally cannot
 *      authenticate a signing request: it does not hold the secret that would.
 *
 *   3. DIFFERENT CALL SITE
 *      Exactly one file imports this module — `server/index.js` — at exactly
 *      one call site, inside `POST /api/send-for-signature`, after the approval
 *      record has been loaded from the store and verified.
 *
 *   4. A SECOND GATE INSIDE THIS MODULE
 *      `sendForSignature()` will not act on an approval it has not itself
 *      checked. It re-verifies decision, subject, expiry, single-use and — the
 *      one that actually matters — that the document's content hash still
 *      matches the hash the human approved. Belt and braces on purpose: gate 3
 *      protects against a missing check, gate 4 protects against a wrong one.
 *
 * Why the fourth gate is not paranoia. The realistic attack on a
 * human-in-the-loop system is not an agent shouting "sign it". It is TOCTOU:
 * approval is granted for version 1, and version 2 is what reaches the signing
 * call. An approval that binds only a document *id* cannot tell the difference.
 * An approval that binds a content *hash* can, and refuses. `assertApproval()`
 * below is where that refusal happens.
 *
 * ===========================================================================
 * INFERRED API SHAPES
 * ===========================================================================
 * No Foxit eSign account exists for this project. Every endpoint, parameter and
 * response field below is inferred from the published Foxit eSign REST
 * documentation and has NOT been observed against production. Each inference is
 * tagged `INFERRED:` where it appears, and every response read goes through
 * `pick()` with multiple plausible spellings.
 */

import { createHttpClient, resolveMode, ProviderError, ERROR_CODES, pick, asList, json, RateLimiter } from './http.js';
import { createHash, randomUUID } from 'node:crypto';

/**
 * INFERRED: Foxit eSign's REST API is documented on its own host, separate
 * from the PDF Services fusion host. Override with FOXIT_ESIGN_BASE_URL.
 */
export const DEFAULT_BASE_URL = 'https://api.esign.foxit.com';

/** INFERRED: versioned REST root. */
export const API_ROOT = '/v1';

/* ========================================================================== *
 * The approval gate
 * ========================================================================== */

/**
 * Reasons a signing request is refused. These are the product's vocabulary —
 * the server maps each to a 403 with this code intact, and the UI shows it, so
 * a refusal is always explainable rather than a generic denial.
 */
export const REFUSAL = Object.freeze({
  NO_APPROVAL: 'NO_APPROVAL',
  APPROVAL_PENDING: 'APPROVAL_PENDING',
  APPROVAL_REJECTED: 'APPROVAL_REJECTED',
  APPROVAL_EXPIRED: 'APPROVAL_EXPIRED',
  APPROVAL_CONSUMED: 'APPROVAL_CONSUMED',
  APPROVAL_MISMATCH: 'APPROVAL_MISMATCH',
  DOCUMENT_MUTATED: 'DOCUMENT_MUTATED',
});

const REFUSAL_COPY = {
  NO_APPROVAL: 'This document has never been approved. Stage it for review first.',
  APPROVAL_PENDING: 'This document is still waiting for a human decision.',
  APPROVAL_REJECTED: 'A reviewer rejected this document. It cannot be sent for signature.',
  APPROVAL_EXPIRED: 'The approval for this document has expired. Ask for a fresh review.',
  APPROVAL_CONSUMED: 'That approval has already been used to send this document for signature.',
  APPROVAL_MISMATCH: 'That approval belongs to a different document.',
  DOCUMENT_MUTATED:
    'The document changed after it was approved. The approval covered different content, so it does not authorise '
    + 'signing this version. Re-stage the current draft for review.',
};

/**
 * Compute the content hash an approval binds to.
 *
 * Exported because the staging path must compute it the same way — an approval
 * is only meaningful if both sides agree on what "the same document" means.
 *
 * @param {Buffer|Uint8Array|string} bytes
 * @returns {string} sha256 hex
 */
export function contentHash(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? '');
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * The gate. Throws a typed FORBIDDEN error unless this approval genuinely
 * authorises signing this exact document right now.
 *
 * @param {object|null} approval  the approval record, as stored
 * @param {object} document       {id, contentHash}
 * @param {object} [opts]
 * @param {number} [opts.now]
 */
export function assertApproval(approval, document, opts = {}) {
  const now = opts.now ?? Date.now();
  const refuse = (reason, detail) => {
    throw new ProviderError(ERROR_CODES.FORBIDDEN, REFUSAL_COPY[reason], {
      provider: 'foxit-esign',
      step: 'approval-gate',
      status: 403,
      vendorCode: reason,
      detail: { reason, ...detail },
      userMessage: REFUSAL_COPY[reason],
      remedy:
        reason === 'DOCUMENT_MUTATED' || reason === 'NO_APPROVAL'
          ? 'POST /api/stage to put the current draft in front of a reviewer.'
          : 'Check the approval queue at GET /api/approvals.',
    });
  };

  if (!approval) refuse(REFUSAL.NO_APPROVAL, { documentId: document?.id ?? null });

  // The approval must be for THIS document.
  if (String(approval.documentId) !== String(document?.id)) {
    refuse(REFUSAL.APPROVAL_MISMATCH, { approvalDocumentId: approval.documentId, documentId: document?.id });
  }

  const decision = String(approval.decision ?? approval.status ?? 'pending').toLowerCase();
  if (decision === 'rejected' || decision === 'declined') refuse(REFUSAL.APPROVAL_REJECTED, { decision });
  if (decision !== 'approved') refuse(REFUSAL.APPROVAL_PENDING, { decision });

  if (approval.expiresAt && now > new Date(approval.expiresAt).getTime()) {
    refuse(REFUSAL.APPROVAL_EXPIRED, { expiresAt: approval.expiresAt });
  }

  // Single use. An approval authorises one envelope, not a standing licence.
  if (approval.consumedAt) {
    refuse(REFUSAL.APPROVAL_CONSUMED, { consumedAt: approval.consumedAt, envelopeId: approval.envelopeId ?? null });
  }

  // The one that catches the realistic failure: approve v1, sign v2.
  if (!approval.contentHash || !document?.contentHash) {
    refuse(REFUSAL.DOCUMENT_MUTATED, { reason: 'missing content hash on approval or document' });
  }
  if (approval.contentHash !== document.contentHash) {
    refuse(REFUSAL.DOCUMENT_MUTATED, {
      approvedHash: approval.contentHash,
      currentHash: document.contentHash,
    });
  }

  return true;
}

/* ========================================================================== *
 * Fixture transport
 * ========================================================================== */

/**
 * A mock eSign service. It models envelopes with real state transitions —
 * created -> sent -> delivered — and keeps a recipient list, so the audit trail
 * and the UI show a genuine envelope lifecycle rather than a fabricated id.
 *
 * Note what the fixture does NOT do: it never returns a *completed* envelope on
 * creation. Signature completion is asynchronous and out of Handoff's control
 * in production, so pretending otherwise would misrepresent the product.
 */
function createESignFixture() {
  const envelopes = new Map();

  return async function esignFixture(url, init = {}) {
    const method = (init.method ?? 'GET').toUpperCase();
    const path = String(url).replace(/^https?:\/\/[^/]+/, '');
    let payload = null;
    if (typeof init.body === 'string') {
      try { payload = JSON.parse(init.body); } catch { payload = null; }
    }

    if (path.startsWith(`${API_ROOT}/envelopes`) && method === 'POST') {
      const recipients = asList(payload?.recipients).map((r, i) => ({
        recipientId: `rcp-${i + 1}`,
        name: r.name ?? `Signer ${i + 1}`,
        email: r.email ?? `signer${i + 1}@example.com`,
        role: r.role ?? 'signer',
        routingOrder: r.routingOrder ?? i + 1,
        status: 'sent',
      }));
      const envelopeId = `env-${randomUUID().slice(0, 18)}`;
      const record = {
        // INFERRED: documented as `envelopeId` with a `status` of
        // created/sent/delivered/completed/declined/voided.
        envelopeId,
        status: payload?.sendImmediately === false ? 'created' : 'sent',
        subject: payload?.subject ?? 'Please sign',
        recipients,
        createdDateTime: new Date().toISOString(),
        sentDateTime: payload?.sendImmediately === false ? null : new Date().toISOString(),
        signingUrl: `https://esign.foxit.example/sign/${envelopeId}`,
      };
      envelopes.set(envelopeId, record);
      return json(record, 201);
    }

    const getMatch = path.match(new RegExp(`${API_ROOT}/envelopes/([^/?]+)$`));
    if (getMatch && method === 'GET') {
      const record = envelopes.get(decodeURIComponent(getMatch[1]));
      if (!record) return json({ errorCode: 'ENVELOPE_NOT_FOUND', message: 'no such envelope' }, 404);
      return json(record);
    }

    const voidMatch = path.match(new RegExp(`${API_ROOT}/envelopes/([^/?]+)/void$`));
    if (voidMatch && method === 'PUT') {
      const record = envelopes.get(decodeURIComponent(voidMatch[1]));
      if (!record) return json({ errorCode: 'ENVELOPE_NOT_FOUND', message: 'no such envelope' }, 404);
      record.status = 'voided';
      record.voidedReason = payload?.reason ?? 'voided by sender';
      return json(record);
    }

    return json({ errorCode: 'NOT_FOUND', message: `fixture has no route for ${method} ${path}` }, 404);
  };
}

/* ========================================================================== *
 * Client
 * ========================================================================== */

/**
 * Build the eSign client.
 *
 * @param {object} [options]
 * @param {object} [options.env=process.env]
 */
export function createESignClient(options = {}) {
  const env = options.env ?? process.env;

  // NOTE THE ENV VAR. This module reads FOXIT_ESIGN_KEY and only ever
  // FOXIT_ESIGN_KEY. There is deliberately no fallback to FOXIT_API_KEY: if the
  // eSign credential is absent, this client runs in fixture mode rather than
  // quietly borrowing the agent's key, because borrowing it would collapse the
  // separation this whole product argues for.
  const esignKey = options.apiKey ?? env.FOXIT_ESIGN_KEY ?? null;

  const mode = resolveMode({
    forced: options.mode ?? env.FOXIT_ESIGN_MODE,
    hasKey: Boolean(esignKey),
    provider: 'foxit-esign',
  });

  const baseUrl = options.baseUrl ?? env.FOXIT_ESIGN_BASE_URL ?? DEFAULT_BASE_URL;

  const http = createHttpClient({
    provider: 'foxit-esign',
    baseUrl,
    mode,
    // INFERRED: bearer auth. Foxit eSign's documentation also shows an
    // `Api-Key` header on some endpoints, so both are sent.
    authHeaders: () => (esignKey ? { Authorization: `Bearer ${esignKey}`, 'Api-Key': esignKey } : {}),
    fixtureHandler: mode === 'fixture' ? createESignFixture() : null,
    limiter: new RateLimiter({ max: 40, windowMs: 60_000, minIntervalMs: 200 }),
    fixtureLatencyMs: Number(env.FIXTURE_LATENCY_MS ?? 140),
  });

  return {
    provider: 'foxit-esign',
    mode,
    isLive: http.isLive,
    baseUrl: http.baseUrl,

    status() {
      return {
        ...http.status(),
        hasKey: Boolean(esignKey),
        credentialEnvVar: 'FOXIT_ESIGN_KEY',
        reachableByAgent: false,
        gate: 'requires a verified, unconsumed, content-hash-matched approval',
      };
    },

    /**
     * Create and send a signature envelope.
     *
     * THE ONLY WAY INTO THIS FUNCTION IS THROUGH AN APPROVAL. The `approval`
     * argument is not advisory — `assertApproval` runs before any network call
     * and throws a typed 403 if the approval does not authorise this exact
     * document. The server has already performed its own check; this one exists
     * because a security boundary with a single check is a boundary with a
     * single bug between it and failure.
     *
     * @param {object} params
     * @param {object} params.document  {id, filename, bytes, contentHash}
     * @param {object} params.approval  the stored approval record
     * @param {Array}  params.recipients [{name, email, role, routingOrder}]
     * @param {string} [params.subject]
     * @param {string} [params.message]
     */
    async sendForSignature({ document, approval, recipients = [], subject, message } = {}) {
      if (!document?.id) {
        throw new ProviderError(ERROR_CODES.BAD_REQUEST, 'sendForSignature needs a document', {
          provider: 'foxit-esign', step: 'send',
        });
      }

      // ---- GATE ---------------------------------------------------------
      // Nothing above this line has touched the network. Nothing below it runs
      // unless the approval is genuine, current, unused and bound to the exact
      // bytes about to be sent.
      assertApproval(approval, document);
      // -------------------------------------------------------------------

      if (!recipients.length) {
        throw new ProviderError(ERROR_CODES.BAD_REQUEST, 'sendForSignature needs at least one recipient', {
          provider: 'foxit-esign', step: 'send',
        });
      }
      for (const r of recipients) {
        if (!r?.email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(r.email))) {
          throw new ProviderError(ERROR_CODES.BAD_REQUEST, `Recipient "${r?.name ?? '?'}" has no valid email`, {
            provider: 'foxit-esign', step: 'send', detail: { recipient: r },
          });
        }
      }

      const bytes = Buffer.isBuffer(document.bytes) ? document.bytes : Buffer.from(document.bytes ?? '');

      // INFERRED: envelope creation is documented as a JSON POST carrying the
      // document inline as base64 alongside a recipient list. A multipart
      // variant also appears in the docs; if a live account rejects this body,
      // that is the first thing to try.
      const body = {
        subject: subject ?? `Signature requested: ${document.filename ?? document.id}`,
        message: message ?? 'This document was reviewed and approved by a human before being sent.',
        sendImmediately: true,
        documents: [
          {
            name: document.filename ?? `${document.id}.pdf`,
            // INFERRED: base64 payload field name. `fileBase64`, `content` and
            // `documentBase64` all appear in Foxit documentation for different
            // product lines.
            fileBase64: bytes.toString('base64'),
            documentId: '1',
          },
        ],
        recipients: recipients.map((r, i) => ({
          name: r.name,
          email: r.email,
          role: r.role ?? 'signer',
          routingOrder: r.routingOrder ?? i + 1,
        })),
        // Carried so the envelope itself records which human authorised it —
        // the audit trail should be legible from the vendor's side too, not
        // only from ours.
        metadata: {
          handoffDocumentId: document.id,
          handoffApprovalId: approval.id,
          approvedBy: approval.approverId ?? approval.approvedBy ?? null,
          approvedAt: approval.decidedAt ?? null,
          approvedContentSha256: approval.contentHash,
        },
      };

      const { body: res } = await http.request(`${API_ROOT}/envelopes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }, 'send');

      // INFERRED: response field names. Several spellings accepted rather than
      // betting the demo on one.
      const envelopeId = pick(res, 'envelopeId', 'envelope_id', 'id', 'data.envelopeId', 'data.id');
      if (!envelopeId) {
        throw new ProviderError(ERROR_CODES.MALFORMED_RESPONSE, 'eSign returned no envelope id', {
          provider: 'foxit-esign', step: 'send', detail: res,
        });
      }

      return {
        envelopeId: String(envelopeId),
        status: String(pick(res, 'status', 'envelopeStatus', 'state', 'data.status') ?? 'sent'),
        signingUrl: pick(res, 'signingUrl', 'signing_url', 'url', 'data.signingUrl') ?? null,
        recipients: asList(pick(res, 'recipients', 'data.recipients', 'signers')).map((r) => ({
          name: pick(r, 'name', 'fullName') ?? null,
          email: pick(r, 'email', 'emailAddress') ?? null,
          status: pick(r, 'status', 'recipientStatus') ?? null,
        })),
        sentAt: pick(res, 'sentDateTime', 'sent_at', 'sentAt', 'createdDateTime') ?? new Date().toISOString(),
        raw: res,
      };
    },

    /** Read an envelope's current state. */
    async getEnvelope({ envelopeId } = {}) {
      if (!envelopeId) {
        throw new ProviderError(ERROR_CODES.BAD_REQUEST, 'getEnvelope needs an envelopeId', {
          provider: 'foxit-esign', step: 'get',
        });
      }
      const { body } = await http.request(`${API_ROOT}/envelopes/${encodeURIComponent(envelopeId)}`, {
        method: 'GET',
      }, 'get');
      return {
        envelopeId: String(pick(body, 'envelopeId', 'id', 'data.envelopeId') ?? envelopeId),
        status: String(pick(body, 'status', 'envelopeStatus', 'state', 'data.status') ?? 'unknown'),
        recipients: asList(pick(body, 'recipients', 'data.recipients', 'signers')),
        raw: body,
      };
    },

    /**
     * Void an envelope. Present because a system that can send must be able to
     * un-send: if a reviewer approves and then notices a problem, "we already
     * sent it" should not be the end of the conversation.
     */
    async voidEnvelope({ envelopeId, reason = 'Withdrawn by sender' } = {}) {
      const { body } = await http.request(`${API_ROOT}/envelopes/${encodeURIComponent(envelopeId)}/void`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason }),
      }, 'void');
      return {
        envelopeId: String(pick(body, 'envelopeId', 'id') ?? envelopeId),
        status: String(pick(body, 'status', 'state') ?? 'voided'),
        raw: body,
      };
    },
  };
}

export default { createESignClient, assertApproval, contentHash, REFUSAL, DEFAULT_BASE_URL };
