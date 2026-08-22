/**
 * app.js — boot, routing and the shell.
 *
 * Three screens, one hash route each:
 *   #/compose
 *   #/queue      #/queue/:approvalId
 *   #/audit      #/audit/:documentId
 *
 * The router is deliberately plain. Deep links matter here because the compose
 * screen hands the reader straight to the document it just staged, and because a
 * judge who wants to show someone the broken-chain screen should be able to send
 * them the URL.
 */

import * as api from './api.js';
import * as compose from './compose.js';
import * as queue from './queue.js';
import * as audit from './audit.js';
import { $, $$, el, clear, show, focusHeading, announce } from './ui.js';

const SCREENS = ['compose', 'queue', 'audit'];
let currentScreen = null;

/* ═════════════════════════════════════════════════════════════ routing ══ */

function parseRoute() {
  const raw = (window.location.hash || '').replace(/^#\/?/, '');
  const [name, param] = raw.split('/').map((part) => (part ? decodeURIComponent(part) : ''));
  return {
    screen: SCREENS.includes(name) ? name : 'compose',
    param: param || null,
  };
}

async function route() {
  const { screen, param } = parseRoute();

  for (const id of [...SCREENS, 'error']) show($(`#screen-${id}`), id === screen);

  for (const tab of $$('.tabs__tab')) {
    const on = tab.dataset.tab === screen;
    tab.classList.toggle('is-on', on);
    if (on) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }

  const changed = currentScreen !== screen;
  currentScreen = screen;

  if (screen === 'compose') {
    if (changed) focusHeading($('#compose-title'));
    compose.focusPrompt();
  } else if (screen === 'queue') {
    if (changed) focusHeading($('#queue-title'));
    await queue.enter(param);
  } else if (screen === 'audit') {
    if (changed) focusHeading($('#audit-title'));
    await audit.enter(param);
  }
}

/* ═══════════════════════════════════════════════════════════ the shell ══ */

/** The fixture/live badge. It states which mode the reviewer is actually in. */
function renderMode(health) {
  const badge = $('#mode-badge');
  if (!health.mode) { show(badge, false); return; }

  const live = health.mode === 'live';
  badge.classList.toggle('mode--live', live);
  badge.querySelector('.mode__text').textContent = live ? 'Live APIs' : 'Fixture mode';
  badge.title = live
    ? 'Requests are going to the real provider endpoints.'
    : 'No API keys are configured, so the server is replaying recorded response shapes. Every screen still works end to end.';
  show(badge, true);

  const providers = health.providers.filter((p) => p.label);
  if (providers.length) {
    const foot = $('#foot-providers');
    clear(foot);
    foot.append(document.createTextNode('Providers: '));
    providers.forEach((provider, index) => {
      if (index) foot.append(document.createTextNode(' · '));
      foot.append(el('span.footprov', {}, [
        el('span.footprov__name', { text: provider.label }),
        el('span.footprov__mode', { text: provider.mode ?? (provider.configured ? 'live' : 'fixture') }),
      ]));
    });
  }
}

function fatal(err) {
  for (const id of SCREENS) show($(`#screen-${id}`), false);
  show($('#screen-error'), true);
  $('#fatal-body').textContent = err?.message
    || 'The server did not answer. Start it with `npm start` and reload this page.';
  const hint = $('#fatal-hint');
  if (err?.hint) { hint.textContent = err.hint; show(hint, true); } else show(hint, false);
  focusHeading($('#fatal-title'));
}

/** Keep the queue tab badge honest without making the queue screen own it. */
function renderQueueCount(list) {
  const badge = $('#queue-count');
  const pending = list.filter((item) => item.decision === 'pending').length;
  if (!pending) { show(badge, false); return; }
  badge.textContent = String(pending);
  badge.setAttribute('aria-label', `${pending} awaiting decision`);
  show(badge, true);
}

async function refreshQueueCount() {
  try {
    renderQueueCount(await api.listApprovals('pending'));
  } catch {
    // A count is a nicety. Failing to fetch it must not blank a working screen.
    show($('#queue-count'), false);
  }
}

/* ═══════════════════════════════════════════════════════════════ boot ═══ */

async function boot() {
  $('#btn-retry').addEventListener('click', () => window.location.reload());

  let health;
  try {
    health = await api.getHealth();
  } catch (err) {
    fatal(err);
    return;
  }
  renderMode(health);

  compose.init({
    onDocumentStaged: async () => {
      await refreshQueueCount();
      await audit.refreshDocuments();
      announce('A document was staged for approval.');
    },
  });
  queue.init({ onQueueChanged: renderQueueCount });
  audit.init();

  window.addEventListener('hashchange', () => { route().catch(() => {}); });
  await route();
  await refreshQueueCount();
}

boot().catch((err) => fatal(err));
