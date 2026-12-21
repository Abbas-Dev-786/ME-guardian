import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { recoverMessageAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  PairingError,
  createPairingClient,
  sanitizeDeviceLabel,
} from "../packages/guardian-agent-mcp/src/pairing.mjs";

const ORIGIN = "https://guardian.example";
const account = privateKeyToAccount(generatePrivateKey());
const DEVICE_CODE = "dev-code-SECRET-0123456789abcdef";
const CREDENTIAL = `gak_${"b".repeat(43)}`;
const vault = "0x1111111111111111111111111111111111111111";

const startBody = (extra = {}) => ({
  deviceCode: DEVICE_CODE,
  humanCode: "ABCD-1234",
  verificationUrl: `${ORIGIN}/connect/mcp?code=ABCD-1234`,
  expiresAt: "2030-01-01T00:10:00.000Z",
  intervalSeconds: 5,
  ...extra,
});
const approved = (extra = {}) => ({
  status: "approved",
  credential: CREDENTIAL,
  vault,
  chainId: 400,
  mandateId: "2",
  scopes: ["status", "payments"],
  credentialId: "cred-1",
  expiresAt: "2030-01-08T00:00:00.000Z",
  ...extra,
});

function reply(status, body, headers = {}) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

// Records every call; `handler(call, index)` returns a Response.
function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const call = {
      url: String(url),
      method: init.method,
      headers: init.headers,
      body: init.body ? JSON.parse(init.body) : undefined,
      init,
    };
    calls.push(call);
    return handler(call, calls.length - 1);
  };
  fn.calls = calls;
  return fn;
}

const client = (fetch, extra = {}) =>
  createPairingClient({ origin: ORIGIN, fetch, version: "9.9.9", ...extra });

async function rejects(promise, code, check) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof PairingError, `PairingError, got ${error}`);
    assert.equal(error.code, code);
    check?.(error);
    return true;
  });
}

test("start posts the signer, sanitized label and scopes and returns the attempt", async () => {
  const fetch = fakeFetch(() => reply(200, startBody()));
  const result = await client(fetch).start({
    signer: account.address.toLowerCase(),
    deviceLabel: "  My\u0000 Laptop\r\n\u202E  ",
    scopes: ["status", "payments", "status"],
  });
  assert.equal(result.deviceCode, DEVICE_CODE);
  assert.equal(result.humanCode, "ABCD-1234");
  assert.equal(result.intervalSeconds, 5);
  assert.equal(result.verificationUrl, `${ORIGIN}/connect/mcp?code=ABCD-1234`);
  const [call] = fetch.calls;
  assert.equal(call.url, `${ORIGIN}/api/mcp/pair/start`);
  assert.equal(call.method, "POST");
  assert.deepEqual(call.body, {
    signer: account.address,
    deviceLabel: "My Laptop",
    scopes: ["status", "payments"],
  });
  assert.equal(call.headers.accept, "application/json");
  assert.equal(call.headers["user-agent"], "guardian-agent-mcp/9.9.9");
  assert.equal(call.init.redirect, "manual");
  assert.equal(call.init.credentials, "omit");
  assert.equal(call.headers.authorization, undefined);
  assert.equal(call.headers.cookie, undefined);
});

test("start validates its input before any request", async () => {
  const fetch = fakeFetch(() => reply(200, startBody()));
  const c = client(fetch);
  await rejects(
    c.start({ signer: "nope", scopes: ["status"] }),
    "invalid_request",
  );
  await rejects(
    c.start({ signer: account.address, scopes: [] }),
    "invalid_request",
  );
  await rejects(c.start({ signer: account.address }), "invalid_request");
  await rejects(
    c.start({ signer: account.address, scopes: ["admin"] }),
    "invalid_request",
  );
  assert.equal(fetch.calls.length, 0);
});

test("origin must be https or loopback, with no path or credentials", () => {
  for (const bad of [
    "http://guardian.example",
    "https://user:pw@guardian.example",
    "https://guardian.example/app",
    "https://guardian.example/?x=1",
    "not a url",
  ])
    assert.throws(
      () => createPairingClient({ origin: bad, fetch: async () => {} }),
      (e) => e.code === "invalid_origin",
      bad,
    );
  for (const ok of [
    "http://localhost:8787",
    "http://127.0.0.1:1",
    "http://[::1]:3000",
  ])
    createPairingClient({ origin: ok, fetch: async () => {} });
});

test("verification URLs on another origin or without https are rejected", async () => {
  const bad = [
    "https://evil.example/connect/mcp",
    "https://guardian.example.evil.example/connect",
    "https://user:pw@guardian.example/connect",
    "http://guardian.example/connect",
    "javascript:alert(1)",
    "//evil.example/connect",
    "/connect/mcp",
    "https://guardian.example:8443/connect",
  ];
  for (const verificationUrl of bad) {
    const fetch = fakeFetch(() => reply(200, startBody({ verificationUrl })));
    await rejects(
      client(fetch).start({ signer: account.address, scopes: ["status"] }),
      "untrusted_verification_url",
      (e) => assert.ok(!e.message.includes(DEVICE_CODE)),
    );
  }
});

test("loopback http verification URL is accepted for a loopback origin only", async () => {
  const local = "http://127.0.0.1:8787";
  const ok = createPairingClient({
    origin: local,
    fetch: fakeFetch(() =>
      reply(200, startBody({ verificationUrl: `${local}/connect/mcp` })),
    ),
  });
  const result = await ok.start({
    signer: account.address,
    scopes: ["status"],
  });
  assert.equal(result.verificationUrl, `${local}/connect/mcp`);
  const mismatch = createPairingClient({
    origin: local,
    fetch: fakeFetch(() =>
      reply(
        200,
        startBody({ verificationUrl: "http://localhost:8787/connect" }),
      ),
    ),
  });
  await rejects(
    mismatch.start({ signer: account.address, scopes: ["status"] }),
    "untrusted_verification_url",
  );
});

test("device label sanitization", () => {
  assert.equal(sanitizeDeviceLabel("Work\tLaptop\n"), "Work Laptop");
  assert.equal(sanitizeDeviceLabel("a\u0000b\u001Bc\u200Fd"), "a b c d");
  assert.equal(sanitizeDeviceLabel("x".repeat(200)).length, 64);
  assert.equal(Array.from(sanitizeDeviceLabel("😀".repeat(100))).length, 64);
  assert.equal(sanitizeDeviceLabel("   \u0007 "), "Guardian MCP");
  assert.equal(sanitizeDeviceLabel(undefined), "Guardian MCP");
  assert.equal(sanitizeDeviceLabel(42), "42");
});

test("start rejects malformed responses", async () => {
  const cases = [
    {},
    startBody({ deviceCode: "short" }),
    startBody({ humanCode: 12 }),
    startBody({ expiresAt: "tomorrow" }),
    startBody({ intervalSeconds: 0 }),
    startBody({ intervalSeconds: "5" }),
    { ...startBody(), deviceCode: undefined },
    [],
    "text",
  ];
  for (const body of cases) {
    const fetch = fakeFetch(() => reply(200, JSON.stringify(body)));
    await rejects(
      client(fetch).start({ signer: account.address, scopes: ["status"] }),
      "invalid_response",
      (e) => assert.ok(!e.message.includes(DEVICE_CODE)),
    );
  }
  await rejects(
    client(fakeFetch(() => reply(200, "<html>"))).start({
      signer: account.address,
      scopes: ["status"],
    }),
    "invalid_response",
  );
});

test("exchange maps non-approved states", async () => {
  for (const status of [
    "pending",
    "slow_down",
    "denied",
    "expired",
    "consumed",
  ]) {
    const fetch = fakeFetch(() =>
      reply(200, {
        status,
        ...(status === "slow_down" ? { intervalSeconds: 10 } : {}),
      }),
    );
    const result = await client(fetch).exchange({
      deviceCode: DEVICE_CODE,
      signer: account.address,
    });
    assert.equal(result.status, status);
    assert.equal(result.credential, undefined);
    if (status === "slow_down") assert.equal(result.intervalSeconds, 10);
    assert.deepEqual(fetch.calls[0].body, {
      deviceCode: DEVICE_CODE,
      signer: account.address,
    });
    assert.equal(fetch.calls[0].url, `${ORIGIN}/api/mcp/pair/exchange`);
  }
});

test("exchange returns an approved credential", async () => {
  const fetch = fakeFetch(() => reply(200, approved()));
  const result = await client(fetch).exchange({
    deviceCode: DEVICE_CODE,
    signer: account.address,
  });
  assert.deepEqual(result, approved());
});

test("exchange rejects unknown statuses and malformed approvals", async () => {
  const bad = [
    { status: "granted" },
    {},
    { status: 7 },
    approved({ credential: "gak_short" }),
    approved({ credential: undefined }),
    approved({ vault: "0x12" }),
    approved({ chainId: "400" }),
    approved({ mandateId: "two" }),
    approved({ scopes: ["status", "root"] }),
    approved({ scopes: [] }),
    approved({ expiresAt: "never" }),
    { status: "challenge" },
    { status: "challenge", challenge: { message: "" } },
    { status: "pending", intervalSeconds: -1 },
  ];
  for (const body of bad) {
    const fetch = fakeFetch(() => reply(200, body));
    await rejects(
      client(fetch).exchange({
        deviceCode: DEVICE_CODE,
        signer: account.address,
      }),
      "invalid_response",
      (e) => {
        assert.ok(!e.message.includes(CREDENTIAL));
        assert.ok(!e.message.includes(DEVICE_CODE));
      },
    );
  }
});

test("challenge then signature: second POST carries a signature that recovers to the signer", async () => {
  const message = "Guardian MCP pairing\nattempt: 7\nnonce: abc123";
  const fetch = fakeFetch((call, i) =>
    i === 0
      ? reply(200, {
          status: "challenge",
          challenge: { message, nonce: "abc123" },
        })
      : reply(200, approved()),
  );
  const signed = [];
  const result = await client(fetch).exchange({
    deviceCode: DEVICE_CODE,
    signer: account.address,
    signChallenge: (challenge) => {
      signed.push(challenge);
      return account.signMessage({ message: challenge.message });
    },
  });
  assert.equal(result.status, "approved");
  assert.equal(result.credential, CREDENTIAL);
  assert.equal(signed.length, 1);
  assert.equal(signed[0].message, message);
  assert.equal(fetch.calls.length, 2);
  assert.equal(fetch.calls[0].body.signature, undefined);
  const second = fetch.calls[1].body;
  assert.equal(second.deviceCode, DEVICE_CODE);
  assert.equal(second.signer, account.address);
  assert.equal(
    await recoverMessageAddress({ message, signature: second.signature }),
    account.address,
  );
  assert.ok(!("challenge" in result));
});

test("challenge handling refuses a missing signer, a bad signature and a repeated challenge", async () => {
  const challenge = { status: "challenge", challenge: { message: "m" } };
  await rejects(
    client(fakeFetch(() => reply(200, challenge))).exchange({
      deviceCode: DEVICE_CODE,
      signer: account.address,
    }),
    "invalid_request",
  );
  const bad = fakeFetch(() => reply(200, challenge));
  await rejects(
    client(bad).exchange({
      deviceCode: DEVICE_CODE,
      signer: account.address,
      signChallenge: async () => "0x1234",
    }),
    "signer_unavailable",
  );
  assert.equal(bad.calls.length, 1);
  const throwing = fakeFetch(() => reply(200, challenge));
  await rejects(
    client(throwing).exchange({
      deviceCode: DEVICE_CODE,
      signer: account.address,
      signChallenge: async () => {
        throw new Error(`key store locked ${DEVICE_CODE}`);
      },
    }),
    "signer_unavailable",
    (e) => assert.ok(!e.message.includes(DEVICE_CODE)),
  );
  const twice = fakeFetch(() => reply(200, challenge));
  await rejects(
    client(twice).exchange({
      deviceCode: DEVICE_CODE,
      signer: account.address,
      signChallenge: (c) => account.signMessage({ message: c.message }),
    }),
    "invalid_response",
  );
  assert.equal(twice.calls.length, 2);
});

test("404 and 501 mean pairing_unavailable on every pairing call", async () => {
  for (const status of [404, 501]) {
    const c = client(fakeFetch(() => reply(status, { error: "nope" })));
    await rejects(
      c.start({ signer: account.address, scopes: ["status"] }),
      "pairing_unavailable",
      (e) => assert.equal(e.status, status),
    );
    await rejects(
      c.exchange({ deviceCode: DEVICE_CODE, signer: account.address }),
      "pairing_unavailable",
    );
  }
});

test("429 reports rate_limited with retryAfter from the header or body", async () => {
  await rejects(
    client(
      fakeFetch(() => reply(429, { error: "slow" }, { "retry-after": "17" })),
    ).start({
      signer: account.address,
      scopes: ["status"],
    }),
    "rate_limited",
    (e) => {
      assert.equal(e.retryAfter, 17);
      assert.equal(e.status, 429);
    },
  );
  await rejects(
    client(
      fakeFetch(() => reply(429, { error: "slow", retryAfter: 4 })),
    ).exchange({
      deviceCode: DEVICE_CODE,
      signer: account.address,
    }),
    "rate_limited",
    (e) => assert.equal(e.retryAfter, 4),
  );
  await rejects(
    client(fakeFetch(() => reply(429, "", {}))).exchange({
      deviceCode: DEVICE_CODE,
      signer: account.address,
    }),
    "rate_limited",
    (e) => assert.equal(e.retryAfter, 30),
  );
});

test("other HTTP errors use the v1 error shape and never echo secrets", async () => {
  const fetch = fakeFetch(() =>
    reply(400, {
      error: `bad code ${DEVICE_CODE} with ${CREDENTIAL}`,
      code: "invalid_request",
    }),
  );
  await rejects(
    client(fetch).exchange({
      deviceCode: DEVICE_CODE,
      signer: account.address,
    }),
    "invalid_request",
    (e) => {
      assert.equal(e.status, 400);
      assert.ok(!e.message.includes(DEVICE_CODE));
      assert.ok(!e.message.includes(CREDENTIAL));
    },
  );
  await rejects(
    client(fakeFetch(() => reply(500, "boom"))).start({
      signer: account.address,
      scopes: ["status"],
    }),
    "error",
    (e) => assert.equal(e.status, 500),
  );
});

test("redirects are refused, including cross-origin ones", async () => {
  let evil = 0;
  const fetch = fakeFetch(
    () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://evil.example/steal" },
      }),
  );
  await rejects(
    client(fetch).exchange({
      deviceCode: DEVICE_CODE,
      signer: account.address,
    }),
    "redirect_refused",
  );
  await rejects(
    client(fetch).connection({ credential: CREDENTIAL }),
    "redirect_refused",
  );
  assert.equal(evil, 0);
  assert.equal(fetch.calls.length, 2);
  assert.ok(fetch.calls.every((c) => c.init.redirect === "manual"));
});

test("a real http server redirect to another origin is not followed", async () => {
  let targetHits = 0;
  const target = createServer((req, res) => {
    targetHits += 1;
    res.end("{}");
  });
  await new Promise((r) => target.listen(0, "127.0.0.1", r));
  const main = createServer((req, res) => {
    res.writeHead(307, {
      location: `http://127.0.0.1:${target.address().port}/x`,
    });
    res.end();
  });
  await new Promise((r) => main.listen(0, "127.0.0.1", r));
  try {
    const c = createPairingClient({
      origin: `http://127.0.0.1:${main.address().port}`,
      version: "1",
    });
    await rejects(
      c.exchange({ deviceCode: DEVICE_CODE, signer: account.address }),
      "redirect_refused",
    );
    assert.equal(targetHits, 0);
  } finally {
    main.close();
    target.close();
  }
});

test("a real http server round trip: start, challenge, approve, connection, disconnect", async () => {
  const seen = [];
  let origin;
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      seen.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        raw,
      });
      const send = (status, body) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      const body = raw ? JSON.parse(raw) : {};
      if (req.url === "/api/mcp/pair/start")
        return send(
          200,
          startBody({ verificationUrl: `${origin}/connect/mcp` }),
        );
      if (req.url === "/api/mcp/pair/exchange")
        return send(
          200,
          body.signature
            ? approved()
            : { status: "challenge", challenge: { message: "prove it" } },
        );
      if (req.url === "/api/v1/agent/connection")
        return send(200, {
          vault,
          chainId: 400,
          mandateId: "2",
          signer: account.address,
          scopes: ["status"],
          expiresAt: "2030-01-08T00:00:00.000Z",
          status: "active",
        });
      if (req.url === "/api/v1/agent/disconnect")
        return send(200, { revoked: true });
      send(404, { error: "no" });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${server.address().port}`;
  try {
    const c = createPairingClient({ origin, version: "1" });
    const started = await c.start({
      signer: account.address,
      scopes: ["status"],
    });
    assert.equal(started.verificationUrl, `${origin}/connect/mcp`);
    const done = await c.exchange({
      deviceCode: started.deviceCode,
      signer: account.address,
      signChallenge: (ch) => account.signMessage({ message: ch.message }),
    });
    assert.equal(done.status, "approved");
    const info = await c.connection({ credential: done.credential });
    assert.equal(info.status, "active");
    assert.equal(info.signer, account.address);
    assert.deepEqual(await c.disconnect({ credential: done.credential }), {
      revoked: true,
    });
    for (const entry of seen) {
      assert.ok(!entry.url.includes(DEVICE_CODE));
      assert.ok(!entry.url.includes(CREDENTIAL));
    }
    assert.equal(seen.at(-2).auth, `Bearer ${CREDENTIAL}`);
    assert.equal(seen.at(-1).method, "POST");
  } finally {
    server.close();
  }
});

test("connection and disconnect use a Bearer credential and validate responses", async () => {
  const info = {
    vault,
    chainId: 400,
    mandateId: "2",
    signer: account.address,
    scopes: ["status", "proposals"],
    expiresAt: "2030-01-08T00:00:00.000Z",
    status: "active",
  };
  const fetch = fakeFetch((call) =>
    call.url.endsWith("/connection")
      ? reply(200, info)
      : reply(200, { revoked: true }),
  );
  const c = client(fetch);
  assert.deepEqual(await c.connection({ credential: CREDENTIAL }), info);
  assert.deepEqual(await c.disconnect({ credential: CREDENTIAL }), {
    revoked: true,
  });
  assert.equal(fetch.calls[0].method, "GET");
  assert.equal(fetch.calls[0].url, `${ORIGIN}/api/v1/agent/connection`);
  assert.equal(fetch.calls[0].headers.authorization, `Bearer ${CREDENTIAL}`);
  assert.equal(fetch.calls[0].body, undefined);
  assert.equal(fetch.calls[1].method, "POST");
  assert.equal(fetch.calls[1].url, `${ORIGIN}/api/v1/agent/disconnect`);

  await rejects(c.connection({ credential: "nope" }), "invalid_request");
  await rejects(c.disconnect({}), "invalid_request");
  await rejects(
    client(
      fakeFetch(() => reply(200, { ...info, scopes: "status" })),
    ).connection({
      credential: CREDENTIAL,
    }),
    "invalid_response",
  );
  await rejects(
    client(fakeFetch(() => reply(200, { revoked: "yes" }))).disconnect({
      credential: CREDENTIAL,
    }),
    "invalid_response",
  );
  await rejects(
    client(
      fakeFetch(() =>
        reply(401, { error: `bad ${CREDENTIAL}`, code: "unauthorized" }),
      ),
    ).connection({
      credential: CREDENTIAL,
    }),
    "unauthorized",
    (e) => {
      assert.equal(e.status, 401);
      assert.ok(!e.message.includes(CREDENTIAL));
    },
  );
});

test("a hung request times out and aborts", async () => {
  let aborted = false;
  const fetch = (url, init) =>
    new Promise((resolve, reject) => {
      init.signal.addEventListener("abort", () => {
        aborted = true;
        reject(new DOMException("aborted", "AbortError"));
      });
    });
  const started = Date.now();
  await rejects(
    client(fetch, { timeoutMs: 40 }).exchange({
      deviceCode: DEVICE_CODE,
      signer: account.address,
    }),
    "timeout",
    (e) => assert.ok(!e.message.includes(DEVICE_CODE)),
  );
  assert.ok(aborted);
  assert.ok(Date.now() - started < 2000);
});

test("a body that stalls after the headers also times out", async () => {
  const fetch = (url, init) => {
    const stream = new ReadableStream({
      start(controller) {
        init.signal.addEventListener("abort", () =>
          controller.error(new DOMException("aborted", "AbortError")),
        );
      },
    });
    return Promise.resolve(new Response(stream, { status: 200 }));
  };
  await rejects(
    client(fetch, { timeoutMs: 40 }).start({
      signer: account.address,
      scopes: ["status"],
    }),
    "timeout",
  );
});

test("network failures report a safe message without the cause", async () => {
  const fetch = async () => {
    throw new TypeError(`connect failed for ${DEVICE_CODE} ${CREDENTIAL}`);
  };
  await rejects(
    client(fetch).exchange({
      deviceCode: DEVICE_CODE,
      signer: account.address,
    }),
    "network",
    (e) => {
      assert.ok(!e.message.includes(DEVICE_CODE));
      assert.ok(!e.message.includes(CREDENTIAL));
      assert.equal(e.cause, undefined);
    },
  );
});

test("oversized responses are rejected", async () => {
  const big = "x".repeat(70 * 1024);
  await rejects(
    client(fakeFetch(() => reply(200, JSON.stringify({ pad: big })))).start({
      signer: account.address,
      scopes: ["status"],
    }),
    "invalid_response",
  );
});

test("deviceCode and credential never appear in URLs, errors or console output", async () => {
  const logged = [];
  const originals = {};
  for (const name of ["log", "info", "warn", "error", "debug"]) {
    originals[name] = console[name];
    console[name] = (...args) => logged.push(args.join(" "));
  }
  const stderrWrite = process.stderr.write;
  const stdoutWrite = process.stdout.write;
  const fetchFail = fakeFetch((call, i) =>
    [
      () => reply(200, { status: "pending" }),
      () => reply(200, { status: "bogus", echo: DEVICE_CODE }),
      () => reply(429, { error: DEVICE_CODE }, { "retry-after": "1" }),
      () => reply(500, { error: `x ${DEVICE_CODE}`, code: "boom" }),
      () => reply(200, approved()),
    ][i](),
  );
  const c = client(fetchFail);
  const messages = [];
  for (let i = 0; i < 5; i += 1)
    try {
      const r = await c.exchange({
        deviceCode: DEVICE_CODE,
        signer: account.address,
      });
      if (r.status === "approved") assert.equal(r.credential, CREDENTIAL);
    } catch (error) {
      messages.push(String(error.message), String(error.stack).split("\n")[0]);
    }
  const cx = client(
    fakeFetch(() => reply(401, { error: CREDENTIAL, code: "unauthorized" })),
  );
  await cx
    .connection({ credential: CREDENTIAL })
    .catch((e) => messages.push(e.message));
  await cx
    .disconnect({ credential: CREDENTIAL })
    .catch((e) => messages.push(e.message));
  Object.assign(console, originals);
  process.stderr.write = stderrWrite;
  process.stdout.write = stdoutWrite;

  assert.ok(messages.length >= 5);
  for (const text of [...messages, ...logged])
    assert.ok(!text.includes(DEVICE_CODE) && !text.includes(CREDENTIAL), text);
  assert.deepEqual(logged, []);
  for (const call of [...fetchFail.calls]) {
    assert.ok(!call.url.includes(DEVICE_CODE));
    assert.ok(!call.url.includes("gak_"));
    assert.equal(new URL(call.url).search, "");
  }
});
