/**
 * http.js — the shared transport every Handoff provider is built on.
 *
 * ---------------------------------------------------------------------------
 * TWO MODES, ONE CODE PATH
 * ---------------------------------------------------------------------------
 * Handoff talks to four vendors (Foxit PDF Services, Foxit eSign, Nutrient DWS,
 * Doctavian) plus Xano. No account exists for any of them yet, so every one of
 * them has to run today, from a fresh clone, with no keys — and has to run
 * against the real endpoint the moment a key appears, without a second
 * implementation drifting out of sync behind it.
 *
 * The switch therefore lives at the TRANSPORT layer and nowhere else. A
 * provider builds its request the same way in both modes; `createHttpClient`
 * decides only which function the bytes are handed to:
 *
 *      live mode     ->  globalThis.fetch
 *      fixture mode  ->  the provider's own fixture handler, which accepts the
 *                        same (url, init) arguments and returns a real
 *                        `Response` with realistic status, headers and body
 *
 * Everything above that line runs identically either way: auth header
 * assembly, the sliding-window rate limiter, retry-with-backoff on 429 and 5xx,
 * request timeouts, JSON and binary body reading, task polling, response
 * parsing and the typed error taxonomy. A bug in the polling loop or the
 * retry logic surfaces on a laptop with zero credentials, not on stage.
 *
 * Fixture handlers deliberately return non-trivial behaviour — multipart task
 * flows answer `pending` for the first polls before `completed`, and some
 * return 429 once — so the paths that only matter in production are exercised
 * on every single demo run.
 *
 * ---------------------------------------------------------------------------
 * INFERRED SHAPES
 * ---------------------------------------------------------------------------
 * A hard-won lesson from the previous build: published vendor documentation
 * disagreed with production in three places — a differently-named status field,
 * an array where the docs showed a keyed object, and a `format` parameter that
 * silently changed the whole result contract. None of Handoff's four vendors
 * has been observed live yet, so EVERY response shape in this codebase is
 * inferred from documentation.
 *
 * Two rules follow, and they are enforced throughout:
 *   1. Where a shape is inferred rather than observed, there is a comment
 *      saying so AT THAT EXACT SPOT, marked `INFERRED:`.
 *   2. Parsing is defensive. `pick()` below reads several plausible spellings
 *      of a field rather than betting the demo on one. Adding a spelling when
 *      the live API disagrees is a one-line change in one place.
 */

/* ========================================================================== *
 * Error taxonomy
 * ========================================================================== */

/** Every failure in every provider surfaces as one of these. */
export const ERROR_CODES = {
  CONFIG: 'CONFIG',
  DISABLED: 'DISABLED',
  AUTH_FAILED: 'AUTH_FAILED',
  FORBIDDEN: 'FORBIDDEN',
  QUOTA_EXHAUSTED: 'QUOTA_EXHAUSTED',
  RATE_LIMITED: 'RATE_LIMITED',
  BAD_REQUEST: 'BAD_REQUEST',
  NOT_FOUND: 'NOT_FOUND',
  UNSUPPORTED_MEDIA: 'UNSUPPORTED_MEDIA',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  TASK_FAILED: 'TASK_FAILED',
  TIMEOUT: 'TIMEOUT',
  NETWORK: 'NETWORK',
  SERVER_ERROR: 'SERVER_ERROR',
  MALFORMED_RESPONSE: 'MALFORMED_RESPONSE',
};

/**
 * Copy a UI can render directly. `%s` is replaced with the provider label, so
 * one table serves five integrations without five near-identical strings.
 */
const ERROR_COPY = {
  CONFIG: 'The %s integration is misconfigured.',
  DISABLED: 'The %s integration is switched off in this deployment.',
  AUTH_FAILED: 'The %s credentials were rejected.',
  FORBIDDEN: 'This operation is not permitted against %s.',
  QUOTA_EXHAUSTED: 'The %s account has no quota left.',
  RATE_LIMITED: 'Too many requests to %s right now.',
  BAD_REQUEST: '%s rejected the request.',
  NOT_FOUND: '%s could not find that resource.',
  UNSUPPORTED_MEDIA: '%s cannot process that file type.',
  PAYLOAD_TOO_LARGE: 'That document is too large for %s.',
  TASK_FAILED: 'The %s job failed.',
  TIMEOUT: 'The %s request took too long to come back.',
  NETWORK: 'Could not reach %s.',
  SERVER_ERROR: '%s returned a server error.',
  MALFORMED_RESPONSE: '%s returned a response this client could not read.',
};

/**
 * A typed provider failure.
 *
 * @property {string}       code       one of ERROR_CODES
 * @property {string}       provider   which integration failed
 * @property {number|null}  status     HTTP status, when the failure was a response
 * @property {string}       step       which stage of the flow failed
 * @property {boolean}      retryable  whether retrying the same call could succeed
 * @property {string}       userMessage safe copy for an end user
 * @property {string|null}  remedy     the one concrete action that clears it
 * @property {string|null}  vendorCode the vendor's own error code, when present
 */
export class ProviderError extends Error {
  constructor(code, message, opts = {}) {
    super(message);
    this.name = 'ProviderError';
    this.code = code in ERROR_CODES ? code : ERROR_CODES.MALFORMED_RESPONSE;
    this.provider = opts.provider ?? 'the service';
    this.status = opts.status ?? null;
    this.step = opts.step ?? null;
    this.detail = opts.detail ?? null;
    this.retryable = Boolean(opts.retryable);
    this.vendorCode = opts.vendorCode ?? null;
    this.remedy = opts.remedy ?? null;
    this.userMessage =
      opts.userMessage
      ?? (ERROR_COPY[this.code] ?? ERROR_COPY.MALFORMED_RESPONSE).replace('%s', label(this.provider));
    if (opts.cause) this.cause = opts.cause;
  }

  /** Serialisable form for an HTTP error response. */
  toJSON() {
    return {
      error: this.code,
      provider: this.provider,
      message: this.userMessage,
      remedy: this.remedy,
      detail: this.detail,
      step: this.step,
      status: this.status,
      vendorCode: this.vendorCode,
      retryable: this.retryable,
    };
  }
}

const PROVIDER_LABELS = {
  foxit: 'Foxit PDF Services',
  'foxit-esign': 'Foxit eSign',
  nutrient: 'Nutrient DWS',
  doctavian: 'Doctavian',
  xano: 'Xano',
};

function label(provider) {
  return PROVIDER_LABELS[provider] ?? provider;
}

/* ========================================================================== *
 * Small utilities
 * ========================================================================== */

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

/** Build a JSON `Response` — used constantly by fixture handlers. */
export function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

/** Build a binary `Response` — fixture handlers returning real PDF bytes. */
export function binary(bytes, contentType = 'application/pdf', status = 200, headers = {}) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  return new Response(buf, {
    status,
    headers: { 'Content-Type': contentType, 'Content-Length': String(buf.length), ...headers },
  });
}

/**
 * Defensive field read: the first non-nullish value found at any of the given
 * dotted paths.
 *
 * This is the direct answer to "the docs said `result`, production said `data`".
 * Rather than betting on one spelling, a provider lists every plausible one and
 * takes what it finds. When the live API turns out to disagree, the fix is
 * adding a path to an array — not rewriting a parser under time pressure.
 *
 *   pick(body, 'data.documentId', 'documentId', 'id')
 *
 * @param {any} source
 * @param {...string} paths
 * @returns {any}
 */
export function pick(source, ...paths) {
  for (const path of paths.flat()) {
    let cursor = source;
    let ok = true;
    for (const key of String(path).split('.')) {
      if (cursor == null || typeof cursor !== 'object') { ok = false; break; }
      cursor = cursor[key];
    }
    if (ok && cursor != null) return cursor;
  }
  return undefined;
}

/**
 * Normalise "a list of things" out of a response.
 *
 * The other half of the same lesson: the docs showed a keyed object, production
 * returned an array. Both are accepted here, along with the common wrappers
 * (`items`, `data`, `results`, `records`, `entries`), so a provider never has to
 * care which of the five it got.
 */
export function asList(value) {
  if (value == null) return [];
  if (Array.isArray(value)) return value;
  if (typeof value === 'object') {
    for (const key of ['items', 'data', 'results', 'records', 'entries', 'list']) {
      if (Array.isArray(value[key])) return value[key];
    }
    // A keyed object of records — take the values, preserving the key as `id`
    // when the record does not carry one.
    const values = Object.entries(value)
      .filter(([, v]) => v && typeof v === 'object')
      .map(([k, v]) => (v.id == null ? { id: k, ...v } : v));
    if (values.length) return values;
  }
  return [];
}

/** Resolve a mode without a forked implementation behind it. */
export function resolveMode({ forced, hasKey, provider = 'the service', requiresKey = true } = {}) {
  const want = String(forced ?? '').trim().toLowerCase();
  if (want === 'live' || want === 'fixture') {
    if (want === 'live' && requiresKey && !hasKey) {
      throw new ProviderError(ERROR_CODES.CONFIG, `${label(provider)} live mode requires credentials`, {
        provider,
        step: 'config',
        remedy: `Set the ${label(provider)} credentials in .env, or unset the forced mode to fall back to fixtures.`,
      });
    }
    return want;
  }
  return hasKey ? 'live' : 'fixture';
}

/* ========================================================================== *
 * Rate limiting
 * ========================================================================== */

/**
 * Sliding-window limiter, shared by every call a client makes.
 *
 * Handoff's per-provider ceilings are conservative guesses — no account exists
 * to observe a real one against, and the published figures are not consistent
 * between vendors. Guessing low is free: the demo makes a handful of calls.
 * Guessing high and being wrong costs a 429 storm in front of a judge.
 */
export class RateLimiter {
  constructor({ max = 120, windowMs = 60_000, minIntervalMs = 120 } = {}) {
    this.max = max;
    this.windowMs = windowMs;
    this.minIntervalMs = minIntervalMs;
    this.hits = [];
    this.lastAt = 0;
  }

  async acquire() {
    for (;;) {
      const now = Date.now();
      this.hits = this.hits.filter((t) => now - t < this.windowMs);

      const sinceLast = now - this.lastAt;
      if (sinceLast < this.minIntervalMs) {
        await sleep(this.minIntervalMs - sinceLast);
        continue;
      }
      if (this.hits.length >= this.max) {
        await sleep(Math.max(this.windowMs - (now - this.hits[0]) + 5, 50));
        continue;
      }
      this.hits.push(now);
      this.lastAt = now;
      return;
    }
  }

  remaining() {
    const now = Date.now();
    this.hits = this.hits.filter((t) => now - t < this.windowMs);
    return Math.max(0, this.max - this.hits.length);
  }
}

/* ========================================================================== *
 * The client
 * ========================================================================== */

/** Exponential backoff with jitter, capped. */
function retryDelay(attempt) {
  const base = Math.min(400 * 2 ** (attempt - 1), 4_000);
  return base + Math.floor(Math.random() * 150);
}

/**
 * Map a non-OK response onto the typed taxonomy.
 *
 * INFERRED: none of these vendors' error envelopes has been observed. The
 * status-code mapping is reliable (it is HTTP), but the *body* fields carrying
 * the vendor's own message and code are guesses, so every plausible spelling is
 * read via `pick`. A provider can refine this with its own `mapError` hook.
 */
async function defaultMapError(res, step, provider) {
  let body = null;
  let text = '';
  try {
    text = await res.text();
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }

  const vendorMessage = pick(
    body,
    'message', 'error_message', 'errorMessage', 'error.message', 'error_description',
    'detail', 'details', 'error', 'title', 'reason', 'msg',
  );
  const vendorCode = pick(
    body,
    'code', 'error_code', 'errorCode', 'error.code', 'status_code', 'statusCode', 'type',
  );

  const status = res.status;
  const detail = {
    vendorMessage: typeof vendorMessage === 'string' ? vendorMessage : undefined,
    body: body ?? (text ? text.slice(0, 400) : undefined),
  };
  const common = {
    provider,
    status,
    step,
    detail,
    vendorCode: vendorCode == null ? null : String(vendorCode),
  };

  if (status === 401) {
    return new ProviderError(ERROR_CODES.AUTH_FAILED, `${label(provider)} rejected the credentials`, {
      ...common,
      remedy: `Check the ${label(provider)} credentials in .env, then restart the server.`,
    });
  }
  if (status === 403) {
    // 403 is ambiguous across these vendors: expired trial, missing scope, or a
    // genuine permission denial. Quota exhaustion is the one an operator will
    // actually hit, so it is called out in the remedy rather than buried.
    return new ProviderError(ERROR_CODES.FORBIDDEN, `${label(provider)} refused the operation`, {
      ...common,
      remedy: `Confirm the ${label(provider)} plan covers this operation and the key has the right scope.`,
    });
  }
  if (status === 404) {
    return new ProviderError(ERROR_CODES.NOT_FOUND, `${label(provider)} returned 404 for ${step}`, common);
  }
  if (status === 413) {
    return new ProviderError(ERROR_CODES.PAYLOAD_TOO_LARGE, `${label(provider)} rejected the payload size`, common);
  }
  if (status === 415) {
    return new ProviderError(ERROR_CODES.UNSUPPORTED_MEDIA, `${label(provider)} rejected the media type`, common);
  }
  if (status === 429) {
    return new ProviderError(ERROR_CODES.RATE_LIMITED, `${label(provider)} rate limit hit`, {
      ...common,
      retryable: true,
      remedy: 'Wait a few seconds and retry — the client already backs off automatically.',
    });
  }
  if (status === 402 || /quota|credit|insufficient|exceeded/i.test(String(vendorMessage ?? ''))) {
    return new ProviderError(ERROR_CODES.QUOTA_EXHAUSTED, `${label(provider)} reports no quota left`, {
      ...common,
      remedy: `Top up the ${label(provider)} account, or unset its key to fall back to fixture mode and keep demoing.`,
    });
  }
  if (status >= 500) {
    return new ProviderError(ERROR_CODES.SERVER_ERROR, `${label(provider)} returned ${status}`, {
      ...common,
      retryable: true,
    });
  }
  return new ProviderError(ERROR_CODES.BAD_REQUEST, `${label(provider)} rejected the request (${status})`, common);
}

/**
 * Build a provider client.
 *
 * @param {object}   opts
 * @param {string}   opts.provider          key into PROVIDER_LABELS
 * @param {string}   opts.baseUrl
 * @param {string}   opts.mode              'live' | 'fixture'
 * @param {Function} [opts.authHeaders]     () => object, merged into every request
 * @param {Function} [opts.fixtureHandler]  (url, init) => Response | {status, body}
 * @param {Function} [opts.mapError]        (res, step, provider) => ProviderError
 * @param {RateLimiter} [opts.limiter]
 * @param {number}   [opts.timeoutMs=25000]
 * @param {number}   [opts.maxRetries=3]
 * @param {number}   [opts.fixtureLatencyMs=140]
 */
export function createHttpClient(opts) {
  const {
    provider,
    baseUrl = '',
    mode,
    authHeaders = () => ({}),
    fixtureHandler = null,
    mapError = defaultMapError,
    timeoutMs = 25_000,
    maxRetries = 3,
    fixtureLatencyMs = 140,
  } = opts;

  const limiter = opts.limiter ?? new RateLimiter();
  const root = String(baseUrl).replace(/\/+$/, '');

  if (mode === 'fixture' && !fixtureHandler) {
    throw new ProviderError(ERROR_CODES.CONFIG, `${label(provider)} has no fixture handler`, {
      provider,
      step: 'config',
    });
  }

  /**
   * The one place the two modes diverge. Note that `fixtureHandler` is called
   * with exactly the arguments `fetch` receives and must return exactly what
   * `fetch` returns, so nothing downstream can tell them apart.
   */
  const transport = async (url, init) => {
    if (mode === 'live') return globalThis.fetch(url, init);
    await sleep(fixtureLatencyMs);
    const result = await fixtureHandler(url, init);
    if (result instanceof Response) return result;
    // Convenience: a handler may return a plain descriptor instead.
    return json(result?.body ?? result ?? {}, result?.status ?? 200, result?.headers ?? {});
  };

  /**
   * Perform one logical request, with retries.
   *
   * @param {string} path      absolute URL, or a path appended to baseUrl
   * @param {object} init      fetch init
   * @param {string} step      stage name, carried into any error for diagnosis
   * @param {object} [options]
   * @param {boolean} [options.expectBytes=false]  read the body as bytes
   * @param {boolean} [options.expectJson=true]
   * @param {boolean} [options.skipAuth=false]     e.g. a presigned upload URL
   * @param {number}  [options.deadline]           absolute ms timestamp
   */
  async function request(path, init = {}, step = 'request', options = {}) {
    const {
      expectBytes = false,
      expectJson = true,
      skipAuth = false,
      deadline = null,
    } = options;

    const url = /^https?:\/\//i.test(path) ? path : `${root}${path.startsWith('/') ? '' : '/'}${path}`;
    let attempt = 0;
    let lastError = null;

    for (;;) {
      attempt += 1;
      if (deadline && Date.now() >= deadline) {
        throw new ProviderError(ERROR_CODES.TIMEOUT, `${step} exceeded its time budget`, { provider, step });
      }
      await limiter.acquire();

      const headers = { ...(init.headers ?? {}) };
      if (!skipAuth) Object.assign(headers, authHeaders());

      let res;
      try {
        res = await transport(url, {
          ...init,
          headers,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        if (err instanceof ProviderError) {
          lastError = err;
        } else if (err?.name === 'AbortError' || err?.name === 'TimeoutError') {
          lastError = new ProviderError(ERROR_CODES.TIMEOUT, `${step} timed out after ${timeoutMs}ms`, {
            provider, step, retryable: true, cause: err,
          });
        } else {
          lastError = new ProviderError(ERROR_CODES.NETWORK, `${step} failed: ${err?.message ?? err}`, {
            provider,
            step,
            retryable: true,
            cause: err,
            remedy: `Check network access to ${root || label(provider)}.`,
          });
        }
        if (lastError.retryable && attempt <= maxRetries) {
          await sleep(retryDelay(attempt));
          continue;
        }
        throw lastError;
      }

      if (res.ok) {
        if (expectBytes) {
          const bytes = Buffer.from(await res.arrayBuffer());
          return { res, body: null, bytes, contentType: res.headers?.get?.('content-type') ?? null };
        }
        if (!expectJson) return { res, body: null, bytes: null };

        const text = await res.text();
        if (!text) return { res, body: null, bytes: null };
        try {
          return { res, body: JSON.parse(text), bytes: null };
        } catch (err) {
          throw new ProviderError(ERROR_CODES.MALFORMED_RESPONSE, `${step} returned unreadable JSON`, {
            provider, step, status: res.status, detail: { snippet: text.slice(0, 300) }, cause: err,
          });
        }
      }

      const mapped = await mapError(res, step, provider);
      if (mapped.retryable && attempt <= maxRetries) {
        const retryAfter = Number(res.headers?.get?.('retry-after'));
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : retryDelay(attempt));
        continue;
      }
      throw mapped;
    }
  }

  /**
   * Poll an asynchronous job until it terminates.
   *
   * INFERRED: the terminal-state vocabulary differs across these vendors and
   * none has been observed. `readState` is supplied by the caller and is
   * expected to be equally forgiving. The state sets below cover every spelling
   * seen in the four published API references, lower-cased.
   */
  async function poll({
    path,
    step = 'poll',
    readState,
    intervalMs = 600,
    backoff = 1.5,
    maxIntervalMs = 3_000,
    timeoutMs: budget = 60_000,
    maxPolls = 120,
  }) {
    const deadline = Date.now() + budget;
    let wait = intervalMs;
    let polls = 0;

    for (;;) {
      await sleep(wait);
      polls += 1;
      if (polls > maxPolls) {
        throw new ProviderError(ERROR_CODES.TIMEOUT, `${step} gave up after ${maxPolls} polls`, { provider, step });
      }

      const { body } = await request(typeof path === 'function' ? path() : path, { method: 'GET' }, step, { deadline });
      const { state, result, error } = readState(body);
      const normalised = String(state ?? '').toLowerCase();

      if (['completed', 'complete', 'success', 'succeeded', 'done', 'finished', 'ready'].includes(normalised)) {
        return { body, result };
      }
      if (['failed', 'failure', 'error', 'fail', 'cancelled', 'canceled', 'rejected'].includes(normalised)) {
        throw new ProviderError(ERROR_CODES.TASK_FAILED, `${label(provider)} job failed${error ? `: ${error}` : ''}`, {
          provider, step, detail: error ?? body,
        });
      }

      wait = Math.min(Math.round(wait * backoff), maxIntervalMs);
    }
  }

  return {
    provider,
    mode,
    isLive: mode === 'live',
    baseUrl: root,
    limiter,
    request,
    poll,
    status() {
      return {
        provider,
        mode,
        baseUrl: root,
        requestsRemainingInWindow: limiter.remaining(),
      };
    },
  };
}

export default {
  ERROR_CODES,
  ProviderError,
  RateLimiter,
  createHttpClient,
  resolveMode,
  pick,
  asList,
  json,
  binary,
  sleep,
};
