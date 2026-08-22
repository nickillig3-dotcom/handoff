/**
 * audit.js — screen 3, the hash-chained event trail.
 *
 * Each event carries the digest of the one before it. The verify button asks the
 * server to recompute the whole chain and report the first link that does not
 * match. The tamper control exists so that a judge can watch it fail: a verifier
 * that has only ever returned "intact" has demonstrated nothing.
 */

import * as api from './api.js';
import {
  $, el, icon, clear, show, facts, absent, alert, errorBlock, announce,
  dateTime, relative, shortHash, withBusy,
} from './ui.js';

let documents = [];
let currentId = null;
let currentChain = null;
let tampered = false;

/* ═════════════════════════════════════════════════════════════ boot ══════ */

export function init() {
  $('#audit-doc').addEventListener('change', (event) => {
    const id = event.target.value;
    if (id) window.location.hash = `#/audit/${encodeURIComponent(id)}`;
  });

  $('#btn-verify').addEventListener('click', verify);
  $('#btn-tamper').addEventListener('click', tamper);
  $('#btn-restore').addEventListener('click', restore);
}

/** Called by the router each time the screen is shown. */
export async function enter(documentId) {
  await loadDocuments();
  const id = documentId && documents.some((d) => d.id === documentId)
    ? documentId
    : currentId && documents.some((d) => d.id === currentId)
      ? currentId
      : documents[0]?.id ?? null;

  if (!id) {
    currentId = null;
    show($('#audit-empty'), true);
    show($('#demozone'), false);
    clear($('#chain'));
    show($('#verify-result'), false);
    $('#btn-verify').disabled = true;
    return;
  }

  $('#btn-verify').disabled = false;
  show($('#audit-empty'), false);
  $('#audit-doc').value = id;
  await loadChain(id);
}

/* ═══════════════════════════════════════════════════════════ documents ══ */

async function loadDocuments() {
  const select = $('#audit-doc');
  try {
    documents = await api.listDocuments();
  } catch (err) {
    documents = [];
    clear($('#chain'));
    $('#chain').append(errorBlock(err, 'The document list could not be loaded.'));
    return;
  }

  clear(select);
  if (!documents.length) {
    select.append(el('option', { value: '', text: 'No documents yet' }));
    select.disabled = true;
    return;
  }
  select.disabled = false;
  for (const doc of documents) {
    const parts = [doc.title];
    const when = relative(doc.stagedAt);
    if (when) parts.push(`(${when})`);
    select.append(el('option', { value: doc.id, text: parts.join(' ') }));
  }
}

/** Public: called after the agent stages something, so the picker stays current. */
export async function refreshDocuments() {
  if ($('#screen-audit').hidden) return;
  await enter(currentId);
}

/* ════════════════════════════════════════════════════════════ the chain ══ */

async function loadChain(documentId) {
  currentId = documentId;
  const target = $('#chain');
  clear(target);
  target.append(el('div.loading', {}, [el('span.spinner.spinner--lg'), el('p.loading__text', { text: 'Loading the trail…' })]));
  show($('#verify-result'), false);

  try {
    currentChain = await api.getAudit(documentId);
  } catch (err) {
    clear(target);
    target.append(errorBlock(err, 'That trail could not be loaded.'));
    show($('#demozone'), false);
    return;
  }

  tampered = currentChain.tampered;
  renderChain(currentChain);
  show($('#demozone'), true);
  updateTamperControls();
}

function renderChain(chain) {
  const target = $('#chain');
  clear(target);

  /* ---- how the chain is built ------------------------------------------ */
  const meta = el('div.chainmeta');
  const dl = facts([
    ['Algorithm', chain.chain.algorithm, { mono: true }],
    ['Genesis', chain.chain.genesisHash ? shortHash(chain.chain.genesisHash, 12, 8) : null, { mono: true }],
    ['Events', String(chain.events.length)],
  ], 'facts facts--inline');
  if (dl) meta.append(dl);
  if (chain.chain.formula) {
    meta.append(el('p.chainmeta__formula', {}, [
      el('span.chainmeta__label', { text: 'Each digest covers ' }),
      el('code', { text: chain.chain.formula }),
    ]));
  }
  if (meta.childElementCount) target.append(meta);

  if (!chain.events.length) {
    target.append(el('p.card__empty', {}, [absent('this document has no recorded events')]));
    return;
  }

  const listEl = el('ol.events');
  let previous = null;
  for (const event of chain.events) {
    listEl.append(eventRow(event, previous));
    previous = event;
  }
  target.append(listEl);
}

function eventRow(event, previous) {
  const actor = api.ACTOR_COPY[event.actorClass] ?? api.ACTOR_COPY.other;
  const li = el(`li.event.event--${event.actorClass}${event.broken ? '.is-broken' : ''}`, {
    id: `event-${event.seq}`,
  });

  /* the vertical chain rail with the link glyph */
  const rail = el('div.event__rail', { 'aria-hidden': 'true' });
  rail.append(el('span.event__seq', { text: String(event.seq) }));
  rail.append(el('span.event__line'));
  li.append(rail);

  const body = el('div.event__body');

  const head = el('div.event__head');
  head.append(el('code.event__type', { text: event.type }));
  head.append(el(`span.actortag.actortag--${event.actorClass}`, { text: actor.label, title: actor.blurb }));
  if (event.actor) head.append(el('span.event__actor', { text: event.actor }));
  const when = dateTime(event.at);
  if (when) head.append(el('time.event__at', { datetime: event.at, text: when }));
  body.append(head);

  if (event.label) body.append(el('p.event__label', { text: event.label }));
  if (event.detail && event.detail !== event.label) body.append(el('p.event__detail', { text: event.detail }));

  if (event.facts.length) {
    const details = el('details.event__more');
    details.append(el('summary.event__summary', { text: 'Recorded data' }));
    const factsList = el('dl.facts.facts--tight');
    for (const fact of event.facts) {
      factsList.append(el('dt.facts__k', { text: fact.label }));
      factsList.append(el('dd.facts__v.is-mono', { text: fact.value }));
    }
    details.append(factsList);
    body.append(details);
  }

  /* ---- the hash link --------------------------------------------------- */
  const hashes = el('div.hashes');

  const prevRow = el('div.hashes__row');
  prevRow.append(icon('i-link', 'hashes__icon'));
  prevRow.append(el('span.hashes__label', { text: 'prev' }));
  if (event.prevHash) {
    const code = el('code.hashes__value', { text: shortHash(event.prevHash), title: event.prevHash });
    // When the previous row's own digest is right there, say whether they agree.
    if (previous?.hash) {
      const matches = previous.hash === event.prevHash;
      code.classList.add(matches ? 'is-matched' : 'is-mismatched');
      code.append(el('span.visually-hidden', {
        text: matches ? ' matches the previous entry' : ' does NOT match the previous entry',
      }));
    }
    prevRow.append(code);
  } else {
    prevRow.append(el('span.hashes__none', { text: event.seq === 1 ? 'genesis — no predecessor' : 'not returned' }));
  }
  hashes.append(prevRow);

  const selfRow = el('div.hashes__row');
  selfRow.append(icon('i-shield', 'hashes__icon'));
  selfRow.append(el('span.hashes__label', { text: 'hash' }));
  if (event.hash) selfRow.append(el('code.hashes__value', { text: shortHash(event.hash), title: event.hash }));
  else selfRow.append(el('span.hashes__none', { text: 'not returned' }));
  hashes.append(selfRow);

  body.append(hashes);

  if (event.broken) {
    body.append(el('p.event__broken', {}, [
      icon('i-alert', 'event__brokenicon'),
      'This entry does not hash to the value stored on the next one.',
    ]));
  }

  li.append(body);
  return li;
}

/* ════════════════════════════════════════════════════════════ verify ════ */

async function verify() {
  if (!currentId) return;
  const slot = $('#verify-result');
  const button = $('#btn-verify');

  try {
    await withBusy(button, 'Verifying…', async () => {
      const result = await api.verifyChain(currentId);
      clear(slot);

      if (result.intact) {
        slot.append(alert('ok', 'Chain intact.',
          [result.checked != null ? `${result.checked} events recomputed` : 'Every event recomputed',
           'each digest matches the value stored on the entry after it.'].join(', ') + '.',
          ''));
        announce('Chain intact.');
      } else {
        const where = result.brokenAt != null ? `Chain broken at event ${result.brokenAt}.` : 'Chain broken.';
        const body = result.message
          || 'A stored digest does not match the one recomputed from the entry it covers.';
        const node = alert('error', where, body,
          result.expectedHash && result.actualHash
            ? `expected  ${result.expectedHash}\nstored    ${result.actualHash}`
            : '');
        slot.append(node);
        announce(where);

        // Mark the row itself, and take the reader there.
        markBroken(result.brokenAt);
      }
      show(slot, true);
      slot.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  } catch (err) {
    clear(slot);
    slot.append(errorBlock(err, 'The chain could not be verified.'));
    show(slot, true);
  }
}

function markBroken(seq) {
  for (const row of Array.from(document.querySelectorAll('.event'))) row.classList.remove('is-broken');
  if (seq == null) return;
  const row = document.getElementById(`event-${seq}`);
  if (!row) return;
  row.classList.add('is-broken');
  if (!row.querySelector('.event__broken')) {
    const note = el('p.event__broken', {}, [
      icon('i-alert', 'event__brokenicon'),
      'The verifier stopped here — this entry no longer hashes to its stored digest.',
    ]);
    row.querySelector('.event__body')?.append(note);
  }
  row.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

/* ═══════════════════════════════════════════════════════ tamper demo ════ */

async function tamper() {
  if (!currentId) return;
  const button = $('#btn-tamper');
  const status = $('#tamper-status');

  try {
    await withBusy(button, 'Corrupting…', async () => {
      const result = await api.tamperChain(currentId);
      tampered = true;

      const parts = [];
      if (result.seq != null) parts.push(`Event ${result.seq}`);
      if (result.field) parts.push(`field \`${result.field}\``);
      const change = result.before != null && result.after != null
        ? ` — "${String(result.before)}" became "${String(result.after)}"`
        : '';
      status.textContent = result.message
        || `${parts.join(', ') || 'One entry'} was rewritten in place${change}. The hashes were left untouched. Press Verify chain.`;
      show(status, true);

      await loadChain(currentId);
      show($('#verify-result'), false);
      updateTamperControls();
      announce('One audit entry was corrupted. Verify the chain to see it caught.');
      $('#btn-verify').focus();
    });
  } catch (err) {
    clear(status);
    status.textContent = err?.message || 'The demo control failed.';
    show(status, true);
  }
}

async function restore() {
  if (!currentId) return;
  const button = $('#btn-restore');
  const status = $('#tamper-status');

  try {
    await withBusy(button, 'Restoring…', async () => {
      await api.restoreChain(currentId);
      tampered = false;
      status.textContent = 'The record was restored to what the pipeline actually wrote.';
      show(status, true);
      await loadChain(currentId);
      show($('#verify-result'), false);
      updateTamperControls();
      announce('The audit record was restored.');
    });
  } catch (err) {
    status.textContent = err?.message || 'The record could not be restored.';
    show(status, true);
  }
}

function updateTamperControls() {
  show($('#btn-restore'), tampered);
  const tamperBtn = $('#btn-tamper');
  const label = tamperBtn.querySelector('.btn__text') ?? tamperBtn;
  label.textContent = tampered ? 'Corrupt another entry' : 'Corrupt one entry';
  if (!tampered) show($('#tamper-status'), false);
}
