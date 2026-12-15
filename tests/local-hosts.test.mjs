import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { privateKeyToAccount } from "viem/accounts";
import { createJobsWorker } from "../web/cloudflare/payment-jobs-worker.mjs";
import signerWorker from "../web/cloudflare/payment-signer-worker.mjs";
import { startD1Gateway } from "../web/server/d1/gateway.mjs";
import { createLocalRuntimeEnv } from "../web/server/local-runtime.mjs";
import { callJobsBinding } from "../web/server/payments/jobs-binding.mjs";
import { openTestD1 } from "./helpers/d1.mjs";
import { buildHostEnv } from "../web/server/local-hosts.mjs";
import { startWorkerHost } from "../web/server/local-worker-host.mjs";

const token = "t".repeat(40);
const ownerKey = `0x${"01".repeat(32)}`;
const agentKey = `0x${"02".repeat(32)}`;
const relayerKey = `0x${"03".repeat(32)}`;
const owner = privateKeyToAccount(ownerKey).address;
const relayerAddress = privateKeyToAccount(relayerKey).address;

function listen(server) {
  return new Promise((resolve) =>
    server.once("listening", () =>
      resolve(`http://127.0.0.1:${server.address().port}`),
    ),
  );
}

async function host(t, worker, env = {}) {
  // Port 0 is not accepted by the host, so probe for a free port first.
  const { createServer } = await import("node:net");
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await new Promise((resolve) => probe.once("listening", resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const server = startWorkerHost({ role: "test", worker, env, port });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return listen(server);
}

test("the host turns HTTP requests into Worker requests and returns the response", async (t) => {
  const seen = [];
  const url = await host(
    t,
    {
      async fetch(request, env) {
        seen.push({
          method: request.method,
          path: new URL(request.url).pathname + new URL(request.url).search,
          authorization: request.headers.get("authorization"),
          body: await request.text(),
          marker: env.MARKER,
        });
        return Response.json({ ok: true }, { status: 202 });
      },
    },
    { MARKER: "env-reached-worker" },
  );
  const response = await fetch(`${url}/sign?x=1`, {
    method: "POST",
    headers: { authorization: "Bearer abc" },
    body: '{"a":1}',
  });
  assert.equal(response.status, 202);
  assert.match(response.headers.get("content-type"), /application\/json/);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { ok: true });
  assert.deepEqual(seen, [
    {
      method: "POST",
      path: "/sign?x=1",
      authorization: "Bearer abc",
      body: '{"a":1}',
      marker: "env-reached-worker",
    },
  ]);
  const health = await fetch(`${url}/health`);
  assert.deepEqual(await health.json(), { ready: true, role: "test" });
});

test("the host bounds request size and hides Worker failures", async (t) => {
  const url = await host(t, {
    async fetch(request) {
      if (new URL(request.url).pathname === "/boom") throw new Error("secret");
      return Response.json({ ok: true });
    },
  });
  const large = await fetch(`${url}/x`, {
    method: "POST",
    body: "x".repeat(200_000),
  });
  assert.equal(large.status, 413);
  const failed = await fetch(`${url}/boom`, { method: "POST", body: "{}" });
  assert.equal(failed.status, 400);
  assert.equal((await failed.text()).includes("secret"), false);
});

test("the hosted signer Worker keeps its own token check behind the host", async (t) => {
  const url = await host(t, signerWorker, {
    GUARDIAN_SIGNER_SERVICE_TOKEN: token,
  });
  const anonymous = await fetch(`${url}/sign`, { method: "POST", body: "{}" });
  assert.equal(anonymous.status, 401);
  const wrong = await fetch(`${url}/sign`, {
    method: "POST",
    headers: { authorization: `Bearer ${"w".repeat(40)}` },
    body: "{}",
  });
  assert.equal(wrong.status, 401);
  const missing = await fetch(`${url}/elsewhere`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: "{}",
  });
  assert.equal(missing.status, 404);
});

test("host configuration is built per role and holds only that role's secrets", () => {
  const base = {
    GUARDIAN_D1_IDENTITY_TOKEN: "i".repeat(40),
    GUARDIAN_D1_JOBS_TOKEN: "j".repeat(40),
    GUARDIAN_EXPECTED_OWNER: owner,
    GUARDIAN_DEPLOYMENT_JSON: "{}",
    GUARDIAN_AGENT_PRIVATE_KEY: agentKey,
    GUARDIAN_RELAYER_PRIVATE_KEY: relayerKey,
    GUARDIAN_ISSUER_PRIVATE_KEY: `0x${"04".repeat(32)}`,
    GUARDIAN_AGENT_ID: "1",
    GUARDIAN_SIGNER_AUTH_TOKEN: token,
    GUARDIAN_RELAYER_AUTH_TOKEN: token,
    GUARDIAN_JOBS_AUTH_TOKEN: token,
    GUARDIAN_RELAYER_GAS_LIMIT: "300000",
    GUARDIAN_RELAYER_MAX_COST_WEI: "1000000000000000",
    GUARDIAN_RELAYER_MAX_FEE_PER_GAS_WEI: "10000",
    EXPECTED_EVM_CHAIN_ID: "400",
  };
  const signer = buildHostEnv("signer", base);
  assert.equal(signer.port, 4311);
  assert.equal(signer.env.GUARDIAN_SIGNER_SERVICE_TOKEN, token);
  assert.equal(typeof signer.env.GUARDIAN_IDENTITY_DB.prepare, "function");
  assert.equal(signer.env.GUARDIAN_AGENT_PRIVATE_KEY, agentKey);
  assert.equal(signer.env.GUARDIAN_RELAYER_PRIVATE_KEY, undefined);
  assert.equal(signer.env.GUARDIAN_ISSUER_PRIVATE_KEY, undefined);
  assert.equal(signer.env.GUARDIAN_D1_JOBS_TOKEN, undefined);

  const relayer = buildHostEnv("relayer", base);
  assert.equal(relayer.port, 4312);
  assert.equal(relayer.env.GUARDIAN_EXPECTED_RELAYER_ADDRESS, relayerAddress);
  assert.equal(relayer.env.GUARDIAN_AGENT_PRIVATE_KEY, undefined);
  assert.equal(relayer.env.GUARDIAN_D1_JOBS_TOKEN, undefined);

  const jobs = buildHostEnv("jobs", base);
  assert.equal(jobs.port, 4313);
  assert.equal(typeof jobs.env.GUARDIAN_JOBS_DB.prepare, "function");
  assert.equal(jobs.env.GUARDIAN_IDENTITY_DB, undefined);
  assert.equal(jobs.env.GUARDIAN_D1_IDENTITY_TOKEN, undefined);
  assert.equal(jobs.env.GUARDIAN_AGENT_PRIVATE_KEY, undefined);
  assert.equal(jobs.env.GUARDIAN_RELAYER_PRIVATE_KEY, undefined);
  assert.equal(jobs.env.GUARDIAN_JOBS_SERVICE_TOKEN, token);

  // The three roles are separate databases with separate tokens.
  assert.notEqual(signer.env.GUARDIAN_IDENTITY_DB, jobs.env.GUARDIAN_JOBS_DB);
});

test("host configuration fails closed without echoing secrets", () => {
  const good = {
    GUARDIAN_D1_IDENTITY_TOKEN: "i".repeat(40),
    GUARDIAN_D1_JOBS_TOKEN: "j".repeat(40),
    GUARDIAN_EXPECTED_OWNER: owner,
    GUARDIAN_DEPLOYMENT_JSON: "{}",
    GUARDIAN_AGENT_PRIVATE_KEY: agentKey,
    GUARDIAN_RELAYER_PRIVATE_KEY: relayerKey,
    GUARDIAN_AGENT_ID: "1",
    GUARDIAN_SIGNER_AUTH_TOKEN: token,
    GUARDIAN_RELAYER_AUTH_TOKEN: token,
    GUARDIAN_JOBS_AUTH_TOKEN: token,
    GUARDIAN_RELAYER_GAS_LIMIT: "300000",
    GUARDIAN_RELAYER_MAX_COST_WEI: "1000000000000000",
    GUARDIAN_RELAYER_MAX_FEE_PER_GAS_WEI: "10000",
    EXPECTED_EVM_CHAIN_ID: "400",
  };
  const bad = (role, patch, pattern) => {
    assert.throws(
      () => buildHostEnv(role, { ...good, ...patch }),
      (error) => {
        assert.match(error.message, pattern);
        for (const secret of [agentKey, relayerKey, token])
          assert.equal(error.message.includes(secret), false);
        return true;
      },
    );
  };
  bad("signer", { GUARDIAN_SIGNER_AUTH_TOKEN: "short" }, /32 to 256/);
  bad(
    "signer",
    { GUARDIAN_SIGNER_AUTH_TOKEN: "bad token!".repeat(5) },
    /32 to 256/,
  );
  bad(
    "signer",
    { GUARDIAN_D1_IDENTITY_TOKEN: "" },
    /GUARDIAN_D1_IDENTITY_TOKEN/,
  );
  bad(
    "signer",
    { GUARDIAN_AGENT_PRIVATE_KEY: ownerKey },
    /distinct from the owner/,
  );
  bad(
    "signer",
    { GUARDIAN_AGENT_PRIVATE_KEY: "0x1234" },
    /GUARDIAN_AGENT_PRIVATE_KEY/,
  );
  bad("signer", { GUARDIAN_AGENT_ID: "" }, /GUARDIAN_AGENT_ID/);
  bad(
    "relayer",
    { GUARDIAN_RELAYER_MAX_COST_WEI: "" },
    /GUARDIAN_RELAYER_MAX_COST_WEI/,
  );
  bad(
    "relayer",
    { GUARDIAN_RELAYER_MAX_FEE_PER_GAS_WEI: "0" },
    /positive integer/,
  );
  bad("relayer", { GUARDIAN_RELAYER_GAS_LIMIT: "1e5" }, /positive integer/);
  bad(
    "relayer",
    { GUARDIAN_EXPECTED_RELAYER_ADDRESS: owner },
    /does not match its expected address/,
  );
  bad("jobs", { GUARDIAN_D1_JOBS_TOKEN: "" }, /GUARDIAN_D1_JOBS_TOKEN/);
  assert.throws(() => buildHostEnv("nobody", good), /Unknown local role/);
});

test("app, loopback service, hosted jobs Worker, gateway and D1 work end to end", async (t) => {
  const manifest = readFileSync(
    new URL("../deployments/live-me.json", import.meta.url),
    "utf8",
  );
  const vault = JSON.parse(manifest).vault;
  const jobsToken = "j".repeat(40);
  const d1JobsToken = "d".repeat(40);
  const backing = await openTestD1(t, { database: "jobs" });
  const gateway = startD1Gateway({
    databases: { jobs: { db: backing.db, token: d1JobsToken } },
  });
  await new Promise((resolve) => gateway.once("listening", resolve));
  t.after(() => new Promise((resolve) => gateway.close(resolve)));
  const gatewayUrl = `http://127.0.0.1:${gateway.address().port}`;

  const { createServer } = await import("node:net");
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await new Promise((resolve) => probe.once("listening", resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const config = buildHostEnv("jobs", {
    GUARDIAN_D1_URL: gatewayUrl,
    GUARDIAN_D1_JOBS_TOKEN: d1JobsToken,
    GUARDIAN_JOBS_AUTH_TOKEN: jobsToken,
    GUARDIAN_JOBS_PORT: String(port),
    GUARDIAN_EXPECTED_OWNER: owner,
    GUARDIAN_DEPLOYMENT_JSON: manifest,
    EXPECTED_EVM_CHAIN_ID: "400",
    GROQ_API_KEY: "test-key",
  });
  let proposals = 0;
  const server = startWorkerHost({
    role: "jobs",
    worker: createJobsWorker({
      propose: async () => {
        proposals += 1;
        return { kind: "proposal", proposal: { amount: "1" } };
      },
    }),
    env: config.env,
    port: config.port,
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await listen(server);

  const appEnv = createLocalRuntimeEnv({
    GUARDIAN_D1_URL: gatewayUrl,
    GUARDIAN_D1_IDENTITY_TOKEN: "i".repeat(40),
    GUARDIAN_JOBS_URL: `http://127.0.0.1:${port}`,
    GUARDIAN_JOBS_AUTH_TOKEN: jobsToken,
  });
  const body = {
    action: "create",
    owner,
    chainId: 400,
    vault,
    operationId: "e2e-1",
    proposalInput: {
      documentText: "Invoice 1",
      supplierDisplayId: `0x${"3".repeat(64)}`,
      currencyLabel: "MEC",
      decimals: 18,
    },
  };
  const created = await callJobsBinding(
    appEnv.GUARDIAN_JOBS,
    appEnv.GUARDIAN_JOBS_SERVICE_TOKEN,
    body,
  );
  assert.equal(created.status, "proposal-ready");
  const again = await callJobsBinding(
    appEnv.GUARDIAN_JOBS,
    appEnv.GUARDIAN_JOBS_SERVICE_TOKEN,
    body,
  );
  assert.equal(again.jobId, created.jobId);
  assert.equal(proposals, 1);
  const stored = await backing.db
    .prepare("SELECT status, operation_id FROM payment_jobs")
    .first();
  assert.deepEqual(
    { ...stored },
    {
      status: "proposal-ready",
      operation_id: "e2e-1",
    },
  );
  await assert.rejects(
    callJobsBinding(appEnv.GUARDIAN_JOBS, "x".repeat(40), body),
    (error) => error.statusCode === 401,
  );
});
