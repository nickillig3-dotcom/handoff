# Handoff — Nutrient DWS Challenge submission

### "Turn Documents Into Something People Actually Trust"

**One-line pitch:** An AI agent drafts a contract and is structurally unable to sign it — Nutrient DWS
strips the personal data out of the draft before it can be staged, a policy engine decides whether a
human is required, and only after a person approves does the backend call the eSign API.

**Where DWS provides core functionality, and why:** DWS runs the PII pass — OCR, then
`createRedactions` + `applyRedactions`, then `flatten` — on the draft **before** it is staged for
signature, because in a consent-gated product a document that reaches the approval queue carrying an
unredacted personal identifier has already broken the promise the product exists to make.

Runs with `npm install && npm start`. **No API keys needed to review it** — fixture mode is on by
default and the redaction stage reports its counts either way.

---

## Where DWS sits in the pipeline

The agent's tool loop is seven steps and always ends in the same place:

```
extract_intent → choose_path → generate_document → convert_to_pdf
    → redact_pii  ← Nutrient DWS
        → diff_against_template → stage_for_signature → (the agent stops)
```

`redact_pii` is step five of seven, and its position is the argument. Everything before it is a draft
in progress. Everything after it is a document that exists in the queue, is visible to approvers, is
downloadable, and is one human click away from being dispatched to a counterparty. **You cannot
un-send a PDF.** So the personal data comes out on the drafting side of that line, not the reviewing
side.

## The exact operation

One endpoint, one multipart request, four actions:

```
POST https://api.nutrient.io/build
Authorization: Bearer <NUTRIENT_API_KEY>
multipart/form-data:
  instructions = {
    "parts":   [{ "file": "document" }],
    "actions": [
      { "type": "ocr" },
      { "type": "createRedactions", "strategy": "preset",
        "strategyOptions": { "preset": "email-address" } },
      { "type": "createRedactions", "strategy": "preset",
        "strategyOptions": { "preset": "international-phone-number" } },
      { "type": "applyRedactions" },
      { "type": "flatten" }
    ]
  }
  document = <the draft PDF>
```

Three jobs, three reasons:

**`ocr`** — because a template that arrived as a scan has no text layer, and a redaction pass over a
document whose text cannot be read is a rectangle drawn over a problem. Running OCR first means the
redaction stage is operating on text that exists rather than on pixels that look like text.

**`createRedactions` then `applyRedactions`** — two separate actions, sent as two separate actions, on
purpose. The first *marks*; the second *destroys*. Marking without applying is the classic redaction
failure: the black rectangle that copy-pastes, which has embarrassed governments and law firms
repeatedly and which is a rendering artefact, not a redaction. Handoff always sends both, and the
audit event records **how many redactions were created and how many were applied**, so a mismatch is
a visible number rather than a silent one. A reviewer can see that eleven entities were found and
eleven were destroyed.

**`flatten`** — so form fields and annotations become page content before the document goes anywhere.
An un-flattened field is an editable field, and an editable field on a document heading for signature
is a live wound.

## Why this is load-bearing rather than decorative

The whole promise of Handoff is that nothing binding leaves without a human deciding. That promise has
an unglamorous precondition: the thing the human is deciding about must be safe to look at and safe to
circulate.

Concretely, in the demo request — *"draft a freelance contract for Anna Weber, twelve weeks, EUR 6,400
per month, German law, with an NDA clause"* — the generated draft picks up contact details, an address
and identifiers from the template's data block. Those are needed to *generate* the document. They are
not needed by the approver, who is deciding whether the clause structure is acceptable, and every copy
of them that exists in the queue, in a downloaded PDF, and in an approver's inbox is a copy that has to
be accounted for under GDPR. Removing them at step five means the review layer never becomes a second
place personal data lives.

There is a second, quieter reason. The clause diff runs on the *redacted* document, which means the
diff cannot accidentally leak content through the deviation list it prints on screen. The
deviation report is generated from a document that has already had the personal data destroyed.

## The audit trail sees the redaction

The redaction stage is not a black box in the pipeline. It appends an event to the hash-chained audit
trail carrying the action list sent, the number of redactions created, the number applied, and the
content hash of the document before and after. That entry is chained to the ones on either side of it,
so "was this document redacted before it was staged?" is answerable from the record months later,
without trusting anyone's memory — and if someone edits the answer, the verifier catches it.

That is the property the challenge asks for. A trustworthy pipeline is not one that did the right
thing; it is one that can still prove it did the right thing later.

## Honest limitations

**The free tier stamps "For Evaluation Purposes Only" across its output, even with a live key.** We
designed around it rather than hiding it: the DWS output is an **intermediate** artefact. It feeds the
clause diff, the staging record and the audit counts — but the document that goes to eSign is the
Foxit-produced PDF, so the evaluation watermark never lands on the artefact a person signs. On a paid
Nutrient tier you would make the redacted document the signing artefact directly, which is a one-line
change in `server/agent.js`. The demo is explicit about which document is which, because a product
that quietly signed a different file from the one it redacted would be worse than one that does not
redact at all.

**No live call has been made from this codebase.** No Nutrient account existed at build time. The
client was written against published documentation and runs against recorded-shape fixtures through
the same code path live mode uses — the fixture/live switch sits at the transport boundary, under
request construction, so request building, multipart assembly, response parsing and error mapping are
the same code in both modes.

**Two documented spellings, one behaviour.** Nutrient's material shows both the explicit two-action
`createRedactions` / `applyRedactions` form and a shorthand `{ "type": "redact", "preset": … }`. The
client emits the explicit form, because "mark" and "destroy" being separately visible in the request
is the whole point, and parses results tolerantly. That spot carries an `INFERRED:` comment, as does
every other field taken from documentation rather than from an observed response.

**Preset detection is preset detection.** The pass uses Nutrient's built-in patterns for email
addresses and phone numbers plus explicit text strategies for the identifiers our templates carry. It
is not a general-purpose PII classifier and it will not catch a personal detail written in free prose.
For a regulated deployment the AI redaction endpoint is the upgrade path; this build stays on the
deterministic presets because a rule that fires the same way every time is easier to audit, which is
the same reason the policy engine is not an LLM.

---

## Devpost fields

**Inspiration.** Human-in-the-loop is usually implemented as a confirmation dialog. We wanted to see
what it looks like when the loop is actually load-bearing: the agent structurally unable to sign, the
decision made by rules it cannot edit, and the document safe to circulate before anyone is asked to
look at it.

**What it does.** Takes a plain-language contract request, drafts it with an LLM agent, **redacts it
through Nutrient DWS**, diffs it clause by clause against an approved template, and stages a signature
envelope the agent cannot dispatch. A policy engine scores five risk axes and names the rules that
fired. A human approves. Only then does the backend call the eSign API with separate credentials.
Every step, including the redaction counts, lands in a hash-chained audit trail with a verifier you
can make fail on purpose.

**How I built it.** Node 24 + Express, two runtime dependencies, no bundler. Nutrient DWS in
`server/providers/nutrient.js` behind a shared provider interface with a transport-level fixture/live
switch. Foxit for generation, conversion and eSign; Xano for the store and the policy runtime;
Doctavian for the approved-template route; Gemini for intent extraction only.

**Challenges.** Placing the redaction stage correctly took more thought than integrating it. The
obvious spot is "before it goes to the counterparty", which is wrong — by then it has been in a queue,
in a download and possibly in an inbox. Moving it to before staging meant the clause diff had to work
on redacted text, which turned out to be a benefit rather than a cost.

**What I learned.** That `createRedactions` and `applyRedactions` being two calls is a design decision
worth respecting rather than a nuisance to wrap, and that recording both counts turns a redaction step
into evidence.

**What's next.** Verify against a live DWS account. Move to a paid tier so the redacted document can
be the signing artefact directly. Evaluate `/ai/redact` for free-prose personal data, with the
deterministic presets kept as the auditable floor.

**Built with:** Nutrient DWS Processor API, Foxit PDF Services API, Foxit Document Generation API,
Foxit eSign API, Xano, Doctavian, Google AI Studio (Gemini), Node.js 24, Express, vanilla JavaScript
(ES modules), HTML, CSS.

**Try it out:** clone, `npm install && npm start`, open `http://localhost:3000`. Runs fully without
any API keys.

---

Implementation was produced with AI assistance under human direction; see `docs/AI-DISCLOSURE.md`.
