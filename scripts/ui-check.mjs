/**
 * Drive the real UI the way a judge would and report what actually happened.
 *
 * A server that answers curl correctly can still ship a front end that never
 * renders — the previous project shipped exactly that kind of gap twice. So
 * this walks compose -> queue -> audit in a real browser, collects every
 * console message and failed request, and fails loudly rather than printing
 * something reassuring.
 *
 * Run: node scripts/ui-check.mjs  (expects the server on :3000)
 */
import { chromium } from 'file:///C:/Users/nicki/Desktop/Last%20hope/tools/video/node_modules/playwright/index.mjs';

const BASE = process.env.UI_CHECK_BASE ?? 'http://localhost:3000';
const SHOTS = process.env.UI_CHECK_SHOTS ?? 'C:/Users/nicki/Desktop/Last hope/tools/video/out/handoff';

const problems = [];
const note = (m) => console.log('  ' + m);

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });

const consoleMsgs = [];
page.on('console', (m) => { const l = m.location(); consoleMsgs.push(`${m.type()}: ${m.text()}${l?.url ? '  <- ' + l.url : ''}`); });
page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
page.on('requestfailed', (r) => problems.push(`requestfailed: ${r.url()} ${r.failure()?.errorText ?? ''}`));
const badResponses = [];
page.on('response', (r) => {
  if (r.status() >= 400) badResponses.push(`${r.status()} ${r.url()}`);
});

const step = async (name, fn) => {
  try {
    await fn();
    note(`PASS  ${name}`);
  } catch (err) {
    problems.push(`${name}: ${err.message}`);
    note(`FAIL  ${name}\n        ${err.message}`);
  }
};

console.log('\nhandoff UI walk\n');

await step('landing renders', async () => {
  const res = await page.goto(BASE, { waitUntil: 'networkidle', timeout: 30000 });
  if (!res || res.status() >= 400) throw new Error(`HTTP ${res?.status()}`);
  const title = await page.title();
  if (!title || /^\s*$/.test(title)) throw new Error('no document title');
  note(`      title: ${title}`);
});

await step('the withheld-capability panel is present and says what is missing', async () => {
  const text = await page.locator('body').innerText();
  if (!/sign/i.test(text)) throw new Error('nothing on the page mentions signing at all');
});

await step('a starter fills the prompt', async () => {
  const starter = page.locator('#starters-list button, .starter, [data-starter]').first();
  if ((await starter.count()) === 0) throw new Error('no starter control found');
  await starter.click();
  await page.waitForTimeout(400);
  const val = await page.locator('#prompt-input').inputValue().catch(() => '');
  if (!val) throw new Error('prompt input still empty after clicking a starter');
  note(`      prompt: ${val.slice(0, 70)}`);
});

await step('running the agent reaches a result', async () => {
  await page.locator('#btn-run').click();
  await page.waitForFunction(
    () => {
      const t = document.body.innerText;
      return /approval|queue|staged|verdict|stopped/i.test(t);
    },
    { timeout: 60000 },
  );
});

await step('the run produced no placeholder leakage', async () => {
  const text = await page.locator('body').innerText();
  const leaked = text.match(/\{\{[a-zA-Z0-9_.]+\}\}/g);
  if (leaked) throw new Error(`unfilled placeholders on screen: ${[...new Set(leaked)].join(', ')}`);
  for (const bad of ['undefined', 'NaN', '[object Object]', 'lorem ipsum']) {
    if (text.includes(bad)) throw new Error(`"${bad}" is visible on screen`);
  }
});

await page.screenshot({ path: `${SHOTS}/01-compose.png`, fullPage: false }).catch(() => {});

await step('the approval queue shows a verdict', async () => {
  const toQueue = page.locator('#btn-to-queue');
  if ((await toQueue.count()) > 0) await toQueue.click().catch(() => {});
  await page.waitForTimeout(1200);
  const text = await page.locator('body').innerText();
  if (!/approve|freigab|verdict|require/i.test(text)) throw new Error('no verdict or approve control visible');
});

await page.screenshot({ path: `${SHOTS}/02-queue.png`, fullPage: false }).catch(() => {});

await step('the audit view renders a chain', async () => {
  const audit = page.locator('[data-tab="audit"], [data-screen="audit"], #btn-audit, a[href="#audit"]').first();
  if ((await audit.count()) > 0) await audit.click().catch(() => {});
  await page.waitForTimeout(1200);
  const text = await page.locator('body').innerText();
  if (!/audit|hash|chain|protokoll/i.test(text)) throw new Error('audit view shows nothing recognisable');
});

await page.screenshot({ path: `${SHOTS}/03-audit.png`, fullPage: false }).catch(() => {});

const errors = consoleMsgs.filter((m) => m.startsWith('error'));
console.log(`\n  console messages: ${consoleMsgs.length} (errors: ${errors.length})`);
for (const e of errors.slice(0, 8)) console.log(`    ${e}`);
for (const m of consoleMsgs.filter((x) => !x.startsWith('error')).slice(0, 5)) console.log(`    ${m}`);

await browser.close();

console.log(`\n${problems.length === 0 ? 'UI walk clean' : `${problems.length} PROBLEM(S)`}`);
for (const p of problems) console.log(`  - ${p}`);
process.exit(problems.length === 0 && errors.length === 0 ? 0 : 1);
