import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";

test("a held receipt never says the payment executed", async () => {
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
  const settlementHash = `0x${"bc".repeat(32)}`;
  const html = outputModule.exports.render({
    status: "held",
    decision: "PaymentHeld",
    intent: {
      asset: `0x${"00".repeat(20)}`,
      amount: "1",
      payeeId: `0x${"dd".repeat(32)}`,
      agentId: "1",
      purposeHash: `0x${"aa".repeat(32)}`,
      proposedRecipient: `0x${"33".repeat(20)}`,
    },
    movement: { verified: true, source: "confirmed-held-no-transfer" },
    settlement: { transactionHash: settlementHash },
  });
  assert.match(html, /held this request for owner review/i);
  assert.match(html, /Later payment settlement/);
  assert.match(html, new RegExp(`/verify/decisions/${settlementHash}`));
  assert.doesNotMatch(html, /emitted a confirmed PaymentExecuted event/);
});
