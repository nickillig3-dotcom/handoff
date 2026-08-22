/**
 * The boundary assertion is the product's central claim. A claim nobody has
 * watched fail is decoration, so this proves it fails — and proves the real
 * tool list passes.
 *
 * Run: node scripts/test-boundary.mjs   (also wired into `npm test`)
 */
import { AGENT_TOOLS } from '../server/providers/foxit.js';
import { assertBoundary, verifyBoundary, SIGNING_MARKERS } from '../server/providers/foxit-mcp.js';

let failures = 0;
const check = (name, fn) => {
  try {
    fn();
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failures += 1;
    console.log(`  FAIL  ${name}\n        ${err.message}`);
  }
};

console.log('\nboundary assertion\n');

check('the shipped tool list passes', () => {
  const report = assertBoundary(AGENT_TOOLS);
  if (!report.holds) throw new Error('shipped tools were rejected');
  if (report.agentToolCount < 1) throw new Error('no tools reported');
});

check('a signing tool is refused', () => {
  let threw = null;
  try {
    assertBoundary([...AGENT_TOOLS, { name: 'sendForSignature' }]);
  } catch (err) {
    threw = err;
  }
  if (!threw) throw new Error('adding sendForSignature did NOT fail the assertion');
  if (!/BOUNDARY VIOLATION/.test(threw.message)) throw new Error(`wrong error: ${threw.message}`);
});

check('every signing marker is caught, not just the obvious one', () => {
  for (const marker of SIGNING_MARKERS) {
    let threw = false;
    try {
      assertBoundary([...AGENT_TOOLS, { name: `do${marker}Thing` }]);
    } catch {
      threw = true;
    }
    if (!threw) throw new Error(`marker "${marker}" was not caught`);
  }
});

check('the report names the offending tool, not just that one exists', () => {
  const report = verifyBoundary([...AGENT_TOOLS, { name: 'createEnvelope' }]);
  if (report.holds) throw new Error('report claims the boundary holds');
  const named = report.signingCapabilitiesInAgentTools.map((o) => o.name);
  if (!named.includes('createEnvelope')) throw new Error(`offender not named: ${JSON.stringify(named)}`);
});

console.log(`\n${failures === 0 ? 'all boundary checks passed' : `${failures} FAILED`}\n`);
process.exit(failures === 0 ? 0 : 1);
