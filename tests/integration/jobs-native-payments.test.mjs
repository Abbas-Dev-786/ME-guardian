import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import {
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  defineChain,
  http,
  keccak256,
  stringToHex,
  toHex,
  zeroAddress,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createJobsWorker } from "../../web/cloudflare/payment-jobs-worker.mjs";
import { startD1Gateway } from "../../web/server/d1/gateway.mjs";
import { buildHostEnv } from "../../web/server/local-hosts.mjs";
import { startWorkerHost } from "../../web/server/local-worker-host.mjs";
import { openTestD1 } from "../helpers/d1.mjs";
import { claimTypes, ME_ID_PRESENT } from "../../web/shared/typed-data.mjs";
import vaultAbi from "../../web/shared/abi/GuardianVault.json" with { type: "json" };

const repositoryRoot = resolve(import.meta.dirname, "../..");
const account = (byte) => privateKeyToAccount(`0x${byte.repeat(64)}`);

async function freePort() {
  const server = createServer();
  await new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolvePromise);
  });
  const { port } = server.address();
  await new Promise((resolvePromise, reject) =>
    server.close((error) => (error ? reject(error) : resolvePromise())),
  );
  return port;
}

function startRpcProxy(port, upstreamUrl) {
  let broadcastResponsesToLose = 0;
  let lostBroadcastResponseCount = 0;
  const server = createHttpServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString("utf8");
    let rpcRequest;
    try {
      rpcRequest = JSON.parse(body);
    } catch {
      response.writeHead(400).end();
      return;
    }
    try {
      const upstream = await fetch(upstreamUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      const upstreamBody = await upstream.text();
      if (
        broadcastResponsesToLose > 0 &&
        rpcRequest.method === "eth_sendRawTransaction"
      ) {
        broadcastResponsesToLose -= 1;
        lostBroadcastResponseCount += 1;
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpcRequest.id,
            error: {
              code: -32000,
              message: "Simulated lost broadcast response",
            },
          }),
        );
        return;
      }
      response.writeHead(upstream.status, {
        "content-type":
          upstream.headers.get("content-type") || "application/json",
      });
      response.end(upstreamBody);
    } catch {
      response.writeHead(502).end();
    }
  });
  server.listen(port, "127.0.0.1");
  return {
    server,
    get lostBroadcastResponseCount() {
      return lostBroadcastResponseCount;
    },
    dropNextBroadcastResponses(count) {
      broadcastResponsesToLose = count;
    },
  };
}

async function waitForReady(child, readyText, timeoutMs = 15000) {
  let output = "";
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Timed out waiting for ${readyText}: ${output}`)),
      timeoutMs,
    );
    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
      if (output.includes(readyText)) {
        clearTimeout(timer);
        resolvePromise();
      }
    });
    child.stderr.on("data", (chunk) => {
      output += chunk.toString();
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`${readyText} worker exited (${code}): ${output}`));
    });
  });
}

async function stop(child) {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise((resolvePromise) =>
    child.once("exit", resolvePromise),
  );
  child.kill();
  await Promise.race([exited, delay(2000)]);
}

async function startHost(role, env) {
  const child = spawn(
    process.execPath,
    [join(repositoryRoot, "web/scripts/local-worker-host.mjs"), role],
    {
      cwd: repositoryRoot,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  await waitForReady(child, `${role} host ready`);
  return child;
}

async function startWebApp(port, env) {
  const child = spawn(
    process.execPath,
    [
      join(repositoryRoot, "node_modules/next/dist/bin/next"),
      "start",
      "web",
      "--hostname",
      "127.0.0.1",
      "--port",
      String(port),
    ],
    {
      cwd: repositoryRoot,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk.toString();
  });
  child.stderr.on("data", (chunk) => {
    output += chunk.toString();
  });
  const url = `http://127.0.0.1:${port}`;
  try {
    for (let attempt = 0; attempt < 150; attempt++) {
      if (child.exitCode !== null)
        throw new Error(`Next server exited (${child.exitCode}): ${output}`);
      try {
        await fetch(url, { signal: AbortSignal.timeout(1000) });
        return child;
      } catch {
        await delay(100);
      }
    }
    throw new Error(`Next server did not start: ${output}`);
  } catch (error) {
    await stop(child);
    throw error;
  }
}

test(
  "job proposal reaches the native signer and relayer and pays once on Anvil",
  { timeout: 120000 },
  async (t) => {
    const temporaryDirectory = mkdtempSync(join(tmpdir(), "guardian-job01-"));
    const anvilPort = await freePort();
    const jobsPort = await freePort();
    const signerPort = await freePort();
    const relayerPort = await freePort();
    const relayerProxyPort = await freePort();
    const rpcProxyPort = await freePort();
    const webPort = await freePort();
    const rpcUrl = `http://127.0.0.1:${anvilPort}`;
    const rpcChain = defineChain({
      id: 31337,
      name: "Guardian Job Acceptance Anvil",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [rpcUrl] } },
    });
    const node = spawn(
      "anvil",
      [
        "--host",
        "127.0.0.1",
        "--port",
        String(anvilPort),
        "--chain-id",
        "31337",
        "--silent",
      ],
      { stdio: "ignore", windowsHide: true },
    );
    let signerWorker;
    let relayerWorker;
    let relayerProxy;
    let rpcProxy;
    let webServer;
    let gatewayServer;
    let jobsServer;
    try {
      const client = createPublicClient({
        chain: rpcChain,
        transport: http(rpcUrl, { retryCount: 0, timeout: 1000 }),
      });
      let ready = false;
      for (let attempt = 0; attempt < 60 && !ready; attempt++) {
        try {
          ready = (await client.getChainId()) === rpcChain.id;
        } catch {
          await delay(100);
        }
      }
      assert.equal(ready, true, "Anvil did not start");

      const admin = account("1");
      const owner = account("2");
      const issuer = account("3");
      const agent = account("4");
      const vendor = account("5");
      const relayer = account("6");
      for (const funded of [admin, owner, relayer])
        await client.request({
          method: "anvil_setBalance",
          params: [funded.address, toHex(10n ** 20n)],
        });
      const wallet = (item) =>
        createWalletClient({
          account: item,
          chain: rpcChain,
          transport: http(rpcUrl),
        });
      const adminWallet = wallet(admin);
      const ownerWallet = wallet(owner);
      const artifacts = {};
      for (const name of [
        "IdentityAttestationRegistry",
        "AgentPassportRegistry",
        "GuardianVault",
      ])
        artifacts[name] = JSON.parse(
          await import("node:fs/promises").then(({ readFile }) =>
            readFile(
              join(
                repositoryRoot,
                "contracts",
                "out",
                `${name}.sol`,
                `${name}.json`,
              ),
              "utf8",
            ),
          ),
        );
      async function deploy(name, args, signer = adminWallet) {
        const { abi, bytecode } = artifacts[name];
        const hash = await signer.deployContract({
          abi,
          bytecode: bytecode.object,
          args,
        });
        const receipt = await client.waitForTransactionReceipt({ hash });
        assert.equal(receipt.status, "success");
        return receipt.contractAddress;
      }
      async function write(signer, address, name, functionName, args, value) {
        const hash = await signer.writeContract({
          address,
          abi: artifacts[name].abi,
          functionName,
          args,
          value,
        });
        const receipt = await client.waitForTransactionReceipt({ hash });
        assert.equal(receipt.status, "success");
        return receipt;
      }

      const identity = await deploy("IdentityAttestationRegistry", [
        admin.address,
      ]);
      const passport = await deploy("AgentPassportRegistry", [identity]);
      const vault = await deploy("GuardianVault", [
        owner.address,
        passport,
        zeroAddress,
      ]);
      const issuerId = keccak256(stringToHex("guardian-job01"));
      const payeeId = keccak256(stringToHex("synthetic-supplier"));
      await write(
        adminWallet,
        identity,
        "IdentityAttestationRegistry",
        "setPassportRegistry",
        [passport],
      );
      await write(
        adminWallet,
        identity,
        "IdentityAttestationRegistry",
        "rotateIssuer",
        [issuerId, issuer.address],
      );
      await write(ownerWallet, vault, "GuardianVault", "setSpendingCaps", [
        1000n,
        500n,
      ]);
      await write(ownerWallet, vault, "GuardianVault", "approvePayee", [
        payeeId,
        vendor.address,
        issuerId,
        0n,
        (await client.getBlock()).timestamp + 3600n,
      ]);
      await write(
        ownerWallet,
        vault,
        "GuardianVault",
        "depositNative",
        [],
        1000n,
      );
      const checkedAt = (await client.getBlock()).timestamp;
      const claim = {
        owner: owner.address,
        claimType: ME_ID_PRESENT,
        issuerId,
        epoch: 1n,
        checkedAt,
        issuedAt: checkedAt,
        expiresAt: checkedAt + 3600n,
        nonce: 1n,
        evidenceDigest: keccak256(stringToHex("local JOB-01 fixture")),
      };
      const claimSignature = await issuer.signTypedData({
        domain: {
          name: "GuardianIdentityAttestation",
          version: "1",
          chainId: rpcChain.id,
          verifyingContract: identity,
        },
        types: claimTypes,
        primaryType: "Claim",
        message: claim,
      });
      await write(ownerWallet, passport, "AgentPassportRegistry", "enroll", [
        vault,
        agent.address,
        checkedAt + 7200n,
        0n,
        claim,
        claimSignature,
      ]);

      // The configured vault is the legacy vault of this deployment: access to
      // it is proven by its owner and exact runtime code, like any other vault.
      const vaultCode = await client.getCode({ address: vault });
      const deployment = {
        chainId: rpcChain.id,
        identityRegistry: identity,
        passportRegistry: passport,
        vault,
        owner: owner.address,
        contracts: {
          GuardianVault: {
            runtimeHash: keccak256(vaultCode),
            receipt: { blockNumber: "1" },
          },
        },
        deploymentTransactions: { vault: `0x${"ab".repeat(32)}` },
      };
      const identityD1 = await openTestD1(t);
      const jobsD1 = await openTestD1(t, { database: "jobs" });
      const d1IdentityToken = "d1-identity-token-for-local-acceptance";
      const d1JobsToken = "d1-jobs-token-for-local-acceptance";
      gatewayServer = startD1Gateway({
        databases: {
          identity: { db: identityD1.db, token: d1IdentityToken },
          jobs: { db: jobsD1.db, token: d1JobsToken },
        },
      });
      await new Promise((resolvePromise) =>
        gatewayServer.once("listening", resolvePromise),
      );
      const gatewayUrl = `http://127.0.0.1:${gatewayServer.address().port}`;
      const dbGet = async (sql, ...args) =>
        (await identityD1.db
          .prepare(sql)
          .bind(...args)
          .first()) ?? undefined;
      const jobsGet = async (sql, ...args) =>
        (await jobsD1.db
          .prepare(sql)
          .bind(...args)
          .first()) ?? undefined;
      const dbRun = (sql, ...args) =>
        identityD1.db
          .prepare(sql)
          .bind(...args)
          .run();
      const jobsToken = "jobs-worker-token-for-local-acceptance";
      const signerToken = "signer-worker-token-for-local-acceptance";
      const relayerToken = "relayer-worker-token-for-local-acceptance";
      const session = "s".repeat(43);
      const origin = `http://127.0.0.1:${webPort}`;
      await dbRun(
        "INSERT INTO owner_sessions (token_hash,address,expires_at,challenge_id,verified_at) VALUES (?,?,?,?,?)",
        createHash("sha256").update(session).digest("hex"),
        owner.address,
        Date.now() + 600000,
        "job01-local-session",
        Date.now(),
      );
      const baseEnv = {
        PATH: process.env.PATH,
        SYSTEMROOT: process.env.SYSTEMROOT,
        NEXT_TELEMETRY_DISABLED: "1",
        GUARDIAN_PROFILE: "local",
        EXPECTED_EVM_CHAIN_ID: String(rpcChain.id),
        EVM_RPC_URL: rpcUrl,
        CONFIRMATIONS: "1",
        GUARDIAN_ORIGIN: origin,
        GUARDIAN_D1_URL: gatewayUrl,
        GUARDIAN_D1_IDENTITY_TOKEN: d1IdentityToken,
        ME_ID_NETWORK: "testnet",
        ME_ID_LAYER: "hub",
        GUARDIAN_EXPECTED_OWNER: owner.address,
        GUARDIAN_DEPLOYMENT_JSON: JSON.stringify(deployment),
        GUARDIAN_AGENT_ID: "1",
        GUARDIAN_PAYMENT_MAX_BASE_UNITS: "500",
        GUARDIAN_PAYMENT_OPERATIONS_PER_UTC_DAY: "10",
        GUARDIAN_JOBS_URL: `http://127.0.0.1:${jobsPort}`,
        GUARDIAN_JOBS_AUTH_TOKEN: jobsToken,
        GUARDIAN_SIGNER_URL: `http://127.0.0.1:${signerPort}`,
        GUARDIAN_SIGNER_AUTH_TOKEN: signerToken,
        GUARDIAN_RELAYER_URL: `http://127.0.0.1:${relayerProxyPort}`,
        GUARDIAN_RELAYER_AUTH_TOKEN: relayerToken,
      };
      const startJobsHost = (propose) =>
        startWorkerHost({
          role: "jobs",
          port: jobsPort,
          worker: createJobsWorker({ propose }),
          env: buildHostEnv("jobs", {
            ...baseEnv,
            GUARDIAN_D1_JOBS_TOKEN: d1JobsToken,
            GUARDIAN_JOBS_PORT: String(jobsPort),
            GROQ_API_KEY: "acceptance-test-key",
          }).env,
        });
      const startRelayProxy = (handler) =>
        startWorkerHost({
          role: "relay",
          port: relayerProxyPort,
          env: {},
          worker: {
            async fetch(request) {
              try {
                return Response.json(await handler(await request.json()));
              } catch (error) {
                return Response.json(
                  { error: "relay failed" },
                  { status: error?.statusCode || 400 },
                );
              }
            },
          },
        });
      const input = {
        documentText: "Synthetic invoice; Supplier ID synthetic-supplier",
        supplierDisplayId: "synthetic-supplier",
        currencyLabel: "MEC",
        decimals: 18,
      };
      const proposal = {
        payeeId,
        proposedRecipient: vendor.address,
        amount: "0.0000000000000001",
        purpose: "Local JOB-01 payment",
      };
      let markFirstModelStarted;
      let completeFirstModel;
      const firstModelStarted = new Promise((resolvePromise) => {
        markFirstModelStarted = resolvePromise;
      });
      let modelCalls = 0;
      jobsServer = startJobsHost(async () => {
        modelCalls += 1;
        if (modelCalls === 1) {
          markFirstModelStarted();
          return new Promise((resolvePromise) => {
            completeFirstModel = () =>
              resolvePromise({ kind: "proposal", proposal });
          });
        }
        return { kind: "proposal", proposal };
      });
      webServer = await startWebApp(webPort, baseEnv);
      const operationId = randomUUID();
      const jobUrl = `${origin}/api/owner/payment-jobs`;
      const ownerHeaders = {
        "content-type": "application/json",
        origin,
        cookie: `guardian_session=${session}`,
      };
      const firstCreateController = new AbortController();
      const firstCreateResponse = fetch(jobUrl, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({ operationId, proposalInput: input }),
        signal: firstCreateController.signal,
      });
      await firstModelStarted;
      firstCreateController.abort();
      await assert.rejects(firstCreateResponse);
      completeFirstModel();
      let persistedJob;
      for (let attempt = 0; attempt < 100; attempt++) {
        persistedJob = await jobsGet(
          "SELECT * FROM payment_jobs WHERE operation_id=?",
          operationId,
        );
        if (persistedJob?.status === "proposal-ready") break;
        await delay(50);
      }
      assert.equal(persistedJob?.status, "proposal-ready");
      assert.equal(modelCalls, 1);

      await new Promise((resolvePromise) => jobsServer.close(resolvePromise));
      jobsServer = null;
      jobsServer = startJobsHost(async () => {
        modelCalls += 1;
        return { kind: "proposal", proposal };
      });
      const retryBody = JSON.stringify({ operationId, proposalInput: input });
      const [retryResponse, concurrentRetryResponse] = await Promise.all(
        [0, 1].map(() =>
          fetch(jobUrl, {
            method: "POST",
            headers: ownerHeaders,
            body: retryBody,
          }),
        ),
      );
      const retriedJob = await retryResponse.json();
      const concurrentRetriedJob = await concurrentRetryResponse.json();
      assert.equal(retryResponse.status, 200);
      assert.equal(concurrentRetryResponse.status, 200);
      assert.equal(retriedJob.jobId, persistedJob.job_id);
      assert.equal(concurrentRetriedJob.jobId, persistedJob.job_id);
      assert.equal(modelCalls, 1);
      const changedInputResponse = await fetch(jobUrl, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({
          operationId,
          proposalInput: { ...input, documentText: "different invoice" },
        }),
      });
      assert.equal(changedInputResponse.status, 409);
      assert.equal(modelCalls, 1);

      signerWorker = await startHost("signer", {
        ...baseEnv,
        GUARDIAN_SIGNER_PORT: String(signerPort),
        GUARDIAN_SIGNER_AUTH_TOKEN: signerToken,
        GUARDIAN_AGENT_PRIVATE_KEY: `0x${"4".repeat(64)}`,
      });
      const unauthorizedSignerCall = await fetch(
        `http://127.0.0.1:${signerPort}/sign`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            operationId: randomUUID(),
            owner: owner.address,
          }),
        },
      );
      assert.equal(unauthorizedSignerCall.status, 401);
      rpcProxy = startRpcProxy(rpcProxyPort, rpcUrl);
      const relayerEnv = {
        ...baseEnv,
        EVM_RPC_URL: `http://127.0.0.1:${rpcProxyPort}`,
        GUARDIAN_RELAYER_PORT: String(relayerPort),
        GUARDIAN_RELAYER_AUTH_TOKEN: relayerToken,
        GUARDIAN_RELAYER_PRIVATE_KEY: `0x${"6".repeat(64)}`,
        GUARDIAN_RELAYER_GAS_LIMIT: "1000000",
        GUARDIAN_RELAYER_MAX_FEE_PER_GAS_WEI: "100000000000",
        GUARDIAN_RELAYER_MAX_COST_WEI: "100000000000000000",
      };
      relayerWorker = await startHost("relayer", relayerEnv);
      let changePolicyBeforeRelay = false;
      relayerProxy = startRelayProxy(async (payload) => {
        if (changePolicyBeforeRelay) {
          changePolicyBeforeRelay = false;
          await write(ownerWallet, vault, "GuardianVault", "setSpendingCaps", [
            900n,
            400n,
          ]);
        }
        const response = await fetch(`http://127.0.0.1:${relayerPort}/relay`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${relayerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(payload),
        });
        const result = await response.json();
        if (!response.ok)
          throw Object.assign(new Error("Native relayer rejected request"), {
            statusCode: response.status,
          });
        return result;
      });
      const paymentUrl = `${origin}/api/owner/payment-operations`;
      const vaultBalanceBefore = await client.getBalance({ address: vault });
      const unauthorizedOperationId = randomUUID();
      const unauthorizedPayment = await fetch(paymentUrl, {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({
          operationId: unauthorizedOperationId,
          ...retriedJob.proposal,
        }),
      });
      assert.equal(unauthorizedPayment.status, 401);
      assert.equal(
        await dbGet(
          "SELECT 1 FROM payment_operations WHERE operation_id=?",
          unauthorizedOperationId,
        ),
        undefined,
      );
      const malformedOperationId = randomUUID();
      const malformedPayment = await fetch(paymentUrl, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({
          operationId: malformedOperationId,
          ...retriedJob.proposal,
          proposedRecipient: "not-an-address",
        }),
      });
      assert.equal(malformedPayment.status, 400);
      assert.equal(
        await dbGet(
          "SELECT 1 FROM payment_operations WHERE operation_id=?",
          malformedOperationId,
        ),
        undefined,
      );
      const paymentBody = JSON.stringify({
        operationId,
        chainId: 1,
        vault: zeroAddress,
        ...retriedJob.proposal,
        invoiceReference: `INV-${operationId}`,
      });
      rpcProxy.dropNextBroadcastResponses(1);
      const paymentResponse = await fetch(paymentUrl, {
        method: "POST",
        headers: ownerHeaders,
        body: paymentBody,
      });
      const submitted = await paymentResponse.json();
      assert.equal(paymentResponse.status, 200, JSON.stringify(submitted));
      assert.equal(submitted.status, "submission-unknown");
      assert.ok(submitted.transactionHash);
      assert.ok(submitted.requestHash);
      assert.equal(rpcProxy.lostBroadcastResponseCount, 1);
      await stop(relayerWorker);
      relayerWorker = await startHost("relayer", relayerEnv);
      const recoveredRelayResponse = await fetch(
        `http://127.0.0.1:${relayerPort}/relay`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${relayerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ operationId, owner: owner.address }),
        },
      );
      const recoveredRelay = await recoveredRelayResponse.json();
      assert.equal(recoveredRelayResponse.status, 200);
      // The restarted relayer finds the broadcast transaction on chain and
      // resolves the unknown submission instead of leaving it unknown.
      assert.equal(recoveredRelay.status, "submitted");
      assert.equal(recoveredRelay.transactionHash, submitted.transactionHash);
      const alternateRecipient = account("8").address;
      const alternateAddressOperationId = randomUUID();
      const alternateAddressBody = {
        operationId: alternateAddressOperationId,
        ...retriedJob.proposal,
        proposedRecipient: alternateRecipient,
        invoiceReference: `INV-${alternateAddressOperationId}`,
      };
      const blockedConcurrentPayment = await fetch(paymentUrl, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify(alternateAddressBody),
      });
      const blockedConcurrentPaymentBody =
        await blockedConcurrentPayment.json();
      // The hosted owner route refuses the payment while the relayer nonce is
      // held by the unresolved first operation. It returns its generic
      // guidance rather than a nonce-specific message.
      assert.equal(
        blockedConcurrentPayment.status,
        400,
        JSON.stringify(blockedConcurrentPaymentBody),
      );
      assert.match(
        blockedConcurrentPaymentBody.error,
        /check operation status/i,
      );
      const blockedAlternateOperation = await dbGet(
        "SELECT status,status_detail,signature,relayer_nonce,signed_raw_tx FROM payment_operations WHERE operation_id=? AND owner_address=?",
        alternateAddressOperationId,
        owner.address.toLowerCase(),
      );
      assert.equal(blockedAlternateOperation.status, "signed");
      assert.ok(blockedAlternateOperation.signature);
      assert.equal(blockedAlternateOperation.relayer_nonce, null);
      assert.equal(blockedAlternateOperation.signed_raw_tx, null);
      assert.equal(
        (await dbGet("SELECT reserved_operation FROM payment_relayer_state"))
          ?.reserved_operation ?? null,
        null,
      );
      const receipt = await client.waitForTransactionReceipt({
        hash: submitted.transactionHash,
      });
      assert.equal(receipt.status, "success");
      const paymentLog = receipt.logs
        .filter((log) => log.address.toLowerCase() === vault.toLowerCase())
        .map((log) => {
          try {
            return decodeEventLog({
              abi: vaultAbi,
              data: log.data,
              topics: log.topics,
            });
          } catch {
            return null;
          }
        })
        .find((log) => log?.eventName === "PaymentExecuted");
      assert.ok(paymentLog, "the relayed call must execute one payment");
      assert.equal(
        paymentLog.args.payout.toLowerCase(),
        vendor.address.toLowerCase(),
      );
      assert.equal(BigInt(paymentLog.args.amount), 100n);
      assert.equal(
        paymentLog.args.requestHash.toLowerCase(),
        submitted.requestHash.toLowerCase(),
      );
      assert.equal(await client.getBalance({ address: vendor.address }), 100n);
      assert.equal(
        await client.getBalance({ address: vault }),
        vaultBalanceBefore - 100n,
      );

      const attachedResponse = await fetch(`${jobUrl}/${retriedJob.jobId}`, {
        method: "PATCH",
        headers: ownerHeaders,
        body: JSON.stringify({ paymentOperationId: operationId }),
      });
      assert.equal(attachedResponse.status, 200);
      const statusUrl = `${paymentUrl}?operationId=${operationId}`;
      let operationStatus;
      for (let attempt = 0; attempt < 30; attempt++) {
        const statusResponse = await fetch(statusUrl, {
          headers: ownerHeaders,
        });
        operationStatus = await statusResponse.json();
        if (operationStatus.status === "confirmed-executed") break;
        await delay(100);
      }
      assert.equal(operationStatus.status, "confirmed-executed");
      const jobStatusResponse = await fetch(`${jobUrl}/${retriedJob.jobId}`, {
        headers: ownerHeaders,
      });
      const jobStatus = await jobStatusResponse.json();
      assert.equal(jobStatusResponse.status, 200);
      assert.equal(jobStatus.status, "confirmed-executed");
      // The isolated jobs database never sees payment state (migration 0011):
      // the job row keeps its model status and links the operation by ID, and
      // the owner API merges the payment status on read.
      const storedJob = await jobsD1.db
        .prepare(
          "SELECT status, payment_operation_id FROM payment_jobs WHERE job_id=?",
        )
        .bind(retriedJob.jobId)
        .first();
      assert.equal(storedJob.status, "proposal-ready");
      assert.equal(storedJob.payment_operation_id, operationId);
      const paymentRetry = await fetch(paymentUrl, {
        method: "POST",
        headers: ownerHeaders,
        body: paymentBody,
      });
      const paymentRetryBody = await paymentRetry.json();
      assert.equal(paymentRetryBody.status, "confirmed-executed");
      assert.equal(paymentRetryBody.transactionHash, submitted.transactionHash);
      const changedAmountPayment = await fetch(paymentUrl, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({
          operationId,
          ...retriedJob.proposal,
          amount: "0.0000000000000002",
          invoiceReference: `INV-${operationId}`,
        }),
      });
      assert.equal(changedAmountPayment.status, 409);
      assert.equal(await client.getBalance({ address: vendor.address }), 100n);

      const alternateAddressResponse = await fetch(paymentUrl, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify(alternateAddressBody),
      });
      const alternateAddressSubmitted = await alternateAddressResponse.json();
      assert.equal(
        alternateAddressResponse.status,
        200,
        JSON.stringify(alternateAddressSubmitted),
      );
      assert.equal(alternateAddressSubmitted.status, "submitted");
      const alternateAddressOperation = await dbGet(
        "SELECT status,intent_json,signature FROM payment_operations WHERE operation_id=? AND owner_address=?",
        alternateAddressOperationId,
        owner.address.toLowerCase(),
      );
      assert.equal(alternateAddressOperation.status, "submitted");
      assert.ok(alternateAddressOperation.signature);
      assert.equal(
        JSON.parse(
          alternateAddressOperation.intent_json,
        ).proposedRecipient.toLowerCase(),
        alternateRecipient.toLowerCase(),
      );
      const alternateAddressReceipt = await client.waitForTransactionReceipt({
        hash: alternateAddressSubmitted.transactionHash,
      });
      const alternateAddressDenial = alternateAddressReceipt.logs
        .filter((log) => log.address.toLowerCase() === vault.toLowerCase())
        .map((log) => {
          try {
            return decodeEventLog({
              abi: vaultAbi,
              data: log.data,
              topics: log.topics,
            });
          } catch {
            return null;
          }
        })
        .find((log) => log?.eventName === "PaymentDenied");
      assert.ok(
        alternateAddressDenial,
        "alternate payout address must be denied by the vault",
      );
      assert.equal(alternateAddressDenial.args.reasonCode, 10);
      assert.equal(
        alternateAddressDenial.args.requestHash.toLowerCase(),
        alternateAddressSubmitted.requestHash.toLowerCase(),
      );
      const alternateAddressStatusResponse = await fetch(
        `${paymentUrl}?operationId=${alternateAddressOperationId}`,
        { headers: ownerHeaders },
      );
      const alternateAddressStatus =
        await alternateAddressStatusResponse.json();
      assert.equal(alternateAddressStatus.status, "confirmed-denied");
      const reconciledAlternateOperation = await dbGet(
        "SELECT status,status_detail FROM payment_operations WHERE operation_id=? AND owner_address=?",
        alternateAddressOperationId,
        owner.address.toLowerCase(),
      );
      assert.equal(reconciledAlternateOperation.status, "confirmed-denied");
      assert.equal(reconciledAlternateOperation.status_detail, null);
      assert.equal(await client.getBalance({ address: vendor.address }), 100n);
      assert.equal(
        await client.getBalance({ address: alternateRecipient }),
        0n,
      );
      assert.equal(await client.getBalance({ address: vault }), 900n);

      const stalePolicyOperationId = randomUUID();
      changePolicyBeforeRelay = true;
      const stalePolicyResponse = await fetch(paymentUrl, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({
          operationId: stalePolicyOperationId,
          ...retriedJob.proposal,
          invoiceReference: `INV-${stalePolicyOperationId}`,
        }),
      });
      const stalePolicySubmitted = await stalePolicyResponse.json();
      assert.equal(stalePolicyResponse.status, 200);
      assert.equal(stalePolicySubmitted.status, "submitted");
      const stalePolicyReceipt = await client.waitForTransactionReceipt({
        hash: stalePolicySubmitted.transactionHash,
      });
      const stalePolicyEvent = stalePolicyReceipt.logs
        .filter((log) => log.address.toLowerCase() === vault.toLowerCase())
        .map((log) => {
          try {
            return decodeEventLog({
              abi: vaultAbi,
              data: log.data,
              topics: log.topics,
            });
          } catch {
            return null;
          }
        })
        .find((log) => log?.eventName === "PaymentDenied");
      assert.ok(stalePolicyEvent, "stale policy must be denied by the vault");
      assert.equal(
        stalePolicyEvent.args.requestHash.toLowerCase(),
        stalePolicySubmitted.requestHash.toLowerCase(),
      );
      const stalePolicyStatusResponse = await fetch(
        `${paymentUrl}?operationId=${stalePolicyOperationId}`,
        { headers: ownerHeaders },
      );
      const stalePolicyStatus = await stalePolicyStatusResponse.json();
      assert.equal(stalePolicyStatus.status, "confirmed-denied");
      assert.equal(await client.getBalance({ address: vendor.address }), 100n);
      assert.equal(await client.getBalance({ address: vault }), 900n);

      const insufficientGasOperationId = randomUUID();
      await client.request({
        method: "anvil_setBalance",
        params: [relayer.address, toHex(0n)],
      });
      const insufficientGasResponse = await fetch(paymentUrl, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({
          operationId: insufficientGasOperationId,
          ...retriedJob.proposal,
          invoiceReference: `INV-${insufficientGasOperationId}`,
        }),
      });
      assert.equal(insufficientGasResponse.status, 400);
      const insufficientGasOperation = await dbGet(
        "SELECT status,signature,relayer_nonce,signed_raw_tx FROM payment_operations WHERE operation_id=? AND owner_address=?",
        insufficientGasOperationId,
        owner.address.toLowerCase(),
      );
      assert.equal(insufficientGasOperation.status, "signed");
      assert.ok(insufficientGasOperation.signature);
      assert.equal(insufficientGasOperation.relayer_nonce, null);
      assert.equal(insufficientGasOperation.signed_raw_tx, null);
      assert.equal(await client.getBalance({ address: vendor.address }), 100n);
      const operations = await dbGet(
        "SELECT COUNT(*) AS count FROM payment_operations WHERE owner_address=?",
        owner.address.toLowerCase(),
      );
      const transactions = await dbGet(
        "SELECT COUNT(*) AS count FROM payment_operation_transactions WHERE owner_address=? AND operation_id=?",
        owner.address.toLowerCase(),
        operationId,
      );
      const successfulOperations = await dbGet(
        "SELECT COUNT(*) AS count FROM payment_operations WHERE owner_address=? AND status='confirmed-executed'",
        owner.address.toLowerCase(),
      );
      const operation = await dbGet(
        "SELECT status,signature,request_hash FROM payment_operations WHERE operation_id=? AND owner_address=?",
        operationId,
        owner.address.toLowerCase(),
      );
      assert.equal(Number(operations.count), 4);
      assert.equal(Number(successfulOperations.count), 1);
      assert.equal(Number(transactions.count), 1);
      assert.equal(operation.status, "confirmed-executed");
      assert.ok(operation.signature);
      assert.equal(operation.request_hash, submitted.requestHash);
      const evidence = {
        id: "JOB-01",
        tier: "P0",
        owner: "Payment flow",
        status: "PASS",
        scope:
          "Local end-to-end owner route and vault payment through the hosted jobs, signer and relayer Worker code running in local loopback hosts over the local D1 gateway. The model is deterministic/fake and the chain is disposable Anvil; this is not ME testnet, Cloudflare or Groq evidence.",
        revision: `${execFileSync("git", ["rev-parse", "HEAD"], {
          cwd: repositoryRoot,
          encoding: "utf8",
        }).trim()}+dirty`,
        recordedAtUtc: new Date().toISOString(),
        command: "node --test tests/integration/jobs-native-payments.test.mjs",
        exitCode: 0,
        environment: "local",
        chainId: rpcChain.id,
        expected:
          "A lost create-job response followed by worker restart and concurrent retries produces one durable job and one model proposal. A simulated lost RPC response after Anvil accepts the broadcast is recovered after relayer restart using the same transaction hash. A second signed operation is blocked while the first relayer nonce is unresolved, then succeeds under the same operation ID after canonical reconciliation. The owner submits the proposal through the native signer and relayer, producing one signed request and one executed payout. Exact retries reuse the result, while changed input and amount return HTTP 409 without extra movement. Unauthorized/malformed owner requests allocate no operation. Alternate-address and stale-policy payments are denied without movement, and insufficient relayer gas is rejected before allocating or persisting a raw transaction.",
        observed: {
          droppedClientResponseAfterDurableJobCreate: true,
          workerRestartedWithDatabaseReopened: true,
          jobId: retriedJob.jobId,
          operationId,
          concurrentRetryJobIds: [retriedJob.jobId, concurrentRetriedJob.jobId],
          modelInvocations: modelCalls,
          changedJobInputHttpStatus: changedInputResponse.status,
          signedRequestHash: submitted.requestHash,
          signer: agent.address,
          relayer: relayer.address,
          transactionHash: receipt.transactionHash,
          blockNumber: receipt.blockNumber.toString(),
          blockHash: receipt.blockHash,
          receiptStatus: receipt.status,
          decisionEvent: paymentLog.eventName,
          eventRequestHash: paymentLog.args.requestHash,
          recipient: paymentLog.args.payout,
          amountBaseUnits: paymentLog.args.amount.toString(),
          vaultBalanceBeforeBaseUnits: vaultBalanceBefore.toString(),
          vaultBalanceAfterBaseUnits: (
            await client.getBalance({ address: vault })
          ).toString(),
          recipientBalanceAfterBaseUnits: (
            await client.getBalance({ address: vendor.address })
          ).toString(),
          exactPaymentRetry: {
            status: paymentRetryBody.status,
            transactionHash: paymentRetryBody.transactionHash,
          },
          relayerRestartAfterBroadcast: {
            status: recoveredRelay.status,
            transactionHash: recoveredRelay.transactionHash,
            lostRpcBroadcastResponses: rpcProxy.lostBroadcastResponseCount,
          },
          oneUnresolvedRelayerNonce: {
            concurrentOperationHttpStatus: blockedConcurrentPayment.status,
            operatorMessage: blockedConcurrentPaymentBody.error,
            operationRemainsSigned:
              blockedAlternateOperation.status === "signed",
            statusDetail: blockedAlternateOperation.status_detail,
            nonceAllocated: blockedAlternateOperation.relayer_nonce !== null,
            rawTransactionPersisted:
              blockedAlternateOperation.signed_raw_tx !== null,
            statusDetailClearedAfterRetry:
              reconciledAlternateOperation.status_detail === null,
          },
          changedAmountHttpStatus: changedAmountPayment.status,
          canonicalJobStatus: jobStatus.status,
          paymentOperationCount: Number(operations.count),
          operationTransactionCount: Number(transactions.count),
          successfulPaymentOperationCount: Number(successfulOperations.count),
          insufficientGas: {
            httpStatus: insufficientGasResponse.status,
            operationStatus: insufficientGasOperation.status,
            signaturePersisted: Boolean(insufficientGasOperation.signature),
            relayerNonceAllocated:
              insufficientGasOperation.relayer_nonce !== null,
            rawTransactionPersisted:
              insufficientGasOperation.signed_raw_tx !== null,
          },
          stalePolicy: {
            status: stalePolicyStatus.status,
            requestHash: stalePolicySubmitted.requestHash,
            transactionHash: stalePolicyReceipt.transactionHash,
            decisionEvent: stalePolicyEvent.eventName,
            reasonCode: stalePolicyEvent.args.reasonCode,
          },
          ownerRouteRejections: {
            unauthorizedStatus: unauthorizedPayment.status,
            unauthorizedOperationCreated: Boolean(
              await dbGet(
                "SELECT 1 FROM payment_operations WHERE operation_id=?",
                unauthorizedOperationId,
              ),
            ),
            malformedStatus: malformedPayment.status,
            malformedOperationCreated: Boolean(
              await dbGet(
                "SELECT 1 FROM payment_operations WHERE operation_id=?",
                malformedOperationId,
              ),
            ),
            unauthorizedSignerStatus: unauthorizedSignerCall.status,
          },
          callerAuthorityOverrideIgnored: {
            suppliedChainId: 1,
            suppliedVault: zeroAddress,
            acceptedPaymentChainId: rpcChain.id,
            acceptedPaymentVault: vault,
          },
          alternateAddress: {
            recipientPreservedInSignedIntent:
              JSON.parse(
                alternateAddressOperation.intent_json,
              ).proposedRecipient.toLowerCase() ===
              alternateRecipient.toLowerCase(),
            status: alternateAddressStatus.status,
            transactionHash: alternateAddressReceipt.transactionHash,
            decisionEvent: alternateAddressDenial.eventName,
            reasonCode: alternateAddressDenial.args.reasonCode,
            vendorBalanceAfterBaseUnits: (
              await client.getBalance({ address: vendor.address })
            ).toString(),
            alternateRecipientBalanceAfterBaseUnits: (
              await client.getBalance({ address: alternateRecipient })
            ).toString(),
            vaultBalanceAfterBaseUnits: (
              await client.getBalance({ address: vault })
            ).toString(),
          },
          signaturePersisted: Boolean(operation.signature),
        },
        artifactRefs: ["tests/integration/jobs-native-payments.test.mjs"],
        liveMeTransactionsSubmitted: [],
      };
      // Committed evidence is rewritten only when asked for, so ordinary test
      // runs (locally and in CI) leave the working tree unchanged.
      if (process.env.GUARDIAN_RECORD_EVIDENCE === "1")
        writeFileSync(
          join(repositoryRoot, "evidence", "acceptance", "JOB-01.json"),
          `${JSON.stringify(evidence, null, 2)}\n`,
        );
    } finally {
      await stop(webServer);
      if (relayerProxy) {
        relayerProxy.closeAllConnections();
        await new Promise((resolvePromise) =>
          relayerProxy.close(resolvePromise),
        );
      }
      await stop(relayerWorker);
      if (rpcProxy) {
        rpcProxy.server.closeAllConnections();
        await new Promise((resolvePromise) =>
          rpcProxy.server.close(resolvePromise),
        );
      }
      await stop(signerWorker);
      if (jobsServer) {
        jobsServer.closeAllConnections();
        await new Promise((resolvePromise) => jobsServer.close(resolvePromise));
      }
      if (gatewayServer) {
        gatewayServer.closeAllConnections();
        await new Promise((resolvePromise) =>
          gatewayServer.close(resolvePromise),
        );
      }
      await stop(node);
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  },
);
