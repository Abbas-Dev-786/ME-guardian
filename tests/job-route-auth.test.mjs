import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { keccak256 } from "viem";
import { openTestD1 } from "./helpers/d1.mjs";

register("./helpers/alias-hooks.mjs", import.meta.url);
const {
  authorizeJobRequest,
  callJobsWorker,
  jobError,
  mergePaymentOperationStatus,
  paymentOperationForOwner,
} = await import("../web/server/payments/job-route-auth.mjs");

const owner = "0x4110B283ff6B1be31c48FcaB84F47512Ed7ab554";
const stranger = "0x1111111111111111111111111111111111111111";
const origin = "https://guardian.example";
const manifest = readFileSync(
  new URL("../deployments/live-me.json", import.meta.url),
  "utf8",
);
const vaultCode = "0x6001";
const platform = JSON.stringify({
  chainId: 400,
  registrySets: [],
  legacy: {
    vault: JSON.parse(manifest).vault,
    owner,
    runtimeHash: keccak256(vaultCode),
    createdBlock: 1,
    createdTx: `0x${"ab".repeat(32)}`,
  },
});
const sessionToken = "a".repeat(43);
const serviceToken = "s".repeat(48);

async function d1(sessions) {
  const { db, proxy } = await openTestD1(undefined, {
    only: [
      "0001_identity.sql",
      "0003_payment_operations.sql",
      "0013_tenant_vaults.sql",
      "0015_operation_scope.sql",
      "0016_tenant_limits.sql",
    ],
  });
  for (const [token, address, expiresAt] of sessions)
    await db
      .prepare(
        "INSERT INTO owner_sessions (token_hash,address,expires_at,challenge_id,verified_at) VALUES (?,?,?,?,?)",
      )
      .bind(
        createHash("sha256").update(token).digest("hex"),
        address,
        expiresAt,
        "c",
        1,
      )
      .run();
  return { db, dispose: () => proxy.dispose() };
}

// Minimal JSON-RPC node: chain 400 and a vault whose owner() is `chainOwner`.
async function rpc(chainOwner) {
  const seen = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      seen.push(request.headers);
      const call = JSON.parse(body);
      const block = {
        number: "0x1",
        hash: `0x${"11".repeat(32)}`,
        parentHash: `0x${"00".repeat(32)}`,
        timestamp: "0x1",
        transactions: [],
        gasLimit: "0x1",
        gasUsed: "0x0",
        miner: `0x${"00".repeat(20)}`,
        nonce: "0x0000000000000000",
        difficulty: "0x0",
        totalDifficulty: "0x0",
        size: "0x1",
        extraData: "0x",
        logsBloom: `0x${"00".repeat(256)}`,
        sha3Uncles: `0x${"00".repeat(32)}`,
        stateRoot: `0x${"00".repeat(32)}`,
        receiptsRoot: `0x${"00".repeat(32)}`,
        transactionsRoot: `0x${"00".repeat(32)}`,
        uncles: [],
      };
      const result =
        call.method === "eth_chainId"
          ? "0x190"
          : call.method === "eth_getCode"
            ? vaultCode
            : call.method === "eth_getBlockByNumber"
              ? block
              : `0x${"0".repeat(24)}${chainOwner.slice(2).toLowerCase()}`;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }));
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return {
    seen,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((done) => server.close(done)),
  };
}

const tracked = [
  "GUARDIAN_RUNTIME",
  "GUARDIAN_PROFILE",
  "EXPECTED_EVM_CHAIN_ID",
  "CONFIRMATIONS",
  "EVM_RPC_URL",
  "GUARDIAN_ORIGIN",
  "ME_ID_NETWORK",
  "ME_ID_LAYER",
];

async function hosted(
  { sessions, chainOwner = owner, cloudflareEnv = {} },
  run,
) {
  const node = await rpc(chainOwner);
  const store = await d1(sessions);
  const saved = Object.fromEntries(tracked.map((k) => [k, process.env[k]]));
  Object.assign(process.env, {
    GUARDIAN_RUNTIME: "cloudflare",
    GUARDIAN_PROFILE: "live-me",
    EXPECTED_EVM_CHAIN_ID: "400",
    CONFIRMATIONS: "1",
    EVM_RPC_URL: node.url,
    GUARDIAN_ORIGIN: origin,
    ME_ID_NETWORK: "testnet",
    ME_ID_LAYER: "hub",
  });
  globalThis.__cloudflareEnv = {
    GUARDIAN_IDENTITY_DB: store.db,
    GUARDIAN_PLATFORM_JSON: platform,
    GUARDIAN_DEPLOYMENT_JSON: manifest,
    GUARDIAN_JOBS_SERVICE_TOKEN: serviceToken,
    ...cloudflareEnv,
  };
  try {
    return await run(node);
  } finally {
    for (const key of tracked) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    delete globalThis.__cloudflareEnv;
    await node.close();
    await store.dispose();
  }
}

function request({ cookie = `guardian_session=${sessionToken}`, write } = {}) {
  const headers = { host: new URL(origin).host };
  if (cookie) headers.cookie = cookie;
  if (write) headers.origin = write;
  return new Request(`${origin}/api/owner/payment-jobs`, { headers });
}

const live = [[sessionToken, owner, Date.now() + 60_000]];

test("hosted authorization accepts the owner session and verifies the vault owner on chain", async () => {
  await hosted({ sessions: live }, async (node) => {
    const result = await authorizeJobRequest(request({ write: origin }), {
      write: true,
    });
    assert.equal(result.owner, owner);
    assert.equal(result.deployment.vault, JSON.parse(manifest).vault);
    assert.ok(node.seen.length >= 2);
    for (const headers of node.seen) {
      assert.equal(headers.accept, "application/json");
      assert.match(headers["user-agent"], /GuardianVerifier/);
    }
  });
});

test("hosted authorization rejects missing, unknown, expired and foreign sessions", async () => {
  const cases = [
    [live, { cookie: "" }, 401],
    [[], {}, 401],
    [[[sessionToken, owner, Date.now() - 1]], {}, 401],
    // A wallet that owns no vault is refused, not treated as the configured owner.
    [[[sessionToken, stranger, Date.now() + 60_000]], {}, 403],
  ];
  for (const [sessions, options, status] of cases)
    await hosted({ sessions }, async () => {
      await assert.rejects(
        authorizeJobRequest(request(options)),
        (error) => error.status === status,
      );
    });
});

test("hosted authorization rejects a wrong origin and a vault owned by someone else", async () => {
  await hosted({ sessions: live }, async () => {
    await assert.rejects(
      authorizeJobRequest(request({ write: "https://evil.example" }), {
        write: true,
      }),
      (error) => error.status === 403,
    );
  });
  // The chain says someone else owns the vault: access is refused.
  await hosted({ sessions: live, chainOwner: stranger }, async () => {
    await assert.rejects(
      authorizeJobRequest(request()),
      (error) => error.status === 403,
    );
  });
});

test("a missing hosted deployment manifest fails without leaking internals", async () => {
  await hosted(
    {
      sessions: live,
      cloudflareEnv: {
        GUARDIAN_DEPLOYMENT_JSON: "",
        GUARDIAN_PLATFORM_JSON: "",
      },
    },
    async () => {
      const failure = await authorizeJobRequest(request()).then(
        () => assert.fail("expected failure"),
        (error) => error,
      );
      assert.equal(failure.status, undefined);
      const response = jobError(failure);
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), {
        error: "Payment jobs unavailable.",
      });
    },
  );
});

test("hosted jobs calls go through the service binding with the bearer token", async () => {
  const calls = [];
  const binding = {
    async fetch(url, init) {
      calls.push({ url, init });
      return Response.json({ jobId: "j1", status: "queued" });
    },
  };
  await hosted(
    { sessions: [], cloudflareEnv: { GUARDIAN_JOBS: binding } },
    async () => {
      const result = await callJobsWorker({ action: "get" });
      assert.equal(result.jobId, "j1");
      assert.equal(calls[0].url, "https://jobs/jobs");
      assert.equal(
        calls[0].init.headers.authorization,
        `Bearer ${serviceToken}`,
      );
    },
  );
  await hosted(
    {
      sessions: [],
      cloudflareEnv: {
        GUARDIAN_JOBS: {
          fetch: async () =>
            Response.json({ error: "conflict" }, { status: 409 }),
        },
      },
    },
    async () => {
      const failure = await callJobsWorker({ action: "get" }).then(
        () => assert.fail("expected failure"),
        (error) => error,
      );
      const response = jobError(failure);
      assert.equal(response.status, 409);
    },
  );
  await hosted({ sessions: [] }, async () => {
    await assert.rejects(callJobsWorker({ action: "get" }), /not configured/);
  });
});

test("a job takes its payment status only from the owner's own operation", async () => {
  await hosted({ sessions: live }, async () => {
    const db = globalThis.__cloudflareEnv.GUARDIAN_IDENTITY_DB;
    await db
      .prepare(
        "INSERT INTO payment_operations (operation_id,owner_address,payload_hash,status,created_at,updated_at) VALUES (?,?,?,?,?,?)",
      )
      .bind("pay-1", owner.toLowerCase(), "h", "processing", 1, 1)
      .run();
    const job = {
      jobId: "j1",
      status: "proposal-ready",
      paymentOperationId: "pay-1",
    };
    const mine = await paymentOperationForOwner("pay-1", owner);
    assert.equal(mergePaymentOperationStatus(job, mine).status, "processing");
    await db
      .prepare("UPDATE payment_operations SET status=? WHERE operation_id=?")
      .bind("confirmed-executed", "pay-1")
      .run();
    assert.equal(
      mergePaymentOperationStatus(
        job,
        await paymentOperationForOwner("pay-1", owner),
      ).status,
      "confirmed-executed",
    );
    // Another owner cannot see or borrow this operation.
    assert.equal(await paymentOperationForOwner("pay-1", stranger), null);
    assert.equal(
      mergePaymentOperationStatus(job, null).status,
      "proposal-ready",
    );
    // An unknown stored status is never passed through verbatim.
    await db
      .prepare("UPDATE payment_operations SET status=? WHERE operation_id=?")
      .bind("not-a-real-status", "pay-1")
      .run();
    assert.equal(
      mergePaymentOperationStatus(
        job,
        await paymentOperationForOwner("pay-1", owner),
      ).status,
      "submitted",
    );
  });
});
