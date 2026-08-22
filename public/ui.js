/**
 * ui.js — DOM helpers and formatting shared by the three screens.
 *
 * Nothing here fetches. Nothing here decides. It builds elements and formats
 * values that the API layer already returned, and it does so without ever
 * assembling HTML from a string, so a counterparty called `<script>Ltd` renders
 * as a company with an unfortunate name rather than as script.
 */

/* ══════════════════════════════════════════════════════════════ DOM ══════ */

export const $  = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

/**
 * el('div.card', { attrs }, children)
 *
 * @param {string} spec tag plus optional .classes, e.g. 'span.badge.badge--ok'
 * @param {object} [attrs] attributes; `text` sets textContent, `html` is refused
 * @param {Array|Node|string} [children]
 */
export function el(spec, attrs = {}, children = []) {
  const [tag, ...classes] = String(spec).split('.');
  const node = document.createElement(tag || 'div');
  if (classes.length) node.className = classes.join(' ');

  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'text') { node.textContent = String(value); continue; }
    if (key === 'class') { node.className = [node.className, value].filter(Boolean).join(' '); continue; }
    if (key === 'dataset') { Object.assign(node.dataset, value); continue; }
    if (key === 'style' && typeof value === 'object') { Object.assign(node.style, value); continue; }
    if (key.startsWith('on') && typeof value === 'function') { node.addEventListener(key.slice(2).toLowerCase(), value); continue; }
    node.setAttribute(key, value === true ? '' : String(value));
  }

  for (const child of [].concat(children)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

/** An <svg><use href="#id"> from the sprite in index.html. */
export function icon(id, cls = 'icon') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', cls);
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#${id}`);
  svg.append(use);
  return svg;
}

export function clear(node) {
  while (node && node.firstChild) node.removeChild(node.firstChild);
  return node;
}

export const show = (node, on = true) => { if (node) node.hidden = !on; };

/** Announce to screen readers something that has no visible home. */
export function announce(message) {
  const live = $('#announcer');
  if (!live) return;
  live.textContent = '';
  // The reflow is what makes a repeated identical message announce twice.
  void live.offsetWidth;
  live.textContent = String(message ?? '');
}

/* ════════════════════════════════════════════════════════ formatting ════ */

/**
 * Money. The currency comes from the API; the locale is the reader's browser.
 * A value with no currency renders as a bare grouped number rather than being
 * silently stamped with a currency nobody agreed to.
 */
export function money(amount, currency) {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return null;
  try {
    return currency
      ? new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: amount % 1 === 0 ? 0 : 2 }).format(amount)
      : new Intl.NumberFormat(undefined).format(amount);
  } catch {
    // An unknown ISO code throws rather than guessing. Show the code beside it.
    return `${new Intl.NumberFormat(undefined).format(amount)}${currency ? ` ${currency}` : ''}`;
  }
}

export function dateTime(value) {
  const t = Date.parse(value ?? '');
  if (Number.isNaN(t)) return null;
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(t));
}

export function dateOnly(value) {
  const t = Date.parse(value ?? '');
  if (Number.isNaN(t)) return null;
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(t));
}

/** "just now" / "4 min ago" — relative to the reader, from the server's stamp. */
export function relative(value) {
  const t = Date.parse(value ?? '');
  if (Number.isNaN(t)) return null;
  const seconds = Math.round((t - Date.now()) / 1000);
  const abs = Math.abs(seconds);
  const units = [[60, 'second'], [3600, 'minute'], [86400, 'hour'], [604800, 'day'], [2629800, 'week'], [31557600, 'month']];
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  if (abs < 45) return rtf.format(0, 'second').replace('in 0 seconds', 'just now');
  let divisor = 1;
  for (const [limit, unit] of units) {
    if (abs < limit) return rtf.format(Math.round(seconds / divisor), unit);
    divisor = limit;
  }
  return rtf.format(Math.round(seconds / 31557600), 'year');
}

export function duration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)} s`;
}

/** Hashes are long. Show the ends, keep the whole thing on the element's title. */
export function shortHash(hash, head = 10, tail = 6) {
  if (typeof hash !== 'string' || !hash) return null;
  if (hash.length <= head + tail + 1) return hash;
  return `${hash.slice(0, head)}…${hash.slice(-tail)}`;
}

/* ═══════════════════════════════════════════════════════════ pieces ═════ */

/**
 * A verdict/severity pill. Colour is never alone: every pill carries a word,
 * and the ones that matter carry a glyph too.
 */
export function pill(text, tone = 'neutral', iconId = null) {
  const node = el(`span.pill.pill--${tone}`);
  if (iconId) node.append(icon(iconId, 'pill__icon'));
  node.append(el('span.pill__text', { text }));
  return node;
}

/** A small provider attribution chip: "Foxit · PDF Services". */
export function providerChip(label) {
  if (!label) return null;
  return el('span.chip.chip--provider', { text: label, title: `Served by ${label}` });
}

/**
 * <dl> of label/value pairs; entries with a null value are dropped entirely, so
 * a field the server did not send leaves no empty row behind.
 *
 * Each pair is wrapped in a `div.facts__row` — valid inside <dl> since HTML5 and
 * the only way to make the pairs behave as units, which is what lets the same
 * markup lay out as a two-column list or as a responsive grid of stacked pairs.
 */
export function facts(pairs, cls = 'facts') {
  const dl = el(`dl.${cls.split(' ').join('.')}`);
  let rendered = 0;
  for (const [label, value, opts = {}] of pairs) {
    if (value === null || value === undefined || value === '') continue;
    rendered += 1;
    const row = el('div.facts__row');
    row.append(el('dt.facts__k', { text: label }));
    const dd = el('dd.facts__v' + (opts.mono ? '.is-mono' : ''));
    if (value instanceof Node) dd.append(value);
    else dd.textContent = String(value);
    if (opts.note) dd.append(el('span.facts__note', { text: opts.note }));
    row.append(dd);
    dl.append(row);
  }
  return rendered ? dl : null;
}

/** The honest absence. Used wherever the server returned nothing for a field. */
export function absent(what) {
  return el('span.absent', { text: what ? `Not returned — ${what}` : 'Not returned' });
}

/** A dismissible-free inline message block. */
export function alert(kind, title, body, hint) {
  const node = el(`div.alert.alert--${kind}`, { role: kind === 'error' ? 'alert' : 'status' });
  const head = el('div.alert__head');
  head.append(icon(kind === 'error' ? 'i-alert' : kind === 'ok' ? 'i-check' : 'i-alert', 'alert__icon'));
  head.append(el('strong.alert__title', { text: title }));
  node.append(head);
  if (body) node.append(el('p.alert__body', { text: body }));
  if (hint) node.append(el('pre.alert__hint', { text: hint }));
  return node;
}

/** Turn an ApiError (or anything thrown) into a block worth reading. */
export function errorBlock(err, fallbackTitle = 'That did not work.') {
  const message = err?.message || fallbackTitle;
  const hint = err?.hint || '';
  const node = alert('error', message === fallbackTitle ? fallbackTitle : message, '', hint);
  if (err?.retryable === false) {
    node.append(el('p.alert__body', { text: 'Retrying will not change this — the request itself needs to change.' }));
  }
  return node;
}

/* ══════════════════════════════════════════════════════════ behaviour ═══ */

/** Move reading position to a heading without painting a focus ring. */
export function focusHeading(node) {
  if (!node) return;
  node.setAttribute('tabindex', '-1');
  node.focus({ preventScroll: true });
}

/**
 * Debounce for input handlers. Returns a function with `.cancel()`.
 */
export function debounce(fn, wait = 200) {
  let timer = null;
  const wrapped = (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
  wrapped.cancel = () => clearTimeout(timer);
  return wrapped;
}

/** Keep a button's label and busy state honest during an async action. */
export async function withBusy(button, busyLabel, work) {
  if (!button) return work();
  const label = button.querySelector('.btn__text');
  const original = label ? label.textContent : button.textContent;
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  button.classList.add('is-busy');
  if (label) label.textContent = busyLabel;
  try {
    return await work();
  } finally {
    button.disabled = false;
    button.removeAttribute('aria-busy');
    button.classList.remove('is-busy');
    if (label) label.textContent = original;
  }
}
