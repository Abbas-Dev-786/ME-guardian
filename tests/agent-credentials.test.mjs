import assert from "node:assert/strict";
import test from "node:test";
import {
  CredentialError,
  MAX_ACTIVE_PER_VAULT,
  REQUESTS_PER_MINUTE,
  authenticateAgent,
  hashToken,
  issueCredential,
  listCredentials,
  revokeCredential,
  rotateCredential,
} from "../web/server/agents/credentials.mjs";
import { runIdentityRetention } from "../web/server/retention.mjs";
import { openTestD1 } from "./helpers/d1.mjs";

const vault = "0x1111111111111111111111111111111111111111";
const otherVault = "0x2222222222222222222222222222222222222222";
const owner = "0x3333333333333333333333333333333333333333";
const signer = "0x4444444444444444444444444444444444444444";
const DAY = 86_400_000;
const now = Date.UTC(2026, 11, 17, 12, 0, 0);

const issue = (db, overrides = {}) =>
  issueCredential(db, {
    chainId: 400,
    vault,
    owner,
    agentId: "7",
    signer,
    scopes: ["payments", "status"],
    days: 7,
    mandateExpiresAt: now + 30 * DAY,
    now,
    ...overrides,
  });

const bearer = (token) =>
  new Request("https://guardian.example/api/v1/agent/payments/x", {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });

const rejects = (promise, status, code) =>
  assert.rejects(
    promise,
    (error) =>
      error instanceof CredentialError &&
      error.status === status &&
      (!code || error.code === code),
  );

test("agent credentials: issue, scope, expiry, cap, revoke, rotate, rate limit and retention", async (t) => {
  const { db } = await openTestD1(t);

  // Issued once, stored only as a hash, expiry capped at the mandate.
  const short = await issue(db, { days: 30, mandateExpiresAt: now + 2 * DAY });
  assert.match(short.token, /^gak_[A-Za-z0-9_-]{43}$/);
  assert.equal(
    short.credential.expiresAt,
    new Date(now + 2 * DAY).toISOString(),
  );
  const stored = await db
    .prepare("SELECT token_hash FROM agent_credentials WHERE credential_id = ?")
    .bind(short.credential.credentialId)
    .first();
  assert.equal(stored.token_hash, hashToken(short.token));
  const raw = JSON.stringify(
    (await db.prepare("SELECT * FROM agent_credentials").all()).results,
  );
  assert.ok(!raw.includes(short.token), "the token is never stored");

  // Input checks.
  await rejects(issue(db, { scopes: [] }), 400, "invalid_request");
  await rejects(issue(db, { scopes: ["admin"] }), 400, "invalid_request");
  await rejects(issue(db, { days: 31 }), 400, "invalid_request");
  await rejects(
    issue(db, { mandateExpiresAt: now - 1 }),
    409,
    "mandate_inactive",
  );

  // Authentication: the token, its chain, its scope.
  const ok = await authenticateAgent({
    request: bearer(short.token),
    db,
    chainId: 400,
    scope: "payments",
    now,
  });
  assert.equal(ok.agentId, "7");
  assert.equal(ok.vault, "0x1111111111111111111111111111111111111111");
  assert.equal(ok.signer, "0x4444444444444444444444444444444444444444");
  for (const request of [
    bearer(null),
    bearer("gak_short"),
    bearer(`gak_${"A".repeat(43)}`),
    new Request("https://g.example", {
      headers: { authorization: short.token },
    }),
  ])
    await rejects(
      authenticateAgent({ request, db, chainId: 400, scope: "payments", now }),
      401,
      "credential_invalid",
    );
  await rejects(
    authenticateAgent({
      request: bearer(short.token),
      db,
      chainId: 31337,
      scope: "payments",
      now,
    }),
    401,
  );
  await rejects(
    authenticateAgent({
      request: bearer(short.token),
      db,
      chainId: 400,
      scope: "proposals",
      now,
    }),
    403,
    "scope_missing",
  );
  await rejects(
    authenticateAgent({
      request: bearer(short.token),
      db,
      chainId: 400,
      scope: "payments",
      now: now + 2 * DAY,
    }),
    401,
    "credential_invalid",
  );

  // Per-credential rate limit, in its own minute window.
  const busy = await issue(db);
  const later = now + 10 * 60_000;
  for (let i = 0; i < REQUESTS_PER_MINUTE; i++)
    await authenticateAgent({
      request: bearer(busy.token),
      db,
      chainId: 400,
      scope: "status",
      now: later,
    });
  await rejects(
    authenticateAgent({
      request: bearer(busy.token),
      db,
      chainId: 400,
      scope: "status",
      now: later,
    }),
    429,
    "rate_limited",
  );
  // Another credential is not affected.
  await authenticateAgent({
    request: bearer(short.token),
    db,
    chainId: 400,
    scope: "status",
    now: later,
  });

  // At most MAX_ACTIVE_PER_VAULT active credentials per vault; others unaffected.
  for (let i = 2; i < MAX_ACTIVE_PER_VAULT; i++) await issue(db);
  await rejects(issue(db), 409, "too_many_credentials");
  await issue(db, { vault: otherVault });
  const parallel = await Promise.allSettled(
    Array.from({ length: 7 }, () =>
      issue(db, { vault: "0x5555555555555555555555555555555555555555" }),
    ),
  );
  assert.equal(
    parallel.filter((r) => r.status === "fulfilled").length,
    MAX_ACTIVE_PER_VAULT,
  );

  // Revoke: stops at once; another vault cannot revoke it.
  await rejects(
    revokeCredential(db, {
      chainId: 400,
      vault: otherVault,
      credentialId: busy.credential.credentialId,
      now,
    }),
    404,
    "not_found",
  );
  const revoked = await revokeCredential(db, {
    chainId: 400,
    vault,
    credentialId: busy.credential.credentialId,
    now,
  });
  assert.equal(revoked.state, "revoked");
  await rejects(
    authenticateAgent({
      request: bearer(busy.token),
      db,
      chainId: 400,
      scope: "status",
      now: later + 60_000,
    }),
    401,
  );
  await issue(db); // the freed slot can be used again

  // Rotate: new token works with the same scopes and expiry; old one stops.
  const rotated = await rotateCredential(db, {
    chainId: 400,
    vault,
    credentialId: short.credential.credentialId,
    now,
  });
  assert.notEqual(rotated.token, short.token);
  assert.deepEqual(rotated.credential.scopes, ["payments", "status"]);
  assert.equal(rotated.credential.expiresAt, short.credential.expiresAt);
  await rejects(
    authenticateAgent({
      request: bearer(short.token),
      db,
      chainId: 400,
      scope: "payments",
      now: now + 1000,
    }),
    401,
  );
  await authenticateAgent({
    request: bearer(rotated.token),
    db,
    chainId: 400,
    scope: "payments",
    now: now + 1000,
  });
  const list = await listCredentials(db, 400, vault, now);
  assert.equal(
    list.find((c) => c.credentialId === short.credential.credentialId)
      .replacedBy,
    rotated.credential.credentialId,
  );
  await rejects(
    rotateCredential(db, {
      chainId: 400,
      vault,
      credentialId: short.credential.credentialId,
      now,
    }),
    409,
    "credential_inactive",
  );
  assert.ok(list.every((c) => !("token" in c) && !("tokenHash" in c)));

  // Retention: credentials 90 days after revocation or expiry; proposal links after 120 days.
  await db
    .prepare(
      "INSERT INTO agent_proposals (job_id, credential_id, chain_id, vault_address, agent_id, created_at) VALUES ('j-old', 'c', 400, ?, '7', ?), ('j-new', 'c', 400, ?, '7', ?)",
    )
    .bind(vault.toLowerCase(), now - 121 * DAY, vault.toLowerCase(), now)
    .run();
  const before = (
    await db.prepare("SELECT count(*) AS n FROM agent_credentials").first()
  ).n;
  const result = await runIdentityRetention({
    db,
    client: null,
    now: now + 91 * DAY,
  });
  assert.equal(result.agentProposals, 1);
  const remaining = (
    await db
      .prepare(
        "SELECT credential_id, expires_at, revoked_at FROM agent_credentials",
      )
      .all()
  ).results;
  assert.ok(
    result.agentCredentials > 0 &&
      remaining.length === before - result.agentCredentials,
  );
  for (const row of remaining)
    assert.ok(
      Number(row.revoked_at ?? row.expires_at) >= now + DAY,
      "only recent credentials remain",
    );
  const again = await runIdentityRetention({
    db,
    client: null,
    now: now + 91 * DAY,
  });
  assert.equal(again.agentCredentials, 0);
  assert.equal(again.agentProposals, 0);
});
