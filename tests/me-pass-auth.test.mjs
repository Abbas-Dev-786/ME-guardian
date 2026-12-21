import assert from "node:assert/strict";
import test from "node:test";
import {
  APP_CODE_SETTING,
  BASE_URL,
  CREATE_URL,
  SECRET_SETTING,
  runCheck,
} from "../scripts/test-me-pass-auth.mjs";
import {
  PROVIDER_CODES,
  ProviderError,
  createProvider,
  signRequest,
} from "../web/server/me-pass/provider.mjs";

// ME Pass issuance check. Every case injects fetch; nothing contacts ME Pass.

const SECRET = "SENTINEL-secret-9f3b2c1d";
const APP = "SENTINELAPP42";
const CODE = "SENTINEL-AUTHCODE-77aa";
const MESSAGE = "SENTINEL provider message text";
const NOW = 1_800_000_000_000;

const reply = (body, status = 200) =>
  new Response(JSON.stringify(body), { status });
const ok = (data = {}) =>
  reply({
    code: "200",
    data: { authCode: CODE, authCodeExpireSeconds: 300, ...data },
  });

function harness(responder, { argv = [], env, extra = {} } = {}) {
  const calls = [];
  const out = [];
  const err = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    return responder(url, init);
  };
  const live = argv.includes("--live");
  const run = () =>
    runCheck({
      argv,
      env:
        env ??
        (live ? { [APP_CODE_SETTING]: APP, [SECRET_SETTING]: SECRET } : {}),
      fetch,
      now: () => NOW,
      nonce: () => "nonce-fixed-1",
      stdout: (l) => out.push(l),
      stderr: (l) => err.push(l),
      ...extra,
    });
  const text = () => [...out, ...err].join("\n");
  return { calls, out, err, run, text };
}

function assertClean(text) {
  for (const secret of [SECRET, CODE, MESSAGE, "nonce-fixed-1", String(NOW)])
    assert.ok(!text.includes(secret), `leaked ${secret}`);
  assert.ok(!/[0-9a-f]{64}/i.test(text), "signature-like value printed");
}

test("offline default succeeds with no fetch and reports lifetime only", async () => {
  const h = harness(() => assert.fail("fetch must not be used"));
  // No injected transport reaches the network: the synthetic fetch is used.
  const out = [];
  const code = await runCheck({
    argv: [],
    env: {},
    stdout: (l) => out.push(l),
    stderr: (l) => out.push(l),
  });
  assert.equal(code, 0);
  assert.deepEqual(out.slice(0, 3), [
    "mode: offline",
    "status: issued",
    "lifetime_seconds: 300",
  ]);
  assert.equal(h.calls.length, 0);
  assert.ok(!out.join("\n").includes("SYNTHETIC-OFFLINE-CODE"));
});

test("offline mode ignores environment credentials and never reads them", async () => {
  const h = harness(() => ok(), {
    env: { [APP_CODE_SETTING]: "", [SECRET_SETTING]: "" },
  });
  assert.equal(await h.run(), 0);
  assert.equal(h.calls.length, 1);
  const body = JSON.parse(h.calls[0].init.body);
  assert.notEqual(body.appCode, APP);
  assert.equal(body.scope, "user_info");
});

for (const [label, env, named] of [
  ["no credentials", {}, [APP_CODE_SETTING, SECRET_SETTING]],
  ["missing secret", { [APP_CODE_SETTING]: APP }, [SECRET_SETTING]],
  [
    "placeholder secret",
    { [APP_CODE_SETTING]: APP, [SECRET_SETTING]: "CHANGE_ME" },
    [SECRET_SETTING],
  ],
  [
    "empty secret",
    { [APP_CODE_SETTING]: APP, [SECRET_SETTING]: "" },
    [SECRET_SETTING],
  ],
  [
    "placeholder app code",
    { [APP_CODE_SETTING]: "your-app-code", [SECRET_SETTING]: SECRET },
    [APP_CODE_SETTING],
  ],
]) {
  test(`--live with ${label} fails before any request`, async () => {
    const h = harness(() => assert.fail("no request"), {
      argv: ["--live"],
      env,
    });
    assert.equal(await h.run(), 2);
    assert.equal(h.calls.length, 0);
    const text = h.text();
    for (const name of named) assert.ok(text.includes(name));
    for (const name of [APP_CODE_SETTING, SECRET_SETTING])
      if (!named.includes(name)) assert.ok(!text.includes(name));
    assertClean(text);
    assert.ok(!text.includes("CHANGE_ME"));
  });
}

test("malformed responses fail with a short category", async () => {
  for (const body of [
    { code: "200", data: { authCodeExpireSeconds: 300 } },
    { code: "200", data: { authCode: "short", authCodeExpireSeconds: 300 } },
    { code: "200", data: { authCode: CODE, authCodeExpireSeconds: 0 } },
    { code: "200", data: { authCode: CODE, authCodeExpireSeconds: "x" } },
    { code: "200", data: { authCode: CODE, authCodeExpireSeconds: -5 } },
    { code: "200", data: null },
  ]) {
    const h = harness(() => reply(body), { argv: ["--live"] });
    assert.equal(await h.run(), 1);
    assert.match(h.text(), /failure: malformed_or_expired_response/);
    assertClean(h.text());
  }
  const h = harness(() => new Response("not json", { status: 200 }), {
    argv: ["--live"],
  });
  assert.equal(await h.run(), 1);
  assert.match(h.text(), /malformed_or_expired_response/);
});

test("expired or malformed expireTime is rejected", async () => {
  for (const expireTime of [NOW, NOW - 1000, "soon", true, 1.5, {}]) {
    const h = harness(() => ok({ expireTime }), { argv: ["--live"] });
    assert.equal(await h.run(), 1, String(expireTime));
    assert.match(h.text(), /malformed_or_expired_response/);
  }
});

test("an earlier expireTime caps the lifetime", async () => {
  const h = harness(() => ok({ expireTime: NOW + 60_000 }), {
    argv: ["--live"],
  });
  assert.equal(await h.run(), 0);
  assert.ok(h.out.includes("lifetime_seconds: 60"));
  const later = harness(() => ok({ expireTime: NOW + 900_000 }), {
    argv: ["--live"],
  });
  assert.equal(await later.run(), 0);
  assert.ok(later.out.includes("lifetime_seconds: 300"));
  // The adapter itself reports milliseconds.
  const provider = createProvider(
    { appCode: APP, secretKey: SECRET, baseUrl: BASE_URL },
    { fetch: async () => ok({ expireTime: NOW + 60_000 }), now: () => NOW },
  );
  assert.equal((await provider.createAuthCode()).expiresInMs, 60_000);
});

test("redirects are refused and not followed", async () => {
  const h = harness(
    () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://evil.invalid/steal" },
      }),
    { argv: ["--live"] },
  );
  assert.equal(await h.run(), 1);
  assert.match(h.text(), /failure: redirect_refused/);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].init.redirect, "manual");
  assert.ok(!h.text().includes("evil.invalid"));
});

test("a timeout reports a sanitized failure without retrying", async () => {
  const h = harness(
    (url, init) =>
      new Promise((resolve, reject) =>
        init.signal.addEventListener("abort", () => reject(init.signal.reason)),
      ),
    { argv: ["--live"], extra: { timeoutMs: 20 } },
  );
  assert.equal(await h.run(), 1);
  assert.match(h.text(), /failure: timeout/);
  assert.equal(h.calls.length, 1);
});

test("network failure and server errors are sanitized without retries", async () => {
  const net = harness(
    () => {
      throw new Error(`boom ${SECRET} ${MESSAGE}`);
    },
    { argv: ["--live"] },
  );
  assert.equal(await net.run(), 1);
  assert.match(net.text(), /failure: network_failure/);
  assertClean(net.text());
  assert.equal(net.calls.length, 1);
  const down = harness(() => reply({ message: MESSAGE }, 503), {
    argv: ["--live"],
  });
  assert.equal(await down.run(), 1);
  assert.match(down.text(), /failure: provider_unavailable/);
  assert.equal(down.calls.length, 1);
});

for (const [providerCode, category] of [
  ["CUSTOMER30001", "check_app_code_environment"],
  ["CUSTOMER30002", "check_secret_and_signing_inputs"],
  ["CUSTOMER30003", "authorization_unavailable_for_application"],
  ["CUSTOMER00001", "provider_parameter_error"],
  ...[
    "CUSTOMER20010",
    "CUSTOMER20011",
    "CUSTOMER20012",
    "CUSTOMER20013",
    "CUSTOMER20014",
    "CUSTOMER20016",
    "CUSTOMER20020",
    "CUSTOMER20021",
  ].map((code) => [code, "authorization_code_problem"]),
  ["CUSTOMER20015", "provider_rejected"],
  ["20010", "provider_rejected"],
  ["30002", "provider_rejected"],
  ["20001", "provider_rejected"],
  ["CUSTOMER99999", "provider_rejected"],
]) {
  test(`provider rejection ${providerCode} maps to ${category}`, async () => {
    const h = harness(
      () => reply({ code: providerCode, message: MESSAGE, data: CODE }),
      { argv: ["--live"] },
    );
    assert.equal(await h.run(), 1);
    assert.match(h.text(), new RegExp(`failure: ${category}$`, "m"));
    assertClean(h.text());
    assert.equal(h.calls.length, 1);
  });
}

test("ProviderError keeps only allowlisted provider codes", async () => {
  const attempt = async (code) => {
    const provider = createProvider(
      { appCode: APP, secretKey: SECRET, baseUrl: BASE_URL },
      { fetch: async () => reply({ code, message: MESSAGE }) },
    );
    return provider.createAuthCode().catch((error) => error);
  };
  for (const code of PROVIDER_CODES) {
    const error = await attempt(code);
    assert.ok(error instanceof ProviderError);
    assert.equal(error.code, "provider_rejected");
    assert.equal(error.providerCode, code);
    assert.ok(!JSON.stringify(error).includes(MESSAGE));
  }
  assert.equal(PROVIDER_CODES.size, 12);
  for (const code of [
    "CUSTOMER20015",
    "CUSTOMER20017",
    "20010",
    "20015",
    "30002",
    "CUSTOMER12345",
    "abc",
    `${MESSAGE}`,
    "30004",
  ]) {
    const error = await attempt(code);
    assert.equal(error.code, "provider_rejected");
    assert.equal(error.providerCode, undefined);
  }
});

test("output never contains secrets, codes, signatures or messages", async () => {
  const success = harness(() => ok(), { argv: ["--live"] });
  assert.equal(await success.run(), 0);
  assertClean(success.text());
  assert.match(success.text(), /mode: live/);
  assert.match(success.text(), /status: issued/);
  const failed = harness(
    () => reply({ code: "CUSTOMER30002", message: MESSAGE, data: { CODE } }),
    { argv: ["--live"] },
  );
  assert.equal(await failed.run(), 1);
  assertClean(failed.text());
});

test("simulated live run sends exactly one correctly signed POST", async () => {
  const h = harness(() => ok(), { argv: ["--live"] });
  assert.equal(await h.run(), 0);
  assert.equal(h.calls.length, 1);
  const { url, init } = h.calls[0];
  assert.equal(url, CREATE_URL);
  assert.equal(
    url,
    "https://mepassportal-open.mec.me/api/portal/customer/openWeb/app/auth/createMiniappAuthCode",
  );
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "manual");
  const body = JSON.parse(init.body);
  assert.equal(body.appCode, APP);
  assert.equal(body.scope, "user_info");
  assert.equal(body.timestamp, NOW);
  assert.equal(body.nonce, "nonce-fixed-1");
  assert.equal(
    body.sign,
    signRequest(
      {
        appCode: APP,
        nonce: "nonce-fixed-1",
        scope: "user_info",
        timestamp: String(NOW),
      },
      SECRET,
    ),
  );
  assert.ok(!init.body.includes(SECRET));
  assert.deepEqual(Object.keys(init.headers).sort(), [
    "accept",
    "content-type",
  ]);
});

test("unknown flags and secrets as arguments are refused", async () => {
  for (const argv of [
    ["--secret=" + SECRET],
    ["--base-url=https://evil.invalid"],
    ["--live", "--app-code=x"],
    ["live"],
    ["--help"],
  ]) {
    const h = harness(() => assert.fail("no request"), { argv });
    assert.equal(await h.run(), 2, argv.join(" "));
    assert.equal(h.calls.length, 0);
    assert.match(h.text(), /unsupported_argument/);
    assertClean(h.text());
    assert.ok(!h.text().includes("evil.invalid"));
  }
});

test("a non-default base URL or environment override is refused", async () => {
  const injected = harness(() => assert.fail("no request"), {
    argv: ["--live"],
    extra: { baseUrl: "https://evil.invalid/api/portal" },
  });
  assert.equal(await injected.run(), 2);
  assert.match(injected.text(), /base_url_not_allowed/);
  assert.equal(injected.calls.length, 0);
  const env = harness(() => assert.fail("no request"), {
    argv: ["--live"],
    env: {
      [APP_CODE_SETTING]: APP,
      [SECRET_SETTING]: SECRET,
      GUARDIAN_ME_PASS_BASE_URL: "https://evil.invalid",
    },
  });
  assert.equal(await env.run(), 2);
  assert.equal(env.calls.length, 0);
  assert.ok(!env.text().includes("evil.invalid"));
});

test("a normal run never contacts ME Pass", async () => {
  const original = globalThis.fetch;
  let hits = 0;
  globalThis.fetch = async () => {
    hits += 1;
    throw new Error("network");
  };
  try {
    const out = [];
    const sink = (l) => out.push(l);
    assert.equal(
      await runCheck({ argv: [], env: {}, stdout: sink, stderr: sink }),
      0,
    );
    assert.equal(
      await runCheck({ argv: ["--live"], env: {}, stdout: sink, stderr: sink }),
      2,
    );
    assert.equal(
      await runCheck({
        argv: ["--bogus"],
        env: {},
        stdout: sink,
        stderr: sink,
      }),
      2,
    );
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(hits, 0);
});
