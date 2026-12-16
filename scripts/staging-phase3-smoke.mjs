import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

// Read-only checks of the Phase 3 routes on staging. Sends no transaction and
// uses no key: it covers what can be checked without funded ME ID wallets.
const base =
  process.argv[2] ||
  "https://guardian-verifier-staging.abbasbhp787.workers.dev";
const platform = JSON.parse(
  readFileSync("deployments/platform-live-me.json", "utf8"),
);
const legacy = platform.legacy.vault;
const results = {
  checkedAt: new Date().toISOString(),
  deployment: base,
  checks: [],
};
const check = (name, pass, detail = {}) => {
  results.checks.push({ name, pass, ...detail });
  console.log(`${pass ? "PASS" : "FAIL"} ${name}`);
};
const call = async (path, init) => {
  const response = await fetch(`${base}${path}`, init);
  return {
    status: response.status,
    body: await response.json().catch(() => null),
  };
};

// The public mandate list catches up over several requests on a long history.
let list;
for (let i = 0; i < 12; i++) {
  list = await call(`/api/verify/vaults/${legacy}/mandates`);
  if (list.status !== 200 || list.body?.complete) break;
}
check(
  "public mandate list for the original vault completes",
  list.status === 200 && list.body.complete === true,
  {
    status: list.status,
    mandates: list.body?.mandates?.map((m) => ({
      agentId: m.agentId,
      active: m.active,
      revoked: m.revoked,
    })),
    activeCount: list.body?.activeCount,
  },
);
check(
  "public mandate list hides the owner's private agent selection",
  list.body?.mandates?.every((m) => !("selected" in m)) ?? false,
);
const unknown = await call(
  "/api/verify/vaults/0x000000000000000000000000000000000000dEaD/mandates",
);
check(
  "public mandate list refuses a vault no approved factory created",
  unknown.status === 404,
  { status: unknown.status },
);

const post = (body) =>
  call("/api/agent/payment-signatures", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
const garbage = await post("not json");
check(
  "agent signature endpoint rejects a malformed body",
  garbage.status === 400,
  { status: garbage.status },
);
const hash = `0x${"ab".repeat(32)}`;
const r = "11".repeat(32);
const lowS = "22".repeat(32);
const highS = "ff".repeat(32);
const missing = await post({ requestHash: hash, signature: `0x${r}${lowS}1b` });
check(
  "agent signature for no waiting payment is refused",
  missing.status === 404,
  { status: missing.status },
);
const malleable = await post({
  requestHash: hash,
  signature: `0x${r}${highS}1b`,
});
check("agent signature with a high s is refused", malleable.status === 400, {
  status: malleable.status,
  error: malleable.body?.error,
});
const badV = await post({ requestHash: hash, signature: `0x${r}${lowS}00` });
check("agent signature with v not 27/28 is refused", badV.status === 400, {
  status: badV.status,
});

const noSession = await call("/api/owner/agents");
check("owner agent list needs a session", noSession.status === 401, {
  status: noSession.status,
});
const revokeNoSession = await call("/api/owner/agents/revoke", {
  method: "POST",
  headers: { "content-type": "application/json", origin: base },
  body: JSON.stringify({ agentId: "1" }),
});
check(
  "revoke preparation needs a session",
  [401, 403].includes(revokeNoSession.status),
  { status: revokeNoSession.status },
);

results.passed = results.checks.every((c) => c.pass);
mkdirSync("evidence/phase3", { recursive: true });
writeFileSync(
  "evidence/phase3/staging-smoke.json",
  JSON.stringify(results, null, 2) + "\n",
);
console.log(results.passed ? "All checks passed." : "Some checks failed.");
