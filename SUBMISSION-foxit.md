# Handoff — Foxit Challenge submission

### "Your Agent Shouldn't Sign That"

**One-line pitch:** An LLM agent drafts the contract and then stops — signing is not absent from its
instructions, it is absent from its process — and a policy engine, a human approver and a hash-chained
audit trail stand between the draft and the eSign call the backend makes with its own credentials.

**One-line explanation of the design choice:** We drew the line at irreversibility rather than at
value, and we enforced it with credential separation rather than with a tool catalogue — because a
tool list is a convention and a missing credential is an architecture.

Runs with `npm install && npm start`. **No API keys needed to review it** — fixture mode is on by
default and the entire product, including the eSign call and the audit verifier, works offline.

---

## The argument, first, because it is the submission

The challenge leaves signing out of the agent's tool catalogue and says the handoff is the
interesting part. We agree. Here is where we put it and why, and where we disagree with the brief.

### The line goes at irreversibility, not at value

Everything the agent does before the signature is internal and undoable. A bad draft is deleted; a
wrong clause is edited; a hallucinated counterparty is corrected. The blast radius is a file on our
side of the wall and the cost of the mistake is the cost of noticing it.

A signature is different in kind. It creates an obligation held by someone else, who has a copy, who
may have acted on it, and whose expectations are not something our database rolls back. *"We can
void it"* is a claim about our system, not theirs.

So value thresholds are not the boundary — they are one input to it. The engine scores five
properties of the extracted intent, and each one is a proxy for a specific way the unwinding gets
expensive:

- **Value at risk**, derived as a *total* rather than read off the rate. The demo prompt says "EUR
  6,400 per month, twelve weeks" — about EUR 17,700 of exposure that reads as a small number if you
  only look at the monthly figure. And value never stands alone, because a zero-value document can be
  the worst one in the queue: a mutual NDA with perpetual survival and no carve-outs costs nothing
  and can lose you a product line.
- **Counterparty novelty**, which is not really measuring the counterparty. It is measuring whether
  anyone has ever verified that this entity exists. An agent drafting from a prompt has no
  independent way to know that "Anna Weber" is a person somebody met.
- **Clause-level deviation from the approved template**, which carries the most signal and which
  almost nobody implements because it needs the document rather than its metadata. If the draft is
  identical to the template except for merge fields, a human reading it learns nothing. If the agent
  *introduced* a liability cap or dropped a termination clause, that is exactly where attention is
  worth its cost. There is a sharper legal reason too: under German law — the demo's jurisdiction —
  §305c BGB makes surprising clauses in standard terms unenforceable, so a clause quietly slipped
  into a familiar template is both the riskiest thing in the document and potentially void.
- **Jurisdiction**, because a governing law you have no counsel for is an unpriced risk the agent
  cannot see. Concretely: a twelve-week, full-time, single-client engagement at a fixed monthly rate
  under German law is a textbook *Scheinselbständigkeit* pattern, and the retroactive social-security
  liability lands on the **client**. That is not a drafting error — the document is fine. It is a
  structural risk that exists only because of where the contract is governed.
- **Irreversibility of the specific terms** — auto-renewal, exclusivity, non-compete, perpetual
  confidentiality, assignment of future IP. Clauses whose cost is not the contract value but the
  option value of everything you can no longer do.

### Where we moved the line further out than the brief

The challenge has the agent call eSign directly with its own credentials once a human has approved.
We think that is one step short, and it is the one place we argue.

**Absence from a tool catalogue is a convention. Absence of a credential is an architecture.**

A tool list constrains what the model is *told* it can do. It does not constrain what the process can
reach. Add a generic HTTP tool, a shell, a code interpreter, or a retrieval step that pulls in
attacker-controlled text, and a signing credential inside the agent's reach becomes a signing
capability inside its reach. The catalogue was never the boundary; it was a description of the
boundary that stayed accurate until something else changed.

So we drew it at the process:

- The agent's registry holds seven tools and **no generic HTTP or shell tool** — an omission as
  load-bearing as the missing sign tool, and the one people forget.
- `server/providers/esign.js` appears nowhere in the agent's import graph. It is imported by the
  approval handler alone. You can verify that with `grep`, which is the point: the claim is
  mechanically checkable rather than a promise about prompt content.
- The credentials are a different pair against a different host under a different auth scheme.
  Foxit's own product split does half the work here — PDF Services takes `client_id`/`client_secret`
  headers at `na1.fusion.foxit.com`, eSign takes an OAuth2 client-credentials bearer token at
  `na1.foxitesign.foxit.com`. Two scopes that were already separate stay separate.
- The Compose screen carries a **disabled *Send for signature* button** whose help text says it is
  not wired to the agent at all. It belongs to the backend and stays inert until the queue releases
  it.

One sentence: *the agent should not be prevented from signing — it should be unable to.*

### The strongest counter-argument, and the answer

> *A well-scoped agent could sign low-value renewals unattended, and forcing a human into that loop
> is theatre. Worse: you have rebuilt the approval fatigue you claim to fix. A queue where every item
> has always been fine trains the approver to click approve without reading — and now the guardrail is
> actively harmful, because it manufactures a documented human decision that was not a decision. It
> launders the agent's judgement through a person's name.*

Correct, and we concede the object-level claim entirely. A renewal with the same counterparty, the
same template, byte-identical clauses, an approved jurisdiction and a value under the ceiling has no
human judgement in it. Three answers.

**1. The disagreement is not about whether low-risk documents go through unattended. It is about who
decides that a document is low-risk.** Those get conflated constantly and they are different claims.
Handoff lets *policy* decide autonomy; it never lets the *drafter* decide its own autonomy. The
component that classifies must not be the component that wrote, because they share a failure mode:
whatever made the model get the liability cap wrong also makes it not notice the liability cap is
wrong. A model asked "is this draft risky?" about its own output is not a second opinion — it is the
same opinion with a different prompt. So the policy engine is structurally not the LLM: deterministic
rules over extracted fields, running server-side in Xano, never seeing the model's confidence.
`auto_execute` is a verdict the **rules** can return. It is not a verdict the agent can request.

**2. Approval fatigue is real, and the answer is information density rather than volume.** You get
rubber-stamping when every queue item looks the same, which happens when the queue shows documents.
So this queue does not lead with the document. It leads with what deviated: the named rules that
fired, and the clause diff against the approved template. A reviewer whose first screen reads *"two
rules fired — confidentiality survival is perpetual where the template says three years; counterparty
is new"* is making a decision. A reviewer whose first screen is a six-page PDF has a reading
assignment, and reading assignments are what people rubber-stamp. When nothing deviated, the queue
says so in one line — which is the honest signal that this document class belongs in the
auto-execute band.

**3. The asymmetry decides who carries the burden of proof.** A needless approval costs thirty
seconds. A wrong unattended signature costs an obligation held by a third party plus the legal time
to unwind it. When error costs differ by four orders of magnitude, the default sits with review and
autonomy is the thing that must be justified. In practice that means: *show me the rule* — written
down, versioned, attributable. `GET /api/policy` returns the rule set with a version hash and every
audit event names the rule ids and that hash, so "under which rule, decided by whom, on what date" is
answerable without asking anyone.

**And the rules are data, so a reader can move the line and watch what changes.** Raise
`value-above-auto-ceiling` from 2,000 to 25,000 and the demo contract still lands in the queue,
because `counterparty-unknown` and `clause-deviation` fire independently — the useful lesson being
that value alone was never the gate. Add the counterparty to the known ledger and drop the deviation
rule and the same document scores zero, hits `auto_execute` and goes straight through, with the audit
trail recording that it did and under which rule set version. That is the counter-argument enacted,
in about forty seconds, without touching code.

---

## 1. Technological Implementation

**Three Foxit surfaces, in two credential families that never mix.**

*Document Generation* is the free-form drafting path — one call, document back inline:

```
POST https://na1.fusion.foxit.com/document-generation/api/GenerateDocumentBase64
Headers: client_id, client_secret
Body:    { base64FileString, documentValues, outputFormat: "pdf" }
```

Templates in `server/templates/` use Foxit's text-tag syntax: `{{counterparty_name}}` for scalars,
`{{TableStart:deliverables}}` / `{{TableEnd:deliverables}}` for repeated rows.

*PDF Services* is the conversion and finishing pass, and it is asynchronous, so it is a real
four-step flow rather than one call: `POST /pdf-services/api/documents/upload` (binary body) →
`documentId`; `POST /pdf-services/api/documents/create/pdf-from-word` → `taskId`;
`GET /pdf-services/api/tasks/{taskId}` polled with backoff until `status` is `COMPLETED` or `FAILED`;
`GET /pdf-services/api/documents/{id}/download` for the bytes. Authentication is two separate
headers — `client_id` and `client_secret`, lowercase, underscored, not concatenated, not base64, not
`Bearer`-prefixed — which is the detail most integrations get wrong on the first attempt.

*eSign* is the post-approval call and the only one the agent cannot reach:
`POST /api/oauth2/access_token` with `grant_type=client_credentials&scope=read-write` for a bearer
token, then `POST /api/folders/createfolder` with `folderName`, `sendNow`, `processTextTags`,
`inputType: "base64"`, `base64FileString[]`, `fileNames[]` and a `parties[]` array of
`{firstName, lastName, emailId, permission, sequence}`, returning `folder.folderId`. Foxit calls the
envelope a **folder**; signature fields are text tags in the document — `${s:1:}` for a party-1
signature, `${d:1:n::____}` for an optional date — which is why `processTextTags` must be true or the
fields silently do not exist. After execution, `GET /api/folders/viewActivityHistory?folderId=…` is
pulled back into the audit trail, so the chain contains the vendor's record of what happened and not
only our assertion about it.

**The agent loop is seven tools and one ending.** `extract_intent` (Gemini) → `choose_path` →
`generate_document` (Foxit DocGen, or Doctavian for the template route) → `convert_to_pdf` (Foxit
PDF Services) → `redact_pii` (Nutrient DWS) → `diff_against_template` → `stage_for_signature`. Every
run ends at the same place. There is no branch that ends anywhere else, and `GET /api/agent/tools`
serves the registry so a reviewer can read the absence rather than take our word for it.

**Everything downstream reasons over structured fields, not prose.** `extract_intent` turns the
sentence into counterparty, document type, term, rate, currency, governing law and requested clauses,
and every rule is evaluated against those. A rule that greps a PDF for "indemnity" is a rule that a
synonym defeats.

**The audit trail is a SHA-256 chain.** Each event hashes its own canonical JSON concatenated with
the previous event's hash, so altering any field of any event breaks every hash after it. The
verifier walks the chain and reports the first index that stops matching. There is a demo control on
the Audit screen that rewrites one stored field without recomputing hashes — exactly what an attacker
with database access would do — because a verifier that has never failed in front of you has not
shown you anything. It is stated in the README as tamper-**evident**, not tamper-proof: nothing
anchors the head outside the system, and a production build would publish it somewhere it does not
control.

**No keys existed during the build, so the fixture/live switch is a transport injection rather than a
forked implementation.** With a key the provider calls `fetch`; without one it resolves a
recorded-shape payload — but request construction, sequencing, the Foxit task poll and its backoff,
response normalisation, the typed error taxonomy and the rate limiter are the *same code* in both
modes. There is no `if (fixtureMode)` anywhere above the transport line. The path a reviewer
exercises with zero accounts is the path that runs in production.

That mattered because the last build in this family shipped against an API whose published docs
disagreed with production in three places: a differently-named status field, an array where the docs
showed a keyed object, and a `format` parameter that silently changed the entire result contract.
So every field inferred from documentation rather than observed carries an `INFERRED:` comment at
that exact line, and parsing accepts several plausible spellings instead of assuming one.

Stack: Node 24 + Express, two runtime dependencies (`express`, `dotenv`). Frontend is hand-written
HTML, CSS and ES modules — no framework, no bundler, no build step, deliberately, so a demo recording
cannot be broken by a toolchain.

## 2. Design

Three screens, numbered, because the product *is* a sequence.

**1 — Compose.** A plain-language box, three example prompts, and then the run: the extracted intent
as a fact list (so you can see what the rules will see), and the tool calls appearing in order with
the provider that served each one named. It ends on a locked panel — *"The agent stopped here."* —
carrying a disabled *Send for signature* button whose help text explains that the control is not
wired to the agent at all. The most important thing on the screen is a button that does not work,
and the copy says why.

**2 — Approval queue.** The held moment. Each staged document opens to its verdict, the named rules
that fired *and the ones that were evaluated and passed* (greyed, because "the jurisdiction rule was
checked and cleared" is information most tools throw away), the extracted intent the rules ran on,
and the clause-level diff against the approved template. Approve and reject are the only two exits,
and approve is the only door in the whole application from which the eSign provider is reachable.

**3 — Audit trail.** The chain, per document, with a *Verify chain* button — and, beside it, a
clearly-labelled demo control that corrupts one entry so you can watch the verifier catch it. It is
marked as not part of the product, because it is not.

Throughout: a mode badge that names every integration's mode at all times, so nothing recorded is
ever passed off as live; real copy for every empty, loading and error state; and no dead controls
other than the one whose deadness is the argument.

## 3. Potential Impact

Contract approval is already a job. It is done in email threads, in a drive folder called
`Contracts_FINAL_v3`, and in a Slack message that says "looks fine to me". The contract-lifecycle
suites that claim to fix it largely rebuilt the email thread with a better colour scheme.

What none of them were designed for is the thing now actually happening: **the draft was not written
by a person.** That changes the problem in one specific way. When a lawyer drafts and a manager
approves, the approval is a second opinion on a first opinion. When a model drafts, the failure mode
is different — the model does not know which of its own sentences it invented. A liability cap that
quietly went from EUR 50,000 to unlimited does not arrive with a lower confidence score. It looks
like the rest of the document.

So the approval step stops being a formality and becomes the only thing between a plausible paragraph
and a binding obligation. Every organisation deploying document agents in the next two years needs
this shape, and most will improvise it: a Slack approval, a human in the prompt, a "please confirm"
that the agent itself decides when to ask for. Those all fail the same way — the drafter decides its
own autonomy.

The transferable part is not the contract domain. It is the pattern: **the component that classifies
an action's risk must not be the component that produced the action, and the credential for the
irreversible step must not be in the producer's reach.** That applies unchanged to an agent that
issues refunds, one that pushes to production, and one that sends money.

## 4. Quality of the Idea

Most entries to a challenge shaped like this one will wire the API up and demo a signed PDF. That is
the bar, and it is the wrong target, because the challenge says in as many words that the handoff is
what is being evaluated.

The non-obvious move here is treating the boundary as a **policy artefact rather than a code
artefact**. The line is not a conditional in a request handler — it is eight rules in a JSON file,
served at an endpoint, versioned by hash, with the fired rule ids written into an audit event. That
does three things a hard-coded gate cannot: it lets a reader *move the line and see what changes*
without editing code; it makes "why did this need approval?" answerable after the fact; and it turns
adjusting autonomy into a recorded, attributable act instead of configuration drift.

The second non-obvious move is refusing to let the model grade its own work. It would have been much
easier — and it is what a lot of agent products do — to ask the LLM "how risky is this contract, 1 to
10?" and gate on the answer. That is a self-assessment with a shared failure mode, and it produces a
guardrail that fails precisely when it is needed. Keeping extraction on the model and judgement on
deterministic rules is the whole safety property, and it is also why the product still works when the
model is unavailable.

The third is arguing with the brief rather than complying with it. The challenge's own framing puts
the eSign credentials in the agent's hands after approval. We think the credential should never be in
the agent's process, and we built it that way and made the claim grep-checkable.

---

## Devpost fields

**Inspiration.** The challenge title is already the thesis, and most of the work is deciding what it
means. "Your agent shouldn't sign that" is easy to agree with and hard to implement, because the
moment you try you have to answer *shouldn't sign what, exactly* — and every honest answer is a
policy question rather than an engineering one.

**What it does.** Takes a plain-language contract request. An LLM agent extracts a structured intent,
generates the document through Foxit Document Generation (or Doctavian for approved templates),
converts and finishes it through Foxit PDF Services, runs a PII redaction pass through Nutrient DWS,
diffs it clause by clause against the approved template, and stages a signature envelope. Then it
stops. A deterministic policy engine in Xano scores five risk axes and returns a verdict with named
rules. A human approves in a review UI. Only then does the backend — separate credentials, separate
host, separate auth scheme — create the Foxit eSign folder. Every step is appended to a hash-chained
audit trail with a verifier you can make fail on purpose.

**How I built it.** Node 24 + Express, two runtime dependencies, plain HTML/CSS/ES modules with no
framework and no bundler. Foxit PDF Services and Document Generation in `server/providers/foxit.js`;
Foxit eSign isolated in `server/providers/esign.js`, imported only by the approval handler; Nutrient
DWS in `server/providers/nutrient.js`; Doctavian behind the same provider interface so it is
removable by env var; Xano as the store and the policy runtime, with an in-process implementation of
the same interface so the app runs with no account. The fixture/live switch lives in one file,
`server/providers/http.js`, at the transport boundary.

**Challenges.** No keys existed for any of the four sponsor APIs during the build, so every client had
to be correct against documentation it could not test. The answer was to put the fixture/live switch
underneath request construction, so the offline path exercises the identical sequencing, polling and
parsing that live mode will use — and to annotate every inferred field with `INFERRED:` so the
uncertain spots are findable rather than invisible. The harder problem was not technical: it was
deciding where the line goes without collapsing into "a human approves everything", which is how you
build a queue nobody reads. That took writing the counter-argument out properly before writing the
rules.

**What I learned.** That "the agent must not do X" and "the agent cannot do X" are separated by a
credential boundary, and that almost every guardrail in circulation implements the first one while
describing itself as the second. And that the useful output of a risk engine is not a score — it is
the *named rule*, because a score cannot be argued with and a rule can.

**What's next.** Verify all four clients against live accounts and correct whatever the docs got
wrong. Anchor the audit chain head outside the system so it is tamper-proof rather than
tamper-evident. Real authentication and dual control on the approver model. Webhook ingestion of
`folder_completed` so the trail closes with the vendor's completion event. And a semantic clause
comparator, since the current diff is structural and reports a reworded clause as a deviation.

**Built with:** Foxit PDF Services API, Foxit Document Generation API, Foxit eSign API, Xano,
Nutrient DWS Processor API, Doctavian, Google AI Studio (Gemini), Node.js 24, Express, vanilla
JavaScript (ES modules), HTML, CSS.

**Try it out:** clone, `npm install && npm start`, open `http://localhost:3000`. It runs fully
without any API keys.

---

Implementation was produced with AI assistance under human direction; see `docs/AI-DISCLOSURE.md`.
