import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { describeReason, reasonName } from "../web/shared/reason-codes.mjs";

const solidity = readFileSync("contracts/src/PolicyChecks.sol", "utf8");

async function loadView() {
  const requireFromRoot = createRequire(import.meta.url);
  const cloudflareRequire = createRequire(
    requireFromRoot.resolve("@opennextjs/cloudflare/package.json"),
  );
  const { build } = cloudflareRequire("esbuild");
  const result = await build({
    stdin: {
      contents: `import { renderToStaticMarkup } from 'react-dom/server';
        import { DecisionView } from './web/app/verify/decisions/[txHash]/decision-view.jsx';
        export const render = (evidence) => renderToStaticMarkup(<DecisionView evidence={evidence} txHash={'0x'+'ad'.repeat(32)} />);`,
      resolveDir: process.cwd(),
      loader: "jsx",
    },
    bundle: true,
    write: false,
    platform: "node",
    packages: "external",
    jsx: "automatic",
    alias: { "@": resolve("web") },
  });
  const outputModule = { exports: {} };
  const requireFromWeb = createRequire(resolve("web/package.json"));
  new Function("module", "exports", "require", result.outputFiles[0].text)(
    outputModule,
    outputModule.exports,
    requireFromWeb,
  );
  return outputModule.exports.render;
}

const base = {
  intent: {
    asset: `0x${"00".repeat(20)}`,
    amount: "1",
    payeeId: `0x${"dd".repeat(32)}`,
    agentId: "1",
    purposeHash: `0x${"aa".repeat(32)}`,
    proposedRecipient: `0x${"33".repeat(20)}`,
  },
  decisionContext: {
    recordedPayout: `0x${"44".repeat(20)}`,
    payeeVersion: "1",
    payeeActive: true,
    policyVersion: "1",
  },
};

test("every published reason name matches the PolicyChecks constant", () => {
  assert.equal(reasonName(10), "RECIPIENT_MISMATCH");
  assert.equal(reasonName(2), "MANDATE_REVOKED");
  assert.equal(reasonName(null), null);
  assert.equal(reasonName(99), null);
  for (let code = 0; code <= 14; code += 1) {
    assert.match(
      solidity,
      new RegExp(`${reasonName(code)} = ${code};`),
      `code ${code}`,
    );
  }
  assert.equal(describeReason(10).label, "Reason 10 RECIPIENT_MISMATCH");
  assert.equal(describeReason(null).label, null);
});

test("the three recorded decisions render with their reason code and name", async () => {
  const render = await loadView();

  const executed = render({
    ...base,
    status: "confirmed-executed",
    decision: "PaymentExecuted",
    reasonCode: null,
    reasonName: null,
  });
  assert.match(executed, /Executed/);
  assert.doesNotMatch(executed, /Denial reason/);
  assert.doesNotMatch(executed, /Reason \d/);

  const mismatch = render({
    ...base,
    status: "confirmed-denied",
    decision: "PaymentDenied",
    reasonCode: 10,
    reasonName: "RECIPIENT_MISMATCH",
  });
  assert.match(mismatch, /Denial reason/);
  assert.match(mismatch, /Reason 10 RECIPIENT_MISMATCH/);
  assert.match(mismatch, /differs from the stored payout address/);

  const revoked = render({
    ...base,
    status: "confirmed-denied",
    decision: "PaymentDenied",
    reasonCode: 2,
    reasonName: "MANDATE_REVOKED",
  });
  assert.match(revoked, /Reason 2 MANDATE_REVOKED/);
  assert.match(revoked, /agent mandate was revoked/);
});

test("an unknown reason code still renders without a name", async () => {
  const render = await loadView();
  const html = render({
    ...base,
    status: "confirmed-denied",
    decision: "PaymentDenied",
    reasonCode: 99,
  });
  assert.match(html, /No denial reason was recorded/);
});
