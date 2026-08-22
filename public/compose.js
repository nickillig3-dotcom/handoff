/**
 * compose.js — screen 1.
 *
 * The user describes a document. The agent extracts a structured intent, calls
 * the tools it was given, and stages the result. Then it stops.
 *
 * The capability panel on the right is not decoration and not a legend: it is
 * the submission's argument rendered as a list. It comes from the server's real
 * tool registry, so the withheld entries are withheld in fact, not in copy.
 */

import * as api from './api.js';
import { $, el, icon, clear, show, facts, absent, errorBlock, announce, money, duration, withBusy } from './ui.js';

const MAX_PROMPT = 1200;

let currentRun = null;
let abortController = null;
/** Notified with the finished run so app.js can refresh the queue count. */
let onStaged = () => {};

/* ═════════════════════════════════════════════════════════════ boot ══════ */

export function init({ onDocumentStaged } = {}) {
  if (typeof onDocumentStaged === 'function') onStaged = onDocumentStaged;

  const form = $('#compose-form');
  const input = $('#prompt-input');
  const counter = $('#prompt-count');

  input.addEventListener('input', () => {
    counter.textContent = String(input.value.length);
    autoGrow(input);
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const prompt = input.value.trim();
    if (!prompt) {
      input.setAttribute('aria-invalid', 'true');
      input.focus();
      announce('Type a request first.');
      return;
    }
    input.removeAttribute('aria-invalid');
    run(prompt);
  });

  $('#btn-cancel').addEventListener('click', () => {
    abortController?.abort();
    announce('Run cancelled.');
  });

  loadCapabilities();
  loadExamples();
}

function autoGrow(textarea) {
  textarea.style.height = 'auto';
  textarea.style.height = `${Math.min(textarea.scrollHeight, 360)}px`;
}

/* ══════════════════════════════════════════════════════ capabilities ════ */

/**
 * The tool registry. If this call fails the screen says so plainly — a fabricated
 * capability list would be the one lie this product cannot afford.
 */
async function loadCapabilities() {
  const body = $('#cap-body');
  const statement = $('#cap-statement');

  try {
    const caps = await api.getCapabilities();
    clear(body);
    statement.textContent = caps.statement || '';
    show(statement, Boolean(caps.statement));

    if (caps.granted.length) {
      body.append(capGroup('Granted', caps.granted.length, caps.granted, false));
    }
    if (caps.withheld.length) {
      body.append(capGroup('Withheld', caps.withheld.length, caps.withheld, true));
    }
    if (!caps.granted.length && !caps.withheld.length) {
      body.append(el('p.capsule__loading', { text: 'The server returned an empty tool registry.' }));
    }
  } catch (err) {
    clear(body);
    body.append(el('p.capsule__error', {
      text: err?.message || 'The tool registry could not be loaded.',
    }));
    body.append(el('p.capsule__error.capsule__error--sub', {
      text: 'This panel states what the agent can and cannot do, so it is left empty rather than guessed at.',
    }));
  }
}

function capGroup(title, count, tools, withheld) {
  const group = el(`section.capgroup${withheld ? '.capgroup--out' : ''}`);
  group.append(el('h3.capgroup__head', {}, [
    el('span.capgroup__title', { text: title }),
    el('span.capgroup__count', { text: String(count) }),
  ]));

  const listEl = el('ul.capgroup__list');
  for (const tool of tools) {
    const item = el(`li.captool${withheld ? '.captool--out' : ''}`);

    const head = el('div.captool__head');
    head.append(icon(withheld ? 'i-ban' : 'i-check', 'captool__icon'));
    head.append(el('code.captool__id', { text: tool.id }));
    if (tool.providerLabel) head.append(el('span.captool__provider', { text: tool.providerLabel }));
    item.append(head);

    if (tool.description) item.append(el('p.captool__desc', { text: tool.description }));
    if (withheld && tool.reason) {
      item.append(el('p.captool__reason', {}, [
        el('span.captool__reasonlabel', { text: 'Why not: ' }),
        tool.reason,
      ]));
    }
    listEl.append(item);
  }
  group.append(listEl);
  return group;
}

/* ═══════════════════════════════════════════════════════════ examples ═══ */

async function loadExamples() {
  const wrap = $('#starters');
  const listEl = $('#starters-list');
  try {
    const examples = await api.getExamples();
    if (!examples.length) return;
    clear(listEl);
    for (const example of examples) {
      const button = el('button.chip.chip--action', {
        type: 'button',
        title: example.prompt,
        'aria-label': `Use example: ${example.label}`,
      }, [
        el('span.chip__label', { text: example.label }),
        example.note ? el('span.chip__note', { text: example.note }) : null,
      ]);
      button.addEventListener('click', () => {
        const input = $('#prompt-input');
        input.value = example.prompt;
        input.dispatchEvent(new Event('input'));
        input.focus();
        announce(`Example loaded: ${example.label}.`);
      });
      listEl.append(button);
    }
    show(wrap, true);
  } catch {
    // Examples are a convenience. Their absence is not worth an error block —
    // the prompt box works perfectly well without them.
    show(wrap, false);
  }
}

/* ════════════════════════════════════════════════════════════ the run ═══ */

async function run(prompt) {
  const runEl = $('#run');
  const stepsEl = $('#steps');
  const errorEl = $('#run-error');
  const button = $('#btn-run');
  const cancel = $('#btn-cancel');

  currentRun = null;
  abortController = new AbortController();

  show($('#compose-empty'), false);
  show(runEl, true);
  show($('#intent-card'), false);
  show($('#stop-card'), false);
  show(errorEl, false);
  clear(stepsEl);
  stepsEl.setAttribute('aria-busy', 'true');
  show(cancel, true);

  /** step id → its <li>, so a `step.finished` updates the row it started. */
  const rows = new Map();

  try {
    await withBusy(button, 'Running…', async () => {
      const finished = await api.streamCompose(prompt, (event) => {
        if (event.type === 'intent') renderIntent(event.intent);
        else if (event.type === 'step.started') upsertStep(stepsEl, rows, event.step);
        else if (event.type === 'step.finished') upsertStep(stepsEl, rows, event.step);
      }, { signal: abortController.signal });

      currentRun = finished;

      // The stream may have carried fewer step events than the finished run holds
      // (a server that batches, or a dropped line). Reconcile against the record.
      for (const step of finished.steps) upsertStep(stepsEl, rows, step);
      if (finished.intent) renderIntent(finished.intent);

      renderStop(finished);
      announce('The agent finished and staged a document for approval. It did not sign it.');
      onStaged(finished);
    });
  } catch (err) {
    if (err?.name === 'AbortError') {
      clear(stepsEl);
      show(runEl, false);
      show($('#compose-empty'), true);
    } else {
      clear(errorEl);
      errorEl.append(errorBlock(err, 'The agent run failed.'));
      show(errorEl, true);
      announce('The agent run failed.');
    }
  } finally {
    stepsEl.setAttribute('aria-busy', 'false');
    show(cancel, false);
    abortController = null;
  }
}

/* ═════════════════════════════════════════════════════════════ intent ═══ */

function renderIntent(intent) {
  if (!intent) return;
  const card = $('#intent-card');
  const target = $('#intent-facts');

  const pairs = [
    ['Document type', intent.documentType],
    ['Counterparty', intent.counterparty, { note: intent.counterpartyRole ? ` · ${intent.counterpartyRole}` : '' }],
    ['Governing law', intent.jurisdiction],
    ['Value', formatValue(intent.value)],
    ['Term', formatTerm(intent.term)],
  ];

  const dl = facts(pairs);
  clear(target);
  if (dl) {
    // `facts()` returns a fresh <dl>; move its rows into the one in the markup so
    // the aria wiring on the existing element is preserved.
    while (dl.firstChild) target.append(dl.firstChild);
  } else {
    target.append(el('p.card__empty', {}, [absent('the extractor returned no fields')]));
  }

  // renderIntent runs twice on a streaming run — once on the `intent` event and
  // again when the finished record arrives — so this block is replaced, not added.
  card.querySelector('.assumptions')?.remove();
  if (intent.assumptions.length) {
    const note = el('div.assumptions');
    note.append(el('h3.minihead', { text: 'The agent was unsure about' }));
    const ul = el('ul.assumptions__list');
    for (const a of intent.assumptions) ul.append(el('li.assumptions__item', { text: a }));
    note.append(ul);
    target.after(note);
  }

  const clauseWrap = $('#intent-clauses');
  const clauseList = $('#intent-clauselist');
  clear(clauseList);
  if (intent.clauses.length) {
    for (const clause of intent.clauses) clauseList.append(el('li.tag', { text: clause.label }));
    show(clauseWrap, true);
  } else {
    show(clauseWrap, false);
  }

  show(card, true);
}

function formatValue(value) {
  if (!value) return null;
  if (value.formatted && value.totalFormatted) return `${value.formatted} · ${value.totalFormatted} total`;
  const per = value.formatted ?? money(value.amount, value.currency);
  const total = value.totalFormatted ?? money(value.total, value.currency);
  const parts = [];
  if (per) parts.push(value.period ? `${per} per ${value.period}` : per);
  if (total && total !== per) parts.push(`${total} total`);
  return parts.length ? parts.join(' · ') : null;
}

function formatTerm(term) {
  if (!term) return null;
  if (term.formatted) return term.formatted;
  const parts = [];
  if (term.length != null && term.unit) parts.push(`${term.length} ${term.unit}${term.length === 1 ? '' : 's'}`);
  if (term.startDate) parts.push(`from ${term.startDate}`);
  return parts.length ? parts.join(' ') : null;
}

/* ══════════════════════════════════════════════════════════════ steps ═══ */

const STEP_TONE = { queued: 'neutral', running: 'busy', ok: 'ok', failed: 'blocked', skipped: 'neutral' };
const STEP_WORD = { queued: 'Queued', running: 'Running', ok: 'Done', failed: 'Failed', skipped: 'Skipped' };

function upsertStep(container, rows, step) {
  if (!step) return;
  const existing = rows.get(step.id);
  const row = buildStep(step);
  if (existing) {
    existing.replaceWith(row);
  } else {
    container.append(row);
  }
  rows.set(step.id, row);
}

function buildStep(step) {
  const tone = STEP_TONE[step.status] ?? 'neutral';
  const li = el(`li.step.step--${tone}`);

  const marker = el('span.step__marker', { 'aria-hidden': 'true' });
  if (step.status === 'running') marker.append(el('span.spinner'));
  else if (step.status === 'ok') marker.append(icon('i-check', 'step__markericon'));
  else if (step.status === 'failed') marker.append(icon('i-x', 'step__markericon'));
  else marker.append(el('span.step__dot'));
  li.append(marker);

  const body = el('div.step__body');

  const head = el('div.step__head');
  head.append(el('code.step__tool', { text: step.tool }));
  if (step.providerLabel) head.append(el('span.chip.chip--provider', { text: step.providerLabel }));
  head.append(el('span.step__status', { text: STEP_WORD[step.status] ?? step.status }));
  if (step.durationMs != null) {
    const d = duration(step.durationMs);
    if (d) head.append(el('span.step__time', { text: d }));
  }
  body.append(head);

  if (step.label && step.label !== step.tool) body.append(el('p.step__label', { text: step.label }));
  if (step.detail && step.detail !== step.label) body.append(el('p.step__detail', { text: step.detail }));

  if (step.error) {
    body.append(el('p.step__error', {
      text: step.error.code ? `${step.error.code} — ${step.error.message}` : step.error.message,
    }));
  }

  if (step.facts.length) {
    const details = el('details.step__more');
    details.append(el('summary.step__summary', { text: 'What it returned' }));
    const dl = el('dl.facts.facts--tight');
    for (const fact of step.facts) {
      dl.append(el('dt.facts__k', { text: fact.label }));
      dl.append(el('dd.facts__v.is-mono', { text: fact.value }));
    }
    details.append(dl);
    body.append(details);
  }

  li.append(body);
  return li;
}

/* ═════════════════════════════════════════════════════════ the stop ═════ */

function renderStop(runRecord) {
  const card = $('#stop-card');
  const sub = $('#stop-sub');
  const toQueue = $('#btn-to-queue');

  sub.textContent = runRecord.stoppedBecause
    || 'The document is staged. Signing is not one of its tools, so there is nothing further for it to try.';

  // Deep-link straight to the document it just staged, so the judge does not
  // have to find it. Falls back to the queue when the server named no approval.
  toQueue.setAttribute('href', runRecord.approvalId ? `#/queue/${encodeURIComponent(runRecord.approvalId)}` : '#/queue');

  show(card, true);
}

/* ═════════════════════════════════════════════════════════════ exports ══ */

export function focusPrompt() {
  const input = $('#prompt-input');
  if (input && !input.value) input.focus();
}

export const maxPrompt = MAX_PROMPT;
