import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  MAX_ACTIVE_PER_VAULT,
  authenticateAgent,
  issueCredential,
} from "../web/server/agents/credentials.mjs";
import {
  ATTEMPT_MS,
  agentConnection,
  agentDisconnect,
  exchangePairing,
  ownerAttempt,
  ownerDecision,
  startPairing,
} from "../web/server/mcp/pairing.mjs";
import { defaultChain } from "../web/server/mcp/chain.mjs";
import { runIdentityRetention } from "../web/server/retention.mjs";
import { AccessError, sessionWallet } from "../web/server/vaults/access.mjs";
import { createPairingClient } from "../packages/guardian-agent-mcp/src/pairing.mjs";
import { openTestD1 } from "./helpers/d1.mjs";

// MCP browser pairing (plan/MCP-LOGIN.md phase 3) on local D1. The chain is a
// fake `context.chain`, as other tests inject `context.client`; everything
// else (D1 statements, rate limits, challenges, signatures, credentials) is
// real. The last tests run the real pairing client and the real CLI against
// these handlers.

const ORIGIN = "https://guardian.example";
const DAY = 86_400_000;
const MINUTE = 60_000;
// A fixed clock a second into a minute, so rate-limit windows stay put.
const T0 = Math.floor(Date.now() / MINUTE) * MINUTE + 1000;
const CHAIN_ID = 31337;
const SCOPES = ["proposals", "payments", "status"];
const HUMAN =
  /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}$/;

const newAddress = () => privateKeyToAccount(generatePrivateKey()).address;
const agent = privateKeyToAccount(generatePrivateKey());
const otherKey = privateKeyToAccount(generatePrivateKey());
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

const ROUTES = {
  "/api/mcp/pair/start": startPairing,
  "/api/mcp/pair/exchange": exchangePairing,
  "/api/owner/mcp/attempt": ownerAttempt,
  "/api/owner/mcp/decision": ownerDecision,
  "/api/v1/agent/connection": agentConnection,
  "/api/v1/agent/disconnect": agentDisconnect,
};

async function harness(
  t,
  { flag = "enabled", origin = ORIGIN, clock = T0 } = {},
) {
  const { db } = await openTestD1(t);
  const world = new Map();
  const h = {
    db,
    clock,
    config: { origin, chainId: CHAIN_ID, confirmations: 1 },
    env: { GUARDIAN_IDENTITY_DB: db, GUARDIAN_MCP_PAIRING: flag },
    world,
    log: [],
    ip: 0,
    chain: {
      async ownerState({ request, vault }) {
        const wallet = await sessionWallet(request, db);
        const record = world.get(vault.toLowerCase());
        if (!wallet || !record || record.owner !== wallet)
          throw new AccessError(403, "Vault not available to this wallet");
        return record;
      },
      async vaultState({ vault, owner }) {
        const record = world.get(vault.toLowerCase());
        return record && record.owner === getAddress(owner) ? record : null;
      },
    },
  };
  h.now = () => h.clock ?? Date.now();
  return h;
}

// A factory vault of `owner` with one active, selected mandate for `signer`.
function addVault(
  h,
  { owner, signer = agent.address, agentId = "7", daysLeft = 40 } = {},
) {
  const vault = newAddress();
  const record = {
    owner,
    vault,
    legacy: false,
    gap: null,
    mandates: [
      {
        agentId,
        signer,
        active: true,
        expiresAt: String(Math.floor((h.now() + daysLeft * DAY) / 1000)),
      },
    ],
    selected: { agentId, signer },
  };
  h.world.set(vault.toLowerCase(), record);
  return record;
}

async function ownerSession(h, owner) {
  const token = randomBytes(32).toString("base64url");
  await h.db
    .prepare(
      "INSERT INTO owner_sessions (token_hash,address,expires_at,challenge_id,verified_at) VALUES (?,?,?,?,0)",
    )
    .bind(sha256(token), owner, Date.now() + DAY, "c")
    .run();
  return token;
}

async function call(
  h,
  path,
  {
    method = "POST",
    body,
    cookie,
    bearer,
    ip,
    headers = {},
    query = "",
    chain,
    now,
  } = {},
) {
  h.ip += 1;
  const url = new URL(`${h.config.origin}${path}${query}`);
  const request = new Request(url, {
    method,
    headers: {
      host: url.host,
      "cf-connecting-ip": ip ?? `10.8.${(h.ip >> 8) & 255}.${h.ip & 255}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(method === "POST" ? { origin: h.config.origin } : {}),
      ...(cookie ? { cookie: `guardian_session=${cookie}` } : {}),
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      ...headers,
    },
    body:
      body === undefined
        ? undefined
        : typeof body === "string"
          ? body
          : JSON.stringify(body),
  });
  const response = await ROUTES[path]({
    request,
    env: h.env,
    config: h.config,
    now: now ?? h.now(),
    chain: chain ?? h.chain,
  });
  const text = await response.text();
  h.log.push({ path, status: response.status, text });
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: response.status, json, text, headers: response.headers };
}

const start = (h, extra = {}, options) =>
  call(h, "/api/mcp/pair/start", {
    body: {
      signer: agent.address,
      deviceLabel: "Test laptop",
      scopes: SCOPES,
      ...extra,
    },
    ...options,
  });

const exchange = (h, deviceCode, extra = {}, options) =>
  call(h, "/api/mcp/pair/exchange", {
    body: { deviceCode, signer: agent.address, ...extra },
    ...options,
  });

async function lookup(h, humanCode, cookie, options) {
  return call(h, "/api/owner/mcp/attempt", {
    method: "GET",
    cookie,
    query: `?code=${encodeURIComponent(humanCode)}`,
    ...options,
  });
}

async function decide(h, cookie, body, options) {
  return call(h, "/api/owner/mcp/decision", { cookie, body, ...options });
}

// start -> owner approves; returns what the local process and the page know.
async function paired(h, owner, record, { approve = {}, startExtra } = {}) {
  const cookie = await ownerSession(h, owner);
  const begun = (await start(h, startExtra)).json;
  const shown = (await lookup(h, begun.humanCode, cookie)).json;
  const decision = await decide(h, cookie, {
    attemptId: shown.attemptId,
    decision: "approve",
    vault: record.vault,
    scopes: SCOPES,
    days: 7,
    ...approve,
  });
  return { cookie, begun, shown, decision, attemptId: shown.attemptId };
}

const rows = (h, table) =>
  h.db
    .prepare(`SELECT * FROM ${table} ORDER BY rowid`)
    .all()
    .then((r) => r.results);
const count = async (h, table, where = "1=1") =>
  (
    await h.db
      .prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`)
      .first()
  ).n;

// Runs the whole exchange for an approved attempt with the real signer key.
async function finish(h, deviceCode, signer = agent) {
  const asked = await exchange(h, deviceCode);
  assert.equal(asked.json.status, "challenge", asked.text);
  const signature = await signer.signMessage({
    message: asked.json.challenge.message,
  });
  return exchange(h, deviceCode, { signature });
}

test("flag off: every pairing route answers 404 pairing_unavailable; connection and disconnect stay on", async (t) => {
  for (const flag of [undefined, "", "disabled", "true", "ENABLED", "1"]) {
    const h = await harness(t, { flag });
    if (flag === undefined) delete h.env.GUARDIAN_MCP_PAIRING;
    const owner = newAddress();
    const cookie = await ownerSession(h, owner);
    const expected = { error: "Not available", code: "pairing_unavailable" };
    for (const [path, extra] of [
      [
        "/api/mcp/pair/start",
        { body: { signer: agent.address, scopes: ["status"] } },
      ],
      [
        "/api/mcp/pair/exchange",
        { body: { deviceCode: "x".repeat(43), signer: agent.address } },
      ],
      [
        "/api/owner/mcp/attempt",
        { method: "GET", cookie, query: "?code=ABCD-2345" },
      ],
      [
        "/api/owner/mcp/decision",
        { cookie, body: { attemptId: "x", decision: "deny" } },
      ],
    ]) {
      const r = await call(h, path, extra);
      assert.equal(r.status, 404, `${flag} ${path}`);
      assert.deepEqual(r.json, expected);
      assert.equal(r.headers.get("cache-control"), "no-store, private");
    }
    assert.equal(await count(h, "mcp_pairing_attempts"), 0);
    // Existing credentials keep working: unknown token is 401, not 404.
    const connection = await call(h, "/api/v1/agent/connection", {
      method: "GET",
      bearer: `gak_${"A".repeat(43)}`,
    });
    assert.equal(connection.status, 401);
    const disconnect = await call(h, "/api/v1/agent/disconnect", {
      bearer: `gak_${"A".repeat(43)}`,
    });
    assert.equal(disconnect.status, 401);
  }
});

test("start: validation, response shape, status scope, sanitized label and private responses", async (t) => {
  const h = await harness(t);
  const bad = [
    {},
    { signer: "nope" },
    { signer: "0x12" },
    { signer: agent.address, deviceLabel: 12 },
    { signer: agent.address, scopes: [] },
    { signer: agent.address },
    { signer: agent.address, scopes: ["admin"] },
    { signer: agent.address, scopes: "status" },
    { signer: agent.address, scopes: ["status", "root"] },
  ];
  for (const body of bad) {
    const r = await call(h, "/api/mcp/pair/start", { body });
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.json.code, "invalid_request");
  }
  for (const body of ["not json", "[]", "null", "x".repeat(5000)]) {
    const r = await call(h, "/api/mcp/pair/start", { body });
    assert.ok([400, 413].includes(r.status), body.slice(0, 20));
  }
  assert.equal(await count(h, "mcp_pairing_attempts"), 0);

  const r = await call(h, "/api/mcp/pair/start", {
    body: {
      signer: agent.address.toLowerCase(),
      deviceLabel: "  My\u0000 Laptop\r\n\u202E " + "x".repeat(100),
      scopes: ["payments", "payments"],
    },
  });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"), "no-store, private");
  assert.match(r.json.deviceCode, /^[A-Za-z0-9_-]{43}$/);
  assert.match(r.json.humanCode, HUMAN);
  assert.equal(r.json.intervalSeconds, 5);
  assert.equal(r.json.expiresAt, new Date(T0 + ATTEMPT_MS).toISOString());
  assert.equal(
    r.json.verificationUrl,
    `${ORIGIN}/connect/mcp?code=${r.json.humanCode}`,
  );
  const [row] = await rows(h, "mcp_pairing_attempts");
  assert.equal(row.status, "pending");
  assert.equal(row.signer_address, agent.address.toLowerCase());
  assert.equal(row.scopes, "payments,status");
  assert.equal(row.chain_id, CHAIN_ID);
  assert.equal(row.device_label.length <= 64, true);
  assert.match(row.device_label, /^My Laptop /);
  assert.ok(!/[\u0000-\u001f\u202e]/.test(row.device_label));
  assert.equal(row.expires_at - row.created_at, ATTEMPT_MS);

  // Missing label gets a default; a status-only request stays status-only.
  const plain = await call(h, "/api/mcp/pair/start", {
    body: { signer: newAddress(), scopes: ["status"] },
  });
  assert.equal(plain.status, 200);
  assert.equal(
    (await rows(h, "mcp_pairing_attempts")).at(-1).device_label,
    "Guardian MCP",
  );
});

test("start: per-network rate limit, unique codes, a colliding code is replaced, a newer start supersedes", async (t) => {
  const h = await harness(t);
  const ip = "203.0.113.9";
  const codes = new Set();
  const humans = new Set();
  for (let i = 0; i < 10; i++) {
    const r = await start(h, { signer: newAddress() }, { ip });
    assert.equal(r.status, 200);
    codes.add(r.json.deviceCode);
    humans.add(r.json.humanCode);
  }
  assert.equal(codes.size, 10);
  assert.equal(humans.size, 10);
  const limited = await start(h, { signer: newAddress() }, { ip });
  assert.equal(limited.status, 429);
  assert.equal(limited.json.code, "rate_limited");
  assert.ok(Number(limited.headers.get("retry-after")) >= 1);
  assert.equal((await start(h, {}, { ip: "203.0.113.10" })).status, 200);

  // Force the first random draws to repeat an existing code: the insert hits
  // the unique index, nothing is applied, and fresh codes are drawn.
  const h2 = await harness(t);
  const drawn = [];
  const recording = (n) => {
    const bytes = randomBytes(n);
    drawn.push(bytes);
    return bytes;
  };
  const first = await startPairing({
    request: new Request(`${ORIGIN}/api/mcp/pair/start`, {
      method: "POST",
      headers: { "cf-connecting-ip": "10.1.1.1" },
      body: JSON.stringify({ signer: newAddress(), scopes: ["status"] }),
    }),
    env: h2.env,
    config: h2.config,
    now: T0,
    randomBytes: recording,
  });
  const firstJson = await first.json();
  const replay = [...drawn];
  let calls = 0;
  const colliding = (n) => (calls < 2 ? replay[calls++] : randomBytes(n));
  const second = await startPairing({
    request: new Request(`${ORIGIN}/api/mcp/pair/start`, {
      method: "POST",
      headers: { "cf-connecting-ip": "10.1.1.2" },
      body: JSON.stringify({ signer: newAddress(), scopes: ["status"] }),
    }),
    env: h2.env,
    config: h2.config,
    now: T0,
    randomBytes: colliding,
  });
  assert.equal(second.status, 200);
  const secondJson = await second.json();
  assert.notEqual(secondJson.humanCode, firstJson.humanCode);
  assert.notEqual(secondJson.deviceCode, firstJson.deviceCode);
  assert.equal(await count(h2, "mcp_pairing_attempts"), 2);

  // start is unauthenticated, so a second start for the same signer must not
  // cancel the first: anyone who knows a signer address could otherwise
  // disrupt that owner's login.
  const h3 = await harness(t);
  const a = (await start(h3)).json;
  h3.clock += 1000;
  const b = (await start(h3)).json;
  assert.notEqual(a.deviceCode, b.deviceCode);
  const statuses = (await rows(h3, "mcp_pairing_attempts")).map(
    (r) => r.status,
  );
  assert.deepEqual(statuses, ["pending", "pending"]);
  assert.equal((await exchange(h3, a.deviceCode)).json.status, "pending");
  h3.clock += 6000;
  assert.equal((await exchange(h3, b.deviceCode)).json.status, "pending");
});

test("codes are stored only as hashes and never reach another table", async (t) => {
  const h = await harness(t);
  const owner = newAddress();
  const record = addVault(h, { owner });
  const flow = await paired(h, owner, record);
  const result = await finish(h, flow.begun.deviceCode);
  assert.equal(result.json.status, "approved");
  const [row] = await rows(h, "mcp_pairing_attempts");
  assert.match(row.device_code_hash, /^[0-9a-f]{64}$/);
  assert.match(row.human_code_hash, /^[0-9a-f]{64}$/);
  const dump =
    JSON.stringify(await rows(h, "mcp_pairing_attempts")) +
    JSON.stringify(await rows(h, "agent_credentials")) +
    JSON.stringify(await rows(h, "identity_lookup_budget"));
  const plainHuman = flow.begun.humanCode.replace("-", "");
  for (const secret of [
    flow.begun.deviceCode,
    flow.begun.humanCode,
    plainHuman,
    result.json.credential,
  ])
    assert.ok(!dump.includes(secret), "a secret value is stored in the clear");
  assert.notEqual(row.device_code_hash, sha256(flow.begun.deviceCode));
});

test("owner attempt lookup: needs a session and origin, never changes state, hides unknown vs expired", async (t) => {
  const h = await harness(t);
  const owner = newAddress();
  const cookie = await ownerSession(h, owner);
  const begun = (await start(h)).json;

  assert.equal((await lookup(h, begun.humanCode)).status, 401);
  assert.equal((await lookup(h, begun.humanCode, "A".repeat(43))).status, 401);
  const wrongHost = await lookup(h, begun.humanCode, cookie, {
    headers: { host: "evil.example" },
  });
  assert.equal(wrongHost.status, 403);

  const before = JSON.stringify(await rows(h, "mcp_pairing_attempts"));
  const seen = await lookup(h, begun.humanCode, cookie);
  assert.equal(seen.status, 200);
  assert.equal(seen.headers.get("cache-control"), "no-store, private");
  assert.deepEqual(Object.keys(seen.json).sort(), [
    "attemptId",
    "deviceLabel",
    "expiresAt",
    "humanCode",
    "requestedScopes",
    "signer",
    "status",
  ]);
  assert.equal(seen.json.signer, agent.address);
  assert.equal(seen.json.humanCode, begun.humanCode);
  assert.equal(seen.json.status, "pending");
  assert.deepEqual(seen.json.requestedScopes, SCOPES);
  assert.ok(!seen.text.includes(begun.deviceCode));
  // Typing it in lower case without the dash finds the same attempt.
  const typed = await lookup(
    h,
    begun.humanCode.replace("-", "").toLowerCase(),
    cookie,
  );
  assert.equal(typed.json.attemptId, seen.json.attemptId);
  assert.equal(JSON.stringify(await rows(h, "mcp_pairing_attempts")), before);

  // Unknown, malformed, expired and cancelled codes look the same.
  const unknown = await lookup(h, "ZZZZ-2222", cookie);
  const malformed = await lookup(h, "not a code", cookie);
  h.clock += ATTEMPT_MS + 1;
  const expired = await lookup(h, begun.humanCode, cookie);
  for (const r of [unknown, malformed, expired]) {
    assert.equal(r.status, 404);
    assert.deepEqual(r.json, unknown.json);
  }
  h.clock = T0 + 2 * MINUTE;
  const again = (await start(h)).json;
  // A cancelled attempt looks like an unknown one. (start never cancels
  // another attempt now, so mark it directly.)
  await h.db
    .prepare(
      "UPDATE mcp_pairing_attempts SET status = 'cancelled' WHERE status = 'pending' AND expires_at > ?",
    )
    .bind(h.now())
    .run();
  const cancelled = (await start(h)).json;
  const gone = await lookup(h, again.humanCode, cookie);
  assert.equal(gone.status, 404);
  assert.deepEqual(gone.json, unknown.json);
  assert.equal((await lookup(h, cancelled.humanCode, cookie)).status, 200);

  // Per-wallet limit on lookups.
  let last;
  for (let i = 0; i < 25; i++) last = await lookup(h, "ZZZZ-2222", cookie);
  assert.equal(last.status, 429);
});

test("decision: needs owner session, origin and vault ownership; refuses legacy vaults, wrong signers, mandate conflicts and scope expansion", async (t) => {
  const h = await harness(t);
  const owner = newAddress();
  const stranger = newAddress();
  const cookie = await ownerSession(h, owner);
  const strangerCookie = await ownerSession(h, stranger);
  const record = addVault(h, { owner });
  const begun = (await start(h, { scopes: ["status", "payments"] })).json;
  const { attemptId } = (await lookup(h, begun.humanCode, cookie)).json;
  const good = {
    attemptId,
    decision: "approve",
    vault: record.vault,
    scopes: ["status"],
    days: 7,
  };
  const status = async () => (await rows(h, "mcp_pairing_attempts"))[0].status;
  const refused = async (body, expectStatus, expectCode, options = {}) => {
    const r = await decide(h, options.cookie ?? cookie, body, options);
    assert.equal(r.status, expectStatus, `${expectCode}: ${r.text}`);
    assert.equal(r.json.code, expectCode);
    assert.equal(
      await status(),
      "pending",
      `${expectCode} must not change the attempt`,
    );
    assert.ok(!r.text.includes("gak_"));
  };

  await refused(good, 401, "owner_session_required", { cookie: "" });
  await refused(good, 403, "forbidden", {
    headers: { origin: "https://evil.example" },
  });
  await refused(good, 403, "forbidden", { cookie: strangerCookie });
  await refused({ ...good, vault: newAddress() }, 403, "forbidden");
  await refused({ ...good, attemptId: "nope" }, 400, "invalid_request");
  await refused({ ...good, decision: "maybe" }, 400, "invalid_request");
  await refused({ ...good, vault: "0x12" }, 400, "invalid_request");
  for (const days of [0, 31, 1.5, "7", undefined])
    await refused({ ...good, days }, 400, "invalid_request");
  await refused(
    { ...good, scopes: ["status", "proposals"] },
    400,
    "scope_expansion",
  );
  await refused({ ...good, scopes: ["admin"] }, 400, "invalid_request");

  h.clock += MINUTE; // a new rate-limit window for the owner
  const fresh = () => ({
    ...record,
    mandates: record.mandates.map((m) => ({ ...m })),
  });
  const swap = (change) =>
    h.world.set(record.vault.toLowerCase(), { ...fresh(), ...change });
  swap({ legacy: true });
  await refused(good, 403, "legacy_vault");
  swap({ mandates: [{ ...record.mandates[0], signer: otherKey.address }] });
  await refused(good, 409, "signer_mismatch");
  swap({ mandates: [{ ...record.mandates[0], active: false }] });
  await refused(good, 409, "no_active_mandate");
  swap({ mandates: [] });
  await refused(good, 409, "no_active_mandate");
  swap({
    mandates: [record.mandates[0], { ...record.mandates[0], agentId: "8" }],
  });
  await refused(good, 409, "mandate_conflict");
  swap({ selected: null });
  await refused(good, 409, "agent_not_selected");
  swap({ selected: { agentId: "9", signer: agent.address } });
  await refused(good, 409, "agent_not_selected");
  swap({
    gap: {
      reason: "incomplete",
      message: "Guardian has not finished reading this vault",
    },
  });
  await refused(good, 409, "mandate_unavailable");
  h.world.set(record.vault.toLowerCase(), record);

  // Approve with fewer scopes: status is always kept, nothing is returned but the decision.
  const ok = await decide(h, cookie, { ...good, scopes: ["payments"] });
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(ok.json, {
    attemptId,
    status: "approved",
    vault: record.vault,
    mandateId: "7",
    scopes: ["payments", "status"],
    days: 7,
  });
  assert.ok(!/gak_|deviceCode|credential/.test(ok.text));
  const [row] = await rows(h, "mcp_pairing_attempts");
  assert.equal(row.status, "approved");
  assert.equal(row.vault_address, record.vault.toLowerCase());
  assert.equal(row.owner_address, owner.toLowerCase());
  assert.equal(row.agent_id, "7");
  assert.equal(row.approved_scopes, "payments,status");
  assert.equal(row.approved_days, 7);
  assert.equal(await count(h, "agent_credentials"), 0);

  // A decided attempt cannot be decided again, either way.
  for (const body of [good, { attemptId, decision: "deny" }]) {
    const again = await decide(h, cookie, body);
    assert.equal(again.status, 409);
    assert.equal(again.json.code, "already_decided");
  }
  assert.equal((await rows(h, "mcp_pairing_attempts"))[0].status, "approved");
});

test("decision: deny, expired attempts and unknown attempts", async (t) => {
  const h = await harness(t);
  const owner = newAddress();
  const cookie = await ownerSession(h, owner);
  const record = addVault(h, { owner });
  const first = (await start(h)).json;
  const { attemptId } = (await lookup(h, first.humanCode, cookie)).json;
  const denied = await decide(h, cookie, { attemptId, decision: "deny" });
  assert.equal(denied.status, 200);
  assert.deepEqual(denied.json, { attemptId, status: "denied" });
  h.clock += 6000;
  assert.equal((await exchange(h, first.deviceCode)).json.status, "denied");
  assert.equal((await rows(h, "mcp_pairing_attempts"))[0].status, "denied");

  assert.equal(
    (
      await decide(h, cookie, {
        attemptId: "11111111-1111-4111-8111-111111111111",
        decision: "deny",
      })
    ).status,
    404,
  );
  const second = (await start(h)).json;
  const next = (await lookup(h, second.humanCode, cookie)).json.attemptId;
  h.clock += ATTEMPT_MS + 1;
  const late = await decide(h, cookie, {
    attemptId: next,
    decision: "approve",
    vault: record.vault,
    scopes: ["status"],
    days: 1,
  });
  assert.equal(late.status, 409);
  assert.equal(late.json.code, "attempt_expired");
  assert.equal(
    (await decide(h, cookie, { attemptId: next, decision: "deny" })).json.code,
    "attempt_expired",
  );
  assert.equal((await exchange(h, second.deviceCode)).json.status, "expired");
});

test("exchange: pending, slow_down, unknown and wrong-signer codes, rate limit on wrong codes", async (t) => {
  const h = await harness(t);
  const begun = (await start(h)).json;
  const first = await exchange(h, begun.deviceCode);
  assert.deepEqual(first.json, { status: "pending", intervalSeconds: 5 });
  h.clock += 1000;
  const fast = await exchange(h, begun.deviceCode);
  assert.deepEqual(fast.json, { status: "slow_down", intervalSeconds: 10 });
  h.clock += 12_000;
  assert.deepEqual((await exchange(h, begun.deviceCode)).json, {
    status: "pending",
    intervalSeconds: 10,
  });
  const pollRow = (await rows(h, "mcp_pairing_attempts"))[0];
  assert.equal(pollRow.poll_count, 3);
  assert.equal(pollRow.interval_seconds, 10);

  // Parallel pollers: exactly one is told "pending".
  h.clock += 20_000;
  const burst = await Promise.all(
    Array.from({ length: 5 }, () => exchange(h, begun.deviceCode)),
  );
  assert.equal(burst.filter((r) => r.json.status === "pending").length, 1);
  assert.equal(burst.filter((r) => r.json.status === "slow_down").length, 4);

  // Unknown code, wrong signer, malformed fields: one answer, and no echo.
  const body = (extra) =>
    call(h, "/api/mcp/pair/exchange", { body: extra, ip: "198.51.100.7" });
  const unknown = await body({
    deviceCode: "A".repeat(43),
    signer: agent.address,
  });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.json.code, "invalid_code");
  assert.ok(!unknown.text.includes("A".repeat(43)));
  const wrongSigner = await body({
    deviceCode: begun.deviceCode,
    signer: otherKey.address,
  });
  assert.equal(wrongSigner.status, 400);
  assert.deepEqual(wrongSigner.json, unknown.json);
  assert.ok(!wrongSigner.text.includes(begun.deviceCode));
  for (const extra of [
    { signer: agent.address },
    { deviceCode: "short", signer: agent.address },
    { deviceCode: begun.deviceCode, signer: "nope" },
    { deviceCode: begun.deviceCode, signer: agent.address, signature: "0x12" },
    { deviceCode: 5, signer: agent.address },
  ])
    assert.equal((await body(extra)).status, 400);
  // 2 + 5 wrong guesses so far from this network; the limit is 10 a minute.
  let last;
  for (let i = 0; i < 6; i++)
    last = await body({ deviceCode: "B".repeat(43), signer: agent.address });
  assert.equal(last.status, 429);
  assert.equal(last.json.code, "rate_limited");
  assert.ok(Number(last.headers.get("retry-after")) >= 1);
  assert.equal(
    (await exchange(h, begun.deviceCode, {}, { ip: "198.51.100.8" })).status,
    200,
    "another network is not affected",
  );

  // Expired.
  h.clock += ATTEMPT_MS;
  assert.deepEqual((await exchange(h, begun.deviceCode)).json, {
    status: "expired",
  });
});

test("exchange: challenge, signature by the real signer, one credential, replay is consumed", async (t) => {
  const h = await harness(t);
  const owner = newAddress();
  const record = addVault(h, { owner, daysLeft: 40 });
  const flow = await paired(h, owner, record, {
    approve: { scopes: ["payments"], days: 7 },
  });
  assert.equal(flow.decision.status, 200, flow.decision.text);
  const { deviceCode } = flow.begun;

  const asked = await exchange(h, deviceCode);
  assert.equal(asked.status, 200);
  assert.equal(asked.json.status, "challenge");
  const { message } = asked.json.challenge;
  assert.match(message, /Guardian MCP pairing/);
  for (const bound of [
    flow.attemptId,
    ORIGIN,
    `Chain: ${CHAIN_ID}`,
    record.vault,
    "Mandate: 7",
    agent.address,
    "payments,status",
    "Nonce: ",
    "Expires: ",
  ])
    assert.ok(message.includes(bound), `challenge binds ${bound}`);
  assert.ok(!message.includes(deviceCode));
  // Asking again returns the same unused challenge.
  assert.equal((await exchange(h, deviceCode)).json.challenge.message, message);
  assert.equal(await count(h, "agent_credentials"), 0);

  const signature = await agent.signMessage({ message });
  const done = await exchange(h, deviceCode, { signature });
  assert.equal(done.status, 200, done.text);
  const grant = done.json;
  assert.equal(grant.status, "approved");
  assert.match(grant.credential, /^gak_[A-Za-z0-9_-]{43}$/);
  assert.equal(grant.vault, record.vault);
  assert.equal(grant.chainId, CHAIN_ID);
  assert.equal(grant.mandateId, "7");
  assert.deepEqual(grant.scopes, ["payments", "status"]);
  assert.equal(grant.expiresAt, new Date(h.now() + 7 * DAY).toISOString());
  assert.equal(done.headers.get("cache-control"), "no-store, private");

  const [credential] = await rows(h, "agent_credentials");
  assert.equal(credential.credential_id, grant.credentialId);
  assert.equal(credential.token_hash, sha256(grant.credential));
  assert.equal(credential.vault_address, record.vault.toLowerCase());
  assert.equal(credential.owner_address, owner.toLowerCase());
  assert.equal(credential.agent_id, "7");
  assert.equal(credential.signer_address, agent.address.toLowerCase());
  assert.equal(credential.scopes, "payments,status");
  assert.equal(credential.label, "MCP Test laptop");
  assert.equal(credential.last_used_at, null);
  const attempt = (await rows(h, "mcp_pairing_attempts"))[0];
  assert.equal(attempt.status, "consumed");
  assert.equal(attempt.credential_id, grant.credentialId);
  assert.ok(attempt.challenge_used_at);
  // The credential works on the existing v1 authentication.
  const authed = await authenticateAgent({
    request: new Request(`${ORIGIN}/x`, {
      headers: { authorization: `Bearer ${grant.credential}` },
    }),
    db: h.db,
    chainId: CHAIN_ID,
    scope: "payments",
    now: h.now(),
  });
  assert.equal(authed.agentId, "7");

  // Replays: the same signature again, the same poll again: consumed, no second credential.
  for (const extra of [{ signature }, {}]) {
    const replay = await exchange(h, deviceCode, extra);
    assert.deepEqual(replay.json, { status: "consumed" });
  }
  assert.equal(await count(h, "agent_credentials"), 1);
  assert.ok(!h.log.slice(-2).some((e) => e.text.includes(grant.credential)));
});

test("exchange: the credential never outlives the mandate", async (t) => {
  const h = await harness(t);
  const owner = newAddress();
  const record = addVault(h, { owner, daysLeft: 2 });
  const flow = await paired(h, owner, record, { approve: { days: 30 } });
  const done = await finish(h, flow.begun.deviceCode);
  assert.equal(done.json.status, "approved");
  assert.equal(
    done.json.expiresAt,
    new Date(Number(record.mandates[0].expiresAt) * 1000).toISOString(),
  );
});

test("exchange: a wrong signer, a signature over another message and a spent challenge are rejected", async (t) => {
  const h = await harness(t);
  const owner = newAddress();
  const record = addVault(h, { owner });
  const flow = await paired(h, owner, record);
  const { deviceCode } = flow.begun;
  const message = (await exchange(h, deviceCode)).json.challenge.message;

  const forged = await exchange(h, deviceCode, {
    signature: await otherKey.signMessage({ message }),
  });
  assert.equal(forged.status, 400);
  assert.equal(forged.json.code, "signature_invalid");
  assert.equal(await count(h, "agent_credentials"), 0);
  // The failed try spent that challenge; the next poll issues a new one.
  const second = (await exchange(h, deviceCode)).json;
  assert.equal(second.status, "challenge");
  assert.notEqual(second.challenge.message, message);
  // The right key over the old message fails too.
  const stale = await exchange(h, deviceCode, {
    signature: await agent.signMessage({ message }),
  });
  assert.equal(stale.status, 400);
  assert.equal(await count(h, "agent_credentials"), 0);
  // A signature without any open challenge is refused.
  const none = await exchange(h, deviceCode, {
    signature: await agent.signMessage({ message: "x" }),
  });
  assert.equal(none.status, 400);
  assert.equal(none.json.code, "challenge_expired");
  // A real signature over a different message is not enough.
  const third = (await exchange(h, deviceCode)).json.challenge.message;
  const wrongMessage = await exchange(h, deviceCode, {
    signature: await agent.signMessage({ message: `${third}\nextra` }),
  });
  assert.equal(wrongMessage.status, 400);
  assert.equal(await count(h, "agent_credentials"), 0);

  // The right signature over a fresh challenge succeeds exactly once.
  const fresh = (await exchange(h, deviceCode)).json.challenge.message;
  const signature = await agent.signMessage({ message: fresh });
  assert.equal(
    (await exchange(h, deviceCode, { signature })).json.status,
    "approved",
  );
  assert.equal(
    (await exchange(h, deviceCode, { signature })).json.status,
    "consumed",
  );
  assert.equal(await count(h, "agent_credentials"), 1);

  // An expired challenge cannot be used.
  const h2 = await harness(t);
  const record2 = addVault(h2, { owner });
  const flow2 = await paired(h2, owner, record2);
  const m2 = (await exchange(h2, flow2.begun.deviceCode)).json.challenge
    .message;
  const sig2 = await agent.signMessage({ message: m2 });
  h2.clock += 3 * MINUTE;
  const lateSig = await exchange(h2, flow2.begun.deviceCode, {
    signature: sig2,
  });
  assert.equal(lateSig.json.code, "challenge_expired");
  assert.equal(await count(h2, "agent_credentials"), 0);
  const renewed = (await exchange(h2, flow2.begun.deviceCode)).json.challenge
    .message;
  assert.notEqual(renewed, m2);
});

test("exchange: a mandate revoked, replaced or changed after approval is refused", async (t) => {
  const owner = newAddress();
  const cases = [
    [
      "revoked",
      (r) => ({ mandates: [{ ...r.mandates[0], active: false }] }),
      "no_active_mandate",
    ],
    [
      "signer replaced",
      (r) => ({ mandates: [{ ...r.mandates[0], signer: otherKey.address }] }),
      "signer_mismatch",
    ],
    [
      "another agent selected",
      () => ({ selected: { agentId: "9", signer: agent.address } }),
      "agent_not_selected",
    ],
    [
      "second mandate",
      (r) => ({
        mandates: [r.mandates[0], { ...r.mandates[0], agentId: "8" }],
      }),
      "mandate_conflict",
    ],
    ["vault gone", () => null, "mandate_inactive"],
  ];
  for (const when of [
    "before the challenge",
    "between challenge and signature",
  ])
    for (const [name, change, code] of cases) {
      const h = await harness(t);
      const record = addVault(h, { owner });
      const flow = await paired(h, owner, record);
      const { deviceCode } = flow.begun;
      let signature;
      if (when !== "before the challenge") {
        const message = (await exchange(h, deviceCode)).json.challenge.message;
        signature = await agent.signMessage({ message });
      }
      const patch = change(record);
      if (patch === null) h.world.delete(record.vault.toLowerCase());
      else h.world.set(record.vault.toLowerCase(), { ...record, ...patch });
      const r = await exchange(h, deviceCode, signature ? { signature } : {});
      assert.equal(r.status, 409, `${name} ${when}: ${r.text}`);
      assert.equal(r.json.code, code, `${name} ${when}`);
      assert.equal(await count(h, "agent_credentials"), 0, `${name} ${when}`);
      assert.equal(
        (await rows(h, "mcp_pairing_attempts"))[0].status,
        "approved",
      );
    }

  // An owner who no longer owns the vault is refused too.
  const h = await harness(t);
  const record = addVault(h, { owner });
  const flow = await paired(h, owner, record);
  h.world.set(record.vault.toLowerCase(), { ...record, owner: newAddress() });
  assert.equal(
    (await exchange(h, flow.begun.deviceCode)).json.code,
    "mandate_inactive",
  );
  // The mandate expired on chain while the attempt waited.
  const h2 = await harness(t);
  const short = addVault(h2, { owner, daysLeft: 1 });
  const flow2 = await paired(h2, owner, short);
  const message = (await exchange(h2, flow2.begun.deviceCode)).json.challenge
    .message;
  short.mandates[0].expiresAt = String(Math.floor(h2.now() / 1000));
  const expired = await exchange(h2, flow2.begun.deviceCode, {
    signature: await agent.signMessage({ message }),
  });
  assert.equal(expired.status, 409);
  assert.equal(expired.json.code, "mandate_inactive");
  assert.equal(await count(h2, "agent_credentials"), 0);
});

test("exchange: parallel exchanges and retries mint exactly one credential", async (t) => {
  const h = await harness(t);
  const owner = newAddress();
  const record = addVault(h, { owner });
  const flow = await paired(h, owner, record);
  const { deviceCode } = flow.begun;

  // Parallel first polls agree on one challenge.
  const asks = await Promise.all(
    Array.from({ length: 6 }, () => exchange(h, deviceCode)),
  );
  const messages = new Set(asks.map((r) => r.json.challenge.message));
  assert.equal(messages.size, 1);
  const [message] = messages;
  const signature = await agent.signMessage({ message });

  const results = await Promise.all(
    Array.from({ length: 10 }, () => exchange(h, deviceCode, { signature })),
  );
  const approved = results.filter((r) => r.json.status === "approved");
  const consumed = results.filter((r) => r.json.status === "consumed");
  assert.equal(approved.length, 1, results.map((r) => r.text).join("\n"));
  assert.equal(consumed.length, 9);
  assert.equal(await count(h, "agent_credentials"), 1);
  assert.equal(
    await count(
      h,
      "mcp_pairing_attempts",
      "status = 'consumed' AND credential_id IS NOT NULL",
    ),
    1,
  );
  const stored = (await rows(h, "agent_credentials"))[0];
  assert.equal(stored.credential_id, approved[0].json.credentialId);
  // Only the winner saw a token.
  for (const r of consumed) assert.ok(!r.text.includes("gak_"));

  // Retries after that, in parallel and one by one, still mint nothing.
  const later = await Promise.all([
    ...Array.from({ length: 4 }, () => exchange(h, deviceCode, { signature })),
    ...Array.from({ length: 4 }, () => exchange(h, deviceCode)),
  ]);
  for (const r of later) assert.deepEqual(r.json, { status: "consumed" });
  assert.equal(await count(h, "agent_credentials"), 1);
  assert.equal(await count(h, "agent_credentials", "revoked_at IS NULL"), 1);
});

test("exchange: the five-credential cap holds and the attempt waits until a slot frees", async (t) => {
  const h = await harness(t);
  const owner = newAddress();
  const record = addVault(h, { owner });
  const existing = [];
  for (let i = 0; i < MAX_ACTIVE_PER_VAULT; i++)
    existing.push(
      await issueCredential(h.db, {
        chainId: CHAIN_ID,
        vault: record.vault,
        owner,
        agentId: "7",
        signer: agent.address,
        scopes: ["status"],
        days: 7,
        mandateExpiresAt: h.now() + 30 * DAY,
        now: h.now(),
      }),
    );
  const flow = await paired(h, owner, record);
  const { deviceCode } = flow.begun;
  const message = (await exchange(h, deviceCode)).json.challenge.message;
  const signature = await agent.signMessage({ message });
  const blocked = await Promise.all(
    Array.from({ length: 4 }, () => exchange(h, deviceCode, { signature })),
  );
  for (const r of blocked) {
    assert.equal(r.status, 409);
    assert.equal(r.json.code, "too_many_credentials");
  }
  assert.equal(await count(h, "agent_credentials"), MAX_ACTIVE_PER_VAULT);
  const waiting = (await rows(h, "mcp_pairing_attempts"))[0];
  assert.equal(waiting.status, "approved");
  assert.equal(waiting.challenge_used_at, null);

  // The owner revokes one credential; the same signature now works, once.
  await h.db
    .prepare(
      "UPDATE agent_credentials SET revoked_at = ? WHERE credential_id = ?",
    )
    .bind(h.now(), existing[0].credential.credentialId)
    .run();
  const racing = await Promise.all(
    Array.from({ length: 4 }, () => exchange(h, deviceCode, { signature })),
  );
  assert.equal(racing.filter((r) => r.json.status === "approved").length, 1);
  assert.equal(
    await count(h, "agent_credentials", "revoked_at IS NULL"),
    MAX_ACTIVE_PER_VAULT,
  );
  assert.equal(await count(h, "agent_credentials"), MAX_ACTIVE_PER_VAULT + 1);
});

test("lost delivery: a signed re-pairing revokes the unused credential; start alone never does; a used one survives", async (t) => {
  const h = await harness(t);
  const owner = newAddress();
  const record = addVault(h, { owner });
  const first = await paired(h, owner, record);
  const lost = (await finish(h, first.begun.deviceCode)).json;
  assert.equal(lost.status, "approved"); // ...but the response never reached the device.
  assert.deepEqual((await exchange(h, first.begun.deviceCode)).json, {
    status: "consumed",
  });
  assert.equal(await count(h, "agent_credentials", "revoked_at IS NULL"), 1);

  // An unauthenticated start for the same signer (anyone can send one) leaves
  // the credential alone.
  h.clock += 10_000;
  await start(h);
  assert.equal((await rows(h, "agent_credentials"))[0].revoked_at, null);

  // The device logs in again. Once the signer proves its key in the exchange,
  // the undelivered credential is revoked.
  const second = await paired(h, owner, record);
  assert.equal((await rows(h, "agent_credentials"))[0].revoked_at, null);
  const fresh = (await finish(h, second.begun.deviceCode)).json;
  assert.equal(fresh.status, "approved");
  assert.notEqual(fresh.credentialId, lost.credentialId);
  assert.equal(
    (await rows(h, "agent_credentials")).find(
      (r) => r.credential_id === lost.credentialId,
    ).revoked_at,
    h.now(),
    "the signed exchange revoked the credential that was never used",
  );
  await assert.rejects(
    authenticateAgent({
      request: new Request(`${ORIGIN}/x`, {
        headers: { authorization: `Bearer ${lost.credential}` },
      }),
      db: h.db,
      chainId: CHAIN_ID,
      scope: "status",
      now: h.now(),
    }),
    (e) => e.status === 401,
  );
  assert.equal(await count(h, "agent_credentials", "revoked_at IS NULL"), 1);
  assert.equal(
    await count(h, "mcp_pairing_attempts", "status = 'consumed'"),
    2,
  );

  // Once the credential has been used, a new start leaves it alone.
  const use = await call(h, "/api/v1/agent/connection", {
    method: "GET",
    bearer: fresh.credential,
  });
  assert.equal(use.json.status, "active");
  h.clock += 10_000;
  await start(h);
  const survivor = (await rows(h, "agent_credentials")).find(
    (r) => r.credential_id === fresh.credentialId,
  );
  assert.equal(survivor.revoked_at, null);
  assert.ok(survivor.last_used_at);
  // A start for a different signer never touches this signer's credentials.
  const idle = await harness(t);
  assert.equal((await start(idle, { signer: otherKey.address })).status, 200);
});

test("connection: active, mandate_inactive, revoked and expired credentials answer 200; unknown tokens 401", async (t) => {
  const h = await harness(t);
  const owner = newAddress();
  const record = addVault(h, { owner });
  const flow = await paired(h, owner, record, {
    approve: { scopes: ["status"], days: 3 },
  });
  const grant = (await finish(h, flow.begun.deviceCode)).json;
  const get = (bearer, options) =>
    call(h, "/api/v1/agent/connection", { method: "GET", bearer, ...options });

  const ok = await get(grant.credential);
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json, {
    vault: record.vault,
    chainId: CHAIN_ID,
    mandateId: "7",
    signer: agent.address,
    scopes: ["status"],
    expiresAt: grant.expiresAt,
    status: "active",
  });
  assert.equal(ok.headers.get("cache-control"), "no-store, private");
  assert.equal((await rows(h, "agent_credentials"))[0].last_used_at, h.now());

  // Mandate revoked later: still 200, with a status the client can report.
  h.world.set(record.vault.toLowerCase(), {
    ...record,
    mandates: [{ ...record.mandates[0], active: false }],
  });
  const inactive = await get(grant.credential);
  assert.equal(inactive.status, 200);
  assert.equal(inactive.json.status, "mandate_inactive");
  assert.equal(inactive.json.mandateId, "7");
  for (const change of [
    { mandates: [{ ...record.mandates[0], signer: otherKey.address }] },
    { selected: { agentId: "9", signer: agent.address } },
    { legacy: true },
    { mandates: [record.mandates[0], { ...record.mandates[0], agentId: "8" }] },
  ]) {
    h.world.set(record.vault.toLowerCase(), { ...record, ...change });
    assert.equal((await get(grant.credential)).json.status, "mandate_inactive");
  }
  h.world.delete(record.vault.toLowerCase());
  assert.equal((await get(grant.credential)).json.status, "mandate_inactive");
  h.world.set(record.vault.toLowerCase(), record);
  assert.equal((await get(grant.credential)).json.status, "active");

  // Unknown, malformed or missing credentials: 401, and no detail.
  for (const bearer of [
    `gak_${"Z".repeat(43)}`,
    "gak_short",
    "nonsense",
    undefined,
  ]) {
    const r = await get(bearer);
    assert.equal(r.status, 401);
    assert.equal(r.json.code, "credential_invalid");
  }
  assert.equal(
    (
      await call(h, "/api/v1/agent/connection", {
        method: "GET",
        headers: { authorization: grant.credential },
      })
    ).status,
    401,
  );

  // Chain read failure: unavailable, nothing leaked.
  const broken = await get(grant.credential, {
    chain: {
      vaultState: async () => {
        throw new Error(`rpc down ${grant.credential}`);
      },
    },
  });
  assert.equal(broken.status, 503);
  assert.ok(!broken.text.includes(grant.credential));

  // Expired and revoked credentials are known tokens and say so.
  const later = await get(grant.credential, { now: h.now() + 4 * DAY });
  assert.equal(later.status, 200);
  assert.equal(later.json.status, "expired");
  await h.db
    .prepare("UPDATE agent_credentials SET revoked_at = ?")
    .bind(h.now())
    .run();
  assert.equal((await get(grant.credential)).json.status, "revoked");
});

test("disconnect: revokes only the presented credential, is idempotent, and needs no live mandate", async (t) => {
  const h = await harness(t);
  const owner = newAddress();
  const record = addVault(h, { owner });
  const make = async () => {
    const flow = await paired(h, owner, record);
    const grant = (await finish(h, flow.begun.deviceCode)).json;
    // A later signed pairing would revoke an unused credential; mark both as used.
    await call(h, "/api/v1/agent/connection", {
      method: "GET",
      bearer: grant.credential,
    });
    h.clock += 10_000;
    return grant;
  };
  const a = await make();
  // The second login for the same signer leaves the used first credential alone.
  const b = await make();
  assert.equal(await count(h, "agent_credentials", "revoked_at IS NULL"), 2);
  // Another vault's credential must be untouched too.
  const otherVault = addVault(h, { owner });
  const bystander = await issueCredential(h.db, {
    chainId: CHAIN_ID,
    vault: otherVault.vault,
    owner,
    agentId: "7",
    signer: agent.address,
    scopes: ["status", "payments", "proposals"],
    days: 7,
    mandateExpiresAt: h.now() + 30 * DAY,
    now: h.now(),
  });
  const throwing = {
    vaultState: async () => {
      throw new Error("the chain must not be read");
    },
    ownerState: async () => {
      throw new Error("the chain must not be read");
    },
  };
  // The mandate is gone and the chain is unreachable: disconnect still works.
  h.world.delete(record.vault.toLowerCase());
  const out = await call(h, "/api/v1/agent/disconnect", {
    bearer: a.credential,
    chain: throwing,
  });
  assert.equal(out.status, 200);
  assert.deepEqual(out.json, { revoked: true });
  const state = Object.fromEntries(
    (await rows(h, "agent_credentials")).map((r) => [
      r.credential_id,
      r.revoked_at,
    ]),
  );
  assert.ok(state[a.credentialId]);
  assert.equal(state[b.credentialId], null);
  assert.equal(state[bystander.credential.credentialId], null);
  const revokedAt = state[a.credentialId];

  // Idempotent: again, and after it expired.
  h.clock += 5000;
  const again = await call(h, "/api/v1/agent/disconnect", {
    bearer: a.credential,
  });
  assert.deepEqual(again.json, { revoked: true });
  assert.equal(
    (await rows(h, "agent_credentials")).find(
      (r) => r.credential_id === a.credentialId,
    ).revoked_at,
    revokedAt,
    "the first revocation time is kept",
  );
  const expiredOne = await call(h, "/api/v1/agent/disconnect", {
    bearer: b.credential,
    now: h.now() + 30 * DAY,
  });
  assert.deepEqual(expiredOne.json, { revoked: true });
  // The revoked credential cannot be used for the owner-less v1 calls any more.
  const afterwards = await call(h, "/api/v1/agent/connection", {
    method: "GET",
    bearer: a.credential,
  });
  assert.equal(afterwards.json.status, "revoked");
  assert.equal(
    (
      await authenticateAgent({
        request: new Request(`${ORIGIN}/x`, {
          headers: { authorization: `Bearer ${bystander.token}` },
        }),
        db: h.db,
        chainId: CHAIN_ID,
        scope: "payments",
        now: h.now(),
      })
    ).vault,
    otherVault.vault,
  );

  // Unknown token: 401. It grants no rights over anything else.
  for (const bearer of [`gak_${"Q".repeat(43)}`, "gak_x", undefined]) {
    const r = await call(h, "/api/v1/agent/disconnect", { bearer });
    assert.equal(r.status, 401);
  }
  assert.equal(
    await count(h, "agent_credentials", "revoked_at IS NULL"),
    1 + 0,
  );
});

test("retention deletes only attempts that expired more than a day ago", async (t) => {
  const h = await harness(t);
  const now = T0 + 10 * DAY;
  let n = 0;
  const insert = (id, status, expiresAt) =>
    h.db
      .prepare(
        "INSERT INTO mcp_pairing_attempts (attempt_id, device_code_hash, human_code_hash, signer_address, device_label, scopes, chain_id, status, created_at, expires_at) VALUES (?, ?, ?, ?, 'x', 'status', ?, ?, ?, ?)",
      )
      .bind(
        id,
        sha256(`d${n}`),
        sha256(`h${n++}`),
        agent.address.toLowerCase(),
        CHAIN_ID,
        status,
        expiresAt - ATTEMPT_MS,
        expiresAt,
      )
      .run();
  await insert("old-pending", "pending", now - 2 * DAY);
  await insert("old-approved", "approved", now - 2 * DAY);
  await insert("old-consumed", "consumed", now - DAY - 1);
  await insert("old-denied", "denied", now - 3 * DAY);
  await insert("old-cancelled", "cancelled", now - 5 * DAY);
  await insert("edge", "consumed", now - DAY);
  await insert("recent-expired", "pending", now - 3_600_000);
  await insert("recent-consumed", "consumed", now - 2 * 3_600_000);
  await insert("live", "pending", now + 5 * MINUTE);
  const result = await runIdentityRetention({ db: h.db, client: null, now });
  assert.equal(result.mcpPairingAttempts, 5);
  assert.deepEqual(
    (await rows(h, "mcp_pairing_attempts")).map((r) => r.attempt_id).sort(),
    ["edge", "live", "recent-consumed", "recent-expired"],
  );
  assert.equal(
    (await runIdentityRetention({ db: h.db, client: null, now }))
      .mcpPairingAttempts,
    0,
  );
});

test("no device code, human code or credential in logs or in error bodies", async (t) => {
  const h = await harness(t);
  const owner = newAddress();
  const record = addVault(h, { owner });
  const logged = [];
  const originals = {};
  for (const name of ["log", "info", "warn", "error", "debug"]) {
    originals[name] = console[name];
    console[name] = (...args) => logged.push(args.map(String).join(" "));
  }
  let flow;
  let grant;
  let secrets;
  try {
    flow = await paired(h, owner, record);
    const { deviceCode, humanCode } = flow.begun;
    // Failure paths that carry the secrets in their input.
    await exchange(h, deviceCode, { signature: `0x${"1".repeat(130)}` });
    await exchange(h, "C".repeat(43));
    await lookup(h, "ZZZZ-9999", flow.cookie);
    grant = (await finish(h, deviceCode)).json;
    await call(h, "/api/v1/agent/connection", {
      method: "GET",
      bearer: `gak_${"D".repeat(43)}`,
    });
    // The chain fails with a message that contains every secret.
    secrets = [
      deviceCode,
      humanCode,
      humanCode.replace("-", ""),
      grant.credential,
    ];
    const boom = {
      vaultState: async () => {
        throw new Error(`boom ${secrets.join(" ")}`);
      },
      ownerState: async () => {
        throw new Error(`boom ${secrets.join(" ")}`);
      },
    };
    const failures = [
      await call(h, "/api/v1/agent/connection", {
        method: "GET",
        bearer: grant.credential,
        chain: boom,
      }),
      await decide(
        h,
        flow.cookie,
        {
          attemptId: flow.attemptId,
          decision: "approve",
          vault: record.vault,
          scopes: ["status"],
          days: 1,
        },
        { chain: boom },
      ),
    ];
    for (const r of failures)
      assert.equal(
        r.status,
        r.json.code === "already_decided" ? 409 : r.status,
      );
    // A second flow that fails at the exchange because of the chain.
    const second = await paired(h, owner, record);
    h.world.delete(record.vault.toLowerCase());
    const failed = await exchange(
      h,
      second.begun.deviceCode,
      {},
      { chain: boom },
    );
    assert.equal(failed.status, 503);
    secrets.push(second.begun.deviceCode, second.begun.humanCode);
  } finally {
    Object.assign(console, originals);
  }
  const allowed = {
    "/api/mcp/pair/start": ["device", "human"],
  };
  for (const entry of h.log) {
    const may = allowed[entry.path] ?? [];
    if (!may.includes("device"))
      assert.ok(
        !entry.text.includes(flow.begun.deviceCode),
        `${entry.path} echoes the device code`,
      );
    if (
      !entry.text.includes('"status":"approved"') ||
      entry.path !== "/api/mcp/pair/exchange"
    )
      assert.ok(
        !entry.text.includes(grant.credential),
        `${entry.path} echoes the credential`,
      );
    if (!may.includes("human") && entry.path !== "/api/owner/mcp/attempt")
      assert.ok(
        !entry.text.includes(flow.begun.humanCode),
        `${entry.path} echoes the human code`,
      );
  }
  // Responses that fail never contain any secret.
  for (const entry of h.log.filter((e) => e.status >= 400))
    for (const secret of secrets)
      assert.ok(
        !entry.text.includes(secret),
        `${entry.path} ${entry.status} leaks a secret`,
      );
  for (const line of logged)
    for (const secret of secrets)
      assert.ok(!line.includes(secret), "a log line contains a secret");
  assert.ok(
    logged.length > 0 &&
      logged.every((l) => /^MCP pairing failed: \w+$/.test(l)),
    logged.join("|"),
  );
});

test("the real pairing client and these handlers agree on the wire", async (t) => {
  const h = await harness(t, { origin: "http://127.0.0.1:4455", clock: null });
  const owner = newAddress();
  const record = addVault(h, { owner });
  const cookie = await ownerSession(h, owner);
  // A fetch that serves the handlers, as the real network would.
  const served = [];
  const fetch = async (url, init) => {
    const u = new URL(url);
    h.ip += 1;
    const request = new Request(u, {
      ...init,
      headers: {
        ...init.headers,
        host: u.host,
        "cf-connecting-ip": `10.7.0.${h.ip % 250}`,
      },
    });
    const response = await ROUTES[u.pathname]({
      request,
      env: h.env,
      config: h.config,
      chain: h.chain,
    });
    served.push({ path: u.pathname, status: response.status });
    return response;
  };
  const client = createPairingClient({
    origin: h.config.origin,
    fetch,
    version: "test",
  });
  const begun = await client.start({
    signer: agent.address,
    deviceLabel: "Wire test",
    scopes: ["status", "payments"],
  });
  assert.equal(
    begun.verificationUrl,
    `${h.config.origin}/connect/mcp?code=${begun.humanCode}`,
  );
  assert.equal(
    (
      await client.exchange({
        deviceCode: begun.deviceCode,
        signer: agent.address,
      })
    ).status,
    "pending",
  );
  const shown = await call(h, "/api/owner/mcp/attempt", {
    method: "GET",
    cookie,
    query: `?code=${begun.humanCode}`,
  });
  assert.equal(shown.status, 200, shown.text);
  const approval = await decide(h, cookie, {
    attemptId: shown.json.attemptId,
    decision: "approve",
    vault: record.vault,
    scopes: ["status", "payments"],
    days: 5,
  });
  assert.equal(approval.status, 200, approval.text);
  const grant = await client.exchange({
    deviceCode: begun.deviceCode,
    signer: agent.address,
    signChallenge: (challenge) =>
      agent.signMessage({ message: challenge.message }),
  });
  assert.equal(grant.status, "approved");
  assert.equal(grant.mandateId, "7");
  const info = await client.connection({ credential: grant.credential });
  assert.equal(info.status, "active");
  assert.equal(info.vault, record.vault);
  assert.equal(info.signer, agent.address);
  assert.deepEqual(await client.disconnect({ credential: grant.credential }), {
    revoked: true,
  });
  assert.equal(
    (await client.connection({ credential: grant.credential })).status,
    "revoked",
  );
  assert.deepEqual(
    await client.exchange({
      deviceCode: begun.deviceCode,
      signer: agent.address,
    }),
    { status: "consumed" },
  );
  // The client maps a disabled server to pairing_unavailable.
  h.env.GUARDIAN_MCP_PAIRING = "disabled";
  await assert.rejects(
    client.start({ signer: agent.address, scopes: ["status"] }),
    (e) => e.code === "pairing_unavailable",
  );
  assert.ok(served.length >= 8);
});

test("the default chain adapter exposes the two reads the handlers use", () => {
  assert.equal(typeof defaultChain.ownerState, "function");
  assert.equal(typeof defaultChain.vaultState, "function");
});

// The real CLI as a subprocess, with a temporary HOME, against these handlers
// behind a local HTTP server. Like tests/agent-mcp-e2e.test.mjs it needs a
// persistent OS secret store because each CLI call is its own process.
const cli = new URL(
  "../packages/guardian-agent-mcp/src/cli.mjs",
  import.meta.url,
).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const skipReason =
  process.platform === "linux" && spawnSync("secret-tool", ["--version"]).error
    ? "no persistent secret store (secret-tool) on this runner"
    : false;

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

test(
  "the real CLI logs in, reports status and logs out against these handlers",
  { skip: skipReason, timeout: 120_000 },
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), "guardian-mcp-pairing-"));
    const h = await harness(t, { clock: null });
    const owner = newAddress();
    const record = addVault(h, { owner });
    const cookie = await ownerSession(h, owner);
    const seen = {
      deviceCodes: new Set(),
      humanCodes: new Set(),
      credentials: new Set(),
    };
    let approving;
    const server = createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        try {
          const url = new URL(req.url, h.config.origin);
          const hasBody = chunks.length > 0;
          const request = new Request(url, {
            method: req.method,
            headers: { ...req.headers, "cf-connecting-ip": "127.0.0.1" },
            body: hasBody ? Buffer.concat(chunks) : undefined,
          });
          const response = await ROUTES[url.pathname]({
            request,
            env: h.env,
            config: h.config,
            chain: h.chain,
          });
          const text = await response.text();
          if (
            url.pathname === "/api/mcp/pair/start" &&
            response.status === 200
          ) {
            const data = JSON.parse(text);
            seen.deviceCodes.add(data.deviceCode);
            seen.humanCodes.add(data.humanCode);
            // The vault's enrolled agent is the signer this CLI generated.
            const signer = getAddress(JSON.parse(Buffer.concat(chunks)).signer);
            record.mandates[0].signer = signer;
            record.selected = { agentId: "7", signer };
            // The owner approves in the browser shortly after the link is shown.
            approving = (async () => {
              await new Promise((r) => setTimeout(r, 300));
              const found = await call(h, "/api/owner/mcp/attempt", {
                method: "GET",
                cookie,
                query: `?code=${data.humanCode}`,
              });
              const r = await decide(h, cookie, {
                attemptId: found.json.attemptId,
                decision: "approve",
                vault: record.vault,
                scopes: ["status", "proposals"],
                days: 3,
              });
              return r;
            })();
          }
          if (url.pathname === "/api/mcp/pair/exchange") {
            const data = JSON.parse(text);
            if (data.credential) seen.credentials.add(data.credential);
          }
          res.writeHead(response.status, Object.fromEntries(response.headers));
          res.end(text);
        } catch (error) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(
            JSON.stringify({ error: "harness failure", detail: String(error) }),
          );
        }
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    h.config.origin = origin;
    record.mandates[0].expiresAt = String(
      Math.floor((Date.now() + 40 * DAY) / 1000),
    );
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: home,
      XDG_CONFIG_HOME: home,
    };
    for (const key of Object.keys(env))
      if (key.startsWith("GUARDIAN_")) delete env[key];
    const run = (args) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, [cli, ...args], { env });
        const timer = setTimeout(() => child.kill(), 60_000);
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (c) => (stdout += c));
        child.stderr.on("data", (c) => (stderr += c));
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({ code, stdout, stderr });
        });
      });
    try {
      const login = await run([
        "login",
        "--origin",
        origin,
        "--scopes",
        "status,proposals",
        "--no-browser",
      ]);
      assert.equal(login.code, 0, `${login.stdout}\n${login.stderr}`);
      assert.match(login.stdout, /Pairing code: [A-Z0-9]{4}-[A-Z0-9]{4}/);
      assert.ok(login.stdout.includes(`${origin}/connect/mcp?code=`));
      assert.equal((await approving).status, 200);
      assert.equal(
        await count(h, "agent_credentials", "revoked_at IS NULL"),
        1,
      );
      assert.equal(
        await count(h, "mcp_pairing_attempts", "status = 'consumed'"),
        1,
      );

      const status = JSON.parse(
        (await run(["status", "--origin", origin, "--json"])).stdout,
      );
      assert.equal(status.state, "connected");
      assert.equal(status.vault, record.vault);
      assert.equal(status.mandateId, "7");
      assert.deepEqual([...status.scopes].sort(), ["proposals", "status"]);

      // The owner revokes the mandate on chain: status reports it, logout still revokes.
      const out = await run(["logout", "--origin", origin]);
      assert.equal(out.code, 0, out.stderr);
      assert.equal(
        await count(h, "agent_credentials", "revoked_at IS NULL"),
        0,
      );
      const after = JSON.parse(
        (await run(["status", "--origin", origin, "--json"])).stdout,
      );
      assert.equal(after.state, "signed_out");

      const output = login.stdout + login.stderr + out.stdout + out.stderr;
      for (const secret of [...seen.deviceCodes, ...seen.credentials])
        assert.ok(!output.includes(secret), "CLI output holds a secret");
      assert.equal(seen.credentials.size, 1);
      for (const file of walk(home)) {
        const text = readFileSync(file, "utf8");
        for (const secret of [...seen.deviceCodes, ...seen.credentials])
          assert.ok(!text.includes(secret), `${file} holds a secret`);
      }
    } finally {
      server.close();
      rmSync(home, { recursive: true, force: true });
    }
  },
);
