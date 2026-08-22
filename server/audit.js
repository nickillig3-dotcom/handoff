/**
 * audit.js — the append-only audit trail.
 *
 * A consent gate is only worth as much as its record. "A human approved this" is
 * a claim, and a claim that cannot be checked afterwards is indistinguishable
 * from a claim that is false. So every step of the workflow — drafted, redacted,
 * staged, policy-evaluated, approved, rejected, sent-for-signature, signed —
 * lands here with an actor, a timestamp, and a hash linking it to the entry
 * before it.
 *
 * ── What the chain actually buys you ─────────────────────────────────────────
 * Each entry's hash is taken over its own contents *including the previous
 * entry's hash*. Change one field of one old entry and its hash changes; the
 * next entry still carries the old value in `prevHash`, so the link breaks and
 * `verifyChain` names the exact entry. Delete an entry and the sequence gaps
 * and the link breaks. Re-hash the tampered entry and every entry after it has
 * to be rewritten too — which is possible, but it is no longer a quiet edit to
 * one row, and the head hash printed on the receipt no longer matches.
 *
 * This is tamper-EVIDENT, not tamper-PROOF, and the difference is worth stating
 * plainly: anyone who can rewrite the whole table can rewrite the whole chain.
 * What it removes is the quiet single-row edit, which is the realistic threat —
 * and it makes "the log has not been touched" a checkable claim rather than a
 * policy statement. Publishing the head hash somewhere the writer does not
 * control (a receipt, a chat message, a second store) is what closes the rest of
 * the gap, so `seal()` exists to produce exactly that.
 *
 * ── One chain, not one per document ──────────────────────────────────────────
 * The chain is global. A per-document chain would let someone delete every
 * event belonging to one document and leave a log that still verifies, which is
 * precisely the case that matters: the contract nobody wants to talk about. With
 * a single chain, removing any entry anywhere breaks it. `list({documentId})`
 * filters for display; verification always walks the whole log.
 *
 * ── The field set is fixed on purpose ────────────────────────────────────────
 * `CHAIN_FIELDS` names exactly what is hashed. A store will add its own columns
 * — Xano stamps `id` and `created_at` on every row — and if those were inside
 * the hash, the same event would hash differently in memory and in Xano and the
 * chain would break the moment the backend changed. Hash the envelope you
 * control, not the row the database hands back.
 *
 * ── Storage is an interface ──────────────────────────────────────────────────
 * `MemoryAuditStore` for a keyless clone, `XanoAuditStore` for live mode. One
 * code path either way: the chaining, the verification and the sealing all sit
 * in `AuditTrail`, above the store, so fixture mode exercises the same logic
 * live mode runs.
 */

import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

/** The first entry's `prevHash`. Nothing precedes the genesis entry. */
export const GENESIS_HASH = '0'.repeat(64);

/** Exactly the fields covered by an entry's hash, in this order. */
export const CHAIN_FIELDS = ['seq', 'id', 'at', 'type', 'actor', 'subject', 'data', 'prevHash'];

/**
 * The workflow's vocabulary.
 *
 * `terminal` marks the events after which a document's story is over, and
 * `requiresActor` marks the ones that are meaningless without a named human —
 * an approval recorded against "system" is not an approval.
 */
export const EVENT_TYPES = {
  requested: { label: 'Requested', description: 'A person asked for a document in plain language.', actorKinds: ['human'] },
  drafted: { label: 'Drafted', description: 'The agent produced a draft from the request.', actorKinds: ['agent'] },
  'template-matched': { label: 'Template matched', description: 'The draft was matched to an approved template.', actorKinds: ['system'] },
  redacted: { label: 'Redacted', description: 'The PII pass ran over the draft.', actorKinds: ['system'] },
  rendered: { label: 'Rendered', description: 'The document was rendered to PDF.', actorKinds: ['system'] },
  staged: { label: 'Staged', description: 'A signature envelope was prepared — and stopped.', actorKinds: ['system', 'agent'] },
  'policy-evaluated': { label: 'Policy evaluated', description: 'The policy engine returned a verdict.', actorKinds: ['system'] },
  blocked: { label: 'Blocked', description: 'Policy refused the document outright.', actorKinds: ['system'] },
  'approval-requested': { label: 'Approval requested', description: 'The envelope was routed to named approvers.', actorKinds: ['system'] },
  approved: { label: 'Approved', description: 'A human took responsibility for this document.', actorKinds: ['human'], requiresActor: true },
  rejected: { label: 'Rejected', description: 'A human refused it.', actorKinds: ['human'], requiresActor: true, terminal: true },
  'sent-for-signature': { label: 'Sent for signature', description: 'The backend called the eSign API with its own credentials.', actorKinds: ['backend'] },
  signed: { label: 'Signed', description: 'All parties executed the document.', actorKinds: ['backend'], terminal: true },
  declined: { label: 'Declined by signer', description: 'A signer refused to execute.', actorKinds: ['backend'], terminal: true },
  voided: { label: 'Voided', description: 'The envelope was withdrawn before execution.', actorKinds: ['human', 'backend'], terminal: true },
  'policy-changed': { label: 'Policy changed', description: 'The rule set itself was edited.', actorKinds: ['human'] },
  error: { label: 'Error', description: 'A stage failed.', actorKinds: ['system'] },
};

/** A malformed event, or a store that could not be reached. */
export class AuditError extends Error {
  constructor(message, { code = 'AUDIT_ERROR', detail = null, cause = null } = {}) {
    super(message);
    this.name = 'AuditError';
    this.code = code;
    this.detail = detail;
    if (cause) this.cause = cause;
  }
}

/* ========================================================================== *
 * Hashing
 * ========================================================================== */

/**
 * Canonical JSON: object keys sorted at every depth, arrays left in order.
 *
 * Two entries that mean the same thing must hash the same, and `JSON.stringify`
 * does not promise that — key order follows insertion order, which differs
 * between an object built in memory and the same object parsed back from a
 * store. Without this, a chain written in one process and verified in another
 * would break for no reason at all, and the first assumption anyone would make
 * is that the data had been tampered with.
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

/** The bytes an entry's hash is taken over — exported so a verifier can show them. */
export function chainPayload(entry) {
  const subset = {};
  for (const f of CHAIN_FIELDS) subset[f] = entry[f] ?? null;
  return canonicalJson(subset);
}

/** sha256 of an entry's canonical payload. */
export function hashEntry(entry) {
  return createHash('sha256').update(chainPayload(entry), 'utf8').digest('hex');
}

/**
 * Hash of arbitrary content — a draft's text, a rendered PDF's bytes.
 *
 * Recorded in an event's `data` instead of the content itself. The audit trail
 * is the one store that must never be the place a contract's personal data
 * leaks from, and a hash proves "this is the document that was approved"
 * without holding a second copy of it.
 */
export function contentHash(content) {
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(typeof content === 'string' ? content : canonicalJson(content), 'utf8');
  return createHash('sha256').update(bytes).digest('hex');
}

/* ========================================================================== *
 * Verification
 * ========================================================================== */

/**
 * Walk the chain and report the first broken link.
 *
 * Checks, in order, per entry:
 *   - sequence numbers are contiguous from 1 (a deletion shows up here)
 *   - `prevHash` equals the previous entry's `hash` (a deletion or reordering)
 *   - the recomputed hash equals the stored `hash` (an edit to the contents)
 *
 * Timestamps going backwards are reported as a WARNING, not a break. Clocks
 * drift, and a strict monotonicity requirement would make the verifier cry wolf
 * on a healthy chain — which is how a verifier stops being read.
 *
 * @param {object[]} entries in sequence order
 * @returns {{ok:boolean, length:number, headHash:string|null, checkedAt:string,
 *            brokenAt:number|null, reason:string|null, detail:object|null,
 *            warnings:object[], summary:string}}
 */
export function verifyChain(entries) {
  const list = [...(entries ?? [])].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  const warnings = [];
  const checkedAt = new Date().toISOString();

  if (!list.length) {
    return {
      ok: true,
      length: 0,
      headHash: null,
      checkedAt,
      brokenAt: null,
      reason: null,
      detail: null,
      warnings,
      summary: 'The audit trail is empty. An empty chain is trivially intact.',
    };
  }

  const broken = (seq, reason, detail) => ({
    ok: false,
    length: list.length,
    headHash: list.at(-1)?.hash ?? null,
    checkedAt,
    brokenAt: seq,
    reason,
    detail,
    warnings,
    summary: `Chain broken at entry #${seq}: ${reason}`,
  });

  let prevHash = GENESIS_HASH;
  let prevAt = null;

  for (const [i, entry] of list.entries()) {
    const expectedSeq = i + 1;

    if (entry.seq !== expectedSeq) {
      return broken(
        entry.seq ?? expectedSeq,
        entry.seq > expectedSeq
          ? `sequence jumps from ${expectedSeq - 1} to ${entry.seq} — ${entry.seq - expectedSeq} entr${entry.seq - expectedSeq === 1 ? 'y is' : 'ies are'} missing`
          : `sequence number ${entry.seq} is out of order, expected ${expectedSeq}`,
        { expectedSeq, actualSeq: entry.seq ?? null, id: entry.id ?? null },
      );
    }

    if (entry.prevHash !== prevHash) {
      return broken(entry.seq, 'the link to the previous entry does not match', {
        id: entry.id,
        type: entry.type,
        expectedPrevHash: prevHash,
        actualPrevHash: entry.prevHash ?? null,
        hint:
          i === 0
            ? 'The first entry must link to the genesis hash.'
            : 'Either this entry was rewritten, or the entry before it was changed or removed.',
      });
    }

    const recomputed = hashEntry(entry);
    if (recomputed !== entry.hash) {
      return broken(entry.seq, 'the entry contents do not match its hash — it has been modified', {
        id: entry.id,
        type: entry.type,
        at: entry.at,
        actor: entry.actor?.id ?? null,
        storedHash: entry.hash ?? null,
        recomputedHash: recomputed,
        hint: 'One or more of the hashed fields changed after this entry was written.',
      });
    }

    if (prevAt && entry.at && Date.parse(entry.at) < Date.parse(prevAt)) {
      warnings.push({
        seq: entry.seq,
        message: `entry #${entry.seq} is timestamped before entry #${entry.seq - 1}; clock skew, not a chain break`,
      });
    }

    prevHash = entry.hash;
    prevAt = entry.at ?? prevAt;
  }

  return {
    ok: true,
    length: list.length,
    headHash: prevHash,
    checkedAt,
    brokenAt: null,
    reason: null,
    detail: null,
    warnings,
    summary: `${list.length} entr${list.length === 1 ? 'y' : 'ies'} verified. Every link matches and no contents have changed. Head ${prevHash.slice(0, 12)}…`,
  };
}

/* ========================================================================== *
 * Stores
 * ========================================================================== */

/**
 * The storage contract. Any object with these four methods can back the trail.
 *
 *   append(entry)              -> Promise<entry>    persist; must not mutate seq/hash
 *   list({documentId, limit})  -> Promise<entry[]>  ascending by seq
 *   head()                     -> Promise<entry|null>  the highest-seq entry, globally
 *   count()                    -> Promise<number>   total entries in the chain
 *
 * `head()` and `count()` are deliberately global rather than per-document: the
 * chain is global, so the next entry's `prevHash` and `seq` come from the whole
 * log and not from the document being written about.
 */

/**
 * In-memory store — the default, and everything a keyless clone needs.
 *
 * `mirrorPath` optionally appends each entry to a JSONL file as it is written.
 * That is not durability for its own sake: it makes the tamper demonstration
 * physical. Open the file, change one character of one old entry, reload, and
 * the verifier names that entry. A demo you can perform beats a property you
 * have to be told about.
 */
export class MemoryAuditStore {
  constructor({ mirrorPath = null, seed = [] } = {}) {
    this.entries = [...seed];
    this.mirrorPath = mirrorPath;
    if (mirrorPath) {
      const dir = path.dirname(mirrorPath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      if (existsSync(mirrorPath) && !seed.length) this.entries = readJsonl(mirrorPath);
    }
  }

  async append(entry) {
    this.entries.push(entry);
    if (this.mirrorPath) appendFileSync(this.mirrorPath, `${JSON.stringify(entry)}\n`, 'utf8');
    return entry;
  }

  async list({ documentId = null, since = 0, limit = 0 } = {}) {
    let out = this.entries.filter((e) => e.seq > since);
    if (documentId) out = out.filter((e) => e.subject?.documentId === documentId);
    out = out.sort((a, b) => a.seq - b.seq);
    return limit > 0 ? out.slice(-limit) : out;
  }

  async head() {
    return this.entries.length ? this.entries[this.entries.length - 1] : null;
  }

  async count() {
    return this.entries.length;
  }
}

function readJsonl(file) {
  try {
    return readFileSync(file, 'utf8')
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l))
      .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  } catch {
    return [];
  }
}

/**
 * Xano-backed store for live mode.
 *
 * ---------------------------------------------------------------------------
 * INFERRED SHAPE — NOT VERIFIED AGAINST A LIVE XANO INSTANCE
 * ---------------------------------------------------------------------------
 * No Xano account exists for this project yet, so the request and response
 * shapes below come from Xano's published REST conventions, not from an
 * observed response. Where a shape is a guess it is parsed defensively:
 *
 *   - A list endpoint may answer with a bare array, or with `{items:[...]}`
 *     when pagination is on. Both are accepted; the pagination envelope is what
 *     Xano returns once a table grows past a page, which means the bare-array
 *     assumption would work in testing and fail in production. That is exactly
 *     the class of bug the previous project lost hours to.
 *   - A create endpoint returns the created record, and Xano stamps its own
 *     `id` and `created_at` onto it. Those are NOT in `CHAIN_FIELDS`, so they
 *     cannot disturb the hash. The store returns the entry it sent rather than
 *     the row it got back, so nothing the backend adds can change what was
 *     hashed.
 *   - `data`, `actor` and `subject` are JSON columns. Xano may hand them back
 *     as objects or as strings depending on how the field was declared; both
 *     are handled in `reviveEntry`, because a `data` field that arrives as a
 *     string would re-hash differently and report the whole chain as tampered.
 *
 * The client is injected rather than imported so this module never depends on
 * which HTTP layer the rest of the server settled on.
 */
export class XanoAuditStore {
  /**
   * @param {object} options
   * @param {{get:Function, post:Function}} options.client
   *        `get(path, query)` and `post(path, body)` returning parsed JSON.
   * @param {string} [options.table='audit_events']
   */
  constructor({ client, table = 'audit_events' } = {}) {
    if (!client || typeof client.get !== 'function' || typeof client.post !== 'function') {
      throw new AuditError('XanoAuditStore needs a client with get() and post()', { code: 'CONFIG' });
    }
    this.client = client;
    this.table = table;
  }

  async append(entry) {
    await this.client.post(`/${this.table}`, {
      seq: entry.seq,
      event_id: entry.id,
      at: entry.at,
      type: entry.type,
      actor: entry.actor,
      subject: entry.subject,
      document_id: entry.subject?.documentId ?? null,
      data: entry.data,
      prev_hash: entry.prevHash,
      hash: entry.hash,
    });
    // Deliberately the entry we sent, not the row Xano returned: the row
    // carries columns that are not part of the hash, and re-reading them back
    // into the chain is how a hash-chain quietly starts disagreeing with itself.
    return entry;
  }

  async list({ documentId = null, since = 0, limit = 0 } = {}) {
    const rows = await this.client.get(`/${this.table}`, {
      ...(documentId ? { document_id: documentId } : {}),
      ...(since ? { seq_gt: since } : {}),
      ...(limit ? { per_page: limit } : {}),
      sort: 'seq',
      order: 'asc',
    });
    return unwrapRows(rows).map(reviveEntry).sort((a, b) => a.seq - b.seq);
  }

  async head() {
    const rows = await this.client.get(`/${this.table}`, { sort: 'seq', order: 'desc', per_page: 1 });
    const list = unwrapRows(rows);
    return list.length ? reviveEntry(list[0]) : null;
  }

  async count() {
    const head = await this.head();
    // The chain is contiguous from 1, so the head's seq IS the count. Asking the
    // backend for a count would be a second round trip and a second thing that
    // can disagree with the chain.
    return head?.seq ?? 0;
  }
}

/** A list response may be a bare array or a pagination envelope. Accept both. */
function unwrapRows(body) {
  if (Array.isArray(body)) return body;
  for (const key of ['items', 'records', 'data', 'results', 'rows']) {
    if (Array.isArray(body?.[key])) return body[key];
  }
  return [];
}

/** Turn a stored row back into an entry whose hash still verifies. */
function reviveEntry(row) {
  const json = (v) => {
    if (typeof v !== 'string') return v ?? null;
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  };
  return {
    seq: Number(row.seq),
    id: row.event_id ?? row.eventId ?? row.uuid ?? String(row.id ?? ''),
    at: row.at ?? row.created_at ?? null,
    type: row.type,
    actor: json(row.actor),
    subject: json(row.subject),
    data: json(row.data),
    prevHash: row.prev_hash ?? row.prevHash ?? null,
    hash: row.hash,
  };
}

/* ========================================================================== *
 * The trail
 * ========================================================================== */

/**
 * The append-only trail.
 *
 * Appends are serialised through an internal promise chain. Two stages
 * finishing at the same moment would otherwise both read the same head, compute
 * the same `seq` and the same `prevHash`, and write a fork — which
 * `verifyChain` would then report as a break in a log nobody had tampered with.
 * A queue is cheap; a false tamper alarm is not.
 */
export class AuditTrail {
  /**
   * @param {object} [options]
   * @param {object} [options.store] anything satisfying the storage contract
   */
  constructor({ store = new MemoryAuditStore(), clock = () => new Date().toISOString() } = {}) {
    this.store = store;
    this.clock = clock;
    this.mode = store instanceof MemoryAuditStore ? 'memory' : 'live';
    this._queue = Promise.resolve();
  }

  /** Serialise work against the chain head. */
  _serialise(fn) {
    const run = this._queue.then(fn, fn);
    // Keep the queue alive after a rejection so one failed append does not
    // poison every later one.
    this._queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Append one event.
   *
   * @param {object} event
   * @param {string} event.type      one of EVENT_TYPES
   * @param {object} event.actor     `{id, kind, label}` — who did it
   * @param {object} event.subject   `{documentId, envelopeId, requestId}`
   * @param {object} [event.data]    anything worth recording; hashes, not content
   * @returns {Promise<object>} the written entry, with `seq`, `prevHash`, `hash`
   */
  append(event) {
    return this._serialise(async () => {
      const type = String(event?.type ?? '');
      if (!EVENT_TYPES[type]) {
        throw new AuditError(`Unknown audit event type "${type}"`, {
          code: 'UNKNOWN_EVENT',
          detail: { known: Object.keys(EVENT_TYPES) },
        });
      }
      const actor = normalizeActor(event.actor);
      if (EVENT_TYPES[type].requiresActor && (!actor.id || actor.kind !== 'human')) {
        // The one place where a missing field is refused rather than defaulted.
        // "Approved by system" is not a record of a human decision, and writing
        // it would make the trail worse than having none.
        throw new AuditError(`"${type}" must name a human actor`, {
          code: 'ACTOR_REQUIRED',
          detail: { actor },
        });
      }

      const head = await this.store.head();
      const entry = {
        seq: (head?.seq ?? 0) + 1,
        id: event.id ?? randomUUID(),
        at: event.at ?? this.clock(),
        type,
        actor,
        subject: normalizeSubject(event.subject ?? event),
        data: event.data ?? {},
        prevHash: head?.hash ?? GENESIS_HASH,
      };
      entry.hash = hashEntry(entry);

      await this.store.append(entry);
      return entry;
    });
  }

  /** Shorthand: `trail.record('approved', {actor, documentId, data})`. */
  record(type, { actor, data, ...subject } = {}) {
    return this.append({ type, actor, data, subject });
  }

  /** Events for one document, or the whole trail. */
  async list(options = {}) {
    return this.store.list(options);
  }

  /** The most recent entry in the chain. */
  head() {
    return this.store.head();
  }

  /**
   * Verify the chain.
   *
   * Always over the full log, even when a documentId is given for display: a
   * per-document slice cannot detect a deletion, because the entries that would
   * have shown the gap belong to other documents.
   */
  async verify() {
    const all = await this.store.list({});
    return verifyChain(all);
  }

  /**
   * A receipt: the head hash, the count, and the verification result.
   *
   * Print it, paste it into a ticket, show it on the approval screen. Its value
   * is that it lives somewhere the log's own writer does not control, which is
   * what turns tamper-evidence into tamper-detection.
   */
  async seal() {
    const report = await this.verify();
    const head = await this.store.head();
    return {
      sealedAt: new Date().toISOString(),
      entries: report.length,
      headHash: head?.hash ?? null,
      headSeq: head?.seq ?? 0,
      headType: head?.type ?? null,
      intact: report.ok,
      brokenAt: report.brokenAt,
      reason: report.reason,
      receipt: head ? `handoff:${head.seq}:${head.hash.slice(0, 16)}` : 'handoff:0:empty',
      note: 'Keep this receipt outside the system that wrote the log. If the log is later rewritten, the head hash will not match this receipt.',
    };
  }

  /**
   * A document's story, in order, in sentences.
   *
   * This is what the review UI shows underneath the diff and what a printed
   * audit page contains. `hashPrefix` is included on every line because it is
   * the thing a reader can check against the chain.
   */
  async story(documentId) {
    const entries = await this.store.list({ documentId });
    return entries.map((e) => ({
      seq: e.seq,
      at: e.at,
      type: e.type,
      label: EVENT_TYPES[e.type]?.label ?? e.type,
      actor: e.actor,
      sentence: describeEntry(e),
      data: e.data,
      hashPrefix: String(e.hash ?? '').slice(0, 12),
    }));
  }
}

function normalizeActor(actor) {
  if (!actor) return { id: 'system', kind: 'system', label: 'Handoff backend' };
  if (typeof actor === 'string') return { id: actor, kind: 'system', label: actor };
  return {
    id: actor.id ?? actor.email ?? 'system',
    kind: actor.kind ?? 'system',
    label: actor.label ?? actor.name ?? actor.id ?? 'system',
    ...(actor.email ? { email: actor.email } : {}),
  };
}

function normalizeSubject(subject = {}) {
  return {
    documentId: subject.documentId ?? subject.document_id ?? null,
    envelopeId: subject.envelopeId ?? null,
    requestId: subject.requestId ?? null,
  };
}

/** One human sentence per entry. The audit trail is meant to be read. */
export function describeEntry(entry) {
  const who = entry.actor?.label ?? entry.actor?.id ?? 'system';
  const d = entry.data ?? {};
  switch (entry.type) {
    case 'requested':
      return `${who} asked for ${d.kind ?? 'a document'}${d.counterparty ? ` with ${d.counterparty}` : ''}.`;
    case 'drafted':
      return `${who} drafted ${d.clauseCount ?? 'the'} clause${d.clauseCount === 1 ? '' : 's'}${d.model ? ` using ${d.model}` : ''}.`;
    case 'template-matched':
      return `Matched to approved template ${d.templateId ?? 'unknown'}${d.deviationScore != null ? `, deviation ${d.deviationScore}/100` : ''}.`;
    case 'redacted':
      return `Redaction pass found ${d.entities ?? 0} personal-data item${d.entities === 1 ? '' : 's'}${d.applied === false ? ' and did not apply them' : ''}.`;
    case 'rendered':
      return `Rendered to PDF${d.pageCount ? `, ${d.pageCount} page${d.pageCount === 1 ? '' : 's'}` : ''}${d.provider ? ` via ${d.provider}` : ''}.`;
    case 'staged':
      return `Signature envelope staged and held. The agent stopped here${d.envelopeId ? ` (${d.envelopeId})` : ''}.`;
    case 'policy-evaluated':
      return `Policy ${d.policyVersion ?? ''} returned ${d.verdict ?? 'a verdict'}${d.riskScore != null ? `, risk ${d.riskScore}/100` : ''}${d.decisiveRules?.length ? ` — ${d.decisiveRules.join(', ')}` : ''}.`;
    case 'blocked':
      return `Blocked: ${d.reason ?? 'policy refused this document'}.`;
    case 'approval-requested':
      return `Routed to ${(d.approvers ?? []).join(', ') || 'an approver'} for ${d.requiredApprovals ?? 1} approval(s).`;
    case 'approved':
      return `${who} approved${d.note ? `: "${d.note}"` : ''}.`;
    case 'rejected':
      return `${who} rejected${d.reason ? `: "${d.reason}"` : ''}.`;
    case 'sent-for-signature':
      return `Backend sent the envelope to ${d.provider ?? 'the eSign API'} using its own credentials${d.envelopeId ? ` (${d.envelopeId})` : ''}. The agent never held these.`;
    case 'signed':
      return `Executed by ${(d.signers ?? []).join(', ') || 'all parties'}.`;
    case 'declined':
      return `${d.signer ?? 'A signer'} declined${d.reason ? `: "${d.reason}"` : ''}.`;
    case 'voided':
      return `${who} voided the envelope${d.reason ? `: "${d.reason}"` : ''}.`;
    case 'policy-changed':
      return `${who} changed the policy${d.from && d.to ? ` from ${d.from} to ${d.to}` : ''}.`;
    case 'error':
      return `${d.stage ?? 'A stage'} failed: ${d.message ?? 'unknown error'}.`;
    default:
      return `${EVENT_TYPES[entry.type]?.label ?? entry.type} by ${who}.`;
  }
}

/**
 * Build a trail for the running server.
 *
 * Mode resolution mirrors every other provider in this project: an explicit
 * option wins, then the env var, then the presence of a client. No client and no
 * env means memory, which is what a fresh clone with no keys gets — and it gets
 * the complete experience, because the chain, the verification and the seal are
 * all above the store.
 *
 * @param {object} [options]
 * @param {object} [options.xanoClient] injected `{get, post}` for live mode
 * @param {string} [options.mode] 'memory' | 'xano'
 * @param {string} [options.mirrorPath] JSONL mirror for the memory store
 */
export function createAuditTrail(options = {}) {
  const env = options.env ?? process.env;
  const forced = String(options.mode ?? env.AUDIT_STORE ?? '').toLowerCase();
  const client = options.xanoClient ?? null;
  const useXano = forced === 'xano' || (forced !== 'memory' && Boolean(client));

  if (useXano) {
    if (!client) {
      throw new AuditError('AUDIT_STORE=xano but no Xano client was provided', { code: 'CONFIG' });
    }
    return new AuditTrail({ store: new XanoAuditStore({ client, table: options.table }) });
  }
  return new AuditTrail({
    store: new MemoryAuditStore({ mirrorPath: options.mirrorPath ?? env.AUDIT_LOG_PATH ?? null }),
  });
}
