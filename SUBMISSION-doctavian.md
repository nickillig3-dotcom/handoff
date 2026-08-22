# Handoff — Doctavian Challenge submission

### "Generate It Right. Sign It Tight."

**One-line pitch:** An agent turns a messy sentence typed by a human into a structured intent, renders
it through a Doctavian template that does the arithmetic and the conditional clauses itself, and then
stops — because a policy engine and a human approver stand between the generated document and the
signature.

**Where Doctavian delivers core value:** it owns the **structured generation path** — every request
that matches an approved template renders through Doctavian, where the fee total, the term dates, the
conditional clause blocks and the deliverables table are computed by the template rather than written
by the language model, which is what makes the same input produce the same document every time.

Runs with `npm install && npm start`. **No API keys needed to review it** — fixture mode is on by
default.

---

## The messy data problem

The input is one sentence typed by a person who is not thinking about data:

> *"Draft a freelance contract for Anna Weber, 12 weeks, EUR 6,400 per month, German law, with an NDA
> clause."*

Everything a contract needs is in there and almost nothing is in a usable form. The term is in weeks
and the rate is in months, so a total exists but nobody wrote it down. "German law" implies a clause
block that a contract under English law would not have. "With an NDA clause" is a conditional section.
There is no start date, no deliverables list, no notice period, and no currency formatting convention
— and the person typing it would be annoyed to be asked for any of them.

The agent's job is to turn that into fields. **Doctavian's job is to turn fields into a document that
is right every time.**

## Why the template does the arithmetic and the model does not

This is the design decision, and it is the same argument the rest of the product is built on.

It would be simpler to hand the whole sentence to an LLM and ask for a contract. It would also produce
a different document on every run, and the differences would be in the places that matter — a total
that is right on Tuesday and off by one month's rate on Wednesday, an NDA clause that appears with a
three-year survival in one draft and a perpetual one in the next, a notice period that quietly becomes
ninety days.

None of those arrive with a warning. That is the whole problem with generative drafting: **the model
does not know which of its own sentences it invented.**

So the model is kept on the narrowest job it is actually good at — reading a sentence and emitting
structured fields — and the document is produced by a template with:

- **Calculations.** The fee total is derived inside the template from rate and term, so the number on
  the page and the number the policy engine thresholds on come from the same derivation rather than
  from a model's arithmetic. (For the demo request: twelve weeks at EUR 6,400 per month is about EUR
  17,700 of exposure — a figure that never appears in the prompt and that a reviewer needs.)
- **Branching.** The NDA section renders only when confidentiality was requested. The German statutory
  notice block renders only under German law. A clause that is absent is absent because a condition
  was false, not because a model forgot it.
- **Expressions.** Currency and date formatting follow the jurisdiction rather than the locale of
  whoever is running the server, which is a small thing that reads as broken when it is wrong.
- **Looping.** The deliverables table repeats over as many rows as the intent carries, including zero.

The result is that the structured path is **reproducible**, and reproducibility is what makes the
clause diff meaningful: when the generated document is compared to the approved template, every
deviation the reviewer sees is a real deviation rather than generative noise.

## Where it sits

```
extract_intent ─► choose_path ─┬─► Doctavian     (structured: matches an approved template)
                               └─► Foxit DocGen  (free-form: no template matches)
                                     │
                                     ▼
                         convert_to_pdf ─► redact_pii ─► diff_against_template
                                     ─► stage_for_signature ─► (the agent stops)
```

`choose_path` is a real routing decision and the audit trail records which route ran, because the two
routes carry different trust: a Doctavian render deviates from the approved template only where the
data made it deviate, while a free-form draft can deviate anywhere. The policy engine weights clause
deviations the same either way — but a reviewer looking at the audit trail can see which generator
produced the document they approved.

## "Sign it tight" — the part we did differently

Doctavian's platform covers signatures as well as generation, and we use only the Documents side.
That is deliberate, and it is worth stating because it is a choice rather than an omission.

The whole thesis of Handoff is that the component which generates a document must not be able to
dispatch it for signature. Signing stays with Foxit eSign, behind a separate credential pair, against
a separate host, in a module (`server/providers/esign.js`) that does not appear in the agent's import
graph at all. Keeping generation and signing in **different vendors' credentials** is not a comment on
either vendor — it is the cheapest possible way to make the separation grep-checkable rather than a
promise about configuration.

So: generate it right, with a template that computes rather than a model that improvises. Sign it
tight, from somewhere the generator cannot reach.

## Honest limitations

**No live call has been made from this codebase.** No Doctavian account existed at build time. The
integration is built to the documented resource model — Documents for template-plus-data rendering,
Signatures for tracked envelopes, of which we use the first — but the **exact endpoint paths and
request field names were not verifiable without an account**, and the provider module says so with an
`INFERRED:` comment at every such field. Parsing is deliberately tolerant of more than one plausible
response shape. This is not caution for its own sake: the previous build in this repo family shipped
against an API whose published documentation disagreed with production in three separate places.

**It is removable by configuration.** Doctavian sits behind the same provider interface as every other
integration, so `DOCTAVIAN_ENABLED=false` sends the structured path to Foxit Document Generation
instead. The product loses a route, not a limb. That was a deliberate build constraint, and it is
stated here rather than hidden, because a reviewer should know which parts of an architecture are
load-bearing and which are swappable.

**The template library is illustrative.** Three approved templates ship in `server/templates/`. A real
deployment would have templates written by counsel — which is precisely the point of diffing a
generated document against an approved template rather than trusting a generated one.

---

## Devpost fields

**Inspiration.** Generative drafting has an obvious failure that nobody wants to say out loud: the
same prompt does not produce the same contract twice, and the variation lands in the numbers and the
clauses. A template engine with expressions and branching is the boring, correct answer to that, and
pairing it with a model that only does extraction gets you both flexibility and repeatability.

**What it does.** Turns a plain-language contract request into structured fields, renders it through a
Doctavian template that computes totals and conditionally includes clause blocks, redacts the personal
data out of it, diffs it clause by clause against the approved template, and stages a signature
envelope the agent cannot dispatch. A policy engine scores it and names the rules that fired; a human
approves; only then does the backend call the eSign API with separate credentials. Everything lands in
a hash-chained audit trail with a working verifier.

**How I built it.** Node 24 + Express, two runtime dependencies, no bundler. Doctavian in
`server/providers/doctavian.js` behind a shared provider interface with a transport-level fixture/live
switch. Foxit for the free-form path, conversion and eSign; Nutrient DWS for the PII pass; Xano for
the store and the policy engine; Gemini for intent extraction only.

**Challenges.** Deciding what the model is allowed to author. The first version had the LLM write the
whole contract and the template engine unused, which produced a different fee total on the second run —
a failure that made the case for the split better than any argument would have.

**What I learned.** That "gets it right, repeatedly" is a claim about which component owns which
decision, not about model quality. The arithmetic belongs to the template; the sentence-reading
belongs to the model; the risk judgement belongs to a rule set; and the signature belongs to a person.

**What's next.** Verify the client against a live Doctavian account and correct whatever the
documentation got wrong. Move the approved template library into Doctavian's own template store so the
diff runs against the versioned template the renderer actually used.

**Built with:** Doctavian, Foxit PDF Services API, Foxit Document Generation API, Foxit eSign API,
Nutrient DWS Processor API, Xano, Google AI Studio (Gemini), Node.js 24, Express, vanilla JavaScript
(ES modules), HTML, CSS.

**Try it out:** clone, `npm install && npm start`, open `http://localhost:3000`. Runs fully without
any API keys.

---

Implementation was produced with AI assistance under human direction; see `docs/AI-DISCLOSURE.md`.
