import assert from "node:assert/strict";
import { createCipheriv, createHash } from "node:crypto";
import test from "node:test";
import { getAddress } from "viem";
import {
  mePassCallback,
  mePassDisconnect,
  mePassStatus,
  parseCallback,
  startMePass,
} from "../web/server/me-pass/attempts.mjs";
import {
  PROVIDER_ENVIRONMENTS,
  ProviderError,
  aesKey,
  createProvider,
  decryptUserInfo,
  mePassAvailable,
  mePassCallbackUrl,
  mePassSettings,
  signRequest,
  signingString,
} from "../web/server/me-pass/provider.mjs";
import { evmToMeAddress } from "../web/shared/me-address.mjs";
import { runIdentityRetention } from "../web/server/retention.mjs";
import { openTestD1 } from "./helpers/d1.mjs";

// ME Pass account check (plan/ME-pass.md phase B) on local D1 with a fake
// provider fetch. No real provider is ever called.

const ORIGIN = "https://guardian.example";
const MINUTE = 60_000;
const T0 = Math.floor(Date.now() / MINUTE) * MINUTE + 1000;
const APP = "app_test_1";
const SECRET = "secret-key-for-tests";
const WALLET = "0x1234567890abcdef1234567890abcdef12345678";
const ENV = {
  GUARDIAN_ME_PASS_ENABLED: "true",
  GUARDIAN_ME_PASS_ENVIRONMENT: "fixture",
  GUARDIAN_ME_PASS_APP_CODE: APP,
  GUARDIAN_ME_PASS_SECRET_KEY: SECRET,
};

const encrypt = (value, secret = SECRET) => {
  const cipher = createCipheriv("aes-256-ecb", aesKey(secret), null);
  return Buffer.concat([
    cipher.update(JSON.stringify(value), "utf8"),
    cipher.final(),
  ]).toString("hex");
};

// A provider that signs-checks createMiniappAuthCode and encrypts userAuthInfo.
function fakeProvider() {
  const p = {
    calls: [],
    codes: 0,
    tokens: new Map(),
    failures: [],
    authCodes: [],
  };
  p.fetch = async (url, init = {}) => {
    p.calls.push({ url: String(url), method: init.method });
    const next = p.failures.shift();
    if (next === "throw") throw new Error(`boom ${url}`);
    if (typeof next === "number") return new Response("{}", { status: next });
    const path = new URL(url).pathname;
    if (path.endsWith("/createMiniappAuthCode")) {
      const body = JSON.parse(init.body);
      const { sign, ...fields } = body;
      assert.equal(sign, signRequest(fields, SECRET), "request signature");
      assert.equal(body.appCode, APP);
      const authCode = `AUTHCODE-${++p.codes}-abcdefgh`;
      p.authCodes.push(authCode);
      return Response.json({
        code: "200",
        message: "ok",
        timestamp: 1,
        data: {
          authCode,
          expireTime: p.expireTime ?? Date.now() + 300_000,
          authCodeExpireSeconds: p.seconds ?? 300,
        },
      });
    }
    if (path.endsWith("/userAuthInfo")) {
      const token = new URL(url).searchParams.get("code");
      const info = p.tokens.get(token);
      if (!info) return Response.json({ code: "401", message: "bad" });
      return Response.json({
        code: "200",
        message: "ok",
        timestamp: 1,
        data: encrypt(info),
      });
    }
    return new Response("nope", { status: 404 });
  };
  p.userCalls = () => p.calls.filter((c) => c.url.includes("userAuthInfo"));
  // Registers the access token the provider will accept and returns it.
  p.grant = (extra = {}) => {
    const token = `ACCESS-${p.tokens.size + 1}-secret-token`;
    p.tokens.set(token, {
      userId: "user-123",
      appCode: APP,
      scope: "",
      address: WALLET,
      meid: "meid-private-1",
      names: "Alice Example",
      phone: "+15550001111",
      email: "alice@example.test",
      ...extra,
    });
    return token;
  };
  return p;
}

async function harness(t, { env = ENV, origin = ORIGIN } = {}) {
  const { db } = await openTestD1(t);
  const provider = fakeProvider();
  let ip = 0;
  const h = {
    db,
    provider,
    clock: T0,
    env: { GUARDIAN_IDENTITY_DB: db, ...env },
    config: { origin, chainId: 400, confirmations: 1 },
  };
  const context = (request, extra = {}) => ({
    request,
    env: h.env,
    config: h.config,
    now: h.clock,
    fetch: provider.fetch,
    allowFixture: true,
    ...extra,
  });
  // `net` pins a client network; each call gets a new one by default.
  h.send = (
    handler,
    path,
    { method = "POST", body, cookie, net, headers, extra } = {},
  ) => {
    const request = new Request(`${ORIGIN}${path}`, {
      method,
      headers: {
        host: new URL(origin).host,
        origin,
        "cf-connecting-ip": net ?? `203.0.113.${(ip++ % 250) + 1}`,
        ...(cookie ? { cookie } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return handler(context(request, extra));
  };
  h.start = (resume = "/owner", options = {}) =>
    h.send(startMePass, "/api/me-pass/start", {
      body: { resume },
      ...options,
    });
  h.status = (cookie, options = {}) =>
    h.send(mePassStatus, "/api/me-pass/status", {
      body: {},
      cookie,
      ...options,
    });
  h.callbackUrl = (query) => `/api/me-pass/callback?${query}`;
  h.callback = (query, options = {}) =>
    h.send(mePassCallback, h.callbackUrl(query), {
      method: "GET",
      net: "198.51.100.7",
      headers: { origin: "" },
      ...options,
    });
  h.ok = (code, token) =>
    h.callback(
      `accessToken=${token}&&code=${code}&used=true&result=true&cancelResult=false`,
    );
  h.begin = async (resume) => {
    const response = await h.start(resume);
    assert.equal(response.status, 200);
    const cookie = response.headers.get("set-cookie").split(";")[0];
    const code = provider.authCodes.at(-1);
    return { cookie, code, body: await response.json() };
  };
  h.dump = async () => {
    const tables = (
      await db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'd1_%'",
        )
        .all()
    ).results.map((row) => row.name);
    const out = {};
    for (const name of tables)
      out[name] = (await db.prepare(`SELECT * FROM "${name}"`).all()).results;
    return out;
  };
  return h;
}

const sha = (value) => createHash("sha256").update(value).digest("hex");

test("signing string and HMAC vector follow the provider contract", () => {
  const fields = {
    appCode: "app_1",
    nonce: "abc123",
    scope: "",
    timestamp: "1700000000000",
  };
  assert.equal(
    signingString(fields),
    "appCode=app_1&nonce=abc123&scope=&timestamp=1700000000000",
  );
  assert.equal(
    signRequest(fields, "secret-key-for-tests"),
    "d72b0a3553d3a93ef01811bbf262ad519a24d557f119e39f2600fbb9c5e8c0bb",
  );
});

test("AES-256-ECB decrypt round trip and key normalization", () => {
  const value = { appCode: "a", address: WALLET };
  assert.deepEqual(decryptUserInfo(encrypt(value, "k"), "k"), value);
  assert.equal(aesKey("k").length, 32);
  assert.deepEqual([...aesKey("k")].slice(0, 3), [0x6b, 0, 0]);
  const long = "x".repeat(40);
  assert.deepEqual(aesKey(long), aesKey("x".repeat(32)));
  assert.deepEqual(decryptUserInfo(encrypt(value, long), long), value);
  assert.throws(
    () => decryptUserInfo(encrypt(value, "k"), "other"),
    ProviderError,
  );
  assert.throws(() => decryptUserInfo("zz", "k"), ProviderError);
  // Known answer: PKCS7-padded one block, key "k" zero padded.
  const known = createCipheriv(
    "aes-256-ecb",
    Buffer.concat([Buffer.from("k"), Buffer.alloc(31)]),
    null,
  );
  const hex = Buffer.concat([known.update('{"a":1}'), known.final()]).toString(
    "hex",
  );
  assert.deepEqual(decryptUserInfo(hex, "k"), { a: 1 });
});

test("settings: empty allowlist, fixture only when injected, https origin needed", () => {
  assert.deepEqual(PROVIDER_ENVIRONMENTS, {});
  assert.equal(mePassSettings(ENV), null);
  assert.ok(mePassSettings(ENV, { allowFixture: true }));
  for (const bad of [
    { ...ENV, GUARDIAN_ME_PASS_ENABLED: "false" },
    { ...ENV, GUARDIAN_ME_PASS_ENABLED: "" },
    { ...ENV, GUARDIAN_ME_PASS_APP_CODE: "" },
    { ...ENV, GUARDIAN_ME_PASS_SECRET_KEY: "" },
    { ...ENV, GUARDIAN_ME_PASS_ENVIRONMENT: "https://evil.example" },
    { ...ENV, GUARDIAN_ME_PASS_ENVIRONMENT: "__proto__" },
    { ...ENV, GUARDIAN_ME_PASS_ENVIRONMENT: "production" },
    {},
    undefined,
  ])
    assert.equal(mePassSettings(bad, { allowFixture: true }), null);
  assert.equal(mePassCallbackUrl({ origin: "http://127.0.0.1:3000" }), null);
  assert.equal(
    mePassCallbackUrl({ origin: ORIGIN }),
    `${ORIGIN}/api/me-pass/callback`,
  );
  assert.equal(mePassAvailable(ENV, { origin: ORIGIN }), false);
  assert.equal(
    mePassAvailable(ENV, { origin: ORIGIN }, { allowFixture: true }),
    true,
  );
});

test("feature off or incomplete: 404 and no outbound call", async (t) => {
  for (const env of [
    {},
    { ...ENV, GUARDIAN_ME_PASS_ENABLED: "false" },
    { ...ENV, GUARDIAN_ME_PASS_SECRET_KEY: "" },
    { ...ENV, GUARDIAN_ME_PASS_ENVIRONMENT: "" },
  ]) {
    const h = await harness(t, { env });
    for (const response of [
      await h.start(),
      await h.status("guardian_me_pass=" + "a".repeat(43)),
      await h.ok("ABCDEFGH1234", "tok"),
    ]) {
      assert.equal(response.status, 404);
      assert.equal(response.headers.get("cache-control"), "no-store, private");
    }
    assert.equal((await (await h.start()).json()).code, "me_pass_unavailable");
    assert.equal(h.provider.calls.length, 0);
  }
  // Without the test-only switch even a fixture configuration is off.
  const h = await harness(t);
  const response = await h.start("/owner", { extra: { allowFixture: false } });
  assert.equal(response.status, 404);
  assert.equal(h.provider.calls.length, 0);
  // A plain-http origin has no usable callback URL.
  const local = await harness(t, { origin: "http://127.0.0.1:3000" });
  assert.equal((await local.start()).status, 404);
  assert.equal(local.provider.calls.length, 0);
});

test("start, status and callback happy path; a callback creates nothing else", async (t) => {
  const h = await harness(t);
  const before = await h.dump();
  const response = await h.start("/connect/mcp");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store, private");
  const setCookie = response.headers.get("set-cookie");
  assert.match(
    setCookie,
    /^guardian_me_pass=[A-Za-z0-9_-]{43}; HttpOnly; Secure; SameSite=Lax; Path=\/api\/me-pass; Max-Age=\d+$/,
  );
  assert.ok(Number(setCookie.match(/Max-Age=(\d+)/)[1]) <= 600);
  const body = await response.json();
  assert.equal(body.state, "pending");
  assert.deepEqual(Object.keys(body.launch).sort(), [
    "instructions",
    "kind",
    "value",
  ]);
  assert.equal(body.launch.kind, "fixture");
  assert.equal(body.intervalSeconds, 3);
  assert.ok(Date.parse(body.expiresAt) > T0);
  const cookie = setCookie.split(";")[0];
  const code = h.provider.authCodes[0];
  assert.ok(!JSON.stringify(body).includes(code));

  const pending = await (await h.status(cookie)).json();
  assert.equal(pending.state, "pending");
  assert.equal(pending.address, undefined);

  const token = h.provider.grant();
  const delivered = await h.ok(code, token);
  assert.equal(delivered.status, 200);
  assert.equal(h.provider.userCalls().length, 1);
  // The access token travels as the `code` query argument.
  assert.ok(
    h.provider.userCalls()[0].url.endsWith(`/userAuthInfo?code=${token}`),
  );

  const done = await h.status(cookie);
  assert.equal(done.headers.get("cache-control"), "no-store, private");
  const view = await done.json();
  assert.equal(view.state, "authorized");
  assert.equal(view.address, getAddress(WALLET));
  assert.equal(view.meAddress, evmToMeAddress(WALLET));
  assert.deepEqual(Object.keys(view).sort(), [
    "address",
    "expiresAt",
    "meAddress",
    "state",
  ]);

  // Duplicate delivery: idempotent success, no second provider call.
  assert.equal((await h.ok(code, token)).status, 200);
  assert.equal(h.provider.userCalls().length, 1);

  // Nothing but me_pass_attempts and budget windows changed.
  const after = await h.dump();
  for (const name of Object.keys(after))
    if (!["me_pass_attempts", "identity_lookup_budget"].includes(name))
      assert.deepEqual(after[name], before[name], name);
  for (const name of [
    "owner_sessions",
    "mcp_pairing_attempts",
    "agent_credentials",
  ])
    assert.equal(after[name].length, 0, name);
  assert.equal(after.me_pass_attempts.length, 1);
  assert.equal(after.me_pass_attempts[0].address, WALLET);
  assert.equal(after.me_pass_attempts[0].resume_path, "/connect/mcp");
});

test("only digests of the cookie token and auth code are stored; no personal data anywhere", async (t) => {
  const h = await harness(t);
  const { cookie, code } = await h.begin();
  const token = h.provider.grant();
  await h.ok(code, token);
  const rows = await h.dump();
  const text = JSON.stringify(rows);
  for (const secret of [
    code,
    token,
    cookie.split("=")[1],
    SECRET,
    "user-123",
    "meid-private-1",
    "Alice Example",
    "+15550001111",
    "alice@example.test",
    "me1",
  ])
    assert.ok(!text.includes(secret), `stored: ${secret}`);
  const [row] = rows.me_pass_attempts;
  assert.match(row.browser_token_hash, /^[0-9a-f]{64}$/);
  assert.match(row.auth_code_hash, /^[0-9a-f]{64}$/);
  assert.notEqual(row.auth_code_hash, sha(code));
  assert.equal(row.state, "authorized");
});

test("wrong app code, scope, address or token fail the attempt without an address", async (t) => {
  const cases = {
    app: { appCode: "someone_else" },
    scope: { scope: "profile" },
    shape: { address: "0x123" },
    zero: { address: "0x" + "0".repeat(40) },
    missing: { address: undefined },
  };
  for (const [name, info] of Object.entries(cases)) {
    const h = await harness(t);
    const { cookie, code } = await h.begin();
    const token = h.provider.grant(info);
    assert.equal((await h.ok(code, token)).status, 200, name);
    const view = await (await h.status(cookie)).json();
    assert.equal(view.state, "failed", name);
    assert.equal(view.address, undefined, name);
    assert.equal((await h.dump()).me_pass_attempts[0].address, null, name);
  }
  // A token the provider does not know: its rejection fails the attempt.
  const h = await harness(t);
  const { cookie, code } = await h.begin();
  await h.ok(code, "UNKNOWN-token-value");
  assert.equal((await (await h.status(cookie)).json()).state, "failed");
  // A payload encrypted with another key cannot be read.
  const other = await harness(t);
  const started = await other.begin();
  const token = other.provider.grant();
  const real = other.provider.fetch;
  other.provider.fetch = async (url, init) => {
    const response = await real(url, init);
    if (!String(url).includes("userAuthInfo")) return response;
    return Response.json({
      code: "200",
      data: encrypt({ appCode: APP, address: WALLET }, "other-secret"),
    });
  };
  await other.ok(started.code, token);
  assert.equal(
    (await (await other.status(started.cookie)).json()).state,
    "failed",
  );
});

test("crossed browsers never see each other's result", async (t) => {
  const h = await harness(t);
  const a = await h.begin();
  const b = await h.begin();
  await h.ok(a.code, h.provider.grant());
  assert.equal((await (await h.status(a.cookie)).json()).state, "authorized");
  const seenByB = await h.status(b.cookie);
  const viewB = await seenByB.json();
  assert.equal(viewB.state, "pending");
  assert.ok(!JSON.stringify(viewB).includes("0x"));
  // No cookie, a forged cookie, and the provider code as a cookie get nothing.
  assert.equal((await h.status()).status, 404);
  assert.equal(
    (await h.status("guardian_me_pass=" + "A".repeat(43))).status,
    404,
  );
  assert.equal((await h.status(`guardian_me_pass=${a.code}`)).status, 404);
  // Disconnecting B leaves A alone.
  await h.send(mePassDisconnect, "/api/me-pass/disconnect", {
    body: {},
    cookie: b.cookie,
  });
  assert.equal((await (await h.status(a.cookie)).json()).state, "authorized");
});

test("cancellation is recorded once and cannot be overridden", async (t) => {
  const h = await harness(t);
  const { cookie, code } = await h.begin();
  const cancel = `code=${code}&used=false&result=false&cancelResult=true`;
  assert.equal((await h.callback(cancel)).status, 200);
  assert.equal((await h.callback(cancel)).status, 200);
  assert.equal((await (await h.status(cookie)).json()).state, "cancelled");
  // A later success for the cancelled attempt is ignored.
  assert.equal((await h.ok(code, h.provider.grant())).status, 200);
  assert.equal(h.provider.userCalls().length, 0);
  assert.equal((await (await h.status(cookie)).json()).state, "cancelled");
  // A cancel after authorization changes nothing.
  const second = await h.begin();
  await h.ok(second.code, h.provider.grant());
  await h.callback(`code=${second.code}&result=false&cancelResult=true`);
  assert.equal(
    (await (await h.status(second.cookie)).json()).state,
    "authorized",
  );
});

test("expiry: status says expired and a delayed callback is ignored without a provider call", async (t) => {
  const h = await harness(t);
  const { cookie, code, body } = await h.begin();
  assert.ok(Date.parse(body.expiresAt) <= T0 + 10 * MINUTE);
  h.clock = Date.parse(body.expiresAt) + 1;
  const view = await (await h.status(cookie)).json();
  assert.equal(view.state, "expired");
  const response = await h.ok(code, h.provider.grant());
  assert.equal(response.status, 200);
  assert.equal(h.provider.userCalls().length, 0);
  const rows = (await h.dump()).me_pass_attempts;
  assert.equal(rows[0].state, "pending");
  assert.equal(rows[0].address, null);
  assert.equal((await (await h.status(cookie)).json()).state, "expired");
  // An authorized result stops being served after expiry.
  const h2 = await harness(t);
  const started = await h2.begin();
  await h2.ok(started.code, h2.provider.grant());
  h2.clock = Date.parse(started.body.expiresAt) + 1;
  const late = await (await h2.status(started.cookie)).json();
  assert.equal(late.state, "expired");
  assert.equal(late.address, undefined);
});

test("ambiguous or malformed callbacks are rejected and cause no provider call", async (t) => {
  const h = await harness(t);
  const { cookie, code } = await h.begin();
  const token = h.provider.grant();
  const bad = [
    `accessToken=${token}&code=${code}&result=true&cancelResult=true`,
    `accessToken=${token}&result=true`,
    `accessToken=${token}&code=&result=true`,
    `accessToken=${token}&code=${code}&result=maybe`,
    `accessToken=${token}&code=${code}&result=true&cancelResult=perhaps`,
    `accessToken=${token}&code=${code}&result=true&used=sometimes`,
    `code=${code}&result=true`,
    `accessToken=${token}&code=${code}`,
    `accessToken=${token}&code=${code}&code=${code}&result=true`,
    `accessToken=${token}&code=short&result=true`,
    "",
  ];
  for (const query of bad)
    assert.equal((await h.callback(query)).status, 400, query);
  assert.equal(h.provider.userCalls().length, 0);
  assert.equal((await (await h.status(cookie)).json()).state, "pending");
  // Unknown provider code.
  assert.equal(
    (
      await h.callback(
        `accessToken=${token}&code=NOSUCHCODE1&used=true&result=true`,
      )
    ).status,
    404,
  );
  // The documented `&&code=` shape is accepted.
  assert.deepEqual(
    parseCallback(
      new URL(
        `${ORIGIN}/cb?accessToken=T&&code=ABCDEFGH&used=true&result=true&cancelResult=false`,
      ),
    ),
    { code: "ABCDEFGH", outcome: "success", accessToken: "T" },
  );
  assert.equal((await h.ok(code, token)).status, 200);
  assert.equal((await (await h.status(cookie)).json()).state, "authorized");
});

test("a new start supersedes the browser's earlier attempt", async (t) => {
  const h = await harness(t);
  const first = await h.begin();
  const response = await h.start("/owner", { cookie: first.cookie });
  const second = response.headers.get("set-cookie").split(";")[0];
  assert.notEqual(second, first.cookie);
  const view = await (await h.status(first.cookie)).json();
  assert.equal(view.state, "cancelled");
  // The superseded attempt's callback is ignored.
  assert.equal((await h.ok(first.code, h.provider.grant())).status, 200);
  assert.equal(h.provider.userCalls().length, 0);
  assert.equal((await (await h.status(second)).json()).state, "pending");
  // Superseding also drops an earlier authorized address.
  await h.ok(h.provider.authCodes.at(-1), h.provider.grant());
  await h.start("/owner", { cookie: second });
  const rows = (await h.dump()).me_pass_attempts;
  assert.equal(rows.filter((row) => row.address).length, 0);
});

test("resume paths, origin checks and body validation", async (t) => {
  const h = await harness(t);
  for (const resume of ["/owner", "/connect/mcp"])
    assert.equal((await h.start(resume)).status, 200);
  for (const resume of [
    "/",
    "/owner/",
    "//evil.example",
    "https://evil.example",
    "/api",
    null,
    5,
  ])
    assert.equal((await h.start(resume)).status, 400, String(resume));
  assert.equal(
    (
      await h.send(startMePass, "/api/me-pass/start", {
        body: { resume: "/owner" },
        headers: { origin: "https://evil.example" },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await h.send(mePassStatus, "/api/me-pass/status", {
        body: {},
        headers: { host: "evil.example" },
      })
    ).status,
    403,
  );
  const request = new Request(`${ORIGIN}/api/me-pass/start`, {
    method: "POST",
    headers: { host: "guardian.example", origin: ORIGIN },
    body: "{nope",
  });
  assert.equal(
    (
      await startMePass({
        request,
        env: h.env,
        config: h.config,
        now: h.clock,
        fetch: h.provider.fetch,
        allowFixture: true,
      })
    ).status,
    400,
  );
});

test("start is rate limited per client", async (t) => {
  const h = await harness(t);
  const statuses = [];
  for (let i = 0; i < 12; i++)
    statuses.push((await h.start("/owner", { net: "192.0.2.9" })).status);
  assert.equal(statuses.filter((status) => status === 200).length, 10);
  assert.deepEqual(statuses.slice(10), [429, 429]);
});

test("provider outage at start gives a generic 503 and stores nothing", async (t) => {
  const h = await harness(t);
  h.provider.failures.push("throw");
  const response = await h.start();
  assert.equal(response.status, 503);
  assert.equal((await h.dump()).me_pass_attempts.length, 0);
  assert.ok(!JSON.stringify(await response.json()).includes("boom"));
});

test("provider adapter: strict validation and timeouts", async () => {
  const settings = mePassSettings(ENV, { allowFixture: true });
  const make = (fetch, options = {}) =>
    createProvider(settings, { fetch, ...options });
  const reply =
    (data, code = "200") =>
    async () =>
      Response.json({ code, data });
  await assert.rejects(
    make(
      reply({ authCode: "short", authCodeExpireSeconds: 5 }),
    ).createAuthCode(),
    { code: "bad_response" },
  );
  await assert.rejects(
    make(
      reply({ authCode: "LONGENOUGH1", authCodeExpireSeconds: 0 }),
    ).createAuthCode(),
    { code: "bad_response" },
  );
  await assert.rejects(make(reply({}, "500")).createAuthCode(), {
    code: "provider_rejected",
  });
  await assert.rejects(
    make(async () => new Response("<html>", { status: 200 })).createAuthCode(),
    { code: "bad_response", retryable: true },
  );
  await assert.rejects(
    make(async () => new Response("{}", { status: 302 })).createAuthCode(),
    { code: "provider_rejected" },
  );
  const ok = await make(
    reply({ authCode: "LONGENOUGH1", authCodeExpireSeconds: 60 }),
  ).createAuthCode();
  assert.deepEqual(ok, { authCode: "LONGENOUGH1", expiresInMs: 60_000 });
  // A hanging provider is cut off by the timeout and counts as transient.
  const hang = (url, init) =>
    new Promise((resolve, reject) =>
      init.signal.addEventListener("abort", () => reject(new Error("aborted"))),
    );
  await assert.rejects(make(hang, { timeoutMs: 20 }).userAuthInfo("tok"), {
    code: "unreachable",
    retryable: true,
  });
  // Only the address survives.
  const info = await make(async () =>
    Response.json({
      code: "200",
      data: encrypt({
        appCode: APP,
        scope: "",
        address: WALLET.toUpperCase().replace("0X", "0x"),
        names: "X",
        phone: "1",
      }),
    }),
  ).userAuthInfo("tok");
  assert.deepEqual(info, { address: WALLET });
});

test("logs and errors never contain tokens, secrets or query strings", async (t) => {
  const h = await harness(t);
  const logged = [];
  for (const level of ["log", "error", "warn", "info"])
    t.mock.method(console, level, (...args) =>
      logged.push(args.map(String).join(" ")),
    );
  const { cookie, code } = await h.begin();
  const token = h.provider.grant();
  const responses = [];
  h.provider.failures.push("throw");
  responses.push(await h.ok(code, token));
  h.provider.failures.push(500);
  responses.push(await h.ok(code, token));
  responses.push(await h.ok(code, h.provider.grant({ appCode: "x" })));
  responses.push(
    await h.callback(
      "accessToken=" +
        token +
        "&code=" +
        code +
        "&result=true&cancelResult=true",
    ),
  );
  h.provider.failures.push("throw");
  responses.push(await h.start());
  const bodies = [];
  for (const response of responses) bodies.push(await response.text());
  const everything = [...logged, ...bodies].join("\n");
  for (const secret of [
    token,
    code,
    SECRET,
    cookie.split("=")[1],
    "accessToken",
    "userAuthInfo",
    "?code=",
    "boom",
  ])
    assert.ok(!everything.includes(secret), `leaked: ${secret}`);
  assert.ok(logged.length > 0);
});

test("disconnect clears the attempt and cookie, and leaves sessions and credentials alone", async (t) => {
  const h = await harness(t);
  await h.db
    .prepare(
      "INSERT INTO owner_sessions (token_hash,address,expires_at,challenge_id,verified_at) VALUES (?,?,?,?,?)",
    )
    .bind("s".repeat(64), WALLET, h.clock + 1e6, "c1", h.clock)
    .run();
  await h.db
    .prepare(
      "INSERT INTO agent_credentials (credential_id, token_hash, chain_id, vault_address, owner_address, agent_id, signer_address, scopes, created_at, expires_at) VALUES ('cr1', ?, 400, ?, ?, '1', ?, 'status', ?, ?)",
    )
    .bind("t".repeat(64), WALLET, WALLET, WALLET, h.clock, h.clock + 1e6)
    .run();
  const before = await h.dump();
  const { cookie, code } = await h.begin();
  await h.ok(code, h.provider.grant());
  const response = await h.send(mePassDisconnect, "/api/me-pass/disconnect", {
    body: {},
    cookie,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.match(
    response.headers.get("set-cookie"),
    /^guardian_me_pass=; HttpOnly; Secure; SameSite=Lax; Path=\/api\/me-pass; Max-Age=0$/,
  );
  assert.equal(response.headers.get("cache-control"), "no-store, private");
  const view = await (await h.status(cookie)).json();
  assert.equal(view.state, "cancelled");
  assert.equal(view.address, undefined);
  const after = await h.dump();
  assert.deepEqual(after.owner_sessions, before.owner_sessions);
  assert.deepEqual(after.agent_credentials, before.agent_credentials);
  assert.equal(after.me_pass_attempts[0].address, null);
  // Idempotent, also without a cookie and with the feature off.
  assert.equal(
    (await h.send(mePassDisconnect, "/api/me-pass/disconnect", { body: {} }))
      .status,
    200,
  );
  const off = await h.send(mePassDisconnect, "/api/me-pass/disconnect", {
    body: {},
    extra: { env: { GUARDIAN_IDENTITY_DB: h.db } },
  });
  assert.equal(off.status, 200);
  // A late callback for the disconnected attempt is ignored.
  assert.equal((await h.ok(code, h.provider.grant())).status, 200);
  assert.equal(h.provider.userCalls().length, 1);
});

test("MCP pairing stays independent of ME Pass", async (t) => {
  const h = await harness(t);
  await h.begin();
  assert.equal(h.env.GUARDIAN_MCP_PAIRING, undefined);
  const { startPairing } = await import("../web/server/mcp/pairing.mjs");
  const request = new Request(`${ORIGIN}/api/mcp/pair/start`, {
    method: "POST",
    headers: {
      host: "guardian.example",
      origin: ORIGIN,
      "cf-connecting-ip": "192.0.2.77",
    },
    body: JSON.stringify({ signer: WALLET }),
  });
  const response = await startPairing({
    request,
    env: h.env,
    config: h.config,
    now: h.clock,
  });
  assert.equal(response.status, 404);
});

test("retention deletes ME Pass attempts one day after expiry", async (t) => {
  const h = await harness(t);
  const { body } = await h.begin();
  const expires = Date.parse(body.expiresAt);
  const run = (now) => runIdentityRetention({ db: h.db, now });
  assert.equal((await run(expires + 1000)).mePassAttempts, 0);
  assert.equal((await run(expires + 86_400_000 + 1000)).mePassAttempts, 1);
  assert.equal((await h.dump()).me_pass_attempts.length, 0);
});

// ---- callback parser and transitions (plan/ME-PASS-CONTRACT.md section 2) ----

const parse = (query) =>
  parseCallback(new URL(`${ORIGIN}/api/me-pass/callback?${query}`));
const CODE = "ABCDEFGH1234";

test("parser: documented string outcomes", () => {
  assert.deepEqual(
    parse(`accessToken=T&&code=${CODE}&used=true&result=success`),
    { code: CODE, outcome: "success", accessToken: "T" },
  );
  assert.deepEqual(parse(`code=${CODE}&result=fail`), {
    code: CODE,
    outcome: "failed",
  });
  assert.deepEqual(
    parse(`code=${CODE}&result=fail&cancelResult=manualCancel`),
    {
      code: CODE,
      outcome: "cancelled",
    },
  );
  assert.deepEqual(parse(`code=${CODE}&cancelResult=manualCancel`), {
    code: CODE,
    outcome: "cancelled",
  });
  assert.deepEqual(parse(`code=${CODE}&cancelResult=timeOutCancel`), {
    code: CODE,
    outcome: "expired",
  });
  assert.deepEqual(
    parse(`code=${CODE}&used=false&result=fail&cancelResult=timeOutCancel`),
    { code: CODE, outcome: "expired" },
  );
  // Explicit Boolean fixtures keep working.
  assert.equal(
    parse(`accessToken=T&code=${CODE}&used=true&result=true&cancelResult=false`)
      .outcome,
    "success",
  );
  assert.equal(
    parse(`code=${CODE}&used=false&result=false&cancelResult=true`).outcome,
    "cancelled",
  );
});

test("parser: ambiguous, incomplete and undocumented callbacks are rejected", () => {
  const bad = [
    // success with any cancellation
    `accessToken=T&code=${CODE}&used=true&result=success&cancelResult=manualCancel`,
    `accessToken=T&code=${CODE}&used=true&result=success&cancelResult=timeOutCancel`,
    `accessToken=T&code=${CODE}&used=true&result=true&cancelResult=true`,
    // success with used false or missing
    `accessToken=T&code=${CODE}&used=false&result=success`,
    `accessToken=T&code=${CODE}&used=false&result=true`,
    `accessToken=T&code=${CODE}&used=&result=success`,
    `accessToken=T&code=${CODE}&result=success`,
    // success without a token
    `code=${CODE}&used=true&result=success`,
    `accessToken=&code=${CODE}&used=true&result=success`,
    // nothing decisive
    `code=${CODE}`,
    `code=${CODE}&used=true`,
    `code=${CODE}&cancelResult=false`,
    // duplicate names
    `accessToken=T&accessToken=U&code=${CODE}&used=true&result=success`,
    `accessToken=T&code=${CODE}&used=true&used=true&result=success`,
    `code=${CODE}&result=fail&result=fail`,
    `code=${CODE}&cancelResult=manualCancel&cancelResult=manualCancel`,
    // unknown values and aliases the provider does not document
    `accessToken=T&code=${CODE}&used=true&result=ok`,
    `accessToken=T&code=${CODE}&used=1&result=success`,
    `accessToken=T&code=${CODE}&used=yes&result=success`,
    `accessToken=T&code=${CODE}&used=true&result=1`,
    `accessToken=T&code=${CODE}&used=true&result=SUCCESS`,
    `code=${CODE}&result=fail&cancelResult=cancel`,
    `code=${CODE}&result=0`,
    `code=${CODE}&cancelResult=1`,
    `code=${CODE}&result=fail&used=maybe`,
  ];
  for (const query of bad) assert.equal(parse(query), null, query);
});

test("callback outcomes: success exchanges once, the rest never exchange", async (t) => {
  const cases = [
    ["fail", "result=fail", "failed", false],
    [
      "fail, boolean",
      "used=false&result=false&cancelResult=false",
      "failed",
      false,
    ],
    ["manual cancel", "cancelResult=manualCancel", "cancelled", false],
    [
      "manual cancel after fail",
      "result=fail&cancelResult=manualCancel",
      "cancelled",
      false,
    ],
    ["timeout", "cancelResult=timeOutCancel", "expired", false],
    [
      "timeout after fail",
      "result=fail&cancelResult=timeOutCancel",
      "expired",
      false,
    ],
    ["success", "used=true&result=success", "authorized", true],
  ];
  for (const [name, query, state, exchanges] of cases) {
    const h = await harness(t);
    const { cookie, code } = await h.begin();
    const token = h.provider.grant();
    const before = await h.dump();
    const response = await h.callback(
      `accessToken=${token}&&code=${code}&${query}`,
    );
    assert.equal(response.status, 200, name);
    assert.equal(h.provider.userCalls().length, exchanges ? 1 : 0, name);
    const view = await (await h.status(cookie)).json();
    assert.equal(view.state, state, name);
    assert.equal(
      view.address,
      exchanges ? getAddress(WALLET) : undefined,
      name,
    );
    const after = await h.dump();
    for (const table of Object.keys(after))
      if (!["me_pass_attempts", "identity_lookup_budget"].includes(table))
        assert.deepEqual(after[table], before[table], `${name}: ${table}`);
    // Later deliveries of any kind keep the terminal state and never exchange.
    for (const again of [
      `accessToken=${token}&code=${code}&used=true&result=success`,
      `code=${code}&result=fail`,
      `code=${code}&cancelResult=manualCancel`,
      `code=${code}&cancelResult=timeOutCancel`,
    ])
      assert.equal((await h.callback(again)).status, 200, name);
    assert.equal(h.provider.userCalls().length, exchanges ? 1 : 0, name);
    assert.equal((await (await h.status(cookie)).json()).state, state, name);
  }
});

test("timeout callback sets expires_at to now; other states are untouched", async (t) => {
  const h = await harness(t);
  const { cookie, code } = await h.begin();
  const [{ expires_at: original }] = (await h.dump()).me_pass_attempts;
  h.clock += 5000;
  await h.callback(`code=${code}&cancelResult=timeOutCancel`);
  const [row] = (await h.dump()).me_pass_attempts;
  assert.equal(row.state, "pending");
  assert.equal(row.expires_at, h.clock);
  assert.ok(row.expires_at < original);
  assert.equal((await (await h.status(cookie)).json()).state, "expired");
  // A success after the expiry is late: no exchange, nothing recorded.
  h.clock += 1;
  await h.ok(code, h.provider.grant());
  assert.equal(h.provider.userCalls().length, 0);
  assert.equal((await h.dump()).me_pass_attempts[0].address, null);

  // An authorized or cancelled attempt keeps its expiry and state.
  for (const first of ["success", "cancel"]) {
    const g = await harness(t);
    const started = await g.begin();
    const [{ expires_at: expiry }] = (await g.dump()).me_pass_attempts;
    if (first === "success") await g.ok(started.code, g.provider.grant());
    else await g.callback(`code=${started.code}&cancelResult=manualCancel`);
    await g.callback(`code=${started.code}&cancelResult=timeOutCancel`);
    const [kept] = (await g.dump()).me_pass_attempts;
    assert.equal(kept.expires_at, expiry, first);
    assert.equal(
      (await (await g.status(started.cookie)).json()).state,
      first === "success" ? "authorized" : "cancelled",
    );
  }
});

test("invalid combinations change nothing and never exchange", async (t) => {
  const h = await harness(t);
  const { cookie, code } = await h.begin();
  const token = h.provider.grant();
  const before = await h.dump();
  const bad = [
    `accessToken=${token}&code=${code}&used=true&result=success&cancelResult=manualCancel`,
    `accessToken=${token}&code=${code}&used=true&result=success&cancelResult=timeOutCancel`,
    `accessToken=${token}&code=${code}&used=false&result=success`,
    `accessToken=${token}&code=${code}&result=success`,
    `code=${code}&used=true&result=success`,
    `accessToken=${token}&accessToken=${token}&code=${code}&used=true&result=success`,
    `accessToken=${token}&code=${code}&used=true&result=success&result=success`,
    `accessToken=${token}&code=${code}&used=true&result=done`,
    `code=${code}&cancelResult=cancelled`,
  ];
  for (const query of bad)
    assert.equal((await h.callback(query)).status, 400, query);
  assert.equal(h.provider.userCalls().length, 0);
  const after = await h.dump();
  assert.deepEqual(after.me_pass_attempts, before.me_pass_attempts);
  assert.equal((await (await h.status(cookie)).json()).state, "pending");
  // An unknown code with a decisive outcome is 404 and changes nothing.
  for (const query of [
    "result=fail",
    "cancelResult=manualCancel",
    "cancelResult=timeOutCancel",
  ])
    assert.equal((await h.callback(`code=NOSUCHCODE1&${query}`)).status, 404);
  assert.deepEqual((await h.dump()).me_pass_attempts, before.me_pass_attempts);
});

test("simultaneous deliveries cause one exchange and one terminal state", async (t) => {
  const h = await harness(t);
  const { cookie, code } = await h.begin();
  const token = h.provider.grant();
  const responses = await Promise.all(
    Array.from({ length: 8 }, () =>
      h.callback(`accessToken=${token}&code=${code}&used=true&result=success`),
    ),
  );
  for (const response of responses) assert.equal(response.status, 200);
  assert.equal(h.provider.userCalls().length, 1);
  assert.equal((await (await h.status(cookie)).json()).state, "authorized");

  // Success racing a cancellation and a failure: at most one exchange and
  // one terminal state that stays put.
  const mixed = await harness(t);
  const started = await mixed.begin();
  const grant = mixed.provider.grant();
  await Promise.all([
    mixed.callback(
      `accessToken=${grant}&code=${started.code}&used=true&result=success`,
    ),
    mixed.callback(`code=${started.code}&cancelResult=manualCancel`),
    mixed.callback(`code=${started.code}&result=fail`),
    mixed.callback(
      `accessToken=${grant}&code=${started.code}&used=true&result=success`,
    ),
  ]);
  assert.ok(mixed.provider.userCalls().length <= 1);
  const [row] = (await mixed.dump()).me_pass_attempts;
  assert.ok(
    ["authorized", "cancelled", "failed"].includes(row.state),
    row.state,
  );
  assert.equal(row.address === null, row.state !== "authorized");
  await mixed.ok(started.code, grant);
  await mixed.callback(`code=${started.code}&cancelResult=manualCancel`);
  assert.equal((await mixed.dump()).me_pass_attempts[0].state, row.state);
  assert.ok(mixed.provider.userCalls().length <= 1);
});

test("callbacks ignore browser cookies; other browsers stay pending", async (t) => {
  const h = await harness(t);
  const a = await h.begin();
  const b = await h.begin();
  const token = h.provider.grant();
  // A callback for B's code sent with A's cookie still concerns only B.
  await h.callback(
    `accessToken=${token}&code=${b.code}&used=true&result=success`,
    {
      cookie: a.cookie,
    },
  );
  assert.equal((await (await h.status(b.cookie)).json()).state, "authorized");
  const seenByA = await (await h.status(a.cookie)).json();
  assert.equal(seenByA.state, "pending");
  assert.equal(seenByA.address, undefined);
  // A cancel or timeout for B's code does not touch A.
  await h.callback(`code=${b.code}&cancelResult=timeOutCancel`);
  assert.equal((await (await h.status(a.cookie)).json()).state, "pending");
  assert.equal(h.provider.userCalls().length, 1);
});

test("an uncertain exchange ends the attempt; the token is never sent twice", async (t) => {
  const failures = [
    ["network error", "throw"],
    ["gateway 502", 502],
    ["service 503", 503],
    ["rate limit 429", 429],
  ];
  for (const [name, failure] of failures) {
    const h = await harness(t);
    const { cookie, code } = await h.begin();
    const token = h.provider.grant();
    h.provider.failures.push(failure);
    assert.equal((await h.ok(code, token)).status, 200, name);
    assert.equal(h.provider.userCalls().length, 1, name);
    assert.equal((await (await h.status(cookie)).json()).state, "failed", name);
    // The provider's own retries cannot reuse the token.
    for (let i = 0; i < 4; i++)
      assert.equal((await h.ok(code, token)).status, 200);
    assert.equal(h.provider.userCalls().length, 1, name);
    const [row] = (await h.dump()).me_pass_attempts;
    assert.equal(row.state, "failed", name);
    assert.equal(row.address, null, name);
    // A fresh attempt works.
    const next = await h.begin();
    await h.ok(next.code, h.provider.grant());
    assert.equal(
      (await (await h.status(next.cookie)).json()).state,
      "authorized",
      name,
    );
  }
  // A malformed response is indeterminate too.
  const h = await harness(t);
  const { cookie, code } = await h.begin();
  const token = h.provider.grant();
  const real = h.provider.fetch;
  h.provider.fetch = async (url, init) =>
    String(url).includes("userAuthInfo")
      ? (h.provider.calls.push({ url: String(url) }), new Response("<html>"))
      : real(url, init);
  await h.ok(code, token);
  await h.ok(code, token);
  assert.equal(h.provider.userCalls().length, 1);
  assert.equal((await (await h.status(cookie)).json()).state, "failed");
});

test("a stale processing claim is failed, never exchanged again", async (t) => {
  const h = await harness(t);
  const { cookie, code } = await h.begin();
  await h.db
    .prepare(
      "UPDATE me_pass_attempts SET state='processing', claim_id='x', claimed_at=?",
    )
    .bind(h.clock - 1000)
    .run();
  const token = h.provider.grant();
  // A fresh claim: another delivery is mid-exchange, so this one does nothing.
  assert.equal((await h.ok(code, token)).status, 200);
  assert.equal(h.provider.userCalls().length, 0);
  assert.equal((await h.dump()).me_pass_attempts[0].state, "processing");
  // A stale claim may have consumed the token: end the attempt instead.
  h.clock += 31_000;
  assert.equal((await h.ok(code, token)).status, 200);
  assert.equal(h.provider.userCalls().length, 0);
  assert.equal((await (await h.status(cookie)).json()).state, "failed");
  assert.equal((await h.dump()).me_pass_attempts[0].address, null);
  await h.ok(code, token);
  assert.equal(h.provider.userCalls().length, 0);
});

test("userAuthInfo scope: null, absent and empty are the same only for an empty request", async () => {
  const settings = mePassSettings(ENV, { allowFixture: true });
  const reply = (info) => async () =>
    Response.json({ code: "200", data: encrypt(info) });
  const base = { appCode: APP, address: WALLET, names: "N", phone: "1" };
  const run = (requested, scope, extra = {}) => {
    const info = { ...base, ...extra };
    if (scope !== undefined) info.scope = scope;
    return createProvider(settings, {
      fetch: reply(info),
      scope: requested,
    }).userAuthInfo("tok");
  };
  // Empty request: null, absent and "" are accepted; a grant is not.
  for (const granted of [null, undefined, ""])
    assert.deepEqual(await run("", granted), { address: WALLET });
  for (const granted of ["profile", 0, false, [], {}])
    await assert.rejects(run("", granted), { code: "scope_mismatch" });
  // Nonempty request: a missing grant is never accepted.
  for (const granted of [null, undefined, "", "other", "profile ", ["profile"]])
    await assert.rejects(run("profile", granted), { code: "scope_mismatch" });
  assert.deepEqual(await run("profile", "profile"), { address: WALLET });
  // Personal fields never leave the adapter.
  assert.deepEqual(Object.keys(await run("", "")), ["address"]);
});

test("userAuthInfo: the access token is the code argument and errors hide it", async () => {
  const settings = mePassSettings(ENV, { allowFixture: true });
  const urls = [];
  const provider = createProvider(settings, {
    fetch: async (url) => {
      urls.push(String(url));
      return Response.json({
        code: "200",
        data: encrypt({ appCode: "other", scope: "", address: WALLET }),
      });
    },
  });
  const token = "a b&c=d/secret";
  await assert.rejects(provider.userAuthInfo(token), (error) => {
    assert.equal(error.code, "app_mismatch");
    assert.ok(!error.message.includes("secret"));
    assert.ok(!JSON.stringify(error).includes("secret"));
    return true;
  });
  assert.equal(urls.length, 1);
  assert.equal(new URL(urls[0]).searchParams.get("code"), token);
  assert.equal([...new URL(urls[0]).searchParams.keys()].join(), "code");
});

test("a token exchange that finishes after expiry never persists an address", async (t) => {
  const h = await harness(t);
  const { cookie, code, body } = await h.begin();
  const expiresAt = Date.parse(body.expiresAt);
  const token = h.provider.grant();
  const inner = h.provider.fetch;
  // The provider answers only after the attempt's deadline has passed.
  h.provider.fetch = async (url, init) => {
    const response = await inner(url, init);
    if (String(url).includes("userAuthInfo")) h.clock = expiresAt + 1;
    return response;
  };
  h.clock = expiresAt - 1000;
  const response = await h.callback(
    `accessToken=${token}&&code=${code}&used=true&result=success`,
    { extra: { clock: () => h.clock } },
  );
  assert.equal(response.status, 200);
  assert.equal(h.provider.userCalls().length, 1);
  const rows = (await h.dump()).me_pass_attempts;
  assert.equal(rows[0].address, null);
  assert.notEqual(rows[0].state, "authorized");
  assert.equal(rows[0].claim_id, null);
  const view = await (await h.status(cookie)).json();
  assert.equal(view.state, "expired");
  assert.equal(view.address, undefined);
  // A repeat delivery cannot exchange again.
  await h.callback(
    `accessToken=${token}&code=${code}&used=true&result=success`,
  );
  assert.equal(h.provider.userCalls().length, 1);
});

test("deadlines: 120 s lifetime, earlier absolute expireTime and delayed polling", async (t) => {
  // Start uses min(Guardian cap, provider lifetime).
  const h = await harness(t);
  h.provider.seconds = 120;
  const first = await h.begin();
  const expiresAt = Date.parse(first.body.expiresAt);
  assert.equal(expiresAt, T0 + 120_000);
  assert.match(
    (await h.start()).headers.get("set-cookie") ?? "",
    /Max-Age=120/,
  );
  // Polling just before the deadline still sees pending, then expired.
  h.clock = expiresAt - 1;
  assert.equal((await (await h.status(first.cookie)).json()).state, "pending");
  h.clock = expiresAt + 3_000;
  const late = await (await h.status(first.cookie)).json();
  assert.equal(late.state, "expired");
  assert.equal(late.expiresAt, first.body.expiresAt);
  // A callback after the deadline exchanges nothing.
  await h.ok(first.code, h.provider.grant());
  assert.equal(h.provider.userCalls().length, 0);

  // An earlier absolute expireTime wins over a longer lifetime.
  const h2 = await harness(t);
  h2.provider.seconds = 300;
  h2.provider.expireTime = Date.now() + 90_000;
  const second = await h2.begin();
  const span = Date.parse(second.body.expiresAt) - T0;
  assert.ok(span > 85_000 && span <= 90_000, `span ${span}`);

  // The Guardian cap applies to a long provider lifetime.
  const h3 = await harness(t);
  h3.provider.seconds = 3600;
  h3.provider.expireTime = Date.now() + 3_600_000;
  assert.equal(Date.parse((await h3.begin()).body.expiresAt), T0 + 10 * MINUTE);
});

test("scope: a missing grant or a mismatched returned scope fails for '' and 'user_info'", async () => {
  const settings = mePassSettings(ENV, { allowFixture: true });
  const run = (requested, info) =>
    createProvider(settings, {
      scope: requested,
      fetch: async () => Response.json({ code: "200", data: encrypt(info) }),
    }).userAuthInfo("tok");
  const base = { appCode: APP, address: WALLET };
  // user_info requested: no grant, empty grant or another scope are rejected.
  for (const scope of [undefined, null, "", "profile", "user_info "])
    await assert.rejects(
      run("user_info", scope === undefined ? base : { ...base, scope }),
      { code: "scope_mismatch" },
    );
  assert.deepEqual(await run("user_info", { ...base, scope: "user_info" }), {
    address: WALLET,
  });
  // Empty requested: a returned user_info grant is a mismatch.
  await assert.rejects(run("", { ...base, scope: "user_info" }), {
    code: "scope_mismatch",
  });
  assert.deepEqual(await run("", base), { address: WALLET });
});

test("mePassAvailable stays false when launchFor has no real handoff", () => {
  const config = { origin: ORIGIN };
  // Injected allowlist, never the real PROVIDER_ENVIRONMENTS.
  const environments = { staging: "https://gateway.example.test/api" };
  const env = { ...ENV, GUARDIAN_ME_PASS_ENVIRONMENT: "staging" };
  assert.ok(mePassSettings(env, { environments }), "gateway is configured");
  assert.equal(mePassAvailable(env, config, { environments }), false);
  assert.equal(mePassAvailable(env, config), false);
  assert.deepEqual(PROVIDER_ENVIRONMENTS, {});
  // Only the test fixture can hand off.
  assert.equal(mePassAvailable(ENV, config, { allowFixture: true }), true);
  assert.equal(mePassAvailable(ENV, config), false);
});

test("start fails closed for a configured gateway without a launch handoff", async (t) => {
  // Injected allowlist, never the real PROVIDER_ENVIRONMENTS.
  const environments = { staging: "https://gateway.example.test/api" };
  const h = await harness(t, {
    env: { ...ENV, GUARDIAN_ME_PASS_ENVIRONMENT: "staging" },
  });
  const extra = { allowFixture: false, environments };
  assert.ok(mePassSettings(h.env, { environments }), "gateway is configured");
  assert.equal(
    mePassAvailable(h.env, h.config, { environments, allowFixture: false }),
    false,
  );
  const response = await h.start("/owner", { extra });
  assert.equal(response.status, 404);
  assert.equal((await response.json()).code, "me_pass_unavailable");
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(h.provider.calls.length, 0, "no createMiniappAuthCode request");
  const rows = await h.db
    .prepare("SELECT count(*) AS n FROM me_pass_attempts")
    .first();
  assert.equal(Number(rows.n), 0);

  // Control: the same injected allowlist is honoured, so the 404 above comes
  // from the missing handoff. With a real handoff the start proceeds.
  const launch = () => ({
    kind: "link",
    value: "https://gateway.example.test/open",
    instructions: "Open the app.",
  });
  const ok = await h.start("/owner", { extra: { ...extra, launch } });
  assert.equal(ok.status, 200);
  assert.equal(h.provider.calls.length, 1);
});

test("start still works for the fixture environment when allowFixture is true", async (t) => {
  const h = await harness(t);
  const response = await h.start("/owner", {
    extra: { allowFixture: true, environments: {} },
  });
  assert.equal(response.status, 200);
  assert.ok(response.headers.get("set-cookie"));
  assert.equal(h.provider.calls.length, 1);
});
