# Handoff — Xano Challenge submission

### "Rebuild a SaaS Tool You Hate"

**One-line pitch:** The contract-approval layer, rebuilt — an AI agent drafts the document, a Xano
policy engine decides whether a human is required, a person approves in a queue that shows the clause
diff instead of the PDF, and only then does the backend sign, with every step in a hash-chained audit
trail.

Runs with `npm install && npm start`. **No accounts needed to review it** — including no Xano
account. The store and the policy runtime sit behind one provider interface with an in-process
implementation, so the whole product runs from a fresh clone.

---

## The tool I hate

**Contract approval.** Not a single product — a layer that every organisation has and almost nobody
has built on purpose.

For most companies under a few hundred people it is: a Word template in a shared drive, a draft
emailed to a manager, a Slack thread, and a folder called `Contracts_FINAL_v3`. For companies above
that line it is a contract-lifecycle suite — DocuSign CLM, Ironclad, PandaDoc, Concord — and those
are genuinely good at some things. They store the executed document. They route it. They chase the
signature. Credit where it is due: getting a document signed by four people in three time zones is a
real problem and they solved it.

What they did not build is the part that decides **whether this document should be signed at all**,
and specifically whether a human needs to look at it. In practice you get one of two settings:

- **Everything routes to an approver.** Which produces a queue where every item has always been fine,
  which trains the approver to click approve without reading, which means the approval step is now a
  documented human decision that was not a decision.
- **Approval is a checkbox on the template.** Set once by whoever configured the workspace, invisible
  afterwards, and unable to distinguish the renewal that is byte-identical to the last fourteen from
  the one where somebody edited the liability cap.

Both are the same failure: the approval routing is **static configuration**, and the thing it is
routing is **the document as a blob**. Nothing in that layer knows that this draft differs from the
approved template in one clause, or that this counterparty appeared in the system twenty minutes ago,
or that the total exposure is EUR 17,700 rather than the EUR 6,400 that appears on the page.

And now there is a new reason it matters, which is why this is worth rebuilding in 2026 rather than
2019: **the draft was not written by a person.** When a lawyer drafts and a manager approves, the
approval is a second opinion on a first opinion. When a model drafts, the model does not know which
of its own sentences it invented — a liability cap that quietly went from EUR 50,000 to unlimited
does not arrive with a lower confidence score. The approval step stops being a formality and becomes
the only thing between a plausible paragraph and a binding obligation.

**The guardrail incumbents lack is a policy engine that reads the document's structure, not its
template id.** That is what this rebuild is.

---

## What it does

You type a request in plain language — *"draft a freelance contract for Anna Weber, twelve weeks, EUR
6,400 per month, German law, with an NDA clause"*.

An LLM agent extracts a structured intent, generates the document, converts it to PDF, runs a PII
redaction pass over it, diffs it clause by clause against the approved template, and stages a
signature envelope. **Then it stops.** Signing is not in the tool list it was constructed with, and
the eSign credentials live in a module its execution context cannot import.

Xano takes over:

1. The **policy engine** — server-side business logic over the extracted fields — scores five risk
   axes and returns a verdict with the named rules that fired.
2. A human opens the **approval queue** and sees the verdict, the rules, and the clause-level diff.
   Not the PDF. The PDF is one click away; the *deviations* are the screen.
3. Approve creates the approval record, and only then does the backend call the eSign API with its
   own separate credentials against a different host.
4. Every step appends to a **hash-chained audit trail** with a verifier you can make fail on purpose.

---

## The Xano build

### Data model — six tables

| Table | Holds | Why it is a table rather than a field |
| --- | --- | --- |
| `documents` | staged document: id, type, status, storage reference, content hash | The content hash is what makes "the approved document is the signed document" checkable rather than assumed. |
| `templates` | the approved template library, **versioned** | The clause diff is meaningless without a specific version to diff against. An approval says "differs from template v4 in one clause", not "differs from the template". |
| `policy_rules` | the rules as rows: id, condition, effect, weight, reason, version | The line is data. Editing a row moves the boundary; the version hash records that it moved. |
| `approval_requests` | one row per staged document: verdict, band, fired rule ids, required approver count, resolution | The fired rule ids are stored, not recomputed — so an old approval can still be explained after the rules change. |
| `approvers` | who may approve what, and the dual-control pairing | Above a value threshold the verdict demands two *distinct* approvers, which is a relationship, not a boolean. |
| `audit_events` | seq, document id, actor, action, payload hash, prev hash, hash | Append-only. Each row hashes its own canonical JSON concatenated with the previous row's hash. |

### The policy engine runs as Xano server-side business logic

This is the placement decision the whole submission turns on, and it is not a way to make the sponsor
integration look bigger.

**If the rule that decides whether a human is required runs in the same process as the agent, then a
compromise of that process is a compromise of the rule.** Prompt injection that reaches the agent, a
retrieval step that pulls in attacker-controlled text, a code-interpreter tool with too much reach —
any of these put the drafting side and the deciding side in the same blast radius.

Putting evaluation behind an API that the agent calls but cannot modify means the decision is made
somewhere the drafting side has no write access to. The Node process asks Xano *"here are the
extracted fields — what is the verdict?"* and receives a band, a rule list and a required approver
count. It cannot argue, it cannot re-run with different inputs and keep the better answer, and it
cannot edit the rules. That is the same argument as credential separation, applied to logic instead
of secrets.

The function stack does the work an application server would otherwise do badly:

- **Evaluate rules against the extracted intent.** Each rule is a condition over fields — derived
  total value, counterparty known/unknown, clause deviation list, governing law, term flags — with a
  weight and a human-readable reason. Weights sum to a band: 0 → auto-execute, 1–3 → one approver,
  4+ → escalate. Dual control is evaluated independently of the band.
- **Derive rather than trust.** Total value is computed from rate and term inside Xano, not read off
  whatever number the model put in a field. The demo prompt's "EUR 6,400 per month, twelve weeks"
  becomes about EUR 17,700 of exposure — an amount that clears any sane auto-execute ceiling but
  reads as a small number if you only look at the page.
- **Append the audit event in the same operation that changes state.** Staging, approving, rejecting
  and executing each write their state change and their chain entry together. An audit trail written
  by a separate call is an audit trail with a window in it.
- **Return the rules that did *not* fire, too.** The queue shows them greyed. "The jurisdiction rule
  was evaluated and passed" is information a reviewer wants and every tool in this category throws
  away.

### Endpoints

The Node server talks to Xano through one provider module (`server/providers/store.js`) over a small
API surface: stage a document, list the queue, fetch one with its verdict, record an approval or
rejection, append an audit event, read and verify a chain, and evaluate the policy. The same
interface has an in-process implementation, so `XANO_BASE_URL` absent means the app still runs whole —
which is how a reviewer with no Xano account gets the complete experience from a fresh clone.

---

## Where the AI actually helped, and where it did not

The challenge asks for the build story honestly, so:

**AI tools used.** Claude Code (Anthropic) wrote effectively all of the implementation — the Express
server, the agent loop, the five provider modules, the policy evaluator, the hash chain, the frontend,
the fixtures, and the documents in this repository including this one. Google AI Studio (Gemini) is
the runtime model inside the product, used for one job: turning a plain-language request into
structured fields.

**Development time.** Roughly two days of directed work by one person, as a second submission built
on top of the patterns from a first one. The reusable part was not code — it was the *shape*: the
fixture/live transport switch, the typed error taxonomy, the mode badge, the README structure. Those
came across intact and saved most of a day.

**Where AI + Xano compounded.** The genuinely useful combination was that the policy engine is *data
plus a function stack* rather than code. Getting the rule set right took a dozen iterations — the
first version gated on value alone and let a zero-value perpetual NDA through, which is the exact
failure the whole product exists to prevent. Iterating on rules as rows, with an AI assistant
restating what each change would do to the demo document, is a much shorter loop than editing
conditionals and redeploying. The rules are also the argument, so having them be inspectable data
(`GET /api/policy` returns them with a version hash) is a product property, not just a build
convenience.

**Where AI did not help, and where the real work was.** The hard part was not code — it was deciding
where the approval line goes without collapsing into "a human approves everything", which is how you
rebuild the queue nobody reads. That required writing out the strongest counter-argument first (*a
well-scoped agent could sign low-value renewals unattended, and forcing a human in is theatre that
manufactures a documented decision that was not a decision*) and then answering it. The answer that
survived is in the README under **"Where we drew the line, and why"**, and it is short: the
disagreement is not about whether low-risk documents go through unattended, it is about **who decides
that a document is low-risk** — and it must not be the component that drafted it, because they share
a failure mode.

An AI assistant is good at producing a policy engine. It is not the thing that should decide what the
policy is, which is the same sentence as the product.

**One honest caveat.** No live call has been made from this codebase to any of the four sponsor APIs —
no account existed at build time. Every client was written against published documentation and runs
against recorded-shape fixtures, with an `INFERRED:` comment at every field that came from docs rather
than from an observed response. The Xano provider is in the same position: the data model and the
function-stack design are the deliverable, and the in-process implementation of the same interface is
what makes the app runnable today.

---

## Why this is a rebuild rather than a new category

Everything Handoff does, the incumbents technically have a version of: they have templates, they have
approval routing, they have audit logs. The rebuild is in what each of those three things is *made
of*.

| | Incumbent | Handoff |
| --- | --- | --- |
| **Approval routing** | Static configuration on a template | Rules evaluated per document against extracted fields, returning a named verdict |
| **What the reviewer sees** | The document | The deviations — named rules that fired, and a clause-level diff against the approved template |
| **Audit log** | An event list you are asked to trust | A hash chain with a verifier, and a demo control that corrupts an entry so you can watch it caught |
| **Who decides autonomy** | Whoever configured the workspace, once | A versioned rule set, with the fired rule ids stored on every approval |
| **Agent story** | Bolted on: the agent gets a "send for signature" action | The agent has no signing credential in its process at all |

The last row is the one that will matter next year and is the reason to rebuild now rather than to
buy. Every CLM vendor is currently adding an AI drafting feature, and the natural way to ship it is to
give the agent the same permissions the user has. That is the architecture that produces the
headline. The alternative — the agent drafts, a policy decides, a person approves, the *backend*
signs — is not a feature you can add to that shape afterwards. It is the shape.

---

## Devpost fields

**Inspiration.** Two things at once: the contract approval layer is universally hated and universally
improvised, and AI drafting is about to make its weakest property — that approval routing is static
configuration over an opaque blob — genuinely dangerous.

**What it does.** Turns a plain-language contract request into a drafted, redacted, staged document
that an agent cannot sign; scores it with a Xano policy engine; puts it in front of a human as a
clause diff rather than a PDF; and only after approval calls the eSign API from the backend with
separate credentials. Everything lands in a hash-chained audit trail with a working verifier.

**How I built it.** Node 24 + Express with two dependencies and no build step on the front. Xano as
the backend of record — six tables, and the policy engine as server-side business logic — behind one
provider module with an in-process implementation of the same interface. Foxit for generation,
conversion and eSign (in two deliberately separate credential families), Nutrient DWS for the PII
pass, Doctavian for the template route, Gemini for intent extraction. One transport-level fixture/live
switch so the whole thing runs with no accounts.

**Challenges.** Getting the rule set to be *right* rather than merely present: the first version gated
on contract value alone and would have auto-executed a zero-value perpetual NDA. And building four
API clients with no keys for any of them, which is why the fixture switch sits under request
construction rather than over it.

**What I learned.** That the useful output of a risk engine is not a score but a *named rule* — a score
cannot be argued with and a rule can — and that this is precisely what makes the approval step a
decision instead of a click.

**What's next.** Live verification against a real Xano instance and the three document APIs. Real
authentication on the approver model. Anchoring the audit chain head outside the system. A semantic
clause comparator, since the current diff is structural.

**Built with:** Xano, Foxit PDF Services API, Foxit Document Generation API, Foxit eSign API,
Nutrient DWS Processor API, Doctavian, Google AI Studio (Gemini), Node.js 24, Express, vanilla
JavaScript (ES modules), HTML, CSS.

**Try it out:** clone, `npm install && npm start`, open `http://localhost:3000`. Runs fully without a
Xano account or any other key.

---

Implementation was produced with AI assistance under human direction; see `docs/AI-DISCLOSURE.md`.
