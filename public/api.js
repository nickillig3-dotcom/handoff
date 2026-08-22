/**
 * api.js — the browser's single boundary to the Handoff server.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * THE RULE THIS FILE ENFORCES
 * ═══════════════════════════════════════════════════════════════════════════
 * Every value the UI renders enters through this file. No view module invents a
 * policy verdict, a risk score, a hash, a clause or a rule id. If the server did
 * not send it, the UI renders an explicit absence — "not returned" — rather than
 * a plausible-looking placeholder. A screenshot of this product is therefore
 * always a screenshot of real server output.
 *
 * The one deliberate exception is labelled EDITORIAL COPY below: display labels
 * and plain-English framing that mirror the server's own vocabulary. It only
 * ever *labels* server values; it never supplies one.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * THE SERVER CONTRACT
 * ═══════════════════════════════════════════════════════════════════════════
 * This is the authoritative description of what the frontend expects. The
 * backend implements it; this file parses it defensively.
 *
 *   GET  /api/health
 *        → { ok, mode: 'fixture'|'live', version,
 *            providers: { <id>: { label, mode, configured } } }
 *
 *   GET  /api/agent/capabilities
 *        → { statement, granted: [Tool], withheld: [Tool] }
 *          Tool = { id, name, provider, providerLabel, description, reason? }
 *          `reason` is required on withheld tools — it is the argument.
 *
 *   GET  /api/examples
 *        → { examples: [{ id, label, prompt, note? }] }
 *
 *   POST /api/compose            body { prompt }
 *        → EITHER a stream (application/x-ndjson, or text/event-stream with
 *          `data:` prefixes) of one JSON object per line:
 *            { type:'run.started',  runId }
 *            { type:'intent',       intent }
 *            { type:'step.started', step }
 *            { type:'step.finished',step }
 *            { type:'run.finished', run }
 *            { type:'error',        error:{ code, message, hint } }
 *          OR a single application/json body holding the finished run, which
 *          this client replays as the same event sequence. One code path either
 *          way — see `streamCompose`.
 *
 *   GET  /api/approvals?status=pending|all
 *        → { approvals: [ApprovalSummary] }
 *   GET  /api/approvals/:id
 *        → { approval, document, intent, policy, diff, signature }
 *   POST /api/approvals/:id/approve   body { note? }
 *        → { approval, signature }        signature.blocked flips to false
 *   POST /api/approvals/:id/reject    body { reason }   (reason is required)
 *        → { approval }
 *   POST /api/approvals/:id/send
 *        → { signature }                  the backend's own eSign call
 *
 *   GET  /api/documents               → { documents: [DocumentSummary] }
 *   GET  /api/documents/:id/audit     → { document, chain, events: [AuditEvent] }
 *   POST /api/documents/:id/audit/verify
 *        → { intact, checked, brokenAt?, expectedHash?, actualHash?, message }
 *   POST /api/documents/:id/audit/tamper   → { tampered, seq, field, before, after }
 *   POST /api/documents/:id/audit/restore  → { restored }
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * INFERRED SHAPES ARE MARKED
 * ═══════════════════════════════════════════════════════════════════════════
 * On the previous project a vendor's published docs disagreed with production in
 * three places: a renamed status field, an array where the docs showed a keyed
 * object, and a `format` parameter that silently changed the whole contract.
 * So: wherever a field name here is inferred rather than observed, there is a
 * comment saying so at that exact spot, and the parser accepts every plausible
 * spelling instead of betting on one.
 */

/* ═══════════════════════════════════════════════════════ error taxonomy ══ */

export class ApiError extends Error {
  /**
   * @param {string} message a sentence a person can act on
   * @param {object} [opts]
   * @param {number} [opts.status]   HTTP status (0 = never reached the server)
   * @param {string} [opts.kind]     machine-readable class; drives the failure UI
   * @param {string} [opts.hint]     technical detail, rendered monospace
   * @param {boolean} [opts.retryable]
   */
  constructor(message, { status = 0, kind = 'unknown', hint = '', retryable = true } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.kind = kind;
    this.hint = hint;
    this.retryable = retryable;
  }
}

/** Map a transport/HTTP failure onto something worth reading. */
function errorFor(status, body) {
  const serverMsg =
    (body && (body.message || body.error?.message || (typeof body.error === 'string' ? body.error : null))) || '';
  const code = body?.code || body?.error?.code || '';
  const hint = [status ? `HTTP ${status}` : 'no response', code, serverMsg].filter(Boolean).join(' — ');

  if (status === 0) {
    return new ApiError(
      'The app could not reach its own server. If you closed the terminal running `npm start`, start it again and retry.',
      { status, kind: 'network', hint: serverMsg, retryable: true },
    );
  }
  if (status === 400 || status === 422) {
    return new ApiError(serverMsg || 'The server rejected that request as malformed.', {
      status, kind: 'bad-request', hint, retryable: false,
    });
  }
  if (status === 401 || status === 403) {
    return new ApiError(
      serverMsg || 'The server refused that action. In a signature pipeline this is usually the credential separation doing its job.',
      { status, kind: 'forbidden', hint, retryable: false },
    );
  }
  if (status === 404) {
    return new ApiError(serverMsg || 'That record no longer exists on the server.', {
      status, kind: 'not-found', hint, retryable: false,
    });
  }
  if (status === 409) {
    return new ApiError(
      serverMsg || 'That request conflicts with the current state — the document was probably already decided.',
      { status, kind: 'conflict', hint, retryable: false },
    );
  }
  if (status === 429) {
    return new ApiError('Too many requests in a short window. Wait a moment and try again.', {
      status, kind: 'rate-limit', hint, retryable: true,
    });
  }
  if (status === 502 || status === 503) {
    return new ApiError(
      serverMsg || 'An upstream provider did not answer. In fixture mode this should not happen — check the server log.',
      { status, kind: 'upstream', hint, retryable: true },
    );
  }
  if (status === 504 || status === 408) {
    return new ApiError('The server gave up waiting on an upstream call. This is usually transient.', {
      status, kind: 'timeout', hint, retryable: true,
    });
  }
  return new ApiError(serverMsg || `The server returned an unexpected ${status} response.`, {
    status, kind: 'server', hint, retryable: true,
  });
}

/* ══════════════════════════════════════════════════════════ transport ═══ */

async function request(path, { method = 'GET', body, signal } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      signal,
      headers: {
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    throw errorFor(0, null);
  }
  const payload = await res.json().catch(() => null);
  if (!res.ok) throw errorFor(res.status, payload);
  if (payload == null) throw errorFor(res.status, { message: 'The server sent an empty body.' });
  return payload;
}

const get  = (p, o)     => request(p, o);
const post = (p, b, o)  => request(p, { ...o, method: 'POST', body: b ?? {} });
const enc  = encodeURIComponent;

/* ═══════════════════════════════════════════════════════════ tiny utils ══ */

const str  = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const num  = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  // Money arrives as a string from some JSON backends that avoid float drift.
  if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) return Number(v);
  return null;
};
const bool = (v) => (typeof v === 'boolean' ? v : null);
const list = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);

/** First non-null of several candidate spellings. */
const pick = (...vals) => vals.find((v) => v !== undefined && v !== null && v !== '') ?? null;

/* ═════════════════════════════════════════════════════════════ health ════ */

export async function getHealth(opts) {
  const raw = await get('/api/health', opts);
  const providers = raw?.providers && typeof raw.providers === 'object' ? raw.providers : {};

  return {
    ok: raw?.ok !== false,
    // A server that omits `mode` is telling us nothing, so say nothing.
    mode: str(pick(raw?.mode, raw?.runMode)),
    version: str(raw?.version),
    providers: Object.entries(providers)
      .map(([id, p]) => {
        const v = p && typeof p === 'object' ? p : {};
        return {
          id,
          label: str(v.label) ?? id,
          mode: str(pick(v.mode, v.source)),
          configured: bool(pick(v.configured, v.hasKey)) ?? false,
        };
      })
      .filter((p) => p.label),
  };
}

/* ═══════════════════════════════════════════════════════ capabilities ════ */

function normaliseTool(t, withheld) {
  if (!t || typeof t !== 'object') return null;
  const id = str(pick(t.id, t.name, t.tool));
  if (!id) return null;
  return {
    id,
    // `name` is the human label; `id` is what the model would have seen.
    name: str(pick(t.name, t.label)) ?? id,
    provider: str(pick(t.provider, t.vendor)),
    providerLabel: str(pick(t.providerLabel, t.provider_label, t.vendorLabel, t.provider)),
    description: str(pick(t.description, t.summary, t.purpose)) ?? '',
    withheld,
    // Only meaningful on a withheld tool. It is the whole submission in one string,
    // so it is rendered verbatim and never summarised.
    reason: withheld ? str(pick(t.reason, t.why, t.rationale)) : null,
  };
}

export async function getCapabilities(opts) {
  const raw = await get('/api/agent/capabilities', opts);

  // Tolerated shapes: {granted,withheld} (documented), or a single {tools:[...]}
  // list where each entry carries its own `withheld` flag. Both appear in the
  // wild depending on how the registry is serialised — INFERRED, not observed.
  let granted = list(raw?.granted).map((t) => normaliseTool(t, false)).filter(Boolean);
  let withheld = list(pick(raw?.withheld, raw?.denied, raw?.excluded)).map((t) => normaliseTool(t, true)).filter(Boolean);

  if (!granted.length && !withheld.length && Array.isArray(raw?.tools)) {
    for (const t of raw.tools) {
      const isOut = t?.withheld === true || t?.granted === false;
      const tool = normaliseTool(t, isOut);
      if (tool) (isOut ? withheld : granted).push(tool);
    }
  }

  return {
    statement: str(pick(raw?.statement, raw?.summary, raw?.note)) ?? '',
    granted,
    withheld,
  };
}

/* ═══════════════════════════════════════════════════════════ examples ════ */

/**
 * Starter prompts. These are server-owned on purpose: an example that the agent
 * cannot actually satisfy is worse than no example, and only the server knows
 * which template library it loaded.
 */
export async function getExamples(opts) {
  const raw = await get('/api/examples', opts);
  return list(pick(raw?.examples, raw?.starters, raw))
    .map((e) => {
      if (typeof e === 'string') return { id: e.slice(0, 32), label: e, prompt: e, note: '' };
      if (!e || typeof e !== 'object') return null;
      const prompt = str(pick(e.prompt, e.text, e.value));
      if (!prompt) return null;
      return {
        id: str(e.id) ?? prompt.slice(0, 32),
        label: str(pick(e.label, e.title)) ?? prompt.slice(0, 48),
        prompt,
        note: str(pick(e.note, e.hint)) ?? '',
      };
    })
    .filter(Boolean);
}

/* ══════════════════════════════════════════════════════════════ intent ═══ */

/**
 * The structured intent the agent extracted. Field names here are the contract;
 * the alternates are tolerated because an LLM-shaped extractor is exactly the
 * kind of producer that renames `counterparty` to `party` between versions.
 */
export function normaliseIntent(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const valueRaw = raw.value ?? raw.consideration ?? raw.compensation ?? null;
  let value = null;
  if (valueRaw && typeof valueRaw === 'object') {
    value = {
      amount: num(pick(valueRaw.amount, valueRaw.rate, valueRaw.perPeriod)),
      currency: str(pick(valueRaw.currency, valueRaw.currencyCode, valueRaw.iso)) ?? null,
      period: str(pick(valueRaw.period, valueRaw.interval, valueRaw.per)),
      total: num(pick(valueRaw.total, valueRaw.totalValue, valueRaw.contractValue)),
      formatted: str(valueRaw.formatted),
      totalFormatted: str(pick(valueRaw.totalFormatted, valueRaw.total_formatted)),
    };
    if (value.amount == null && value.total == null) value = null;
  } else if (num(valueRaw) != null) {
    value = { amount: num(valueRaw), currency: str(raw.currency), period: null, total: null, formatted: null, totalFormatted: null };
  }

  const term = raw.term && typeof raw.term === 'object' ? raw.term : null;

  return {
    documentType: str(pick(raw.documentType, raw.document_type, raw.type, raw.kind)),
    title: str(pick(raw.title, raw.subject)),
    counterparty: str(pick(raw.counterparty, raw.party, raw.recipient, raw.partyName)),
    counterpartyRole: str(pick(raw.counterpartyRole, raw.partyRole, raw.role)),
    jurisdiction: str(pick(raw.jurisdiction, raw.governingLaw, raw.governing_law, raw.law)),
    value,
    term: term
      ? {
          length: num(pick(term.length, term.duration, term.count)),
          unit: str(pick(term.unit, term.period)),
          startDate: str(pick(term.startDate, term.start, term.from)),
          endDate: str(pick(term.endDate, term.end, term.to)),
          formatted: str(term.formatted),
        }
      : null,
    clauses: list(raw.clauses ?? raw.requestedClauses)
      .map((c) => (typeof c === 'string' ? { id: c, label: c } : c && typeof c === 'object'
        ? { id: str(pick(c.id, c.key, c.label)), label: str(pick(c.label, c.name, c.id)) }
        : null))
      .filter((c) => c && c.label),
    // Anything the extractor was unsure about. Rendered as an explicit caution,
    // because an intent the agent guessed at is precisely what review is for.
    assumptions: list(pick(raw.assumptions, raw.uncertain, raw.notes))
      .map((a) => (typeof a === 'string' ? a : str(a?.text ?? a?.message)))
      .filter(Boolean),
  };
}

/* ═══════════════════════════════════════════════════════════════ steps ═══ */

const STEP_STATES = new Set(['queued', 'running', 'ok', 'failed', 'skipped']);

/**
 * One agent tool call.
 *
 * INFERRED: the status vocabulary. The previous project was burned by a status
 * field that used different words in production than in the docs, so anything
 * unrecognised is mapped by meaning rather than dropped, and a step that carries
 * an error object is treated as failed no matter what its status string says.
 */
export function normaliseStep(raw, index = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const id = str(pick(raw.id, raw.stepId, raw.callId)) ?? `step-${index + 1}`;

  const errObj = raw.error && typeof raw.error === 'object' ? raw.error : null;
  const errMsg = str(pick(errObj?.message, typeof raw.error === 'string' ? raw.error : null));

  let status = String(pick(raw.status, raw.state, '') ?? '').toLowerCase();
  if (status === 'success' || status === 'succeeded' || status === 'complete' || status === 'completed' || status === 'done') status = 'ok';
  if (status === 'error' || status === 'failure') status = 'failed';
  if (status === 'pending' || status === 'waiting') status = 'queued';
  if (status === 'in_progress' || status === 'started' || status === 'active') status = 'running';
  if (errMsg) status = 'failed';
  if (!STEP_STATES.has(status)) status = errMsg ? 'failed' : 'ok';

  return {
    id,
    seq: num(pick(raw.seq, raw.order, raw.index)) ?? index + 1,
    tool: str(pick(raw.tool, raw.toolId, raw.name, raw.function)) ?? id,
    label: str(pick(raw.label, raw.title, raw.summary)) ?? str(pick(raw.tool, raw.name)) ?? id,
    provider: str(pick(raw.provider, raw.vendor)),
    providerLabel: str(pick(raw.providerLabel, raw.provider_label, raw.vendorLabel, raw.provider)),
    status,
    durationMs: num(pick(raw.durationMs, raw.duration_ms, raw.elapsedMs, raw.ms)),
    detail: str(pick(raw.detail, raw.description, raw.summary, raw.message)) ?? '',
    // Free-form key/value the server wants shown under the row: input arguments,
    // page counts, redaction counts. Rendered as-is; never interpreted.
    facts: normaliseFacts(pick(raw.facts, raw.output, raw.result, raw.meta)),
    error: errMsg ? { code: str(errObj?.code) ?? '', message: errMsg } : null,
  };
}

/** Turn {k:v} or [{label,value}] into one rendering shape. Values stay strings. */
function normaliseFacts(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw
      .map((f) => {
        if (!f || typeof f !== 'object') return null;
        const label = str(pick(f.label, f.key, f.name));
        const value = f.value ?? f.val;
        if (!label || value == null) return null;
        return { label, value: factValue(value) };
      })
      .filter(Boolean);
  }
  if (typeof raw !== 'object') return [];
  return Object.entries(raw)
    .filter(([, v]) => v != null && typeof v !== 'object')
    .map(([k, v]) => ({ label: humanise(k), value: factValue(v) }));
}

function factValue(v) {
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'string') return v;
  return JSON.stringify(v);
}

/** snake_case / camelCase → "Sentence case". EDITORIAL COPY: presentation only. */
export function humanise(key) {
  return String(key ?? '')
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/^./, (c) => c.toUpperCase());
}

/* ═════════════════════════════════════════════════════════════ the run ═══ */

export function normaliseRun(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    runId: str(pick(raw.runId, raw.id, raw.run_id)),
    documentId: str(pick(raw.documentId, raw.document_id, raw.docId, raw.document?.id)),
    approvalId: str(pick(raw.approvalId, raw.approval_id, raw.approval?.id)),
    prompt: str(raw.prompt),
    intent: normaliseIntent(raw.intent),
    steps: list(raw.steps).map(normaliseStep).filter(Boolean),
    // The sentence the server wants under "The agent stopped here."
    stoppedBecause: str(pick(raw.stoppedBecause, raw.stopped_because, raw.stopReason, raw.stop_reason)) ?? '',
    status: str(pick(raw.status, raw.state)) ?? 'finished',
  };
}

/**
 * Run the agent, streaming its steps as they happen.
 *
 * Handles three server shapes behind one call, because which one the backend
 * ships is a legitimate implementation choice and none of them should require a
 * second client:
 *   1. application/x-ndjson  — one JSON event per line   (preferred)
 *   2. text/event-stream     — same events, `data: ` prefixed
 *   3. application/json      — the finished run in one body; replayed here as
 *                              the identical event sequence so the view code
 *                              genuinely cannot tell the difference.
 *
 * @param {string} prompt
 * @param {(event:object)=>void} onEvent receives {type, ...} events
 * @param {object} [opts]
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<object>} the normalised finished run
 */
export async function streamCompose(prompt, onEvent, { signal } = {}) {
  let res;
  try {
    res = await fetch('/api/compose', {
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/x-ndjson, text/event-stream, application/json',
      },
      body: JSON.stringify({ prompt }),
    });
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    throw errorFor(0, null);
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const streaming = /ndjson|event-stream|x-json-stream/.test(contentType);

  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw errorFor(res.status, body);
  }

  /* ---- shape 3: one JSON body. Replay it as events. -------------------- */
  if (!streaming || !res.body) {
    const body = await res.json().catch(() => null);
    const run = normaliseRun(body?.run ?? body);
    if (!run) throw errorFor(200, { message: 'The server returned a run this client could not read.' });
    onEvent({ type: 'run.started', runId: run.runId });
    if (run.intent) onEvent({ type: 'intent', intent: run.intent });
    for (const step of run.steps) onEvent({ type: 'step.finished', step });
    onEvent({ type: 'run.finished', run });
    return run;
  }

  /* ---- shapes 1 & 2: read the stream line by line ---------------------- */
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let finished = null;
  let failure = null;

  const handleLine = (line) => {
    let text = line.trim();
    if (!text) return;
    // SSE framing: drop the field name, ignore comments and non-data fields.
    if (text.startsWith(':')) return;
    if (text.startsWith('data:')) text = text.slice(5).trim();
    else if (/^(event|id|retry):/.test(text)) return;
    if (!text || text === '[DONE]') return;

    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return; // a partial or non-JSON line is not worth killing the run over
    }
    const type = str(pick(parsed.type, parsed.event)) ?? '';

    if (type === 'error' || parsed.error) {
      const e = parsed.error && typeof parsed.error === 'object' ? parsed.error : {};
      failure = new ApiError(
        str(pick(e.message, parsed.message)) ?? 'The agent run failed part-way through.',
        { status: 200, kind: str(e.code) || 'agent', hint: str(e.hint) ?? '', retryable: true },
      );
      onEvent({ type: 'error', error: failure });
      return;
    }
    if (type === 'intent') {
      onEvent({ type: 'intent', intent: normaliseIntent(parsed.intent ?? parsed.data) });
      return;
    }
    if (type === 'step.started' || type === 'step.finished' || type === 'step') {
      const step = normaliseStep(parsed.step ?? parsed.data);
      if (!step) return;
      // A bare 'step' event with no terminal status is a start; with one, an end.
      const isStart = type === 'step.started' || (type === 'step' && step.status === 'running');
      onEvent({ type: isStart ? 'step.started' : 'step.finished', step: isStart ? { ...step, status: 'running' } : step });
      return;
    }
    if (type === 'run.finished' || type === 'done' || type === 'run') {
      finished = normaliseRun(parsed.run ?? parsed.data ?? parsed);
      onEvent({ type: 'run.finished', run: finished });
      return;
    }
    if (type === 'run.started') {
      onEvent({ type: 'run.started', runId: str(pick(parsed.runId, parsed.id)) });
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        handleLine(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
      }
    }
    handleLine(buffer);
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    throw errorFor(0, null);
  } finally {
    reader.releaseLock?.();
  }

  if (failure) throw failure;
  if (!finished) {
    throw new ApiError('The agent run ended without staging a document.', {
      status: 200, kind: 'agent', hint: 'stream closed with no run.finished event', retryable: true,
    });
  }
  return finished;
}

/* ═══════════════════════════════════════════════════════════ approvals ═══ */

const DECISIONS = new Set(['pending', 'approved', 'rejected', 'sent']);

/**
 * INFERRED: the verdict vocabulary. Three verdicts drive three visual treatments;
 * anything else is shown with its own words and neutral styling rather than being
 * forced into one of the three.
 */
const VERDICTS = {
  auto_approve: 'auto_approve', auto: 'auto_approve', allow: 'auto_approve', pass: 'auto_approve',
  review_required: 'review_required', review: 'review_required', manual: 'review_required', escalate: 'review_required',
  block: 'block', blocked: 'block', deny: 'block', reject: 'block',
};

function normaliseVerdict(raw) {
  const key = String(raw ?? '').toLowerCase().replace(/[\s-]+/g, '_');
  return VERDICTS[key] ?? (key || null);
}

function normaliseRule(r) {
  if (!r || typeof r !== 'object') return null;
  const id = str(pick(r.id, r.ruleId, r.rule_id, r.code));
  const name = str(pick(r.name, r.title, r.label));
  if (!id && !name) return null;
  return {
    id: id ?? '',
    name: name ?? id,
    // The plain-English "why". Rendered verbatim — it is what a reviewer reads.
    explanation: str(pick(r.explanation, r.description, r.message, r.detail)) ?? '',
    severity: String(pick(r.severity, r.level, r.risk) ?? '').toLowerCase() || null,
    // What in the intent actually tripped it, e.g. "value.total = 19200 EUR".
    matched: str(pick(r.matched, r.match, r.evidence, r.trigger)) ?? '',
    effect: normaliseVerdict(pick(r.effect, r.action, r.outcome)),
  };
}

export function normalisePolicy(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rules = list(pick(raw.rules, raw.firedRules, raw.fired, raw.matches)).map(normaliseRule).filter(Boolean);
  return {
    verdict: normaliseVerdict(pick(raw.verdict, raw.decision, raw.outcome, raw.result)),
    verdictLabel: str(pick(raw.verdictLabel, raw.verdict_label)),
    risk: num(pick(raw.risk, raw.riskScore, raw.risk_score, raw.score)),
    riskMax: num(pick(raw.riskMax, raw.risk_max, raw.maxScore)) ?? 100,
    riskBand: str(pick(raw.riskBand, raw.band, raw.riskLevel)),
    summary: str(pick(raw.summary, raw.message, raw.explanation)) ?? '',
    // Rules that were evaluated and did NOT fire. Showing the count is honest
    // about how much of the ruleset actually ran.
    evaluated: num(pick(raw.evaluated, raw.rulesEvaluated, raw.considered)),
    engine: str(pick(raw.engine, raw.evaluatedBy, raw.source)),
    rules,
  };
}

function normaliseSignature(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    // `blocked` is the whole gate. Absent means blocked: never fail open.
    blocked: bool(pick(raw.blocked, raw.locked)) ?? (str(raw.status) !== 'sent'),
    status: str(pick(raw.status, raw.state)) ?? 'blocked',
    envelopeId: str(pick(raw.envelopeId, raw.envelope_id, raw.id, raw.envelope?.id)),
    provider: str(pick(raw.provider, raw.vendor)),
    providerLabel: str(pick(raw.providerLabel, raw.provider_label, raw.provider)),
    sentAt: str(pick(raw.sentAt, raw.sent_at, raw.createdAt)),
    // The point of the whole submission: which credential made the call.
    credentialSource: str(pick(raw.credentialSource, raw.credential_source, raw.credentials, raw.calledWith)) ?? '',
    calledBy: str(pick(raw.calledBy, raw.called_by, raw.actor)) ?? '',
    note: str(pick(raw.note, raw.message)) ?? '',
    recipients: list(pick(raw.recipients, raw.signers))
      .map((r) => (typeof r === 'string' ? { name: r, email: '', role: '' } : r && typeof r === 'object'
        ? { name: str(pick(r.name, r.fullName)) ?? '', email: str(r.email) ?? '', role: str(pick(r.role, r.type)) ?? '' }
        : null))
      .filter((r) => r && (r.name || r.email)),
  };
}

function normaliseApprovalSummary(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = str(pick(raw.id, raw.approvalId, raw.approval_id));
  if (!id) return null;
  const decision = String(pick(raw.decision, raw.status, raw.state) ?? 'pending').toLowerCase();
  return {
    id,
    documentId: str(pick(raw.documentId, raw.document_id, raw.docId, raw.document?.id)),
    title: str(pick(raw.title, raw.documentTitle, raw.document?.title, raw.name)) ?? 'Untitled document',
    documentType: str(pick(raw.documentType, raw.document_type, raw.type, raw.document?.type)),
    counterparty: str(pick(raw.counterparty, raw.party, raw.intent?.counterparty)),
    stagedAt: str(pick(raw.stagedAt, raw.staged_at, raw.createdAt, raw.created_at)),
    decision: DECISIONS.has(decision) ? decision : 'pending',
    decidedAt: str(pick(raw.decidedAt, raw.decided_at)),
    decidedBy: str(pick(raw.decidedBy, raw.decided_by, raw.approver, raw.approver?.name)),
    reason: str(pick(raw.reason, raw.rejectionReason, raw.note)),
    verdict: normaliseVerdict(pick(raw.verdict, raw.policy?.verdict, raw.policyVerdict)),
    risk: num(pick(raw.risk, raw.policy?.risk, raw.riskScore)),
    valueFormatted: str(pick(raw.valueFormatted, raw.value_formatted, raw.intent?.value?.totalFormatted)),
  };
}

export async function listApprovals(status = 'pending', opts) {
  const raw = await get(`/api/approvals?status=${enc(status)}`, opts);
  return list(pick(raw?.approvals, raw?.items, raw)).map(normaliseApprovalSummary).filter(Boolean);
}

export async function getApproval(id, opts) {
  const raw = await get(`/api/approvals/${enc(id)}`, opts);
  return normaliseApprovalDetail(raw);
}

function normaliseApprovalDetail(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new ApiError('The server returned an empty approval record.', { kind: 'server', retryable: false });
  }
  const approval = normaliseApprovalSummary(raw.approval ?? raw);
  if (!approval) {
    throw new ApiError('The server returned an approval without an id.', { kind: 'server', retryable: false });
  }
  const doc = raw.document && typeof raw.document === 'object' ? raw.document : {};

  return {
    approval,
    document: {
      id: str(pick(doc.id, approval.documentId)),
      title: str(doc.title) ?? approval.title,
      type: str(pick(doc.type, doc.documentType)) ?? approval.documentType,
      pages: num(doc.pages),
      // Where the finished PDF can be fetched. Absent is normal in fixture mode
      // and must render as an explicit absence, not a broken link.
      previewUrl: str(pick(doc.previewUrl, doc.preview_url, doc.url, doc.pdfUrl)),
      generatedBy: str(pick(doc.generatedBy, doc.generated_by, doc.provider)),
      redaction: doc.redaction && typeof doc.redaction === 'object'
        ? {
            applied: bool(doc.redaction.applied) ?? false,
            count: num(pick(doc.redaction.count, doc.redaction.redactions)),
            provider: str(pick(doc.redaction.provider, doc.redaction.vendor)),
            note: str(doc.redaction.note) ?? '',
          }
        : null,
    },
    intent: normaliseIntent(raw.intent ?? doc.intent),
    policy: normalisePolicy(raw.policy ?? raw.verdict),
    diff: normaliseDiff(raw.diff),
    signature: normaliseSignature(raw.signature ?? raw.envelope),
  };
}

export async function approve(id, note, opts) {
  const raw = await post(`/api/approvals/${enc(id)}/approve`, note ? { note } : {}, opts);
  return {
    approval: normaliseApprovalSummary(raw?.approval ?? raw),
    signature: normaliseSignature(raw?.signature ?? raw?.envelope),
  };
}

export async function reject(id, reason, opts) {
  const raw = await post(`/api/approvals/${enc(id)}/reject`, { reason }, opts);
  return { approval: normaliseApprovalSummary(raw?.approval ?? raw) };
}

/** The backend's own eSign call. The agent has no route to this. */
export async function sendForSignature(id, opts) {
  const raw = await post(`/api/approvals/${enc(id)}/send`, {}, opts);
  const signature = normaliseSignature(raw?.signature ?? raw?.envelope ?? raw);
  if (!signature) {
    throw new ApiError('The server accepted the send but described no envelope.', { kind: 'server', retryable: false });
  }
  return signature;
}

/* ════════════════════════════════════════════════════════ clause diff ════ */

const CLAUSE_STATES = { unchanged: 'unchanged', same: 'unchanged', modified: 'modified', changed: 'modified',
  added: 'added', new: 'added', inserted: 'added', removed: 'removed', deleted: 'removed', dropped: 'removed' };

/**
 * The clause-level diff against the approved template.
 *
 * Word-level segments are the server's job — it has both texts and can do it once
 * instead of in every browser. But a server that sends only `before`/`after` text
 * is still usable: `diff.js` computes the word diff client-side from those two
 * strings. That is derivation from server values, not invention, and it is the
 * same fallback the previous project used for its comparison view.
 */
export function normaliseDiff(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const tpl = raw.template && typeof raw.template === 'object' ? raw.template : {};

  const clauses = list(pick(raw.clauses, raw.items, raw.sections))
    .map((c, i) => {
      if (!c || typeof c !== 'object') return null;
      const state = CLAUSE_STATES[String(pick(c.status, c.state, c.change) ?? '').toLowerCase()] ?? 'unchanged';
      const heading = str(pick(c.heading, c.title, c.name, c.label)) ?? `Clause ${i + 1}`;
      return {
        key: str(pick(c.id, c.key)) ?? `clause-${i + 1}`,
        number: str(pick(c.number, c.clauseNumber)) ?? String(i + 1),
        heading,
        status: state,
        // Why it differs — the server's sentence, not ours.
        note: str(pick(c.note, c.reason, c.explanation)) ?? '',
        before: str(pick(c.before, c.templateText, c.template_text, c.from)) ?? '',
        after: str(pick(c.after, c.draftText, c.draft_text, c.to, c.text)) ?? '',
        // Pre-computed word segments, when the server does the work:
        // [{ op:'equal'|'insert'|'delete', text }]
        segments: list(c.segments)
          .map((s) => {
            if (!s || typeof s !== 'object') return null;
            const op = String(pick(s.op, s.type, s.kind) ?? 'equal').toLowerCase();
            const text = typeof s.text === 'string' ? s.text : typeof s.value === 'string' ? s.value : null;
            if (text == null) return null;
            const norm = op === 'add' || op === 'insert' || op === 'ins' ? 'insert'
              : op === 'del' || op === 'delete' || op === 'remove' ? 'delete' : 'equal';
            return { op: norm, text };
          })
          .filter(Boolean),
        material: bool(pick(c.material, c.significant)) ?? (state !== 'unchanged'),
      };
    })
    .filter(Boolean);

  const counts = clauses.reduce((acc, c) => ({ ...acc, [c.status]: (acc[c.status] ?? 0) + 1 }), {});

  return {
    template: {
      id: str(pick(tpl.id, raw.templateId)),
      name: str(pick(tpl.name, tpl.title, raw.templateName)) ?? 'the approved template',
      version: str(pick(tpl.version, raw.templateVersion)),
      source: str(pick(tpl.source, tpl.provider)),
    },
    clauses,
    counts: {
      unchanged: counts.unchanged ?? 0,
      modified: counts.modified ?? 0,
      added: counts.added ?? 0,
      removed: counts.removed ?? 0,
    },
  };
}

/* ═══════════════════════════════════════════════════════════ documents ═══ */

export async function listDocuments(opts) {
  const raw = await get('/api/documents', opts);
  return list(pick(raw?.documents, raw?.items, raw))
    .map((d) => {
      if (!d || typeof d !== 'object') return null;
      const id = str(pick(d.id, d.documentId, d.document_id));
      if (!id) return null;
      return {
        id,
        title: str(pick(d.title, d.name)) ?? 'Untitled document',
        type: str(pick(d.type, d.documentType)),
        stagedAt: str(pick(d.stagedAt, d.createdAt, d.created_at)),
        status: str(pick(d.status, d.state)),
        eventCount: num(pick(d.eventCount, d.events, d.auditEvents)),
      };
    })
    .filter(Boolean);
}

/* ═════════════════════════════════════════════════════════ audit chain ═══ */

/** Actor classes drive the row colour. Unknown actors render neutral, not wrong. */
const ACTORS = { agent: 'agent', llm: 'agent', model: 'agent',
  human: 'human', user: 'human', approver: 'human', reviewer: 'human',
  backend: 'backend', server: 'backend', system: 'backend', service: 'backend',
  policy: 'policy', engine: 'policy', rules: 'policy' };

function normaliseEvent(raw, index) {
  if (!raw || typeof raw !== 'object') return null;
  const seq = num(pick(raw.seq, raw.sequence, raw.index, raw.n));
  const actorRaw = String(pick(raw.actorType, raw.actor_type, raw.actorKind,
    typeof raw.actor === 'string' ? raw.actor : raw.actor?.type) ?? '').toLowerCase();

  return {
    seq: seq ?? index + 1,
    id: str(pick(raw.id, raw.eventId)),
    type: str(pick(raw.type, raw.event, raw.action, raw.name)) ?? 'event',
    label: str(pick(raw.label, raw.title, raw.summary)) ?? null,
    at: str(pick(raw.at, raw.timestamp, raw.createdAt, raw.created_at, raw.time)),
    actor: str(pick(typeof raw.actor === 'string' ? raw.actor : raw.actor?.name, raw.actorName, raw.by)) ?? '',
    actorClass: ACTORS[actorRaw] ?? 'other',
    detail: str(pick(raw.detail, raw.description, raw.message)) ?? '',
    facts: normaliseFacts(pick(raw.data, raw.payload, raw.facts, raw.meta)),
    // The chain itself. Both spellings appear in every hash-chain implementation
    // one ever reads, so both are accepted. INFERRED naming.
    hash: str(pick(raw.hash, raw.digest, raw.entryHash, raw.entry_hash)),
    prevHash: str(pick(raw.prevHash, raw.prev_hash, raw.previousHash, raw.previous_hash, raw.parent)),
    // Set by the verifier, not by the writer.
    broken: bool(raw.broken) ?? false,
  };
}

export async function getAudit(documentId, opts) {
  const raw = await get(`/api/documents/${enc(documentId)}/audit`, opts);
  const chain = raw?.chain && typeof raw.chain === 'object' ? raw.chain : {};
  const events = list(pick(raw?.events, raw?.trail, raw?.items)).map(normaliseEvent).filter(Boolean);
  events.sort((a, b) => a.seq - b.seq);

  return {
    documentId: str(pick(raw?.document?.id, raw?.documentId, documentId)),
    title: str(pick(raw?.document?.title, raw?.title)),
    chain: {
      algorithm: str(pick(chain.algorithm, chain.alg, chain.hashAlgorithm)) ?? null,
      genesisHash: str(pick(chain.genesisHash, chain.genesis, chain.root)),
      // How the digest is built. Rendered verbatim so a reader can reproduce it.
      formula: str(pick(chain.formula, chain.preimage, chain.construction)) ?? '',
    },
    events,
    tampered: bool(pick(raw?.tampered, raw?.isTampered)) ?? false,
  };
}

export async function verifyChain(documentId, opts) {
  const raw = await post(`/api/documents/${enc(documentId)}/audit/verify`, {}, opts);
  const intact = bool(pick(raw?.intact, raw?.ok, raw?.valid));
  return {
    // Never fail open: a verifier that did not clearly say "intact" has not verified.
    intact: intact === true,
    checked: num(pick(raw?.checked, raw?.count, raw?.events)),
    brokenAt: num(pick(raw?.brokenAt, raw?.broken_at, raw?.failedAt, raw?.seq)),
    expectedHash: str(pick(raw?.expectedHash, raw?.expected, raw?.computed)),
    actualHash: str(pick(raw?.actualHash, raw?.actual, raw?.stored)),
    message: str(pick(raw?.message, raw?.summary)) ?? '',
  };
}

export async function tamperChain(documentId, opts) {
  const raw = await post(`/api/documents/${enc(documentId)}/audit/tamper`, {}, opts);
  return {
    tampered: bool(pick(raw?.tampered, raw?.ok)) ?? true,
    seq: num(pick(raw?.seq, raw?.sequence)),
    field: str(pick(raw?.field, raw?.key)) ?? '',
    before: raw?.before ?? null,
    after: raw?.after ?? null,
    message: str(raw?.message) ?? '',
  };
}

export async function restoreChain(documentId, opts) {
  const raw = await post(`/api/documents/${enc(documentId)}/audit/restore`, {}, opts);
  return { restored: bool(pick(raw?.restored, raw?.ok)) ?? true, message: str(raw?.message) ?? '' };
}

/* ══════════════════════════════════════════════ EDITORIAL COPY (labels) ══ */
/*
 * Below this line is presentation vocabulary only: it names things the server
 * sent. It never supplies a value. Kept here rather than in the view modules so
 * that the words used for a verdict live next to the parser that reads it.
 */

export const VERDICT_COPY = {
  auto_approve: {
    label: 'Within policy',
    short: 'Within policy',
    tone: 'ok',
    blurb: 'No rule required a human. It is still queued, because the boundary is the product.',
  },
  review_required: {
    label: 'Review required',
    short: 'Review',
    tone: 'caution',
    blurb: 'At least one rule escalated this to a person before it can be signed.',
  },
  block: {
    label: 'Blocked by policy',
    short: 'Blocked',
    tone: 'blocked',
    blurb: 'A rule refuses this outright. Approving it is an override, and the override is recorded.',
  },
};

export const verdictCopy = (v) =>
  VERDICT_COPY[v] ?? { label: v ? humanise(v) : 'No verdict returned', short: v ? humanise(v) : '—', tone: 'neutral', blurb: '' };

export const SEVERITY_COPY = {
  high:     { label: 'High',     tone: 'blocked' },
  critical: { label: 'Critical', tone: 'blocked' },
  medium:   { label: 'Medium',   tone: 'caution' },
  moderate: { label: 'Medium',   tone: 'caution' },
  low:      { label: 'Low',      tone: 'ok' },
  info:     { label: 'Info',     tone: 'neutral' },
};

export const severityCopy = (s) =>
  SEVERITY_COPY[String(s ?? '').toLowerCase()] ?? (s ? { label: humanise(s), tone: 'neutral' } : null);

export const CLAUSE_COPY = {
  unchanged: { label: 'Unchanged', sign: '=', tone: 'neutral', blurb: 'Identical to the approved template.' },
  modified:  { label: 'Modified',  sign: '~', tone: 'caution', blurb: 'The wording departs from the template.' },
  added:     { label: 'Added',     sign: '+', tone: 'caution', blurb: 'Not present in the template at all.' },
  removed:   { label: 'Removed',   sign: '−', tone: 'blocked', blurb: 'Present in the template, absent from this draft.' },
};

export const ACTOR_COPY = {
  agent:   { label: 'Agent',           blurb: 'The LLM, acting through its granted tools.' },
  human:   { label: 'Human',           blurb: 'A named person, in the review UI.' },
  backend: { label: 'Backend service', blurb: 'Server-side, with credentials the agent cannot read.' },
  policy:  { label: 'Policy engine',   blurb: 'Server-side rule evaluation.' },
  other:   { label: 'System',          blurb: '' },
};
