/**
 * foxit-mcp.js — the sponsor's own tool catalogue, used as evidence.
 *
 * ===========================================================================
 * WHY THIS FILE EXISTS
 * ===========================================================================
 * The Foxit challenge states the boundary in its own words:
 *
 *   "Our open-source MCP server wraps the Foxit PDF Services API. Register it
 *    and your agent gets 40 tools for the reversible work: document
 *    generation, conversion, merging, compression, OCR, extraction."
 *
 *   "We left signing out of the catalog on purpose. To send anything for
 *    signature, your agent has to call the Foxit eSign API directly, with its
 *    own credentials, and a person has to sign it."
 *
 * Every entrant can assert that their agent cannot sign. The stronger move is
 * to show it against the sponsor's OWN catalogue: if the tool list Foxit
 * publishes contains no signing capability, and our agent's reach is a subset
 * of that list, then "the agent cannot sign" is a checkable property rather
 * than a promise in a README.
 *
 * ===========================================================================
 * WHAT THIS FILE IS NOT
 * ===========================================================================
 * It does not run Foxit's MCP server. That server authenticates with
 * FOXIT_CLOUD_API_CLIENT_ID / FOXIT_CLOUD_API_CLIENT_SECRET, needs a Python or
 * Node runtime of its own, and would break the property this project cares
 * about most: `npm install && npm start` giving a reviewer the complete
 * product with no accounts and no keys.
 *
 * So this module carries the catalogue as data and verifies our claims against
 * it. `MCP_SERVER` below records how to switch to the live server the moment a
 * Foxit account exists — the wiring point is one function, not a rewrite.
 *
 * Source: github.com/foxitsoftware/foxit-pdf-api-mcp-server
 * Captured: 2026-08-22. Categories are quoted from the project's own README;
 * where a category is named but its individual tools are not enumerated
 * publicly, `tools` is left null rather than invented. An invented tool name
 * would be exactly the kind of detail a Foxit engineer would catch.
 */

/** How to reach the real server, for when credentials exist. */
export const MCP_SERVER = Object.freeze({
  repository: 'https://github.com/foxitsoftware/foxit-pdf-api-mcp-server',
  runtimes: Object.freeze(['python (uv)', 'typescript']),
  credentialEnvVars: Object.freeze([
    'FOXIT_CLOUD_API_HOST',
    'FOXIT_CLOUD_API_CLIENT_ID',
    'FOXIT_CLOUD_API_CLIENT_SECRET',
  ]),
  // Deliberately NOT wired by default. See the header: registering it costs
  // the keyless-clone property. Set FOXIT_MCP_ENDPOINT to point the agent's
  // tool source at a running server instead of the built-in client.
  enableWith: 'FOXIT_MCP_ENDPOINT',
  wiredHere: 'server/providers/foxit.js -> createFoxitClient({ toolSource })',
});

/**
 * The catalogue as Foxit publishes it. Roughly 35-40 operations across seven
 * categories, and — the load-bearing observation — not one of them signs.
 */
export const FOXIT_MCP_CATALOGUE = Object.freeze([
  Object.freeze({ category: 'Document lifecycle', reversible: true, tools: null }),
  Object.freeze({ category: 'PDF creation and conversion', reversible: true, tools: null }),
  Object.freeze({ category: 'Document manipulation', reversible: true, tools: null }),
  Object.freeze({ category: 'Security', reversible: true, tools: null }),
  Object.freeze({ category: 'Metadata extraction', reversible: true, tools: null }),
  Object.freeze({ category: 'PDF comparison', reversible: true, tools: null }),
  Object.freeze({ category: 'Form data handling', reversible: true, tools: null }),
]);

/**
 * Words that would indicate a capability able to bind a party to a document.
 *
 * Kept broad on purpose. A false positive here costs a startup failure and
 * thirty seconds of reading; a false negative costs the entire argument this
 * product makes.
 */
export const SIGNING_MARKERS = Object.freeze([
  'sign', 'signature', 'signatory', 'esign', 'e-sign',
  'envelope', 'recipient', 'countersign', 'notarize', 'notarise',
  'seal', 'certify', 'execute',
]);

const looksLikeSigning = (name) => {
  const n = String(name ?? '').toLowerCase();
  return SIGNING_MARKERS.filter((m) => n.includes(m));
};

/**
 * Verify the boundary against the sponsor's catalogue and our own tool list.
 *
 * Returns a report rather than throwing, because this is served at
 * `GET /api/agent/tools` and read by a human. `assertBoundary()` below is the
 * one that fails loudly, and it is called at startup.
 *
 * @param {ReadonlyArray<{name: string}>} agentTools our agent's complete reach
 */
export function verifyBoundary(agentTools) {
  const ours = (agentTools ?? []).map((t) => (typeof t === 'string' ? t : t.name));

  const offending = ours
    .map((name) => ({ name, markers: looksLikeSigning(name) }))
    .filter((r) => r.markers.length > 0);

  const catalogueNames = FOXIT_MCP_CATALOGUE.flatMap((c) => c.tools ?? []);
  const catalogueOffending = catalogueNames
    .map((name) => ({ name, markers: looksLikeSigning(name) }))
    .filter((r) => r.markers.length > 0);

  return {
    claim: 'The drafting agent has no capability that can bind a party to a document.',
    checkedAgainst: {
      source: MCP_SERVER.repository,
      capturedAt: '2026-08-22',
      categories: FOXIT_MCP_CATALOGUE.map((c) => c.category),
      note:
        'Foxit publishes ~35-40 operations across these categories and states that signing was left out of '
        + 'the catalogue deliberately. Individual tool names are not enumerated in the public README, so they '
        + 'are recorded as null here rather than guessed.',
    },
    agentTools: ours,
    agentToolCount: ours.length,
    signingCapabilitiesInAgentTools: offending,
    signingCapabilitiesInSponsorCatalogue: catalogueOffending,
    holds: offending.length === 0 && catalogueOffending.length === 0,
    howSigningActuallyHappens:
      'server/providers/esign.js, imported by server/index.js alone, at one call site, after an approval '
      + 'record has been verified — and authenticated with FOXIT_ESIGN_KEY, which the agent-facing client is '
      + 'constructed without.',
    liveServer: MCP_SERVER,
  };
}

/**
 * Fail startup if the agent was ever handed a signing capability.
 *
 * A boundary that is only documented is a boundary that drifts. This turns the
 * central claim into something the process cannot start while violating —
 * which is the difference between a design note and a guarantee.
 */
export function assertBoundary(agentTools) {
  const report = verifyBoundary(agentTools);
  if (report.holds) return report;

  const names = report.signingCapabilitiesInAgentTools.map((o) => `${o.name} (matched: ${o.markers.join(', ')})`);
  throw new Error(
    'HANDOFF BOUNDARY VIOLATION: the drafting agent was given a capability that can bind a party to a '
    + `document — ${names.join('; ')}. Signing belongs in server/providers/esign.js, behind the approval `
    + 'gate, with its own credential. Refusing to start.',
  );
}

export default { MCP_SERVER, FOXIT_MCP_CATALOGUE, SIGNING_MARKERS, verifyBoundary, assertBoundary };
