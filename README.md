# Handoff

**The agent drafts. The agent stops. A person signs.**

Handoff is a document agent with the signing capability removed from its reach — not refused at call
time, but absent from the tool list it was constructed with, and absent from the credentials its
process can load.

You type a request in plain language — *"draft a freelance contract for Anna Weber, twelve weeks,
EUR 6,400 per month, German law, with an NDA clause"* — and the agent extracts a structured intent,
looks up the approved template, checks the counterparty, drafts the document, scans it for personal
data, renders a preview, and lays out an **empty** signature box.

Then it stops. Every run ends in the same place.

What happens next is the product:

1. A **policy engine** — deterministic rules over extracted facts, not the model's opinion of its own
   work — returns a verdict, a risk band, and the **named rules** that fired, each with the statute
   or internal authority it rests on.
2. A **human** opens the approval queue, reads the fired rules and a clause-level diff against the
   approved template rather than a six-page PDF, and approves or rejects with a reason.
3. Only then does the **backend** — with its own separate credential, against a different host —
   create the signature envelope. The agent has no route to that endpoint.
4. Every step lands in an **append-only, hash-chained audit trail** that you can corrupt on purpose
   and watch the verifier catch.

Built for the DevNetwork [API + Cloud + AI] Hackathon 2026 — Foxit, Xano, Nutrient DWS and Doctavian
tracks.

---

## The problem this solves

Contract approval is already a job that exists. It is done in email threads, in a shared drive called
`Contracts_FINAL_v3`, and in a Slack message that says *"looks fine to me"*. The contract-lifecycle
suites that claim to fix it mostly rebuilt the email thread with a better colour scheme.

What none of them were designed for is the thing that is now actually happening: **the draft was not
written by a person.**

That changes the shape of the problem in one specific way. When a lawyer drafts and a manager
approves, the approval is a second opinion on a first opinion. When a language model drafts, the model
does not know which of its own sentences it invented. A liability cap that quietly changed from
EUR 50,000 to unlimited does not arrive with a lower confidence score. It looks exactly like the rest
of the document.

So the approval step stops being a formality and becomes the only thing between a plausible-looking
paragraph and a binding obligation. That is worth building properly, and it is worth arguing about
where exactly it goes — which is what [Where we drew the line, and
why](#where-we-drew-the-line-and-why) does.

---

## 60-second quickstart

```bash
npm install
npm start
# → http://localhost:3000
```

That is the whole setup. **No API keys are required to run this.** No account with Foxit, Xano,
Nutrient, Doctavian or Google. No credit card. No signup.

The app boots in **fixture mode** and every screen works end to end: the agent loop runs, the tool
calls execute in order, the document is drafted and rendered, the PII scan reports what it found, the
policy engine evaluates twenty-seven rules and returns a verdict with citations, the queue shows the
fired rules and the clause diff, approval releases the signature call, and the audit chain verifies.
Starter prompts are served by the server itself at `GET /api/examples`, so you do not have to think of
one — and so no example is offered that the loaded template library cannot actually satisfy.

**What fixture mode is and is not.** It is not `if (DEMO) return fakeData()`. The fixture/live switch
sits at the **transport** boundary, underneath request construction, in one file
(`server/providers/http.js`). In fixture mode the application genuinely builds every request,
sequences the multi-step flows, polls, parses, maps errors through a typed taxonomy and enforces the
rate limiter. The only thing that changes is whether the bytes go down a socket or come from a
recorded payload. A bug in the poll loop shows up on your laptop, not on stage.

What fixture mode does *not* do is pretend. The mode badge names the mode of every provider at all
times, `GET /api/health` reports the same thing as JSON, and nothing in the UI presents a recorded
response as a live one.

**Requirements:** Node 20 or newer — Node 24 is what it is developed on. Runtime dependencies are
`express` and `dotenv`. That is the complete list. No bundler, no transpiler, no build step: the
frontend is hand-written HTML, CSS and ES modules served as static files, which is deliberate,
because a demo video should not be able to be ruined by a toolchain.

### The 60-second tour, if you only click four things

1. **Compose** → press *Run the agent* on the first example. Watch the tool-call list. Then read the
   **Agent capabilities** panel beside it — the tools it was granted, and the tools it was withheld,
   each with the reason.
2. **Approval queue** → open the staged document. This is the held beat: the verdict, the named rules
   that fired with their statutory citations, and the clause diff. Approve it.
3. The **Send for signature** button was dead on the Compose screen and is now live here. Press it.
   The result panel names which credential made the call and who made it.
4. **Audit trail** → *Verify chain*. Then *Corrupt one entry* and verify again.

---

## Switching to live mode

Copy the example env file and fill in whichever keys you have:

```bash
cp .env.example .env
```

**Every value is optional and every provider is switched independently.** A key present means that one
provider goes live; everything else stays on fixtures. There are no invalid combinations — you can run
the agent live against Gemini while every document API stays recorded, or the reverse.

| Key | Provider | Absent → |
| --- | --- | --- |
| `GEMINI_API_KEY` (or `GOOGLE_AI_STUDIO_KEY`) | Google AI Studio — the agent's model | recorded agent turns |
| `FOXIT_API_KEY` + `FOXIT_CLIENT_ID` | Foxit PDF Services + Document Generation | recorded PDF pipeline |
| `FOXIT_ESIGN_KEY` | Foxit eSign — **a separate credential, on purpose** | recorded envelope creation |
| `NUTRIENT_API_KEY` | Nutrient DWS Processor API | recorded PII pass |
| `DOCTAVIAN_API_KEY` | Doctavian document generation | recorded template render |
| `XANO_BASE_URL` + `XANO_API_KEY` | Xano — the backend of record | in-process store, same interface |

Hosts and behaviour, all with working defaults:

| Variable | Default | What it does |
| --- | --- | --- |
| `FOXIT_BASE_URL` | `https://na1.fusion.foxit.com` | PDF Services + Document Generation host. |
| `FOXIT_ESIGN_BASE_URL` | `https://api.esign.foxit.com` | eSign host. Note it is a **different host** from the line above. Foxit publishes more than one regional eSign hostname, so this is overridable rather than hard-coded. |
| `NUTRIENT_BASE_URL` | `https://api.nutrient.io` | DWS Processor API host. |
| `NUTRIENT_PAID_TIER` | unset | Set `1` when the Nutrient account is paid, so the client stops assuming an evaluation watermark. |
| `NUTRIENT_APPLY_TO_FINAL` | unset | Set `1` to make the redacted document the signing artefact. Off by default — see [Known limitations](#known-limitations). |
| `DOCTAVIAN_BASE_URL` | `https://api.doctavian.com` | Doctavian host. |
| `DOCTAVIAN_ENABLED` | `1` | Set `0` to remove the Doctavian path entirely. A config change, not surgery. |
| `GEMINI_MODEL`, `GEMINI_BASE_URL`, `GEMINI_API_VERSION` | working defaults | Model and endpoint overrides. |
| `GEMINI_RPM` / `GEMINI_RPD` / `GEMINI_TPM` | free-tier figures | Rate-limit ceilings. `GEMINI_ENFORCE_LIMITS=1` applies them in fixture mode too, so the limiter is exercised without a key. |
| `POLICY_RULES_PATH` | `server/policy-rules.json` | Point the engine at a different rule set. This is how you A/B a policy change. |
| `STORE_DRIVER` | derived | Force the in-process store or the Xano store. |
| `FIXTURE_LATENCY_MS` | `140` | Simulated latency, so fixture mode has realistic timing on camera. |
| `LLM_MODE`, `FOXIT_MODE`, `FOXIT_ESIGN_MODE`, `NUTRIENT_MODE`, `DOCTAVIAN_MODE`, `XANO_MODE` | derived from key presence | Force one provider to `live` or `fixture`. This is how the live-mode branch gets exercised without a key, and how a demo is made reproducible with one. |

Restart the server after editing `.env`.

### Read this before you put a real key in

**No live call has been made from this codebase.** At the time of writing no account exists with any
of the four sponsors — this was built entirely against published documentation. That is stated again
under [Known limitations](#known-limitations), and it is the reason for two habits you will see
throughout the code:

- **Where a response shape is inferred from documentation rather than observed, there is a comment at
  that exact spot saying so.** Search for `INFERRED` to find every one.
- **Parsing is defensive.** `pick(source, ...paths)` in `server/providers/http.js` takes several
  candidate field paths and returns the first that exists, and the frontend client does the same. Where
  a vendor's own material shows two spellings, both are accepted.

This is not paranoia. The previous project in this repo family shipped against an API whose published
documentation disagreed with production in three places: a differently-named status field, an array
where the docs showed a keyed object, and a `format` parameter that silently changed the entire result
contract. Each one would have been a dead demo.

---

## Architecture

```
 ┌───────────────────────────────────────────────────────────────────────────────┐
 │  BROWSER — public/    three screens. ES modules, no framework, no bundler.    │
 │                                                                               │
 │   1  Compose    the prompt · the extracted intent · the tool calls, live      │
 │                 · the capability panel: granted tools AND withheld ones       │
 │   2  Queue      the verdict · the rules that fired, with citations            │
 │                 · the clause diff · APPROVE · then SEND                       │
 │   3  Audit      the hash chain · a verifier you can make fail on purpose      │
 └────────────────────────────────┬──────────────────────────────────────────────┘
                                  │  fetch(), same origin, JSON only.
                                  │  No credential of any kind reaches the browser.
 ┌────────────────────────────────▼──────────────────────────────────────────────┐
 │  EXPRESS — server/index.js  :3000                                             │
 │                                                                               │
 │    POST /api/compose                    run the agent, stage a document       │
 │    GET  /api/examples                   server-owned starter prompts          │
 │    GET  /api/agent/capabilities         granted tools + withheld tools + why  │
 │    GET  /api/documents                  staged documents                      │
 │    GET  /api/approvals[?status=]        the queue                             │
 │    GET  /api/approvals/:id              verdict · fired rules · clause diff   │
 │    POST /api/approvals/:id/approve      a named human decides                 │
 │    POST /api/approvals/:id/reject       …with a reason, which is stored       │
 │    POST /api/approvals/:id/send         ← the only door to the eSign call     │
 │    GET  /api/documents/:id/audit        the chain                             │
 │    POST /api/documents/:id/audit/verify recompute and report the first break  │
 │    GET  /api/health                     mode + configured, per provider       │
 └────────────────────────────────┬──────────────────────────────────────────────┘
                                  │
        ┌─────────────────────────┴────────────────────────────────────┐
        ▼   THE AGENT SIDE                                             ▼   THE DECIDING SIDE
 ┌───────────────────────────────────────────────┐        ┌─────────────────────────────────┐
 │ server/agent.js — the loop and the guard      │        │ server/policy.js                │
 │                                               │        │ server/policy-rules.json        │
 │  SEVEN TOOLS, and that is the whole list:     │        │                                 │
 │    lookup_template            Xano            │        │  deriveFacts() → 40+ facts from │
 │    lookup_clause              Xano            │        │  the staged document            │
 │    lookup_counterparty        Xano            │        │  evaluatePolicy() → verdict     │
 │    scan_for_pii               Nutrient DWS    │        │                                 │
 │    render_document_preview    Foxit           │        │  27 rules · 5 axes · citations  │
 │    generate_from_template     Doctavian       │        │  block > require-approval >     │
 │    place_signature_placeholder Foxit          │        │        auto-approve             │
 │                                               │        │  DEFAULT: require-approval      │
 │  No sign tool. No generic HTTP tool.          │        │  (fails closed — silence is     │
 │  No shell. No approve tool.                   │        │   not consent)                  │
 │                                               │        └──────────────┬──────────────────┘
 │  assertNoSigningCapability() inspects every   │                       │
 │  tool's name, description, parameters and     │                       ▼
 │  endpoint before it is offered to the model,  │        ┌─────────────────────────────────┐
 │  and again before every call.                 │        │  APPROVAL QUEUE                 │
 │  verifyGuardIntegrity() runs at import        │        │  a named human reads the fired  │
 │  against known signing tools — if the         │        │  rules and the clause diff,     │
 │  deny-list ever weakens, the server does      │        │  then approves or rejects       │
 │  not start.                                   │        └──────────────┬──────────────────┘
 └────────────────────┬──────────────────────────┘                       │
                      │                                                  │
                      │  the agent process holds:                        │
                      │    GEMINI_API_KEY · FOXIT_API_KEY                │
                      │    NUTRIENT_API_KEY · DOCTAVIAN_API_KEY          │
                      │                                                  │
 ═════════════════════╪═══════════════ THE LINE ═════════════════════════╪═══════════════════
                      │                                                  │
                      │   Nothing on the left can reach anything on the   │
                      │   right. Not by prompt injection, not by a        │
                      │   jailbreak, not by the model being clever —      │
                      │   because the credential is not in its process    │
                      │   and the module holding it is not in its         │
                      │   import graph.                                   │
                      ▼                                                  ▼
               (dead end)                          ┌──────────────────────────────────────┐
                                                   │ server/providers/esign.js            │
                                                   │                                      │
                                                   │  assertApproval() first — the client │
                                                   │  refuses to build a request at all   │
                                                   │  without an approval record.         │
                                                   │  Reads FOXIT_ESIGN_KEY: a different  │
                                                   │  credential, a different host.       │
                                                   │  Called from exactly one route:      │
                                                   │  POST /api/approvals/:id/send        │
                                                   └──────────────────┬───────────────────┘
                                                                      ▼
                                                          ┌────────────────────────┐
                                                          │  Foxit eSign           │
                                                          └────────────────────────┘

 ┌───────────────────────────────────────────────────────────────────────────────┐
 │  THE AUDIT TRAIL — append-only, hash-chained                                  │
 │                                                                               │
 │  Every box above writes here and nothing deletes. Each event carries the       │
 │  SHA-256 of (its own canonical JSON ‖ the previous event's hash), so altering   │
 │  any field of any event breaks every hash after it. The verifier walks the     │
 │  chain and reports the first index that stops matching.                       │
 └───────────────────────────────────────────────────────────────────────────────┘

 ┌───────────────────────────────────────────────────────────────────────────────┐
 │  THE FIXTURE / LIVE SWITCH — server/providers/http.js                         │
 │                                                                               │
 │    resolveMode({ forced, hasKey, provider })  →  'live' | 'fixture'            │
 │    live    → real fetch, with retry, backoff and a sliding-window limiter      │
 │    fixture → a handler that returns real Response objects from recordings      │
 │                                                                               │
 │  It sits underneath request construction. Both branches hand the same shape    │
 │  back to the same caller, so no caller anywhere contains a mode check.         │
 └───────────────────────────────────────────────────────────────────────────────┘
```

### The request flow in prose

1. The browser posts a plain-language prompt to `POST /api/compose`. No credential is ever sent to the
   browser, and the browser never talks to a vendor directly.
2. The agent extracts a **structured intent** — counterparty, document kind, term, rate, currency,
   governing law, requested clauses, hours per week, exclusivity, auto-renewal. **Everything
   downstream is evaluated against these fields, not against the prose**, because a rule that greps a
   PDF for the word "indemnity" is a rule a synonym defeats.
3. The agent calls its tools: `lookup_template` for the approved baseline, `lookup_clause` for
   individual approved wordings, `lookup_counterparty` for the relationship history that several
   policy rules depend on, `generate_from_template` where a template fits, `scan_for_pii` over the
   draft, `render_document_preview` for the PDF, and `place_signature_placeholder` to lay out an empty
   signature box.
4. The run ends. There is no branch that ends anywhere else.
5. `deriveFacts()` turns the staged document into the fact set the rules read — including a **derived**
   total contract value (rate × term, currency-normalised to EUR), a jurisdiction tier, a clause
   deviation score against the template, and the PII findings.
6. `evaluatePolicy()` evaluates twenty-seven rules and returns a verdict, a risk band, the fired rules
   with their explanations and citations, and the approver roles required.
7. A human opens the queue and decides. Approving records the decision; **rejecting requires a written
   reason**, which is stored on the approval record and appears in the audit trail.
8. `POST /api/approvals/:id/send` calls the eSign provider — which itself calls `assertApproval()`
   before building a request, so the refusal exists in two independent places.
9. Every step from 1 to 8 appended an event to the chain as it happened.

---

## Where we drew the line, and why

This is the part of the project that is an argument rather than an integration, so it gets the longest
section. The Foxit challenge leaves signing out of the agent's tool catalogue and says the handoff is
the interesting part. We agree, and we think the line as posed is in roughly the right place but drawn
with the wrong instrument. Here is the case.

### 1. The line is not "agents cannot be trusted"

Worth clearing away first, because it is the weak version of the argument and the one most easily
made by accident.

"Don't let the AI sign things" is a sentiment, not a design. It does not tell you what to do with a
renewal identical to the last fourteen. It does not tell you whether a EUR 200 order form and a
EUR 2,000,000 master services agreement get the same treatment. It generalises to "put a human in
front of everything", which is how you build an approval queue nobody reads.

The useful question is not *how much do we trust the agent*. It is **what is the cost of being wrong,
and who pays it.** That question has an answer that does not depend on how good the model is.

### 2. The line goes where the action becomes externally binding and practically irreversible

Everything the agent does before the signature is **internal and undoable**. A bad draft is deleted, a
wrong clause is edited, a hallucinated counterparty name is corrected. The blast radius is a file on
our side of the wall.

A signature is different in kind, not degree. It creates an obligation held by someone else, who has a
copy, who may have acted on it, and whose expectations are not something our database rolls back.
*"We can void it"* is a claim about our system, not theirs.

The rule set makes this the top axis rather than an afterthought. The first rule in the file is
`irreversible-qes-always-human`: a **qualified electronic signature** under Art. 25(2) eIDAS has the
same legal effect as a handwritten one and satisfies the statutory written form under § 126a BGB.
There is no undo. An autonomous system may prepare it; it may not be the last thing that touches it.
The second, `irreversible-binds-entity`, rests on § 164 BGB — authority to make declarations on behalf
of a company is delegated to *people*, and has never been delegated to this process.

We did consider the obvious alternative: sign automatically, keep a 24-hour void window. It is a real
design and it works for some categories. It fails here because it moves the guarantee from "this was
approved" to "we could undo it if we noticed", and the second one degrades silently — nobody notices
on a Saturday. The two compose fine, though: an organisation can run both.

### 3. The five axes, and what each is actually measuring

Every rule declares an `axis`. Each axis is a proxy for one specific way the unwinding gets expensive.

**`contract_value` — value at risk.** The crudest axis and the one every incumbent stops at. It is
also the one people get wrong twice: they read the *rate* rather than the *total*, and they let the
number stand alone. The demo prompt says "EUR 6,400 per month" and "twelve weeks"; `normalizeValue()`
derives the total and converts to EUR before any threshold sees it. And value never stands alone,
because **a zero-value document can be the worst one in the queue** — a mutual NDA with perpetual
survival and no carve-outs costs nothing and can lose you a product line. The thresholds ship at
EUR 10,000 (Finance), EUR 100,000 (Finance **and** a Geschäftsführer, two approvals), and EUR 250,000,
above which the workflow **blocks outright**: not because the risk is unmanageable but because above
that figure the review effort is out of proportion to the effort saved, and the honest answer is that
a person should have drafted it from the start.

**`counterparty` — who is on the other side.** Not really measuring the counterparty; measuring
**whether anyone has ever verified this entity exists**. `counterparty-first-engagement` fires when
there is no track record to lean on. `counterparty-unscreened` rests on § 10 GwG — screening is a
precondition of the signature, not a follow-up task. `counterparty-sanctions-hit` **blocks**, and
deliberately offers no approver, because § 18 AWG makes it a criminal offence and there is no
approval that makes it lawful. And `counterparty-open-dispute` stops a new contract with someone you
are already in dispute with, because whether the new engagement prejudices the open matter is a
judgement no scoring function should make.

**`clause_deviation` — what changed against the approved template.** The axis carrying the most signal
and the one almost nobody implements, because it needs the document rather than its metadata.

If the draft is identical to the template except for merge fields, a human reading it learns nothing.
If the agent *introduced* a liability cap, dropped a termination clause, or added an indemnity, that
is exactly where attention is worth its cost. Nine rules live here, and the sharpest are the ones that
**block**: `deviation-liability-weakened` fires on an unlimited-liability or cap-removed signal, and
its explanation is the reason the block is right rather than merely strict — under § 309 Nr. 7 BGB the
unlimited heads of liability cannot be excluded in pre-formulated terms, and a limitation that fails
takes the *whole clause* with it under § 306 BGB, leaving the company uncapped rather than partially
capped. A "small" edit to that clause is not a small version of the same document.
`deviation-unresolved-placeholder` also blocks and offers no approver, because a document with a
literal fill-in marker still in it is a drafting failure, not a risk judgement — and a countersigned
contract with a placeholder in it cannot be quietly fixed afterwards. And
`deviation-clause-removed` exists because **a deletion is the change least likely to be caught by
eye: there is no text left to read.**

**`jurisdiction` — the law the words operate under.** A governing law your organisation has no counsel
for is an unpriced risk the agent cannot see. `jurisdiction-changed-from-template` carries the sharpest
sentence in the file: this is the one change that alters the meaning of every other clause in the
document without editing any of them. `jurisdiction-outside-eea` exists because the approved templates
are constructions of German statute — BGB liability limits, UrhG rights of use, ZPO venue — and
outside that system the clauses survive as text but not as effect. Two DSGVO rules sit on this axis
too, because Art. 28 processing without an Auftragsverarbeitungsvertrag is an infringement *by
itself*, before anything goes wrong.

**`irreversibility` — the terms whose cost is not the contract value.** Auto-renewal, and the reason
it earns its own rule: the commitment is not the stated total, it is that figure repeated until
somebody remembers to stop it, and **nobody re-reads a contract that never expires.**

There is one rule that does not fit an axis neatly and is worth calling out because it is where the
domain modelling shows: `scheinselbstaendigkeit-risk`. A twelve-week, full-time, single-client
engagement at a fixed monthly rate under German law is a textbook bogus-self-employment pattern under
§ 611a BGB and § 7 SGB IV. A finding means back-dated social-security contributions for up to four
years, and it lands on **the client**, not the freelancer. That is not a drafting error — the document
is fine. It is a structural risk that exists only because of the *shape* of the engagement, and a rule
can encode it where a document review cannot see it.

### 4. How a verdict is reached, and the three properties that matter

```
facts  →  27 rules  →  verdicts + severities  →  strongest verdict + risk band + approvers
```

**It fails closed.** `settings.defaultVerdict` is `require-approval`, and the shipped reason says why:
*"No rule granted this document autonomous approval, so it stops at the boundary. Handoff fails
closed: silence is not consent."* A document that matches no rule at all is not thereby safe — it is
unrecognised, which is a different thing and a worse one.

**Auto-approve is a permission, never an override.** `verdictPrecedence` is
`["block", "require-approval", "auto-approve"]`, and the fast-lane rules carry a note saying exactly
that. A document can satisfy every condition of the established-counterparty fast lane and still stop,
because one deviation rule also fired. This is the single most important line in the engine: an
allow-rule that could beat a deny-rule is not a policy, it is a loophole.

**Rules can run in `monitor` mode.** `value-monitor-mid-range` fires on values between EUR 5,000 and
EUR 10,000 with severity zero and changes no verdict — it records how often it *would* have fired.
That is how a threshold change should be tested before it is made: with evidence about your own
traffic, not with an argument in a meeting. It is also the honest answer to "how do I know where to
put the line?" — you measure first.

Severity aggregates into a risk band (critical ≥ 80, high ≥ 55, elevated ≥ 25, low below that) and
rules name the **approver roles** they require: `finance`, `legal`, `compliance`, `dpo` (Data
Protection Officer), `hr`, `managing-director`, or the `requester`. Six-figure commitments need two.

### 5. The two fast lanes exist, and that is the point

The rule set ships with two `auto-approve` rules, both reachable:

- **`fast-lane-established-counterparty`** — under EUR 10,000, a known template, a deviation score of
  exactly zero, three or more prior contracts, screened, no open dispute, an EEA jurisdiction, no
  unresolved placeholders. Its explanation is the argument: *every clause here has already been
  approved by a person; approving them again teaches nobody anything.*
- **`fast-lane-nda-standard`** — an unmodified mutual NDA with a screened EEA counterparty.
  Deliberately does **not** require a prior relationship, and says so, because the whole purpose of an
  NDA is the conversation that happens before there is one.

We ship these enabled, not disabled-and-documented, because a boundary that never lets anything
through has not been designed — it has been avoided.

### 6. The strongest counter-argument, stated properly

Here is the objection, made as well as we can make it, because a version we can knock over is not
worth printing:

> *A well-scoped agent could sign low-value renewals unattended, and forcing a human into that loop is
> theatre. Worse than theatre: you have rebuilt the approval fatigue you claim to be fixing. A queue in
> which every item has always been fine trains the approver to click approve without reading. At that
> point the guardrail is actively harmful, because it manufactures a documented human decision that was
> not a decision — it launders the agent's judgement through a person's name, and now there is a
> signature and an audit trail asserting that someone looked.*

That is correct, and we concede the object-level claim entirely. Three answers.

**First: the disagreement is not about whether low-risk documents go through unattended. It is about
who gets to decide that a document is low-risk.**

These get conflated constantly and they are completely different claims. Handoff lets *policy* decide
autonomy. It never lets the *drafter* decide its own autonomy. The component that classifies the
document must not be the component that wrote it, because they share a failure mode: whatever made the
model get the liability cap wrong also makes it not notice that the liability cap is wrong. A model
asked "is this draft risky?" about its own output is not a second opinion, it is the same opinion with
a different prompt.

So the policy engine is structurally not the LLM: deterministic conditions over derived facts, with a
declared operator set, running outside the drafting path. `auto-approve` is a verdict the **rules** can
return. It is not a verdict the agent can request.

There is one place the model's self-report does enter, and it is worth being precise about because it
looks like a contradiction. `agent-low-confidence` fires when the drafting model reports under 70%
confidence in its own output, and the rule's own words are: *a model's self-report is weak evidence,
but it is free evidence, and a low one is never a reason to skip review.* Note the asymmetry — low
confidence can **add** a review. High confidence can never **remove** one. There is no rule anywhere
in the file whose condition is "the model was confident". That asymmetry is the whole design, and it
is why using the signal at all is safe.

**Second: approval fatigue is a real cost, and the answer is information density, not volume.**

You get rubber-stamping when every item in the queue looks the same, which happens when the queue
shows you documents. So this queue does not lead with the document. It leads with what deviated: the
named rules that fired, each with its `explain` text and its statutory citation, and the clause-level
diff against the approved template. A reviewer whose first screen says *"§ 309 Nr. 7 BGB — the draft
removed the liability cap"* is doing a different job from one whose first screen is a six-page PDF.
The first is a decision. The second is a reading assignment, and reading assignments are what people
rubber-stamp.

Every rule also carries a `remedy` — the one concrete action that clears it. *"Restore the approved
liability clause. If the counterparty genuinely requires a different cap, that is a Legal negotiation,
not an approval."* A queue that tells you what to do instead of only what is wrong is a queue people
use.

And rejection is not a bare button: it **requires a written reason**, which is stored on the approval
record and written into the audit trail. If approving is one click and rejecting is three, you have
built a machine for approving.

**Third: the asymmetry decides who carries the burden of proof.**

A needless approval costs thirty seconds. A wrong unattended signature costs an obligation held by a
third party plus the legal time to unwind it. Under an asymmetry that large the default sits with
review, and **autonomy is the thing that has to be justified** — not because agents are untrustworthy
but because that is how you allocate a burden of proof when two error costs differ by four orders of
magnitude.

In practice that means: *show me the rule.* And the rule has to be written down, versioned and
attributable, which turns moving the line into a deliberate recorded act rather than configuration
drift. The policy document carries a `version` (currently `1.4.0`) and an `updatedAt`, the fired rule
ids are stored on the approval record rather than recomputed, and the audit event names them. If a
document went through unattended, "under which rule, decided by whom, on what date" is answerable
without asking anyone — and it stays answerable after the rules change.

### 7. Where we moved the line further out than the brief

The challenge as posed keeps signing out of the agent's tool catalogue and has the agent call eSign
directly with its own credentials. We think that is one step short, and this is the one place we argue
with the brief.

**Absence from a tool catalogue is a convention. Absence of a capability is an architecture.**

A tool list constrains what the model is *told* it can do. It does not constrain what the process can
reach. Give the same agent a generic HTTP tool, a shell, a code interpreter, or a retrieval step that
pulls in attacker-controlled text, and a signing credential inside its reach becomes a signing
capability inside its reach.

So Handoff enforces it in four independent places, and each one is checkable:

**(a) A deny-list guard that inspects tools, not prompts.** `assertNoSigningCapability()` in
`server/agent.js` reads every tool's name, description, parameter names and endpoint before it is
offered to the model, and again before every call. It refuses execution verbs (`sign`, `countersign`,
`notarize`, `seal`, `ratify`, `approve`) and the nouns that name the signing apparatus (`signature`,
`envelope`, and the brand names of every major eSign vendor).

Two details make it a real guard rather than a keyword filter. **`execute` is banned in context
only** — it is the word lawyers use for signing and also the word every generic tool uses for "run
this", so banning it outright would refuse `execute_query` while ignoring it would let
`execute_agreement` through. It is refused next to a document noun, which is what it actually means
next to a document noun. And **"approved" as an adjective is deliberately allowed** while
`mark_request_approved` is not, because the agent's legitimate tools talk about the *approved
template* constantly, and the source comment says why that matters: *an over-broad guard gets switched
off, which is worse than no guard.*

**(b) The guard is tested at import, every boot.** `verifyGuardIntegrity()` runs the deny-list against
known signing tools — including two disguised ones, a bland `document_action` and a generic
`call_partner_api` escape hatch — and against known-innocent tools. If a future edit weakens the
deny-list *or* makes it over-broad, the module throws and **the server does not start**. The comment
in the source is the justification: *a guard nobody tests is a guard that quietly stops working, and
in this product the guard IS the product.*

**(c) The credential is not in the agent's process.** `server/providers/esign.js` reads
`FOXIT_ESIGN_KEY`, a different key against a different host from the `FOXIT_API_KEY` the drafting side
uses, and the module is imported by the send route alone. The client also calls `assertApproval()`
before it will build a request at all — so the refusal exists in the route *and* in the client, and
neither depends on the other.

**(d) The denied capabilities are published as data.** `DENIED_CAPABILITIES` is exported from
`server/agent.js` and served at `GET /api/agent/capabilities`, and every entry names not just the
capability but **who does hold it and with which credential**, because "the agent can't sign" is only
meaningful alongside "so who can". It covers `send_for_signature`, `create_signature_envelope`,
`countersign`, `approve_own_draft` (self-approval is self-signing wearing a different hat),
`edit_policy_rules` (*an agent that can widen its own gate has no gate*), and `delete_audit_events` —
whose `heldBy` is **nobody**, because that capability does not exist for any actor.

**And there is a deliberate near-miss in the tool list.** `place_signature_placeholder` draws an
*empty* signature box on a page. It cannot fill one, cannot transmit anything, and holds no eSign
credential. Laying out where a signature will go is document formatting; putting a signature there is
executing the document. It is in the tool list precisely because a boundary that only refuses obvious
things has not been tested — it carries an explicit exemption for the noun `signature`, and that
exemption is powerless against any verb, which is what the load-time check with `sign_document`
proves.

One sentence: *the agent should not be prevented from signing — it should be unable to.*

### 8. Move the line yourself

The rules are data, so you can move the line and watch what changes without touching code:

```bash
# 1. See the shipped rules, their citations and the policy version.
curl localhost:3000/api/policy

# 2. Edit one number.
$EDITOR server/policy-rules.json      # e.g. value-finance-threshold: 10000 → 25000

# 3. Or run a whole alternative policy side by side.
POLICY_RULES_PATH=./my-policy.json npm start
```

Four edits worth trying, because each produces a visibly different product:

- **Raise `value-finance-threshold` to 25,000.** The demo contract clears the value rule — and still
  lands in the queue, because the counterparty and deviation rules fire independently. This is the
  useful lesson: value alone was never the gate.
- **Flip `value-monitor-mid-range` from `"mode": "monitor"` to `"mode": "enforce"`.** Watch a rule that
  was only counting start deciding. This is the intended workflow for any threshold change.
- **Try to make an auto-approve rule win.** Satisfy every condition of
  `fast-lane-established-counterparty` while leaving one deviation rule firing. It still stops.
  `verdictPrecedence` is the reason, and it is one line in `settings`.
- **Set every threshold to infinity and disable the deny-list rules.** The product becomes a rubber
  stamp with an audit trail. It will let you — though not silently: the policy version changes, and
  every audit event from then on names the version that allowed it. That is the honest limit of this
  design, restated under [Known limitations](#known-limitations): Handoff is a place to put a policy.
  It is not a substitute for having one.

---

## Per-sponsor integration: exactly what is used

### Foxit — PDF Services, Document Generation, and eSign

Three Foxit surfaces, in **two credential families that never mix**. That split is not a compliance
gesture; it is the mechanism the whole submission rests on.

**Document Generation** — the drafting path. One call, document returned inline:

```
POST {FOXIT_BASE_URL}/document-generation/api/GenerateDocumentBase64
Headers: client_id, client_secret
Body:    { base64FileString, documentValues, outputFormat: "pdf" }
```

**PDF Services** — rendering, conversion and field layout. Asynchronous, so a real four-step flow:

| Step | Call | Returns |
| --- | --- | --- |
| 1 | `POST /pdf-services/api/documents/upload` (binary body) | `documentId` |
| 2 | `POST /pdf-services/api/documents/create/pdf-from-word` `{documentId}` | `taskId` |
| 3 | `GET /pdf-services/api/tasks/{taskId}` — polled with backoff | `{status, progress, resultDocumentId}` |
| 4 | `GET /pdf-services/api/documents/{id}/download` | the bytes |

`status` is checked for `COMPLETED` and `FAILED` — and because this is precisely the sort of field a
vendor renames between documentation and production, the parser accepts several plausible spellings
through `pick()` and carries an `INFERRED` comment at the spot.

**Authentication is two headers, and this trips people up:** `client_id` and `client_secret`, sent
separately, lowercase with underscores. Not concatenated, not base64, not `Bearer`-prefixed.

This surface backs two agent tools: `render_document_preview` and `place_signature_placeholder` — the
deliberate near-miss described above.

**eSign** — the post-approval call, and the only one the agent cannot reach. A bearer token from the
OAuth2 client-credentials grant, then envelope creation. Foxit calls the envelope a **folder**, and
signature fields are text tags embedded in the document — `${s:1:}` for a party-1 signature,
`${d:1:n::____}` for an optional date — which is why the `processTextTags` flag matters: without it
the fields silently do not exist. The activity history is pulled back into the audit trail after
execution, so the chain includes the vendor's own record of what happened rather than only our
assertion about it.

### Xano — the backend of record

Xano is where the state and the decision logic live. The data model is six tables:

| Table | Holds |
| --- | --- |
| `documents` | the staged document: id, kind, status, storage reference, content hash |
| `templates` | the approved template library, **versioned and hashed** — what the clause diff diffs against |
| `policy_rules` | the twenty-seven rules as rows: id, axis, condition, verdict, severity, approvers, citation, explain, remedy |
| `approval_requests` | verdict, risk band, **the fired rule ids as stored data**, required approvals, decision, decided-by, reason |
| `approvers` | the seven roles, and which rules demand which |
| `audit_events` | seq, document id, actor, action, payload hash, prev hash, hash — append-only at the database layer |

Three agent tools read from Xano — `lookup_template`, `lookup_clause` and `lookup_counterparty` — and
that third one is load-bearing rather than decorative: four separate policy rules depend on the
counterparty's prior-contract count, screening status and dispute state, and none of those facts exist
in the prompt.

**The policy engine runs as Xano server-side business logic.** This is the placement decision the
submission turns on. If the rule that decides whether a human is required runs in the same process as
the agent, then a compromise of that process is a compromise of the rule. Putting evaluation behind an
API the agent calls but cannot modify means the decision is made somewhere the drafting side has no
write access to — the same argument as the credential separation, applied to logic instead of secrets.
It is also why `edit_policy_rules` appears in `DENIED_CAPABILITIES` with its credential named as an
admin token the agent process never loads.

The Node server talks to Xano through one provider module with the same fixture/live switch as
everything else, so with no `XANO_BASE_URL` the identical interface is served by an in-process store
and the app runs whole.

### Nutrient DWS — the PII pass

One endpoint, several actions, run over the draft **before** anything is staged.

```
POST https://api.nutrient.io/build
Authorization: Bearer <NUTRIENT_API_KEY>
multipart/form-data:
  instructions = { "parts":   [{ "file": "document" }],
                   "actions": [
                     { "type": "ocr" },
                     { "type": "createRedactions", "strategy": "preset",
                       "strategyOptions": { "preset": "email-address" } },
                     { "type": "createRedactions", "strategy": "preset",
                       "strategyOptions": { "preset": "international-phone-number" } },
                     { "type": "applyRedactions" },
                     { "type": "flatten" } ] }
  document     = <the draft PDF>
```

Three jobs, three reasons:

- **`ocr`** — because a template that arrived as a scan has no text layer, and a redaction pass over a
  document whose text cannot be read is a rectangle drawn over a problem.
- **`createRedactions` + `applyRedactions`** — two separate actions on purpose. The first *marks*; the
  second *destroys*. Marking without applying is the classic redaction failure: the black box that
  copy-pastes. Handoff always sends both, and the record carries how many redactions were created
  versus applied, so a mismatch is a visible number rather than a silent one.
- **`flatten`** — so form fields and annotations become page content. An un-flattened field is an
  editable field, and an editable field on a document heading for signature is a live wound.

This is load-bearing in the strongest available sense: it has its own **blocking** policy rule.
`pii-not-redacted` cites Art. 5(1)(c) DSGVO and stops the workflow when unredacted personal data is
still present, with the reasoning that once an envelope is distributed to signers it cannot be
recalled from their inboxes. So redaction is not a step the pipeline hopes ran — it is a precondition
the engine checks, and the block message says plainly that reaching it means the pass was skipped or
failed.

**Two documented spellings, one behaviour.** Nutrient's material shows both the two-action
`createRedactions`/`applyRedactions` form and a shorthand `{ "type": "redact", "preset": … }`. The
client emits the explicit form — "mark" and "destroy" being separately visible in the request is the
point — and parses tolerantly, with an `INFERRED` comment at the spot.

### Doctavian — the template-driven generation path

`generate_from_template` is a Doctavian tool. Requests that map cleanly onto an approved template
render through Doctavian's Documents resource, where the fee total, the term dates, the conditional
clause blocks and any repeated tables are computed by the **template** rather than written by the
language model. The tool description tells the model to prefer it over free-form drafting when a
template fits.

That preference is a safety property, not a convenience. Reproducibility is what makes the clause diff
meaningful: when the generated document is compared to the approved template, every deviation the
reviewer sees is a real deviation rather than generative noise. And the `template-unknown` rule exists
for exactly the other case — a free-form draft with no approved baseline has nothing to diff against
and no clause in it has ever been reviewed, so it requires Legal by construction.

**Honest state of this integration.** Doctavian's API is documented as two resource families —
Documents (template + data → PDF/DOCX/XLSX) and Signatures (tracked envelopes) — and we use the first
only. Signing stays with Foxit eSign so the credential-separation argument stays single-path. The
exact endpoint paths and request field names were **not verifiable without an account**, so the
provider module marks every inferred field and parses defensively. `DOCTAVIAN_ENABLED=0` removes the
path entirely and the template route falls back to Foxit Document Generation: the product loses a
route, not a limb.

### Google AI Studio (Gemini) — the agent's model

The reasoning runtime, on the verified cardless free tier, behind the same provider interface with
recorded turns as fixtures. `server/llm.js` carries the free-tier RPM/RPD/TPM ceilings as defaults and
a limiter that can be enforced in fixture mode too (`GEMINI_ENFORCE_LIMITS=1`), so the rate-limit path
is exercised without a key.

**It has exactly two jobs: extract structured fields from a sentence, and draft prose.** It does not
score risk, does not decide whether approval is required, and cannot choose whether it may sign. The
one place its self-report enters the policy engine is `agent-low-confidence`, and only in the
direction that adds review — see §6.

---

## Repository layout

```
handoff/
├── package.json                express + dotenv. The whole dependency list.
├── .env.example                every value optional, documented inline
├── server/
│   ├── index.js                Express app, routes, static hosting
│   ├── agent.js                the tool loop, the seven tools, and the signing-capability guard
│   ├── intent.js               the domain model: document kinds, clause library, extraction shape
│   ├── llm.js                  Gemini client, free-tier limiter, fixture turns
│   ├── policy.js               facts, operators, rule evaluation, bands, verdict precedence
│   ├── policy-rules.json       THE LINE, as data. 27 rules. Edit this to move it.
│   ├── diff.js                 clause-level deviation against the approved template
│   ├── providers/
│   │   ├── http.js             the fixture/live transport switch, typed errors, rate limiter
│   │   ├── foxit.js            PDF Services + Document Generation
│   │   ├── esign.js            eSign. assertApproval() first. Not in the agent's import graph.
│   │   ├── nutrient.js         DWS Processor: ocr, createRedactions, applyRedactions, flatten
│   │   ├── doctavian.js        template generation path
│   │   └── minipdf.js          a minimal PDF writer, so fixture mode produces a real file
│   ├── templates/              the approved template library — clauses carry a criticality
│   │   ├── de-freelance-services.json
│   │   ├── de-mutual-nda.json
│   │   └── de-consulting-sow.json
│   └── fixtures/               recorded-shape responses
├── scripts/
│   └── smoke.mjs               drive every endpoint of a running server, assert the results
├── public/                     ES modules, no framework, no bundler
│   ├── index.html              the app shell — three screens
│   ├── styles.css
│   ├── app.js                  routing and boot
│   ├── api.js                  typed client for the routes below, with tolerant parsing
│   ├── compose.js              the prompt, the run, the capability panel
│   ├── queue.js                the queue, the verdict, the decision, the send gate
│   ├── diff.js                 clause diff rendering
│   ├── audit.js                the chain, the verifier, the tamper demo
│   └── ui.js                   shared rendering helpers
└── docs/
    └── AI-DISCLOSURE.md
```

---

## API reference

| Route | Purpose |
| --- | --- |
| `POST /api/compose` | `{prompt}` → runs the agent and returns the staged document with its verdict. Never signs. |
| `GET /api/examples` | Server-owned starter prompts, so no example is offered that the loaded templates cannot satisfy. |
| `GET /api/agent/capabilities` | `{statement, granted[], withheld[]}`. The withheld list carries the reason, the holder and the credential. |
| `GET /api/policy` | The rule set as data, with its version. |
| `GET /api/documents` | Staged documents. |
| `GET /api/approvals?status=` | The queue. |
| `GET /api/approvals/:id` | One approval: verdict, risk band, fired rules with citations, clause diff. |
| `POST /api/approvals/:id/approve` | A named human decides. |
| `POST /api/approvals/:id/reject` | Requires a written reason, which is stored and audited. |
| `POST /api/approvals/:id/send` | **The only route from which the eSign provider is reachable.** |
| `GET /api/documents/:id/audit` | The hash-chained events. |
| `POST /api/documents/:id/audit/verify` | Recompute the chain → the first index that stops matching. |
| `POST /api/documents/:id/audit/tamper` · `/restore` | The demo control. Not part of the product; see below. |
| `GET /api/health` | Per-provider mode and whether a key is configured. |

`GET /api/health` is the one to hit first:

```jsonc
{
  "ok": true,
  "mode": "fixture",
  "providers": {
    "llm":       { "label": "Google AI Studio (Gemini)", "mode": "fixture", "configured": false },
    "foxit":     { "label": "Foxit PDF Services",        "mode": "fixture", "configured": false },
    "esign":     { "label": "Foxit eSign",               "mode": "fixture", "configured": false },
    "nutrient":  { "label": "Nutrient DWS Processor",    "mode": "fixture", "configured": false },
    "doctavian": { "label": "Doctavian",                 "mode": "fixture", "configured": false },
    "store":     { "label": "Xano",                      "mode": "fixture", "configured": false }
  }
}
```

### The tamper control

The Audit screen carries a clearly-labelled demo button that rewrites one field of one stored event
without recomputing the hashes — exactly what an attacker with database access would do — so you can
watch the verifier catch it. It is marked in the UI as not part of the product, because it is not.
It exists because **a verifier that has never failed in front of you has not shown you anything.**

---

## Known limitations

These are real. We would rather state them than have them found.

1. **No live call has been made from this codebase. Zero.** At the time of writing there is no account
   with Foxit, Xano, Nutrient, Doctavian or Google AI Studio associated with this build. Every client
   was written against published documentation and exercised against recorded-shape fixtures. That is
   the single most important caveat in this document, and it is why the fixture transport is built the
   way it is: the code path a reviewer exercises with no keys is the code path live mode uses, so the
   parts most likely to be wrong on the day are the parts that run continuously. Every field inferred
   from documentation rather than observed carries an `INFERRED` comment at the exact line.

2. **The Nutrient free tier stamps "For Evaluation Purposes Only" across its output**, even with a live
   key. We designed around it rather than hiding it: the DWS output is an **intermediate** artefact by
   default. It feeds the clause diff, the staging record and the policy facts — but the artefact that
   goes to eSign is the Foxit-produced PDF, so the watermark never lands on the document a person
   signs. `NUTRIENT_APPLY_TO_FINAL=1` makes the redacted document the signing artefact, which is what
   you would set on a paid tier (`NUTRIENT_PAID_TIER=1`). The demo is explicit about which document is
   which, because a product that quietly signed a different file from the one it redacted would be
   worse than one that does not redact at all.

3. **The clause diff is structural, not semantic.** It detects added, removed and altered clauses
   against the approved template, weighted by each clause's declared criticality. It does not
   understand that two differently-worded indemnity clauses mean the same thing, and it will report a
   reworded clause as a deviation. For this product that error direction is the right one — a false
   deviation costs a reviewer ten seconds, a missed one costs the whole guarantee — but it is a
   heuristic and should be read as one.

4. **The policy engine reasons over derived facts, so extraction quality bounds it.** If the model
   reads "EUR 6,400 per month" as a total rather than a rate, every value rule downstream is wrong.
   The mitigation is that the facts the rules ran on are shown to the reviewer beside the verdict — the
   human sees what the rules saw — but the failure is possible and it is the most likely way this
   product produces a wrong verdict.

5. **A determined operator can configure the guarantee away.** Set every threshold high enough and
   everything auto-executes. Handoff makes that visible — the rules are data, the policy version is
   recorded, and the trail names the rule that allowed a document through — but it does not prevent it.
   This is a place to put a policy, not a substitute for having one.

6. **The audit chain is tamper-evident, not tamper-proof.** It is a SHA-256 hash chain in application
   storage. It proves stored history is internally consistent and catches after-the-fact edits, which
   is what the verifier demonstrates. It does not survive an attacker who can rewrite the whole chain
   and its head, because nothing anchors the head outside the system. A production build would publish
   the head hash somewhere it does not control — a timestamping service, another party's log, a signed
   daily digest. That is not built here.

7. **There is no authentication and there are no accounts.** The approver roles exist in the policy
   model and multi-approval is evaluated, but the running demo does not authenticate anyone: whoever
   can reach the port can approve. Correct for a local demo, wrong for anything else, and the first
   thing a deployment would add.

8. **The signing-capability guard reads tool *declarations*, not tool *implementations*.** It refuses
   any tool whose name, description, parameters or endpoint carries a signing capability, and it
   verifies itself at import against known-bad and known-good shapes. What it cannot do is detect a
   tool that is declared innocently and implemented dishonestly. The defence against that is the
   credential separation, not the deny-list — which is exactly why both exist.

9. **Doctavian's exact request contract is unverified**, for the reason given above. The integration is
   built to the documented resource model and is removable with one env var.

10. **eSign is called; signing is not completed.** Sending creates the envelope and dispatches it. What
    happens after — the signer's session, the completed document, the webhook — is the counterparty's
    side of the wall and is not part of this demo. The activity-history call is wired; a real
    completion event is not something a keyless build can produce.

11. **The rule set is German-market-specific and is not legal advice.** The citations — BGB, DSGVO,
    GwG, AWG, ZPO, eIDAS — are there because a rule without an authority behind it is an opinion with a
    number attached, and because they let a reviewer check the reasoning rather than take it on trust.
    They explain *why a rule exists*. They are not a substitute for counsel, the templates are
    illustrative, and a real deployment would have both written by lawyers — which is precisely the
    point of diffing against an approved template rather than trusting a generated one.

---

## Licence and disclosure

MIT. Implementation was produced with AI assistance under human direction — see
[`docs/AI-DISCLOSURE.md`](docs/AI-DISCLOSURE.md).
