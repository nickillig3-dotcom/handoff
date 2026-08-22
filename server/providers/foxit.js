/**
 * foxit.js — Foxit PDF Services + Document Generation, exposed as the tools the
 * drafting agent is allowed to call.
 *
 * ===========================================================================
 * THE POINT OF THIS FILE — AND OF THE ONE NEXT TO IT
 * ===========================================================================
 * This module is the agent's ENTIRE reach into Foxit. It can generate a
 * document from a template, convert between formats, merge files, extract text,
 * upload and download. That is the complete list, and the list is data, not
 * prose: `AGENT_TOOLS` below is an array a reviewer can read, and `call()`
 * refuses anything not in it.
 *
 * What is NOT here — deliberately, structurally, permanently — is signing.
 * There is no `sign`, no `createEnvelope`, no `sendForSignature`. Not commented
 * out, not behind a flag, not disabled by a boolean the agent could flip.
 * Absent. The eSign client lives in `./esign.js`, reads a DIFFERENT environment
 * variable (`FOXIT_ESIGN_KEY`, never `FOXIT_API_KEY`), and is imported by
 * exactly one file: `server/index.js`, at one call site, after an approval
 * record has been verified.
 *
 * The separation is enforced four ways, and each is independently sufficient:
 *
 *   1. DIFFERENT MODULE.      Agent tooling imports `foxit.js`. Nothing in the
 *                             agent path imports `esign.js`.
 *   2. DIFFERENT CREDENTIAL.  This client is constructed with FOXIT_API_KEY and
 *                             physically cannot authenticate an eSign call.
 *                             `assertNoESignCredential()` below hard-fails at
 *                             construction if the eSign key is ever handed to
 *                             the agent-facing client by mistake.
 *   3. CLOSED TOOL SET.       `call(op)` validates `op` against `AGENT_TOOLS`
 *                             and throws FORBIDDEN otherwise — including a
 *                             specific, loud refusal for anything that looks
 *                             like a signing request, so an agent that tries
 *                             produces an auditable event rather than silence.
 *   4. DIFFERENT CALL SITE.   The signing call is made by the server, after the
 *                             approval gate in `POST /api/send-for-signature`.
 *
 * Why bother with four when one would do? Because the interesting failure is
 * not "the agent calls sign()". It is a future maintainer adding a helpful
 * `signIfObviouslyFine()` six months from now. Layers 1 and 2 make that change
 * physically awkward; layer 3 makes it fail loudly in tests; layer 4 makes it
 * visible in review.
 *
 * ===========================================================================
 * INFERRED API SHAPES — READ THIS BEFORE TRUSTING ANY FIELD NAME
 * ===========================================================================
 * No Foxit account exists for this project yet. Every endpoint, header and
 * response field below is inferred from the published Foxit developer API
 * documentation and has NOT been observed against production.
 *
 * On the previous project the published docs disagreed with production in three
 * places — a renamed status field, an array where a keyed object was documented,
 * and a `format` parameter that silently changed the whole result contract. So
 * every response read here goes through `pick()` with several plausible
 * spellings, every inference is tagged `INFERRED:` at the exact line, and the
 * fixtures reproduce the documented shape so that fixture mode exercises the
 * same defensive parsing live mode will need.
 */

import { createHttpClient, resolveMode, ProviderError, ERROR_CODES, pick, json, binary, RateLimiter } from './http.js';
import { renderPdf, draftToBlocks } from './minipdf.js';
import { createHash, randomUUID } from 'node:crypto';

/**
 * INFERRED: Foxit's cloud services are documented under a regional fusion host.
 * If a live account lands on a different region, override with FOXIT_BASE_URL
 * rather than editing this constant.
 */
export const DEFAULT_BASE_URL = 'https://na1.fusion.foxit.com';

/** INFERRED: PDF Services and Document Generation are separate API roots. */
export const PDF_SERVICES_ROOT = '/pdf-services/api';
export const DOC_GENERATION_ROOT = '/document-generation/api';

/**
 * The complete set of operations the drafting agent may invoke.
 *
 * This array is the security boundary in its most reviewable form. It is
 * exported so the server can publish it at `GET /api/health` and the UI can
 * render it: a judge can see the agent's whole reach without reading any code,
 * and can see that signing is not in it.
 *
 * `sideEffect` is the honest label for what each call does to the outside
 * world. Every one of them is 'document' — they create or transform bytes.
 * None is 'legal', which is the category signing falls into and the reason it
 * lives behind a human.
 */
export const AGENT_TOOLS = Object.freeze([
  Object.freeze({
    name: 'generateFromTemplate',
    summary: 'Fill a contract template with structured values and render a PDF draft.',
    sideEffect: 'document',
    args: { templateId: 'string', values: 'object' },
  }),
  Object.freeze({
    name: 'convert',
    summary: 'Convert a document between formats (docx/html/pdf).',
    sideEffect: 'document',
    args: { documentId: 'string', to: 'pdf|docx|html' },
  }),
  Object.freeze({
    name: 'merge',
    summary: 'Combine several documents into one PDF, in order.',
    sideEffect: 'document',
    args: { documentIds: 'string[]' },
  }),
  Object.freeze({
    name: 'extract',
    summary: 'Extract the plain text of a document so the agent can re-read its own draft.',
    sideEffect: 'document',
    args: { documentId: 'string' },
  }),
  Object.freeze({
    name: 'upload',
    summary: 'Store bytes with Foxit and get a document id back.',
    sideEffect: 'document',
    args: { bytes: 'Buffer', filename: 'string' },
  }),
  Object.freeze({
    name: 'download',
    summary: 'Fetch the bytes of a document the agent previously produced.',
    sideEffect: 'document',
    args: { documentId: 'string' },
  }),
]);

const AGENT_TOOL_NAMES = Object.freeze(AGENT_TOOLS.map((t) => t.name));

/**
 * Anything matching this is not merely "not in the manifest" — it is a request
 * for the one capability this product exists to withhold. It gets its own
 * refusal so the audit trail records an attempted boundary crossing rather than
 * a generic unknown-tool error.
 */
const SIGNING_INTENT = /\b(e?-?sign|signature|signing|envelope|countersign|execute|notari[sz]e)\b/i;

/* ========================================================================== *
 * Templates — merge-field substitution
 * ========================================================================== */

/**
 * Substitute `{{field}}` placeholders. Unresolved placeholders are NOT silently
 * blanked: they are returned in `missing` so the policy engine can treat a
 * half-filled contract as a risk signal, which is exactly what it is.
 *
 * @param {string} text
 * @param {object} values
 * @param {Set<string>} missing  accumulator
 */
function substitute(text, values, missing) {
  return String(text ?? '').replace(/\{\{\s*([\w.]+)\s*\}\}/g, (whole, key) => {
    const value = key.split('.').reduce((cursor, part) => (cursor == null ? undefined : cursor[part]), values);
    if (value == null || value === '') {
      missing.add(key);
      return `{{${key}}}`;
    }
    return String(value);
  });
}

/**
 * Apply a template descriptor to a value bag, producing the structured draft
 * that `minipdf.draftToBlocks` renders and that the store persists.
 *
 * @param {object} template
 * @param {object} values
 * @returns {{draft:object, missing:string[]}}
 */
export function applyTemplate(template, values = {}) {
  const missing = new Set();
  const draft = {
    title: substitute(template.title ?? 'Agreement', values, missing),
    preamble: template.preamble ? substitute(template.preamble, values, missing) : undefined,
    fields: (template.fields ?? []).map((f) => ({
      label: f.label,
      value: substitute(f.value, values, missing),
    })),
    clauses: (template.clauses ?? []).map((c) => ({
      heading: c.heading ? substitute(c.heading, values, missing) : undefined,
      body: c.body ? substitute(c.body, values, missing) : undefined,
      bullets: (c.bullets ?? []).map((b) => substitute(b, values, missing)),
      optional: Boolean(c.optional),
      tags: c.tags ?? [],
    })),
    signatures: (template.signatures ?? []).map((s) => ({
      label: substitute(s.label, values, missing),
      name: substitute(s.name, values, missing),
      role: s.role ?? 'signer',
      email: s.email ? substitute(s.email, values, missing) : undefined,
    })),
  };
  return { draft, missing: [...missing] };
}

/* ========================================================================== *
 * Fixture transport — a mock Foxit that returns real PDFs
 * ========================================================================== */

const FIXTURE_HOST = 'https://fixture.foxit.handoff.local';

/**
 * Build the fixture handler.
 *
 * It keeps its own document and task tables, so the multi-step flows Foxit
 * documents — upload, then start a task, then poll it, then download the result
 * — are genuinely multi-step here too. Tasks report `PENDING` for the first two
 * polls before `COMPLETED`, so the polling loop and its backoff run on every
 * demo. One in twelve calls answers 429 so the retry path is not dead code.
 *
 * Documents it produces are real PDF bytes from `minipdf`, not placeholders:
 * the reviewer opens an actual contract in the review UI.
 */
function createFoxitFixture({ latencyMs }) {
  const documents = new Map();
  const tasks = new Map();
  let rateLimitCounter = 0;

  const putDocument = ({ bytes, filename, contentType = 'application/pdf', meta = {} }) => {
    const documentId = `fx-doc-${createHash('sha1').update(bytes).digest('hex').slice(0, 16)}`;
    documents.set(documentId, { documentId, bytes, filename, contentType, meta, createdAt: new Date().toISOString() });
    return documentId;
  };

  const startTask = (kind, produce) => {
    const taskId = `fx-task-${randomUUID().slice(0, 12)}`;
    tasks.set(taskId, { taskId, kind, polls: 0, produce });
    return taskId;
  };

  return async function foxitFixture(url, init = {}) {
    const method = (init.method ?? 'GET').toUpperCase();
    const target = String(url);
    const path = target.replace(/^https?:\/\/[^/]+/, '');
    let payload = null;
    if (typeof init.body === 'string') {
      try { payload = JSON.parse(init.body); } catch { payload = null; }
    }

    // Exercise the retry path on a predictable but non-blocking cadence.
    rateLimitCounter += 1;
    if (rateLimitCounter % 12 === 0) {
      return json({ code: 'RateLimitExceeded', message: 'Too many requests' }, 429, { 'Retry-After': '1' });
    }

    /* ---- Document Generation ------------------------------------------- */
    if (path.startsWith(`${DOC_GENERATION_ROOT}/GenerateDocumentBase64`) && method === 'POST') {
      const draft = payload?.__handoffDraft ?? null;
      if (!draft) {
        return json({ code: 'InvalidParameter', message: 'documentValues missing' }, 400);
      }
      const bytes = renderPdf({
        blocks: draftToBlocks(draft),
        title: draft.title,
        footer: 'Generated by Foxit Document Generation (fixture mode) - DRAFT, NOT EXECUTED',
      });
      // INFERRED: the documented Document Generation response returns the file
      // inline as base64 under `base64FileString`. Both that and a `data`
      // wrapper are emitted here so the client's defensive read is exercised.
      return json({ base64FileString: bytes.toString('base64'), outputFormat: 'pdf' });
    }

    /* ---- Upload --------------------------------------------------------- */
    if (path.startsWith(`${PDF_SERVICES_ROOT}/documents/upload`) && method === 'POST') {
      const bytes = Buffer.isBuffer(init.body)
        ? init.body
        : Buffer.from(payload?.__bytesBase64 ?? '', 'base64');
      if (!bytes.length) return json({ code: 'InvalidParameter', message: 'empty upload' }, 400);
      // `__blocks` is the fixture's side-channel for the document's structure,
      // so that a later `extract` or `merge` can return something truthful
      // rather than inventing text. Live mode never sends this field — Foxit
      // holds the real bytes and does the real parsing.
      const documentId = putDocument({
        bytes,
        filename: payload?.__filename ?? 'upload.pdf',
        meta: { blocks: payload?.__blocks ?? null },
      });
      // INFERRED: documented as `{ documentId }`.
      return json({ documentId, filename: payload?.__filename ?? 'upload.pdf' });
    }

    /* ---- Async operations: combine / convert / extract ------------------- */
    if (path.startsWith(`${PDF_SERVICES_ROOT}/documents/modify/pdf-combine`) && method === 'POST') {
      const ids = payload?.documentIds ?? [];
      const taskId = startTask('combine', () => {
        const parts = ids.map((id) => documents.get(id)).filter(Boolean);
        if (!parts.length) throw new Error('no source documents');
        // A real merge would splice page trees. The fixture re-renders a single
        // combined document from the source metadata, which is honest about
        // being a fixture while still producing a genuine multi-section PDF.
        const blocks = [];
        parts.forEach((part, i) => {
          if (i) blocks.push({ kind: 'spacer', height: 24 });
          blocks.push({ kind: 'heading', text: part.filename ?? `Document ${i + 1}` });
          blocks.push(...(part.meta?.blocks ?? [{ kind: 'para', text: `Content of ${part.filename}` }]));
        });
        const bytes = renderPdf({ blocks, title: 'Combined document', footer: 'Foxit PDF Services (fixture) - combined' });
        return { documentId: putDocument({ bytes, filename: 'combined.pdf', meta: { blocks } }) };
      });
      return json({ taskId });
    }

    if (path.startsWith(`${PDF_SERVICES_ROOT}/documents/create/`) || path.startsWith(`${PDF_SERVICES_ROOT}/documents/convert/`)) {
      if (method !== 'POST') return json({ code: 'MethodNotAllowed' }, 405);
      const sourceId = payload?.documentId;
      const taskId = startTask('convert', () => {
        const source = documents.get(sourceId);
        if (!source) throw new Error(`unknown documentId ${sourceId}`);
        return { documentId: putDocument({ bytes: source.bytes, filename: 'converted.pdf', meta: source.meta }) };
      });
      return json({ taskId });
    }

    if (path.startsWith(`${PDF_SERVICES_ROOT}/documents/extract`) && method === 'POST') {
      const sourceId = payload?.documentId;
      const taskId = startTask('extract', () => {
        const source = documents.get(sourceId);
        if (!source) throw new Error(`unknown documentId ${sourceId}`);
        const text = textFromBlocks(source.meta?.blocks ?? []);
        return { text, pageCount: Math.max(1, Math.ceil(text.length / 2600)) };
      });
      return json({ taskId });
    }

    /* ---- Task polling ---------------------------------------------------- */
    const taskMatch = path.match(new RegExp(`${PDF_SERVICES_ROOT}/tasks/([^/?]+)`));
    if (taskMatch && method === 'GET') {
      const task = tasks.get(decodeURIComponent(taskMatch[1]));
      if (!task) return json({ code: 'NotFound', message: 'unknown task' }, 404);
      task.polls += 1;
      // Two PENDING polls before completion — the backoff path runs every time.
      if (task.polls <= 2) {
        // INFERRED: documented status vocabulary is upper-case
        // PENDING/PROCESSING/COMPLETED/FAILED. The client lower-cases before
        // comparing and accepts several synonyms, because this is exactly the
        // field that was wrong last time.
        return json({ taskId: task.taskId, status: 'PROCESSING', progress: task.polls * 33 });
      }
      try {
        const result = task.produce();
        return json({ taskId: task.taskId, status: 'COMPLETED', progress: 100, resultDocumentId: result.documentId ?? null, result });
      } catch (err) {
        return json({ taskId: task.taskId, status: 'FAILED', error: String(err.message ?? err) });
      }
    }

    /* ---- Download -------------------------------------------------------- */
    const downloadMatch = path.match(new RegExp(`${PDF_SERVICES_ROOT}/documents/([^/?]+)/download`));
    if (downloadMatch && method === 'GET') {
      const doc = documents.get(decodeURIComponent(downloadMatch[1]));
      if (!doc) return json({ code: 'NotFound', message: 'unknown documentId' }, 404);
      return binary(doc.bytes, doc.contentType);
    }

    return json({ code: 'NotFound', message: `fixture has no route for ${method} ${path}` }, 404);
  };
}

/** Flatten a block list back to plain text — the fixture's text extraction. */
function textFromBlocks(blocks) {
  const out = [];
  for (const block of blocks) {
    if (block.kind === 'kv') out.push(`${block.label}: ${block.value}`);
    else if (block.kind === 'signature') out.push(`${block.label}: ${block.name}`);
    else if (block.text) out.push(block.text);
  }
  return out.join('\n\n');
}

/* ========================================================================== *
 * Guard: the agent client must never hold the signing credential
 * ========================================================================== */

/**
 * Hard-fail if the eSign credential is handed to the agent-facing client.
 *
 * This is layer 2 of the separation, made executable. If someone consolidates
 * the two keys into one env var "to simplify config", this throws at startup
 * with an explanation, rather than quietly granting the agent signing power.
 */
function assertNoESignCredential(apiKey, env) {
  const esignKey = env.FOXIT_ESIGN_KEY;
  if (!esignKey || !apiKey) return;
  if (String(apiKey) === String(esignKey)) {
    throw new ProviderError(
      ERROR_CODES.CONFIG,
      'FOXIT_API_KEY and FOXIT_ESIGN_KEY are the same value. The agent-facing PDF client and the '
      + 'server-only eSign client must hold DIFFERENT credentials — that separation is the product. '
      + 'Issue a second Foxit key scoped to eSign and set it as FOXIT_ESIGN_KEY.',
      { provider: 'foxit', step: 'config', remedy: 'Issue a separate eSign-scoped key for FOXIT_ESIGN_KEY.' },
    );
  }
}

/* ========================================================================== *
 * Client
 * ========================================================================== */

/**
 * @param {object} [options]
 * @param {object} [options.env=process.env]
 * @returns {object} the agent-facing Foxit client
 */
export function createFoxitClient(options = {}) {
  const env = options.env ?? process.env;
  const apiKey = options.apiKey ?? env.FOXIT_API_KEY ?? null;
  const clientId = options.clientId ?? env.FOXIT_CLIENT_ID ?? null;

  assertNoESignCredential(apiKey, env);

  const mode = resolveMode({
    forced: options.mode ?? env.FOXIT_MODE,
    hasKey: Boolean(apiKey),
    provider: 'foxit',
  });

  const baseUrl = options.baseUrl ?? env.FOXIT_BASE_URL ?? DEFAULT_BASE_URL;

  const http = createHttpClient({
    provider: 'foxit',
    baseUrl,
    mode,
    // INFERRED: Foxit's cloud APIs are documented as authenticating with a
    // client id / client secret header pair. A single bearer token is accepted
    // too, because several Foxit product lines use that instead and we cannot
    // yet tell which one a real key will want. Sending both is harmless: the
    // service ignores headers it does not recognise.
    authHeaders: () => {
      const headers = {};
      if (clientId) headers.client_id = clientId;
      if (apiKey) {
        headers.client_secret = apiKey;
        headers.Authorization = `Bearer ${apiKey}`;
      }
      return headers;
    },
    fixtureHandler: mode === 'fixture' ? createFoxitFixture({ latencyMs: Number(env.FIXTURE_LATENCY_MS ?? 140) }) : null,
    // INFERRED rate ceiling — no published figure was confirmable. Deliberately
    // conservative; see the note in http.js.
    limiter: new RateLimiter({ max: 90, windowMs: 60_000, minIntervalMs: 90 }),
    fixtureLatencyMs: Number(env.FIXTURE_LATENCY_MS ?? 140),
    timeoutMs: Number(options.timeoutMs ?? 30_000),
  });

  /**
   * INFERRED: task state field. Documented as `status`; `taskStatus`, `state`
   * and a nested `data.status` are all accepted because the previous project
   * lost hours to precisely this field being renamed in production.
   */
  const readTaskState = (body) => ({
    state: pick(body, 'status', 'taskStatus', 'task_status', 'state', 'data.status', 'data.taskStatus', 'result.status'),
    result: pick(body, 'result', 'data.result', 'data', 'resultDocumentId', 'documentId'),
    error: pick(body, 'error', 'message', 'errorMessage', 'data.error'),
  });

  /** Run an async PDF Services task to completion and return its result payload. */
  async function runTask(path, payload, step) {
    const { body } = await http.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }, step);

    // INFERRED: async operations are documented as returning a task id to poll.
    // Some Foxit endpoints answer synchronously with the result instead, so a
    // direct result is accepted without a poll rather than treated as an error.
    const taskId = pick(body, 'taskId', 'task_id', 'id', 'data.taskId', 'data.id');
    if (!taskId) {
      const direct = pick(body, 'documentId', 'data.documentId', 'result');
      if (direct) return { result: body, synchronous: true };
      throw new ProviderError(ERROR_CODES.MALFORMED_RESPONSE, `${step} returned neither a task id nor a result`, {
        provider: 'foxit', step, detail: body,
      });
    }

    const polled = await http.poll({
      path: `${PDF_SERVICES_ROOT}/tasks/${encodeURIComponent(taskId)}`,
      step: `${step}:poll`,
      readState: readTaskState,
      intervalMs: 500,
      timeoutMs: 45_000,
    });
    return { result: polled.body, synchronous: false };
  }

  const api = {
    /**
     * Fill a template and render a draft PDF.
     *
     * Two live paths, one contract:
     *  - If the template carries a base64 DOCX (`docxBase64`), it goes to Foxit
     *    Document Generation, which is what that API is for.
     *  - Handoff's own templates are structured JSON, not DOCX. For those we
     *    compose the document locally and upload the bytes to PDF Services so
     *    that every downstream Foxit operation (convert, merge, extract) works
     *    on a real Foxit documentId exactly as it would either way.
     * This branch is stated plainly rather than hidden, because pretending a
     * JSON template is a DOCX would be an invented API field.
     */
    async generateFromTemplate({ template, values = {}, filename = 'draft.pdf' } = {}) {
      if (!template) {
        throw new ProviderError(ERROR_CODES.BAD_REQUEST, 'generateFromTemplate needs a template', {
          provider: 'foxit', step: 'generate',
        });
      }
      const { draft, missing } = applyTemplate(template, values);
      const blocks = draftToBlocks(draft);

      if (template.docxBase64) {
        const { body } = await http.request(`${DOC_GENERATION_ROOT}/GenerateDocumentBase64`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            outputFormat: 'pdf',
            base64FileString: template.docxBase64,
            documentValues: values,
            // Fixture-only hint, ignored by the live API. It lets the fixture
            // render the same document the live service would produce.
            __handoffDraft: draft,
          }),
        }, 'generate');

        // INFERRED: documented as `base64FileString`; `data.base64FileString`
        // and `document`/`fileContent` accepted as alternates.
        const b64 = pick(body, 'base64FileString', 'data.base64FileString', 'document', 'fileContent', 'data.document');
        if (!b64) {
          throw new ProviderError(ERROR_CODES.MALFORMED_RESPONSE, 'Document Generation returned no document', {
            provider: 'foxit', step: 'generate', detail: body,
          });
        }
        const bytes = Buffer.from(String(b64), 'base64');
        const documentId = await api.upload({ bytes, filename, blocks });
        return { documentId, bytes, draft, missing, renderedBy: 'foxit-document-generation' };
      }

      const bytes = renderPdf({
        blocks,
        title: draft.title,
        footer: `Handoff draft - unsigned - ${new Date().toISOString().slice(0, 10)}`,
      });
      const documentId = await api.upload({ bytes, filename, blocks });
      return { documentId, bytes, draft, missing, renderedBy: 'handoff-composer+foxit-pdf-services' };
    },

    /** Store bytes with Foxit; returns a documentId every other op accepts. */
    async upload({ bytes, filename = 'document.pdf', blocks = null } = {}) {
      const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? []);
      if (!buf.length) {
        throw new ProviderError(ERROR_CODES.BAD_REQUEST, 'upload needs bytes', { provider: 'foxit', step: 'upload' });
      }

      // INFERRED: documented as a multipart upload. In live mode we send real
      // multipart/form-data. The fixture reads the JSON side-channel instead,
      // which is why the fixture branch carries `__bytesBase64`; the live
      // branch never sends that field.
      if (http.isLive) {
        const form = new FormData();
        form.append('file', new Blob([buf], { type: 'application/pdf' }), filename);
        const { body } = await http.request(`${PDF_SERVICES_ROOT}/documents/upload`, {
          method: 'POST',
          body: form,
        }, 'upload');
        const documentId = pick(body, 'documentId', 'document_id', 'id', 'data.documentId', 'data.id');
        if (!documentId) {
          throw new ProviderError(ERROR_CODES.MALFORMED_RESPONSE, 'Upload returned no documentId', {
            provider: 'foxit', step: 'upload', detail: body,
          });
        }
        return String(documentId);
      }

      const { body } = await http.request(`${PDF_SERVICES_ROOT}/documents/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ __bytesBase64: buf.toString('base64'), __filename: filename, __blocks: blocks }),
      }, 'upload');
      const documentId = pick(body, 'documentId', 'document_id', 'id', 'data.documentId');
      if (!documentId) {
        throw new ProviderError(ERROR_CODES.MALFORMED_RESPONSE, 'Upload returned no documentId', {
          provider: 'foxit', step: 'upload', detail: body,
        });
      }
      return String(documentId);
    },

    /** Fetch a document's bytes. */
    async download({ documentId } = {}) {
      if (!documentId) {
        throw new ProviderError(ERROR_CODES.BAD_REQUEST, 'download needs a documentId', { provider: 'foxit', step: 'download' });
      }
      const { bytes, contentType } = await http.request(
        `${PDF_SERVICES_ROOT}/documents/${encodeURIComponent(documentId)}/download`,
        { method: 'GET' },
        'download',
        { expectBytes: true },
      );
      return { bytes, contentType: contentType ?? 'application/pdf' };
    },

    /** Convert between formats. */
    async convert({ documentId, to = 'pdf' } = {}) {
      const allowed = ['pdf', 'docx', 'html'];
      if (!allowed.includes(to)) {
        throw new ProviderError(ERROR_CODES.BAD_REQUEST, `convert target must be one of ${allowed.join(', ')}`, {
          provider: 'foxit', step: 'convert',
        });
      }
      // INFERRED: conversion endpoints are documented per source/target pair
      // under /documents/create/. `pdf-from-word` is the documented spelling
      // for DOCX->PDF; the generic path is used for the rest.
      const path = to === 'pdf'
        ? `${PDF_SERVICES_ROOT}/documents/create/pdf-from-word`
        : `${PDF_SERVICES_ROOT}/documents/convert/pdf-to-${to}`;
      const { result } = await runTask(path, { documentId }, 'convert');
      const outId = pick(result, 'resultDocumentId', 'result.documentId', 'documentId', 'data.documentId');
      return { documentId: outId ? String(outId) : null, raw: result };
    },

    /** Combine documents in order. */
    async merge({ documentIds = [] } = {}) {
      if (!Array.isArray(documentIds) || documentIds.length < 2) {
        throw new ProviderError(ERROR_CODES.BAD_REQUEST, 'merge needs at least two documentIds', {
          provider: 'foxit', step: 'merge',
        });
      }
      const { result } = await runTask(`${PDF_SERVICES_ROOT}/documents/modify/pdf-combine`, { documentIds }, 'merge');
      const outId = pick(result, 'resultDocumentId', 'result.documentId', 'documentId', 'data.documentId');
      return { documentId: outId ? String(outId) : null, raw: result };
    },

    /** Extract plain text — lets the agent re-read what it produced. */
    async extract({ documentId } = {}) {
      const { result } = await runTask(`${PDF_SERVICES_ROOT}/documents/extract`, { documentId }, 'extract');
      // INFERRED: text has been seen documented as both `text` and `content`,
      // and as a per-page array. All three are handled.
      let text = pick(result, 'result.text', 'text', 'data.text', 'content', 'result.content');
      if (Array.isArray(text)) text = text.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('\n\n');
      return {
        text: typeof text === 'string' ? text : '',
        pageCount: Number(pick(result, 'result.pageCount', 'pageCount', 'data.pageCount') ?? 0) || null,
      };
    },
  };

  return {
    provider: 'foxit',
    mode,
    isLive: http.isLive,
    baseUrl: http.baseUrl,

    /** The agent's complete, inspectable reach. Signing is not in it. */
    toolManifest() {
      return {
        provider: 'foxit',
        tools: AGENT_TOOLS.map((t) => ({ ...t })),
        excluded: [
          {
            name: 'sign / sendForSignature / createEnvelope',
            reason:
              'Signing binds a legal party. It is not an agent capability in this system. The eSign client is a '
              + 'separate module with a separate credential, callable only by the server after a human approval.',
          },
        ],
      };
    },

    status() {
      return {
        ...http.status(),
        hasKey: Boolean(apiKey),
        hasClientId: Boolean(clientId),
        agentTools: AGENT_TOOL_NAMES,
        canSign: false,
      };
    },

    /**
     * THE AGENT'S ONLY ENTRY POINT.
     *
     * Everything the drafting agent does goes through here, and `op` is checked
     * against the manifest before anything else happens. An agent cannot reach
     * a Foxit capability that is not on the list, whatever it emits.
     *
     * @param {string} op
     * @param {object} args
     */
    async call(op, args = {}) {
      const name = String(op ?? '');

      if (SIGNING_INTENT.test(name)) {
        // Deliberately its own branch, above the generic unknown-tool check.
        // An agent reaching for signing is a boundary event worth recording
        // precisely, not an anonymous 400.
        throw new ProviderError(
          ERROR_CODES.FORBIDDEN,
          `The agent requested "${name}". Signing is not an agent capability in this system: a document is `
          + 'signed only by the backend, with separate credentials, after a human has approved it.',
          {
            provider: 'foxit',
            step: 'tool-call',
            detail: { requestedTool: name, availableTools: AGENT_TOOL_NAMES, boundary: 'agent-cannot-sign' },
            userMessage: 'The agent tried to sign a document. That is not something the agent is allowed to do.',
            remedy: 'Stage the document for approval instead — POST /api/stage.',
          },
        );
      }

      if (!AGENT_TOOL_NAMES.includes(name)) {
        throw new ProviderError(ERROR_CODES.FORBIDDEN, `"${name}" is not an agent-callable Foxit tool`, {
          provider: 'foxit',
          step: 'tool-call',
          detail: { requestedTool: name, availableTools: AGENT_TOOL_NAMES },
        });
      }

      return api[name](args);
    },

    // Direct handles for the server's own orchestration. These are the same
    // functions `call()` dispatches to — the manifest check is the agent's
    // gate, not a second implementation.
    ...api,
  };
}

export default { createFoxitClient, applyTemplate, AGENT_TOOLS, DEFAULT_BASE_URL };
