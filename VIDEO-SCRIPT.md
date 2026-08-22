# Demo video script — Handoff

**Target length: 2:52.** All four sponsor tracks — Foxit, Xano, Nutrient DWS and Doctavian — ask for a
demo video of **two to four minutes**. 2:52 clears the floor with margin and stays comfortably under
three minutes, so one recording serves all four submissions.

**This video is machine-produced.** Playwright drives the browser, speech synthesis reads the lines,
ffmpeg assembles. So the script has three columns per beat: **on screen** (what the viewer sees),
**Playwright** (the exact actions and selectors), and **say** (the narration, verbatim).

**Written for speech synthesis.** Every sentence is short and ends in a full stop. No subordinate
clauses, no parentheses, no tongue-twisters, no numerals where words read better. Pronunciation
substitutions are listed at the bottom and are already applied in the spoken lines — say what is
written.

**The held beat is beat six, the approval queue.** That is the moment the agent has been stopped and a
person is deciding. It gets thirty-eight seconds, more than twice any other beat, and the camera does
not move during it except to scroll one panel.

---

## Pre-flight

- [ ] `npm install && npm start`, and load `http://localhost:3000` once so the server is warm.
- [ ] Fixture mode — no `.env` at all, or every key absent. The mode badge should read *fixture*.
      That is what we want on camera: it proves the reviewer can reproduce this from a clone.
- [ ] `ALLOW_TAMPER_DEMO` on, so `#btn-tamper` exists. It is on by default in fixture mode.
- [ ] Restart the server immediately before recording, so the queue and the audit trail are empty and
      the run on camera is the first one.
- [ ] Browser at 1600 × 900, zoom one hundred percent, no bookmarks bar, one tab.
- [ ] Confirm `GET /api/health` returns `ok: true` before rolling.
- [ ] Burn in subtitles. Judges often watch muted.

---

## Shot list

### Beat 1 — The problem — 0:00 → 0:14 (14s)

**On screen:** The Compose screen, still. Nothing moves. The heading *"Describe the document you
need."* and the empty prompt box.

**Playwright:**
```js
await page.goto('http://localhost:3000/#/compose');
await page.waitForSelector('#compose-form');
// hold still — no mouse movement for the whole beat
```

**Say:**
> "An A.I. agent can write a contract in seconds.
> The question is what happens next.
> Most agents would send it for signature.
> This one cannot.
> Here is why that matters."

---

### Beat 2 — The request — 0:14 → 0:30 (16s)

**On screen:** The cursor lands in the prompt box. The sentence types out character by character. The
character counter under the box climbs. Then the *Run the agent* button is pressed.

**Playwright:**
```js
await page.click('#prompt-input');
await page.type('#prompt-input',
  'Draft a freelance contract for Anna Weber, 12 weeks, EUR 6,400 per month, ' +
  'German law, with an NDA clause.', { delay: 38 });
await page.waitForTimeout(600);
await page.click('#btn-run');
```

**Say:**
> "I ask for a contract in plain language.
> A freelancer. Twelve weeks. Six thousand four hundred euros a month.
> German law. And a confidentiality clause.
> That is the whole input."

---

### Beat 3 — The agent works — 0:30 → 0:48 (18s)

**On screen:** The *Structured intent* card fills in — counterparty, term, rate, governing law,
requested clauses. Below it the *Tool calls* list appears one row at a time, each naming its provider.

**Playwright:**
```js
await page.waitForSelector('#intent-card:visible');
await page.waitForSelector('#steps li');
await page.locator('#intent-facts').scrollIntoViewIfNeeded();
await page.waitForTimeout(1500);
await page.locator('#steps').scrollIntoViewIfNeeded();
// let the rows land on their own; do not click anything
```

**Say:**
> "First the agent turns my sentence into fields.
> Every rule later reads these fields. Not the prose.
> Then it works.
> It picks a template. It generates the document.
> It converts it to a P.D.F.
> It sends it through a redaction pass, so the personal data comes out.
> It compares the result to the approved template."

---

### Beat 4 — The stop — 0:48 → 1:08 (20s)

**On screen:** The locked panel — *"The agent stopped here."* — with the greyed-out **Send for
signature** button. Hover over the disabled button so the cursor shows it is not clickable, then let
the help text under it sit on screen.

**Playwright:**
```js
await page.waitForSelector('#stop-card:visible');
await page.locator('#stop-card').scrollIntoViewIfNeeded();
await page.waitForTimeout(1200);
await page.hover('#stop-card .btn--blocked');   // the disabled Send for signature button
await page.waitForTimeout(2000);
await page.locator('#stop-why').scrollIntoViewIfNeeded();
```

**Say:**
> "And then it stops.
> Look at this button. It is dead.
> It is not dead because the agent was refused.
> Signing was never in the tool list the agent was built with.
> The signing key is not in the agent's process at all.
> It is in a module the agent cannot import.
> That is the difference between should not, and cannot."

---

### Beat 5 — What the agent can reach — 1:08 → 1:22 (14s)

**On screen:** The *Agent capabilities* panel on the right. The seven tools listed, and the absences
called out below them.

**Playwright:**
```js
await page.locator('#capabilities').scrollIntoViewIfNeeded();
await page.waitForTimeout(1000);
await page.locator('#cap-body').scrollIntoViewIfNeeded();
await page.waitForTimeout(2500);
```

**Say:**
> "This is every tool the agent has. Seven.
> There is no signing tool.
> There is also no generic web tool, and no shell.
> That second part is the one people forget.
> A key inside reach is a key.
> You can check this list yourself. It is a real endpoint."

---

### Beat 6 — HELD BEAT: a human decides — 1:22 → 2:00 (38s)

**On screen:** Click through to the approval queue. One document waiting. Open it. The verdict, the
named rules that fired, the rules that were checked and passed, and the clause diff against the
approved template. Scroll the detail panel slowly — this is the only scroll in the beat.

**Playwright:**
```js
await page.click('#btn-to-queue');                       // → #/queue
await page.waitForSelector('#queue-items li');
await page.waitForTimeout(1200);
await page.click('#queue-items li:first-child');         // li.qlist__item[data-doc-id="…"]
await page.waitForSelector('#verdict');
await page.waitForTimeout(2000);

await page.locator('#rules-fired').scrollIntoViewIfNeeded();
await page.waitForTimeout(5000);                         // hold on the rules

await page.locator('#clause-diff').scrollIntoViewIfNeeded();
await page.waitForTimeout(6000);                         // hold on the diff — the longest hold
```

**Say:**
> "Now a person decides.
> This is the approval queue, and it is the whole product.
> Notice what it shows me first.
> Not the document. The differences.
> Three rules fired.
> The counterparty is new. Nobody has ever checked that this company exists.
> The total value is about seventeen thousand seven hundred euros.
> The prompt only said six thousand four hundred. The engine worked out the rest.
> And one clause does not match the approved template.
> The confidentiality period is forever. The template says three years.
> That is the sentence a human should read.
> Five other rules were checked, and passed. It shows me those too.
> A queue full of documents gets rubber stamped.
> A queue full of differences gets read."

*Note: the three numbers spoken here — the rule count, the derived value, and the clause deviation —
must be read off the screen at record time. If the shipped rule set produces different ones, change
the line, not the screen. Never say a number the viewer cannot see.*

---

### Beat 7 — Approval unlocks the signature — 2:00 → 2:16 (16s)

**On screen:** Click **Approve**. The status flips, and the eSign result panel appears naming which
credential made the call.

**Playwright:**
```js
await page.click('#btn-approve');
await page.waitForSelector('#esign-result');
await page.waitForTimeout(3500);
```

**Say:**
> "I approve it.
> Only now does the signature request go out.
> And the agent did not send it. The back end did.
> Different credentials. A different host. A different login.
> The agent never held the key that made this call."

---

### Beat 8 — The record — 2:16 → 2:40 (24s)

**On screen:** The Audit trail screen. Press *Verify chain* — it passes. Then press *Corrupt one
entry* and verify again — it fails, and names the first broken link.

**Playwright:**
```js
await page.click('[data-tab="audit"]');                  // → #/audit
await page.waitForSelector('#chain .event');
await page.waitForTimeout(1200);

await page.click('#btn-verify');
await page.waitForSelector('#verify-result:visible');
await page.waitForTimeout(3000);                         // hold on the pass

await page.locator('#demozone').scrollIntoViewIfNeeded();
await page.click('#btn-tamper');
await page.waitForSelector('#tamper-status:visible');
await page.waitForTimeout(1200);

await page.click('#btn-verify');
await page.waitForSelector('#verify-result:visible');
await page.waitForTimeout(4000);                         // hold on the failure
```

**Say:**
> "Every step is written to a chain.
> Each entry is hashed together with the one before it.
> The chain verifies.
> Now watch. I will edit one stored entry by hand.
> This is exactly what someone with database access would do.
> Verify again.
> It fails, and it names the first broken link.
> A record you cannot test is not a record."

---

### Beat 9 — Close — 2:40 → 2:52 (12s)

**On screen:** Back to the Compose screen, still, with the mode badge visible in the corner.

**Playwright:**
```js
await page.click('[data-tab="compose"]');                // → #/compose
await page.waitForSelector('#compose-form');
await page.locator('#mode-badge').scrollIntoViewIfNeeded();
await page.waitForTimeout(6000);                         // hold, no movement
```

**Say:**
> "Handoff.
> The agent drafts. The agent stops. A person signs.
> The rules are a file you can edit, so you can move that line yourself.
> Clone it and run npm start.
> Everything you just saw runs with no keys at all."

---

## Timing table

| Beat | Content | Start | Length | Held? |
| --- | --- | --- | --- | --- |
| 1 | The problem | 0:00 | 14s | |
| 2 | The request | 0:14 | 16s | |
| 3 | The agent works | 0:30 | 18s | |
| 4 | The stop | 0:48 | 20s | ● |
| 5 | What the agent can reach | 1:08 | 14s | |
| 6 | **A human decides** | 1:22 | **38s** | ●●● |
| 7 | Approval unlocks the signature | 2:00 | 16s | |
| 8 | The record | 2:16 | 24s | ● |
| 9 | Close | 2:40 | 12s | |
| | **Total** | | **2:52** | |

---

## Selector contract

Every selector the script uses. If the build renames any of these, fix it here in the same commit —
a script that drives a stale selector fails silently by clicking nothing.

**Present in `public/index.html` today:**

| Selector | Beat |
| --- | --- |
| `#compose-form`, `#prompt-input`, `#btn-run` | 1, 2 |
| `#intent-card`, `#intent-facts`, `#steps` | 3 |
| `#stop-card`, `#stop-card .btn--blocked`, `#stop-why`, `#btn-to-queue` | 4 |
| `#capabilities`, `#cap-body` | 5 |
| `#queue-items`, `#queue-detail` | 6 |
| `[data-tab="compose"]`, `[data-tab="audit"]`, `#mode-badge` | 8, 9 |
| `#chain`, `#btn-verify`, `#verify-result`, `#demozone`, `#btn-tamper`, `#tamper-status` | 8 |

**Rendered by `public/app.js`, so they must be given these ids:**

| Selector | Beat | What it is |
| --- | --- | --- |
| `li.qlist__item[data-doc-id]` | 6 | one row per staged document, addressable by id |
| `#verdict` | 6 | the risk band and score block |
| `#rules-fired` | 6 | the named rules, fired and passed |
| `#clause-diff` | 6 | the clause-level deviation list |
| `#btn-approve` | 7 | the approve button |
| `#btn-reject` | — | present but not used on camera |
| `#esign-result` | 7 | where the post-approval eSign outcome renders |

---

## Speech synthesis notes

- **Pace: about two point two words per second.** The durations above assume that. If a voice runs
  fast, pad the gap between beats rather than speeding up the read.
- **Substitutions already applied in the lines above** — say them exactly as written:
  - "eSign" → **"e-sign"**, or as in beat 7, *"the signature request"*. A synthesiser reads *eSign*
    as one mangled word.
  - "PDF" → **"P.D.F."** with stops, or the voice runs it together.
  - "AI" → **"A.I."** for the same reason.
  - "€6,400" → **"six thousand four hundred euros"**. Never a numeral with a symbol.
  - "SHA-256" is not spoken at all. Beat 8 says *"hashed together with the one before it"*, which is
    the part that matters and does not need spelling out.
- **One sentence per audio clip.** Assemble the beat from clips with a short gap. A single long
  render makes the pauses uniform and the video feel flat.
- **Stop fully between sentences.** Each line above is one breath.
- **Do not read the screen aloud.** The viewer can read. Say what it means.

## After recording

- [ ] Watch it once with sound, all the way through.
- [ ] Confirm the total is between 2:00 and 4:00 — the window all four sponsors specify.
- [ ] Confirm the mode badge is legible in at least one frame, and that it says *fixture*.
- [ ] Confirm no personal window, tab, file path or email address appears in any frame.
- [ ] Confirm every number spoken in beat 6 matches what is on screen in that frame.
- [ ] Upload as **unlisted** — not private; judges must be able to open the link.
- [ ] Paste the link into all four Devpost submissions and open it in a private window to check it
      really plays.
