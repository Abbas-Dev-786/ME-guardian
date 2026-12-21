import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";

// Bundles the vault lookup with esbuild (as held-receipt-view.test.mjs does)
// so its pure helpers and MandateList can run without a browser.
async function load() {
  const requireFromRoot = createRequire(import.meta.url);
  const cloudflareRequire = createRequire(
    requireFromRoot.resolve("@opennextjs/cloudflare/package.json"),
  );
  const { build } = cloudflareRequire("esbuild");
  const result = await build({
    stdin: {
      contents: `import { renderToStaticMarkup } from 'react-dom/server';
        import { MandateList, mandateStatus, multipleActiveHeading, whoCanPay } from './web/app/verify/vault-lookup.jsx';
        export { mandateStatus, multipleActiveHeading, whoCanPay };
        export const render = (data, highlight = '') => renderToStaticMarkup(<MandateList data={data} highlight={highlight} onCheckAgain={() => {}} />);`,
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
  return outputModule.exports;
}

const view = await load();

const mandate = (agentId, fields = {}) => ({
  agentId,
  signer: `0x${"33".repeat(20)}`,
  owner: `0x${"11".repeat(20)}`,
  expiresAt: "1000000000",
  enrolledBlock: 1,
  revoked: false,
  expired: false,
  active: true,
  quarantined: false,
  authorization: "Active",
  canPayNow: true,
  selectedByGuardian: false,
  ...fields,
});

const response = (mandates, fields = {}) => {
  const active = mandates.filter((m) => m.active).length;
  return {
    chainId: 31337,
    vault: `0x${"22".repeat(20)}`,
    owner: `0x${"11".repeat(20)}`,
    source: "tenant",
    mandates,
    selectedAgentId: null,
    activeCount: active,
    activeCountIsLowerBound: false,
    multipleActive: active > 1,
    frozen: false,
    canPayNowCount: mandates.filter((m) => m.canPayNow).length,
    complete: true,
    truncated: false,
    checkedAt: { number: "50", hash: `0x${"ab".repeat(32)}` },
    ...fields,
  };
};

test("backup lists explain that cached results are incomplete", () => {
  const data = response([], {
    complete: false,
    activeCountIsLowerBound: true,
    incompleteReason: "backup-cache",
  });
  const html = view.render(data);
  assert.match(html, /cached agents were rechecked on the backup network/);
  assert.match(html, /other mandates may be missing/);
  assert.doesNotMatch(html, /No agent can pay from this vault/);
});

const revoked = (id) =>
  mandate(id, {
    revoked: true,
    active: false,
    authorization: "Revoked",
    canPayNow: false,
  });

test("a complete list with no active mandate says no agent can pay", () => {
  const data = response([revoked("1")]);
  assert.match(view.whoCanPay(data).text, /^No agent can pay from this vault/);
  assert.match(view.render(data), /it has no active mandate/);
});

test("an incomplete list never says no agent can pay", () => {
  for (const fields of [
    { complete: false, activeCountIsLowerBound: true },
    { complete: false, truncated: true, activeCountIsLowerBound: true },
    { activeCountIsLowerBound: true },
  ]) {
    const data = response([revoked("1")], fields);
    const status = view.whoCanPay(data);
    assert.match(status.text, /cannot confirm yet whether any agent can pay/);
    const html = view.render(data);
    assert.doesNotMatch(html, /No agent can pay/);
    assert.doesNotMatch(html, /no active mandate/);
    assert.match(html, /Guardian cannot confirm yet/);
  }
});

test("an incomplete list gives the payable count only as a floor", () => {
  const data = response([mandate("2")], {
    complete: false,
    activeCountIsLowerBound: true,
  });
  assert.match(
    view.whoCanPay(data).text,
    /incomplete\. 1 listed mandate can pay now, and unlisted mandates may be active too\./,
  );
});

test("several active mandates: an exact count only for a complete list", () => {
  const both = [mandate("1"), mandate("2")];
  assert.equal(
    view.multipleActiveHeading(response(both)),
    "This vault has 2 active agent mandates.",
  );
  const partial = response(both, {
    complete: false,
    activeCountIsLowerBound: true,
  });
  assert.equal(
    view.multipleActiveHeading(partial),
    "This vault has at least 2 active agent mandates.",
  );
  assert.match(view.render(partial), /at least 2 active agent mandates/);
  assert.equal(view.multipleActiveHeading(response([mandate("1")])), null);
});

test("a frozen vault says no agent can pay until it is unfrozen", () => {
  const frozen = mandate("1", { authorization: "Frozen", canPayNow: false });
  for (const fields of [
    {},
    { complete: false, activeCountIsLowerBound: true },
  ]) {
    const data = response([frozen], { frozen: true, ...fields });
    assert.equal(
      view.whoCanPay(data).text,
      "This vault is frozen: no agent can pay from it until the owner unfreezes it.",
    );
    const html = view.render(data);
    assert.match(html, /This vault is frozen/);
    assert.match(html, />Frozen</);
    assert.doesNotMatch(html, />Active</);
  }
});

test("a quarantined active mandate cannot pay", () => {
  const data = response([
    mandate("1", {
      quarantined: true,
      authorization: "Quarantined",
      canPayNow: false,
    }),
  ]);
  assert.match(view.whoCanPay(data).text, /quarantined/);
  assert.match(view.render(data), />Quarantined</);
});

test("one mandate that can pay needs no extra notice", () => {
  assert.equal(view.whoCanPay(response([mandate("1")])), null);
});

test("status badges follow the server's authorization", () => {
  assert.equal(
    view.mandateStatus(
      mandate("1", { active: false, authorization: "OwnerChanged" }),
    ),
    "Inactive: the vault owner has changed",
  );
  assert.equal(
    view.mandateStatus(mandate("1", { authorization: "Expired" })),
    "Expired",
  );
  // A response without `authorization` falls back to the older fields.
  const legacy = mandate("1", { authorization: undefined, revoked: true });
  assert.equal(view.mandateStatus(legacy), "Revoked");
});
