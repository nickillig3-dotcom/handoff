# AI assistance disclosure

This project's implementation and its written materials were produced with AI assistance, under human
direction. The hackathon rules permit AI-assisted development; this note is here because it is the
honest thing to state, not because it is required.

## What that means specifically

**Written by an AI coding assistant** (Claude Code, Anthropic): the Node/Express server, the agent
loop, the five provider modules (Foxit PDF Services and Document Generation, Foxit eSign, Nutrient
DWS, Doctavian, Xano), the policy evaluator, the audit hash chain, the clause diff, the frontend
HTML/CSS/JavaScript, the response fixtures, and the documents in this repository — including this one.

**Done by the human submitter:** choosing the problem and the product concept, deciding the
architecture constraints (no framework, no bundler, minimal dependencies, must run offline for
reviewers), directing and correcting the work across the build, holding any API accounts and keys,
running the application, and submitting the entry.

## AI inside the product, at runtime

Handoff calls a language model at runtime — Google AI Studio (Gemini) — for exactly one job: turning a
plain-language request into structured fields. It is the `extract_intent` step of the agent loop.

It does **not** score risk, decide whether human approval is required, or choose whether the document
may be signed. Those are deterministic rules over the extracted fields, running server-side. That
separation is a stated design position rather than an implementation detail, and the reasoning is in
the README under *"Where we drew the line, and why"*: the component that classifies an action's risk
must not be the component that produced the action, because they share a failure mode.

The application runs without a model key. In fixture mode the extraction step replays recorded turns
through the same code path.

## What is not claimed

- No part of this project is represented as having been written entirely by hand.
- No user numbers, revenue, partnerships, customers or prior deployments are claimed anywhere in this
  repository or in any submission text. There are none.
- **No live API call has been made from this codebase.** At the time of writing no account exists with
  Foxit, Xano, Nutrient DWS, Doctavian or Google AI Studio for this build. Every client was written
  against published documentation and exercised against recorded-shape fixtures. The README says so in
  its first known limitation, each submission write-up repeats it, and every field inferred from
  documentation rather than from an observed response carries an `INFERRED:` comment at that line in
  the source.
- Nothing in this project is legal advice. The contract templates are illustrative, and the
  jurisdiction reasoning in the README explains why a policy rule exists, not what anyone's contract
  should say.

## Data

The demo counterparty, contact details and identifiers in the templates and fixtures are invented.
No real person's data, no real contract, and no customer document appears anywhere in this repository.
The application stores documents and audit events in memory by default and they are gone on restart.

## Responsibility

The submitter is responsible for this entry: for the code that ships in it, for the accuracy of every
claim in the submission text, and for anything found to be wrong in it. AI assistance explains how the
work was produced. It does not move responsibility for the result.
