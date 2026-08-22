/**
 * queue.js — screen 2, the approval queue.
 *
 * For each staged document: the policy verdict and the named rules that fired, a
 * clause-level diff against the approved template, the extracted intent, and the
 * decision. Approving is the only thing in this product that unlocks the
 * signature call — and the unlock is deliberately visible, because a guardrail
 * you cannot watch operate is indistinguishable from a claim.
 */

import * as api from './api.js';
import { segmentsFor } from './diff.js';
import {
  $, el, icon, clear, show, facts, absent, pill, errorBlock, announce,
  money, dateTime, relative, focusHeading, withBusy,
} from './ui.js';

let filter = 'pending';
let items = [];
let selectedId = null;
let detail = null;
/** app.js listens so the tab badge and the audit picker stay truthful. */
let onChanged = () => {};

/* ═════════════════════════════════════════════════════════════ boot ══════ */

export function init({ onQueueChanged } = {}) {
  if (typeof onQueueChanged === 'function') onChanged = onQueueChanged;

  for (const button of Array.from(document.querySelectorAll('.seg__btn[data-filter]'))) {
    button.addEventListener('click', () => {
      if (filter === button.dataset.filter) return;
      filter = button.dataset.filter;
      for (const other of Array.from(document.querySelectorAll('.seg__btn[data-filter]'))) {
        const on = other === button;
        other.classList.toggle('is-on', on);
        other.setAttribute('aria-pressed', String(on));
      }
      refresh();
    });
  }
}

/** Called by the router each time the screen is shown. */
export async function enter(approvalId) {
  await refresh();
  if (approvalId) await select(approvalId);
  else if (!selectedId && items.length) await select(items[0].id);
  else if (selectedId) markSelected();
}

/* ═════════════════════════════════════════════════════════════ list ══════ */

export async function refresh() {
  const listEl = $('#queue-items');
  try {
    items = await api.listApprovals(filter);
  } catch (err) {
    clear(listEl);
    listEl.append(el('li', {}, [errorBlock(err, 'The queue could not be loaded.')]));
    show($('#queue-empty'), false);
    return;
  }

  clear(listEl);
  show($('#queue-empty'), items.length === 0);

  for (const item of items) listEl.append(buildRow(item));
  markSelected();
  onChanged(items);
}

function buildRow(item) {
  const li = el('li.qitem');
  const button = el('button.qitem__btn', {
    type: 'button',
    'data-id': item.id,
    'aria-current': item.id === selectedId ? 'true' : null,
  });

  const top = el('div.qitem__top');
  top.append(el('span.qitem__title', { text: item.title }));
  top.append(decisionPill(item));
  button.append(top);

  const meta = el('p.qitem__meta');
  const bits = [item.documentType, item.counterparty].filter(Boolean);
  meta.textContent = bits.join(' · ');
  if (bits.length) button.append(meta);

  const foot = el('div.qitem__foot');
  if (item.verdict) {
    const copy = api.verdictCopy(item.verdict);
    foot.append(el(`span.verdictdot.verdictdot--${copy.tone}`, { 'aria-hidden': 'true' }));
    foot.append(el('span.qitem__verdict', { text: copy.short }));
  }
  if (item.risk != null) foot.append(el('span.qitem__risk', { text: `risk ${item.risk}` }));
  if (item.valueFormatted) foot.append(el('span.qitem__value', { text: item.valueFormatted }));
  const when = relative(item.stagedAt);
  if (when) foot.append(el('span.qitem__when', { text: when }));
  if (foot.childElementCount) button.append(foot);

  button.addEventListener('click', () => {
    window.location.hash = `#/queue/${encodeURIComponent(item.id)}`;
  });

  li.append(button);
  return li;
}

function decisionPill(item) {
  if (item.decision === 'approved') return pill('Approved', 'ok', 'i-check');
  if (item.decision === 'rejected') return pill('Rejected', 'blocked', 'i-x');
  if (item.decision === 'sent') return pill('Sent', 'ok', 'i-check');
  return pill('Awaiting decision', 'caution', 'i-lock');
}

function markSelected() {
  for (const button of Array.from(document.querySelectorAll('.qitem__btn'))) {
    const on = button.dataset.id === selectedId;
    button.classList.toggle('is-selected', on);
    if (on) button.setAttribute('aria-current', 'true');
    else button.removeAttribute('aria-current');
  }
}

/* ═══════════════════════════════════════════════════════════ detail ═════ */

export async function select(id) {
  selectedId = id;
  markSelected();
  const pane = $('#queue-detail');
  clear(pane);
  pane.append(el('div.loading', {}, [el('span.spinner.spinner--lg'), el('p.loading__text', { text: 'Loading the record…' })]));

  try {
    detail = await api.getApproval(id);
  } catch (err) {
    clear(pane);
    pane.append(errorBlock(err, 'That document could not be loaded.'));
    return;
  }
  renderDetail(pane, detail);
}

function renderDetail(pane, data) {
  clear(pane);
  const { approval, document: doc, intent, policy, diff, signature } = data;

  /* ---- header ---------------------------------------------------------- */
  const head = el('header.dhead');
  const titleRow = el('div.dhead__row');
  titleRow.append(el('h2.dhead__title', { text: doc.title || approval.title, tabindex: '-1', id: 'detail-title' }));
  titleRow.append(decisionPill(approval));
  head.append(titleRow);

  const metaBits = [
    doc.type,
    dateTime(approval.stagedAt) ? `staged ${dateTime(approval.stagedAt)}` : null,
    doc.pages != null ? `${doc.pages} page${doc.pages === 1 ? '' : 's'}` : null,
    doc.generatedBy ? `generated by ${doc.generatedBy}` : null,
  ].filter(Boolean);
  if (metaBits.length) head.append(el('p.dhead__meta', { text: metaBits.join(' · ') }));
  pane.append(head);

  /* ---- policy verdict --------------------------------------------------- */
  pane.append(policy ? policySection(policy) : missingSection('Policy verdict', 'the policy engine returned nothing for this document'));

  /* ---- intent ----------------------------------------------------------- */
  pane.append(intent ? intentSection(intent) : missingSection('Extracted intent', 'the run recorded no structured intent'));

  /* ---- redaction pass --------------------------------------------------- */
  if (doc.redaction) pane.append(redactionSection(doc.redaction));

  /* ---- clause diff ------------------------------------------------------ */
  pane.append(diff ? diffSection(diff) : missingSection('Clause diff', 'no approved template was matched to this document'));

  /* ---- decision + gate -------------------------------------------------- */
  pane.append(decisionSection(approval));
  pane.append(gateSection(approval, signature));

  focusHeading($('#detail-title'));
}

function missingSection(title, why) {
  const section = el('section.card');
  section.append(el('div.card__head', {}, [el('h2.card__title', { text: title })]));
  section.append(el('p.card__empty', {}, [absent(why)]));
  return section;
}

/* ─────────────────────────────────────────────────────── policy ───────── */

function policySection(policy) {
  const copy = api.verdictCopy(policy.verdict);
  const section = el(`section.card.verdict.verdict--${copy.tone}`);

  const bar = el('div.verdict__bar');
  const left = el('div.verdict__left');
  left.append(el('p.verdict__eyebrow', { text: 'Policy verdict' }));
  const label = el('p.verdict__label');
  label.append(icon(copy.tone === 'ok' ? 'i-check' : copy.tone === 'blocked' ? 'i-ban' : 'i-alert', 'verdict__icon'));
  label.append(el('span', { text: policy.verdictLabel || copy.label }));
  left.append(label);
  bar.append(left);

  if (policy.risk != null) {
    const gauge = el('div.risk');
    gauge.append(el('p.risk__label', { text: 'Risk score' }));
    const value = el('p.risk__value');
    value.append(el('span.risk__num', { text: String(policy.risk) }));
    value.append(el('span.risk__max', { text: `/ ${policy.riskMax}` }));
    gauge.append(value);
    const track = el('div.risk__track', {
      role: 'img',
      'aria-label': `Risk score ${policy.risk} out of ${policy.riskMax}${policy.riskBand ? `, ${policy.riskBand}` : ''}`,
    });
    const pct = Math.max(0, Math.min(100, (policy.risk / (policy.riskMax || 100)) * 100));
    track.append(el('span.risk__fill', { style: { width: `${pct}%` } }));
    gauge.append(track);
    if (policy.riskBand) gauge.append(el('p.risk__band', { text: policy.riskBand }));
    bar.append(gauge);
  }
  section.append(bar);

  if (policy.summary || copy.blurb) {
    section.append(el('p.verdict__summary', { text: policy.summary || copy.blurb }));
  }

  /* the named rules — the thing a reviewer actually reads */
  const ruleHead = el('div.card__head.card__head--inline');
  ruleHead.append(el('h3.minihead', { text: policy.rules.length ? 'Rules that fired' : 'Rules' }));
  const counts = [];
  if (policy.rules.length) counts.push(`${policy.rules.length} fired`);
  if (policy.evaluated != null) counts.push(`${policy.evaluated} evaluated`);
  if (counts.length) ruleHead.append(el('span.card__count', { text: counts.join(' of ') }));
  section.append(ruleHead);

  if (policy.rules.length) {
    const listEl = el('ul.rules');
    for (const rule of policy.rules) listEl.append(ruleRow(rule));
    section.append(listEl);
  } else {
    section.append(el('p.card__empty', { text: 'No rule fired. The document still requires a human — that is the boundary, not a rule.' }));
  }

  if (policy.engine) {
    section.append(el('p.card__foot', { text: `Evaluated server-side by ${policy.engine}.` }));
  }
  return section;
}

function ruleRow(rule) {
  const severity = api.severityCopy(rule.severity);
  const li = el(`li.rule${severity ? `.rule--${severity.tone}` : ''}`);

  const head = el('div.rule__head');
  if (rule.id) head.append(el('code.rule__id', { text: rule.id }));
  head.append(el('span.rule__name', { text: rule.name }));
  if (severity) head.append(pill(severity.label, severity.tone));
  li.append(head);

  if (rule.explanation) li.append(el('p.rule__explain', { text: rule.explanation }));
  if (rule.matched) {
    li.append(el('p.rule__matched', {}, [
      el('span.rule__matchedlabel', { text: 'Matched on ' }),
      el('code.rule__matchedvalue', { text: rule.matched }),
    ]));
  }
  return li;
}

/* ─────────────────────────────────────────────────────── intent ───────── */

function intentSection(intent) {
  const section = el('section.card');
  section.append(el('div.card__head', {}, [
    el('h2.card__title', { text: 'Extracted intent' }),
    el('p.card__sub', { text: 'The fields every rule above was evaluated against.' }),
  ]));

  const value = intent.value;
  const dl = facts([
    ['Counterparty', intent.counterparty, { note: intent.counterpartyRole ? ` · ${intent.counterpartyRole}` : '' }],
    ['Contract value', value ? (value.totalFormatted ?? money(value.total, value.currency) ?? value.formatted ?? money(value.amount, value.currency)) : null],
    ['Rate', value && value.period ? (value.formatted ?? money(value.amount, value.currency)) : null,
      { note: value?.period ? ` per ${value.period}` : '' }],
    ['Governing law', intent.jurisdiction],
    ['Term', intent.term ? (intent.term.formatted
      ?? [intent.term.length != null && intent.term.unit ? `${intent.term.length} ${intent.term.unit}s` : null,
          intent.term.startDate ? `from ${intent.term.startDate}` : null].filter(Boolean).join(' ')) : null],
    ['Document type', intent.documentType],
  ], 'facts facts--cols');

  section.append(dl ?? el('p.card__empty', {}, [absent('the extractor returned no fields')]));

  if (intent.clauses.length) {
    section.append(el('h3.minihead', { text: 'Clauses requested' }));
    const ul = el('ul.taglist');
    for (const clause of intent.clauses) ul.append(el('li.tag', { text: clause.label }));
    section.append(ul);
  }
  if (intent.assumptions.length) {
    section.append(el('h3.minihead', { text: 'Assumptions the agent made' }));
    const ul = el('ul.assumptions__list');
    for (const a of intent.assumptions) ul.append(el('li.assumptions__item', { text: a }));
    section.append(ul);
  }
  return section;
}

/* ────────────────────────────────────────────────────── redaction ─────── */

function redactionSection(redaction) {
  const section = el('section.card.card--quiet');
  section.append(el('div.card__head.card__head--inline', {}, [
    el('h2.card__title', { text: 'PII pass' }),
    redaction.applied
      ? pill(redaction.count != null ? `${redaction.count} redacted` : 'Applied', 'ok', 'i-check')
      : pill('Not applied', 'caution', 'i-alert'),
  ]));
  const bits = [];
  if (redaction.provider) bits.push(`Run by ${redaction.provider}`);
  if (redaction.note) bits.push(redaction.note);
  if (bits.length) section.append(el('p.card__sub', { text: bits.join('. ') }));
  return section;
}

/* ────────────────────────────────────────────────────────── diff ──────── */

function diffSection(diff) {
  const section = el('section.card');

  const head = el('div.card__head');
  head.append(el('h2.card__title', { text: 'Clause diff' }));
  const tplBits = [diff.template.name, diff.template.version ? `v${diff.template.version}` : null].filter(Boolean);
  head.append(el('p.card__sub', { text: `Against ${tplBits.join(' ')}.` }));
  section.append(head);

  const summary = el('ul.diffsummary');
  for (const key of ['modified', 'added', 'removed', 'unchanged']) {
    const count = diff.counts[key];
    if (!count) continue;
    const copy = api.CLAUSE_COPY[key];
    summary.append(el(`li.diffsummary__item.diffsummary__item--${copy.tone}`, {}, [
      el('span.diffsummary__sign', { text: copy.sign, 'aria-hidden': 'true' }),
      el('span.diffsummary__count', { text: String(count) }),
      el('span.diffsummary__label', { text: copy.label.toLowerCase() }),
    ]));
  }
  if (summary.childElementCount) section.append(summary);

  if (!diff.clauses.length) {
    section.append(el('p.card__empty', {}, [absent('the diff contained no clauses')]));
    return section;
  }

  const listEl = el('ol.clauses');
  for (const clause of diff.clauses) listEl.append(clauseRow(clause));
  section.append(listEl);
  return section;
}

function clauseRow(clause) {
  const copy = api.CLAUSE_COPY[clause.status] ?? api.CLAUSE_COPY.unchanged;
  const li = el(`li.clause.clause--${copy.tone}`);

  const changed = clause.status !== 'unchanged';
  const hasText = Boolean(clause.before || clause.after);

  // Unchanged clauses collapse; changed ones open, because they are the reason
  // this screen exists and hiding them behind a click is a small betrayal.
  const wrap = changed && hasText ? el('details.clause__wrap', { open: true }) : el('div.clause__wrap');
  const headTag = changed && hasText ? 'summary.clause__head' : 'div.clause__head';
  const head = el(headTag);

  head.append(el('span.clause__sign', { text: copy.sign, 'aria-hidden': 'true' }));
  head.append(el('span.clause__num', { text: clause.number }));
  head.append(el('span.clause__heading', { text: clause.heading }));
  head.append(el(`span.clause__status.clause__status--${copy.tone}`, { text: copy.label }));
  wrap.append(head);

  const body = el('div.clause__body');
  if (clause.note) body.append(el('p.clause__note', { text: clause.note }));

  // An unchanged clause is listed so the reviewer can see it was checked, not so
  // they can re-read the template. Its text stays collapsed out of the way.
  if (changed && hasText) {
    const { segments, derived } = segmentsFor(clause);
    const marked = segments.filter((s) => s.op !== 'equal');

    if (segments.length) {
      const text = el('p.clause__text');
      for (const seg of segments) {
        if (seg.op === 'equal') text.append(document.createTextNode(seg.text));
        else if (seg.op === 'insert') text.append(el('ins.diff__ins', { text: seg.text }));
        else text.append(el('del.diff__del', { text: seg.text }));
      }
      body.append(text);

      // Only explain the colours when there are colours to explain.
      if (marked.length) {
        const legend = el('p.clause__legend');
        legend.append(el('span.legendkey', {}, [el('ins.diff__ins', { text: 'added' })]));
        legend.append(el('span.legendkey', {}, [el('del.diff__del', { text: 'removed' })]));
        if (derived) {
          legend.append(el('span.clause__derived', {
            text: 'word split computed in-browser from the two texts the server sent',
          }));
        }
        body.append(legend);
      }
    } else {
      body.append(el('p.clause__text', { text: clause.after || clause.before }));
    }
  } else if (changed) {
    body.append(el('p.clause__text', {}, [absent('the server sent no text for this clause')]));
  }

  if (body.childElementCount) wrap.append(body);
  li.append(wrap);
  return li;
}

/* ───────────────────────────────────────────────────── decision ───────── */

function decisionSection(approval) {
  const section = el('section.card.decide');

  if (approval.decision === 'approved' || approval.decision === 'sent') {
    section.append(el('div.card__head.card__head--inline', {}, [
      el('h2.card__title', { text: 'Decision' }),
      pill('Approved', 'ok', 'i-check'),
    ]));
    const bits = [
      approval.decidedBy ? `by ${approval.decidedBy}` : null,
      dateTime(approval.decidedAt),
    ].filter(Boolean);
    section.append(el('p.card__sub', { text: bits.length ? `Approved ${bits.join(' · ')}.` : 'Approved.' }));
    if (approval.reason) section.append(el('p.decide__reason', { text: approval.reason }));
    return section;
  }

  if (approval.decision === 'rejected') {
    section.append(el('div.card__head.card__head--inline', {}, [
      el('h2.card__title', { text: 'Decision' }),
      pill('Rejected', 'blocked', 'i-x'),
    ]));
    const bits = [approval.decidedBy ? `by ${approval.decidedBy}` : null, dateTime(approval.decidedAt)].filter(Boolean);
    section.append(el('p.card__sub', { text: bits.length ? `Rejected ${bits.join(' · ')}.` : 'Rejected.' }));
    section.append(el('div.decide__reasonbox', {}, [
      el('p.decide__reasonlabel', { text: 'Reason given' }),
      el('p.decide__reason', { text: approval.reason || '—' }),
    ]));
    return section;
  }

  /* ---- undecided: the actual decision UI ------------------------------- */
  section.append(el('div.card__head', {}, [
    el('h2.card__title', { text: 'Your decision' }),
    el('p.card__sub', { text: 'Approving releases the signature call to the backend. Rejecting requires a reason, which is written into the audit trail.' }),
  ]));

  const errorSlot = el('div.decide__error', { hidden: true });
  section.append(errorSlot);

  const actions = el('div.decide__actions');

  const approveBtn = el('button.btn.btn--approve', { type: 'button' }, [
    icon('i-check', 'btn__icon'), el('span.btn__text', { text: 'Approve' }),
  ]);
  const rejectBtn = el('button.btn.btn--danger', { type: 'button', 'aria-expanded': 'false', 'aria-controls': 'reject-form' }, [
    icon('i-x', 'btn__icon'), el('span.btn__text', { text: 'Reject' }),
  ]);
  actions.append(approveBtn, rejectBtn);
  section.append(actions);

  /* reject needs a reason before it will submit */
  const form = el('form.rejectform', { id: 'reject-form', hidden: true, novalidate: true });
  form.append(el('label.field__label', { for: 'reject-reason', text: 'Why is this being rejected? (required)' }));
  const textarea = el('textarea.field__textarea', {
    id: 'reject-reason', name: 'reason', rows: '3', required: true, maxlength: '600',
    placeholder: 'e.g. The payment term was changed from 30 to 60 days without authority.',
    'aria-describedby': 'reject-help',
  });
  form.append(textarea);
  form.append(el('p.field__help', { id: 'reject-help', text: 'This text is stored on the approval record and appears in the audit trail.' }));

  const confirm = el('button.btn.btn--danger.btn--sm', { type: 'submit', disabled: true }, [
    el('span.btn__text', { text: 'Confirm rejection' }),
  ]);
  const cancel = el('button.btn.btn--quiet.btn--sm', { type: 'button' }, [el('span.btn__text', { text: 'Cancel' })]);
  form.append(el('div.rejectform__actions', {}, [confirm, cancel]));
  section.append(form);

  textarea.addEventListener('input', () => { confirm.disabled = textarea.value.trim().length === 0; });

  rejectBtn.addEventListener('click', () => {
    const open = form.hidden;
    form.hidden = !open;
    rejectBtn.setAttribute('aria-expanded', String(open));
    if (open) textarea.focus();
  });
  cancel.addEventListener('click', () => {
    form.hidden = true;
    rejectBtn.setAttribute('aria-expanded', 'false');
    rejectBtn.focus();
  });

  const fail = (err) => {
    clear(errorSlot);
    errorSlot.append(errorBlock(err, 'The decision was not recorded.'));
    errorSlot.hidden = false;
  };

  approveBtn.addEventListener('click', async () => {
    errorSlot.hidden = true;
    try {
      await withBusy(approveBtn, 'Approving…', async () => {
        const result = await api.approve(approval.id);
        announce('Approved. The signature step is now unlocked.');
        await afterDecision(result.approval?.id ?? approval.id);
      });
    } catch (err) { fail(err); }
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const reason = textarea.value.trim();
    if (!reason) { textarea.focus(); return; }
    errorSlot.hidden = true;
    try {
      await withBusy(confirm, 'Recording…', async () => {
        const result = await api.reject(approval.id, reason);
        announce('Rejected. The reason was written to the audit trail.');
        await afterDecision(result.approval?.id ?? approval.id);
      });
    } catch (err) { fail(err); }
  });

  return section;
}

/** Reload both the row and the detail so nothing on screen is stale. */
async function afterDecision(id) {
  await refresh();
  await select(id);
}

/* ────────────────────────────────────────────────── the signature gate ── */

/**
 * The gate. Before approval it is inert and says so. After approval it becomes
 * the one live control on the screen — and it still does not belong to the agent:
 * pressing it asks the *backend* to call eSign with credentials of its own.
 */
function gateSection(approval, signature) {
  const sent = signature?.status === 'sent' || approval.decision === 'sent';
  const approved = approval.decision === 'approved' || approval.decision === 'sent';
  const blocked = signature ? signature.blocked && !approved : !approved;

  const section = el(`section.card.gate.gate--${sent ? 'sent' : blocked ? 'locked' : 'open'}`);
  section.append(el('div.gate__bar', { 'aria-hidden': 'true' }));

  const body = el('div.gate__body');
  const head = el('div.gate__head');
  head.append(icon(sent ? 'i-check' : blocked ? 'i-lock' : 'i-unlock', 'gate__icon'));

  const headText = el('div');
  headText.append(el('h2.card__title', {
    text: sent ? 'Sent for signature' : blocked ? 'Send for signature — blocked' : 'Send for signature — unlocked',
  }));
  headText.append(el('p.card__sub', {
    text: sent
      ? 'The backend made this call. The agent was never given the tool.'
      : blocked
        ? 'No approval on record. This action is not reachable by the agent and not reachable by you until a decision is made above.'
        : 'A human approved it, so the backend may now make the call. This is the only path to a signature in the whole system.',
  }));
  head.append(headText);
  body.append(head);

  if (approval.decision === 'rejected') {
    body.append(el('p.gate__why', { text: 'This document was rejected. There is no path from here to a signature.' }));
    section.append(body);
    return section;
  }

  if (sent && signature) {
    body.append(envelopeFacts(signature));
    section.append(body);
    return section;
  }

  const errorSlot = el('div.decide__error', { hidden: true });
  body.append(errorSlot);

  const button = el(`button.btn.${blocked ? 'btn--blocked' : 'btn--approve'}`, {
    type: 'button',
    disabled: blocked || null,
    'aria-describedby': 'gate-why',
  }, [
    icon(blocked ? 'i-lock' : 'i-arrow', 'btn__icon'),
    el('span.btn__text', { text: 'Send for signature' }),
  ]);

  const why = el('p.gate__why', {
    id: 'gate-why',
    text: blocked
      ? 'Disabled until the decision above is made. The button is not a suggestion — the server refuses the same call.'
      : 'Calls the backend, which holds the eSign credentials. The agent has no route to this endpoint.',
  });

  body.append(el('div.gate__actions', {}, [button, why]));

  if (!blocked) {
    button.addEventListener('click', async () => {
      errorSlot.hidden = true;
      try {
        await withBusy(button, 'Sending…', async () => {
          const envelope = await api.sendForSignature(approval.id);
          clear(body);
          const okHead = el('div.gate__head');
          okHead.append(icon('i-check', 'gate__icon'));
          okHead.append(el('div', {}, [
            el('h2.card__title', { text: 'Sent for signature' }),
            el('p.card__sub', { text: 'The backend made this call. The agent was never given the tool.' }),
          ]));
          body.append(okHead);
          body.append(envelopeFacts(envelope));
          section.className = 'card gate gate--sent';
          announce('Sent for signature by the backend.');
          await refresh();
        });
      } catch (err) {
        clear(errorSlot);
        errorSlot.append(errorBlock(err, 'The signature call did not go through.'));
        errorSlot.hidden = false;
      }
    });
  }

  section.append(body);
  return section;
}

function envelopeFacts(signature) {
  const wrap = el('div.envelope');

  const dl = facts([
    ['Envelope', signature.envelopeId, { mono: true }],
    ['Provider', signature.providerLabel ?? signature.provider],
    ['Status', signature.status],
    ['Sent', dateTime(signature.sentAt)],
    ['Called by', signature.calledBy],
    ['Credentials', signature.credentialSource, { mono: true }],
  ]);
  if (dl) wrap.append(dl);

  if (signature.recipients.length) {
    wrap.append(el('h3.minihead', { text: 'Recipients' }));
    const ul = el('ul.recipients');
    for (const person of signature.recipients) {
      const li = el('li.recipient');
      li.append(el('span.recipient__name', { text: person.name || person.email }));
      if (person.email && person.name) li.append(el('span.recipient__email', { text: person.email }));
      if (person.role) li.append(el('span.recipient__role', { text: person.role }));
      ul.append(li);
    }
    wrap.append(ul);
  }

  if (signature.note) wrap.append(el('p.card__foot', { text: signature.note }));
  if (!wrap.childElementCount) wrap.append(absent('the server described no envelope'));
  return wrap;
}
