import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { agentRequestMessage } from "../web/shared/agent-request.mjs";

// Checks of the Phase 4 routes on staging, plus a stop-switch drill on the
// staging database. Uses only a throwaway key and sends no transaction.
//
//   node scripts/staging-phase4-smoke.mjs <path-to-staging-d1-wrangler-config>
const base = "https://guardian-verifier-staging.abbasbhp787.workers.dev";
const d1Config = process.argv[2];
if (!d1Config) throw new Error("Pass the staging D1 Wrangler config path");
const platform = JSON.parse(
  readFileSync("deployments/platform-live-me.json", "utf8"),
);
const results = {
  checkedAt: new Date().toISOString(),
  deployment: base,
  checks: [],
};
const check = (name, pass, detail = {}) => {
  results.checks.push({ name, pass: Boolean(pass), ...detail });
  console.log(`${pass ? "PASS" : "FAIL"} ${name}`);
};
const call = async (path, init) => {
  const response = await fetch(`${base}${path}`, init);
  return {
    status: response.status,
    body: await response.json().catch(() => null),
  };
};
const post = (path, body) =>
  call(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const d1 = (sql) =>
  execFileSync(
    process.execPath,
    [
      "node_modules/wrangler/bin/wrangler.js",
      "d1",
      "execute",
      "guardian-identity-staging",
      "--remote",
      "-c",
      d1Config,
      "--command",
      sql,
    ],
    {
      env: { ...process.env, CI: "true" },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

const factory = await call("/api/vault-factory");
check(
  "vault factory route names the pinned factory and vault code hash",
  factory.status === 200 &&
    factory.body.factory === platform.registrySets[0].factory.address &&
    factory.body.vaultCreationCodeHash ===
      platform.registrySets[0].factory.vaultCreationCodeHash,
  { status: factory.status, factory: factory.body?.factory },
);
const onboarding = await call("/api/owner/onboarding");
check("onboarding checklist needs a session", onboarding.status === 401, {
  status: onboarding.status,
});

// An agent request from a key that is no vault's agent is refused before any chain read.
const stranger = privateKeyToAccount(generatePrivateKey());
const request = {
  vault: platform.legacy.vault,
  operationId: crypto.randomUUID(),
  payeeId: `0x${"11".repeat(32)}`,
  proposedRecipient: stranger.address,
  amount: "0.0001",
  purpose: "smoke",
  issuedAt: Math.floor(Date.now() / 1000),
};
request.signature = await stranger.signMessage({
  message: agentRequestMessage({ ...request, chainId: 400 }),
});
const strangerRequest = await post("/api/agent/payment-requests", request);
check(
  "agent request from a key that is not the vault's agent is refused",
  strangerRequest.status === 403,
  {
    status: strangerRequest.status,
  },
);
const stale = await post("/api/agent/payment-requests", {
  ...request,
  issuedAt: request.issuedAt - 3600,
});
check("stale agent request is refused", stale.status === 400, {
  status: stale.status,
});

// Stop-switch drill on the staging database.
const signature = `0x${"11".repeat(32)}${"22".repeat(32)}1b`;
const before = await post("/api/agent/payment-signatures", {
  requestHash: `0x${"ab".repeat(32)}`,
  signature,
});
d1(
  `UPDATE platform_control SET payments_paused = 1, reason = 'staging drill', updated_at = ${Date.now()} WHERE singleton = 1`,
);
const paused = await post("/api/agent/payment-signatures", {
  requestHash: `0x${"ab".repeat(32)}`,
  signature,
});
d1(
  `UPDATE platform_control SET payments_paused = 0, reason = NULL, updated_at = ${Date.now()} WHERE singleton = 1`,
);
const after = await post("/api/agent/payment-signatures", {
  requestHash: `0x${"ab".repeat(32)}`,
  signature,
});
check(
  "stop switch: open, paused (503 with the reason), open again",
  before.status === 404 &&
    paused.status === 503 &&
    /staging drill/.test(paused.body?.error || "") &&
    after.status === 404,
  {
    statuses: [before.status, paused.status, after.status],
  },
);

// Per-client limit on a public route (vault mandate list: 20 a minute). Start
// at the beginning of a minute so the whole loop falls in one budget window.
await new Promise((resolve) =>
  setTimeout(resolve, 61_000 - (Date.now() % 60_000)),
);
let limited = null;
for (let i = 0; i < 25 && !limited; i++) {
  const response = await call(
    `/api/verify/vaults/${platform.legacy.vault}/mandates`,
  );
  if (response.status === 429) limited = i + 1;
}
check(
  "public routes are rate limited per client",
  limited !== null && limited <= 21,
  { limitedAfter: limited },
);

results.passed = results.checks.every((c) => c.pass);
mkdirSync("evidence/phase4", { recursive: true });
writeFileSync(
  "evidence/phase4/staging-smoke.json",
  JSON.stringify(results, null, 2) + "\n",
);
console.log(results.passed ? "All checks passed." : "Some checks failed.");
