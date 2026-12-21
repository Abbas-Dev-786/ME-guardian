import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { createServer } from "node:http";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  decodeEventLog,
  getAddress,
  keccak256,
  stringToHex,
  zeroAddress,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import relayerWorker from "../../web/cloudflare/payment-relayer-worker.mjs";
import { signOwnerClaim } from "../../web/server/identity/claim-signer.mjs";
import { authorizeVaultAccess } from "../../web/server/vaults/access.mjs";
import { selectAgent } from "../../web/server/vaults/agents.mjs";
import * as v1 from "../../web/server/agents/v1.mjs";
import { supplierStatus } from "../../web/server/agents/supplier-status.mjs";
import { vaultSummary } from "../../web/server/agents/vault-summary.mjs";
import {
  agentConnection,
  agentDisconnect,
  exchangePairing,
  ownerAttempt,
  ownerDecision,
  startPairing,
} from "../../web/server/mcp/pairing.mjs";
import { readPaymentReceipt } from "../../web/server/verification/payment-receipt.mjs";
import { createConnectionManager } from "guardian-agent-mcp/connection";
import { createGuardianAgent } from "guardian-agent-mcp/client";
import { createGuardianMcpServer } from "guardian-agent-mcp/mcp";
import { createPairingClient } from "guardian-agent-mcp/pairing";
import { createProfileStore } from "guardian-agent-mcp/profile";
import { createSecretStore } from "guardian-agent-mcp/secret-store";
import {
  account,
  deployRegistrySet,
  fund,
  startAnvil,
} from "../helpers/anvil.mjs";
import { openTestD1 } from "../helpers/d1.mjs";

register("../helpers/alias-hooks.mjs", import.meta.url);
const { resolveDecisionDeployment } =
  await import("../../web/server/verification/receipt.mjs");

// MCP login, phase 5 (plan/MCP-LOGIN.md): the demo acceptance story from an
// empty profile to logout, on a local chain.
//
// REAL: Anvil, the registry set, factory vault, passport enrollment of the
// agent signer, mandate and vault reads, local D1 (Wrangler), the pairing
// handlers (start, exchange, owner attempt and decision, connection,
// disconnect), the v1 payment/receipt/vault/supplier handlers, the payment
// relayer Worker, the guardian-agent-mcp stack (profile store in a temp
// directory, connection manager, pairing client, API client, MCP server and
// client over an in-memory transport), all over a local HTTP server. The
// agent signer is a key the MCP stack generates itself at login.
//
// FAKED, and only this: (1) the owner's browser wallet sign-in. The owner
// session is a row in `owner_sessions`, as in the other integration tests;
// everything the decision handler checks about it (session, origin, vault
// ownership, the single active mandate, the selected agent) is read for real.
// (2) The OS credential store: the memory secret store, shared by the "before"
// and "after restart" stacks as the OS keychain would be. (3) The private jobs
// Worker and its model: a map from invoice text to a canned model result.
// (4) The pairing handlers' clock moves 5.5 s per exchange poll so that the
// real slow-down rule (polling faster than every 5 s) is not hit while the
// connection manager polls on a short test timer.
const issuerKey = `0x${"09".repeat(32)}`;
const relayerKey = `0x${"07".repeat(32)}`;
const relayerToken = "r".repeat(48);
const jobsToken = "j".repeat(48);
const CHAIN_ID = 31337;

const has = (command) => {
  const run = spawnSync(command, ["--version"], { stdio: "ignore" });
  return !run.error && run.status === 0;
};
const skip = !has("anvil")
  ? "anvil is not installed"
  : !has("forge")
    ? "forge is not installed"
    : !existsSync("contracts/out/GuardianVault.sol/GuardianVault.json")
      ? "contracts are not built (run forge build --root contracts)"
      : false;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

async function until(
  label,
  check,
  { timeoutMs = 30_000, intervalMs = 50 } = {},
) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${label}`);
    await delay(intervalMs);
  }
}

test(
  "MCP login: pair, read, pay once, verify, deny, hold, restart, retry, log out and lose the mandate",
  { skip, timeout: 600_000 },
  async (t) => {
    const anvil = await startAnvil(t, { args: ["--base-fee", "1"] });
    const { client } = anvil;
    const [admin, owner] = ["1", "2"].map(account);
    const payout = account("8");
    const stranger = account("9");
    const relayer = privateKeyToAccount(relayerKey);
    await fund(client, [admin, owner, relayer]);
    const set = await deployRegistrySet(anvil, admin);
    const issuer = privateKeyToAccount(issuerKey);
    const send = async (signer, address, name, functionName, args, value) => {
      const hash = await set.wallet(signer).writeContract({
        address,
        abi: set.artifacts[name].abi,
        functionName,
        args,
        value,
      });
      return client.waitForTransactionReceipt({ hash });
    };
    await send(
      admin,
      set.identity,
      "IdentityAttestationRegistry",
      "rotateIssuer",
      [
        keccak256(stringToHex("Guardian Phase 1 testnet attester")),
        issuer.address,
      ],
    );

    const { db } = await openTestD1(t);
    const platformJson = JSON.stringify(set.manifest);
    const relayerEnv = {
      GUARDIAN_IDENTITY_DB: db,
      EXPECTED_EVM_CHAIN_ID: String(CHAIN_ID),
      EVM_RPC_URL: anvil.url,
      GUARDIAN_PLATFORM_JSON: platformJson,
      GUARDIAN_RELAYER_PRIVATE_KEY: relayerKey,
      // Held payments cost more gas than plain ones.
      GUARDIAN_RELAYER_GAS_LIMIT: "700000",
      GUARDIAN_RELAYER_SERVICE_TOKEN: relayerToken,
      GUARDIAN_RELAYER_TENANT_DAILY_WEI: "9000000000000000",
      GUARDIAN_RELAYER_GLOBAL_DAILY_WEI: "9000000000000000",
    };
    // Stand-in for the private jobs Worker and its model: the invoice text
    // selects a canned model result.
    const jobs = new Map();
    const modelResults = new Map();
    const jobsBinding = {
      fetch: async (url, init) => {
        assert.equal(init.headers.authorization, `Bearer ${jobsToken}`);
        const input = JSON.parse(init.body);
        if (input.action === "create") {
          const key = `${input.owner}|${input.vault}|${input.operationId}`;
          if (!jobs.has(key)) {
            const text = input.proposalInput?.documentText;
            assert.ok(
              modelResults.has(text),
              `no canned model result: ${text}`,
            );
            jobs.set(key, {
              jobId: randomUUID(),
              owner: input.owner,
              chainId: input.chainId,
              vault: input.vault,
              operationId: input.operationId,
              status: "proposal-ready",
              proposal: modelResults.get(text),
              createdAt: Date.now(),
              updatedAt: Date.now(),
            });
          }
          return Response.json(jobs.get(key));
        }
        if (input.action === "get") {
          const job = [...jobs.values()].find(
            (j) =>
              j.jobId === input.jobId &&
              j.owner === input.owner &&
              j.vault === input.vault,
          );
          return Response.json(job || null);
        }
        return Response.json({ error: "unknown" }, { status: 400 });
      },
    };
    const appEnv = {
      GUARDIAN_IDENTITY_DB: db,
      GUARDIAN_PLATFORM_JSON: platformJson,
      GUARDIAN_MCP_PAIRING: "enabled",
      GUARDIAN_PAYMENT_MAX_BASE_UNITS: "1000000",
      GUARDIAN_RELAYER_SERVICE_TOKEN: relayerToken,
      GUARDIAN_RELAYER: {
        fetch: (url, init) =>
          relayerWorker.fetch(new Request(url, init), relayerEnv),
      },
      GUARDIAN_JOBS: jobsBinding,
      GUARDIAN_JOBS_SERVICE_TOKEN: jobsToken,
    };
    const config = {
      origin: "",
      rpcUrl: anvil.url,
      chainId: CHAIN_ID,
      confirmations: 1,
    };

    // The owner's factory vault: funded, capped, with one approved supplier.
    const vault = getAddress(await set.createVault(owner, 1));
    await send(owner, vault, "GuardianVault", "depositNative", [], 10_000_000n);
    await send(owner, vault, "GuardianVault", "setSpendingCaps", [
      100_000n,
      1_000_000n,
    ]);
    const payeeId = keccak256(stringToHex("mcp-login-supplier"));
    const block = await client.getBlock({ blockTag: "latest" });
    await send(owner, vault, "GuardianVault", "approvePayee", [
      payeeId,
      payout.address,
      keccak256(stringToHex("mcp-login-proof")),
      0n,
      block.timestamp + 3600n,
    ]);
    const vaultBalance = () => client.getBalance({ address: vault });
    const payoutBalance = () => client.getBalance({ address: payout.address });
    const strangerBalance = () =>
      client.getBalance({ address: stranger.address });

    // FAKED owner session (the wallet sign-in), a real D1 row.
    const ownerCookie = randomBytes(32).toString("base64url");
    await db
      .prepare(
        "INSERT INTO owner_sessions (token_hash,address,expires_at,challenge_id,verified_at) VALUES (?,?,?,?,0)",
      )
      .bind(sha256(ownerCookie), owner.address, Date.now() + 3_600_000, "c")
      .run();
    // The vault is discovered the way an owner page visit does it.
    const discoverable = new Request(
      "https://guardian.example/api/owner/vault",
      {
        headers: {
          cookie: `guardian_session=${ownerCookie}`,
          "x-guardian-vault": vault,
        },
      },
    );
    await authorizeVaultAccess({
      request: discoverable,
      state: { env: appEnv },
      config: { ...config, origin: "https://guardian.example" },
      client,
      discoverInterval: 0,
      vault,
    });

    // The owner enrolls the signer a pairing attempt names, on chain.
    async function enroll(signer) {
      const lookup = async () => {
        const latest = await client.getBlock({ blockTag: "latest" });
        const checkedAt = new Date(
          (Number(latest.timestamp) - 1) * 1000,
        ).toISOString();
        const privateEvidence = { checkedAt, record: "test" };
        return {
          status: "associated",
          checkedAt,
          evidenceDigest: sha256(JSON.stringify(privateEvidence)),
          privateEvidence,
        };
      };
      const signed = await signOwnerClaim({
        env: {
          EXPECTED_EVM_CHAIN_ID: String(CHAIN_ID),
          EVM_RPC_URL: anvil.url,
          GUARDIAN_PLATFORM_JSON: platformJson,
          GUARDIAN_ISSUER_PRIVATE_KEY: issuerKey,
        },
        client,
        lookup,
        input: {
          owner: owner.address,
          vault,
          network: "testnet",
          layer: "hub",
        },
      });
      const latest = await client.getBlock({ blockTag: "latest" });
      const receipt = await send(
        owner,
        set.passport,
        "AgentPassportRegistry",
        "enroll",
        [
          vault,
          signer,
          latest.timestamp + 86400n,
          0n,
          {
            ...signed.claim,
            epoch: BigInt(signed.claim.epoch),
            checkedAt: BigInt(signed.claim.checkedAt),
            issuedAt: BigInt(signed.claim.issuedAt),
            expiresAt: BigInt(signed.claim.expiresAt),
            nonce: BigInt(signed.claim.nonce),
          },
          signed.signature,
        ],
      );
      const event = receipt.logs
        .map((log) => {
          try {
            return decodeEventLog({
              abi: set.artifacts.AgentPassportRegistry.abi,
              ...log,
            });
          } catch {
            return null;
          }
        })
        .find((e) => e?.eventName === "AgentRegistered");
      const agentId = event.args.agentId.toString();
      await selectAgent(db, CHAIN_ID, vault, {
        agentId,
        signer,
        enrolledBlock: 1,
      });
      return agentId;
    }

    // ---- the local HTTP harness over the real handlers --------------------
    const verify = async (hash) => {
      const deployment = await resolveDecisionDeployment(
        client,
        config,
        hash,
        {
          chainId: CHAIN_ID,
          identityRegistry: set.identity,
          passportRegistry: set.passport,
          vault: zeroAddress,
        },
        { GUARDIAN_PLATFORM_JSON: platformJson },
      );
      return readPaymentReceipt(client, deployment, hash, 1);
    };
    const pairingRoutes = {
      "/api/mcp/pair/start": startPairing,
      "/api/mcp/pair/exchange": exchangePairing,
      "/api/owner/mcp/attempt": ownerAttempt,
      "/api/owner/mcp/decision": ownerDecision,
    };
    let skew = 0;
    let caller = 0;
    const served = [];
    const server = createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        try {
          caller += 1;
          const url = new URL(req.url, config.origin);
          const path = url.pathname;
          const body = Buffer.concat(chunks);
          const request = new Request(url, {
            method: req.method,
            headers: {
              ...req.headers,
              // Each call from its own network: this test measures the
              // credential and pairing rules, not the per-network limiter.
              "cf-connecting-ip": `10.9.${caller >> 8}.${caller & 255}`,
            },
            body: body.length ? body : undefined,
          });
          const context = { request, env: appEnv, config, client };
          let match;
          let response;
          if (pairingRoutes[path]) {
            if (path === "/api/mcp/pair/exchange") skew += 5500;
            response = await pairingRoutes[path]({
              ...context,
              now: Date.now() + skew,
            });
          } else if (path === "/api/v1/agent/connection")
            response = await agentConnection(context);
          else if (path === "/api/v1/agent/disconnect")
            response = await agentDisconnect(context);
          else if (path === "/api/v1/agent/vault")
            response = await vaultSummary(context);
          else if ((match = path.match(/^\/api\/v1\/agent\/suppliers\/(.+)$/)))
            response = await supplierStatus(context, match[1]);
          else if (path === "/api/v1/agent/payment-requests")
            response = await v1.paymentRequest(context);
          else if (path === "/api/v1/agent/payment-signatures")
            response = await v1.paymentSignature(context);
          else if (path === "/api/v1/agent/pending-signatures")
            response = await v1.pendingSignatures(context);
          else if ((match = path.match(/^\/api\/v1\/agent\/payments\/(.+)$/)))
            response = await v1.paymentStatus(context, match[1]);
          else if ((match = path.match(/^\/api\/v1\/agent\/receipts\/(.+)$/)))
            response = await v1.receipt(context, match[1], verify);
          else if (path === "/api/v1/agent/proposals")
            response = await v1.createProposal(context);
          else if ((match = path.match(/^\/api\/v1\/agent\/proposals\/(.+)$/)))
            response = await v1.getProposal(context, match[1]);
          else throw new Error(`Unexpected ${req.method} ${path}`);
          const text = await response.text();
          served.push({ method: req.method, path, status: response.status });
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
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    config.origin = origin;
    const servedTo = (path) => served.filter((s) => s.path === path).length;

    // The owner's browser, as far as these handlers see it.
    const ownerCall = async (path, { method = "GET", body } = {}) => {
      const response = await fetch(`${origin}${path}`, {
        method,
        headers: {
          cookie: `guardian_session=${ownerCookie}`,
          ...(method === "POST"
            ? { origin, "content-type": "application/json" }
            : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: response.status, json: await response.json() };
    };
    // The owner opens the link, compares code and signer, and approves.
    async function ownerApproves(login, scopes, days = 7) {
      const found = await ownerCall(
        `/api/owner/mcp/attempt?code=${encodeURIComponent(login.humanCode)}`,
      );
      assert.equal(found.status, 200, JSON.stringify(found.json));
      assert.equal(found.json.signer, login.signer);
      assert.equal(found.json.status, "pending");
      const decided = await ownerCall("/api/owner/mcp/decision", {
        method: "POST",
        body: {
          attemptId: found.json.attemptId,
          decision: "approve",
          vault,
          scopes,
          days,
        },
      });
      assert.equal(decided.status, 200, JSON.stringify(decided.json));
      assert.ok(!JSON.stringify(decided.json).includes("gak_"), "no token");
    }

    // ---- the agent's machine: temp profile dir and the MCP stack ----------
    const profileDir = mkdtempSync(join(tmpdir(), "guardian-mcp-login-"));
    t.after(() => rmSync(profileDir, { recursive: true, force: true }));
    // FAKED OS keychain. One instance for both stacks, so a "restart" keeps it.
    const secretStore = createSecretStore({ memoryOnly: true });
    const mcpStack = async () => {
      const profileStore = createProfileStore({
        origin,
        dir: profileDir,
        secretStore,
      });
      const connection = createConnectionManager({
        env: {},
        profileStore,
        pairing: createPairingClient({ origin, version: "it" }),
        // A short real timer; the server side clock is moved instead.
        sleep: (ms, signal) =>
          signal?.aborted ? Promise.resolve() : delay(300),
        createAgent: (options) =>
          createGuardianAgent({ ...options, sleep: () => delay(50) }),
      });
      const mcp = createGuardianMcpServer({
        connection,
        version: "it",
        proposalsDir: profileDir,
        paymentWait: { timeoutMs: 60_000, intervalMs: 100 },
      });
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await mcp.connect(serverSide);
      const mcpClient = new Client({ name: "it", version: "1.0.0" });
      await mcpClient.connect(clientSide);
      t.after(() => mcpClient.close());
      const tool = async (name, args = {}) => {
        const result = await mcpClient.callTool({ name, arguments: args });
        const body =
          result.structuredContent ?? JSON.parse(result.content[0].text);
        return { isError: Boolean(result.isError), ...body };
      };
      return { profileStore, connection, tool };
    };
    let stack = await mcpStack();

    const payment = ({
      invoiceReference,
      amount,
      recipient = payout.address,
      supplier = payeeId,
    }) => ({
      kind: "payment",
      payeeId: supplier,
      proposedRecipient: recipient,
      amount,
      currencyLabel: assetSymbol,
      purpose: `Pay ${invoiceReference}`,
      invoiceReference,
    });
    const prepare = async (tool, text, model) => {
      modelResults.set(text, model);
      const prepared = await tool("prepare_proposal", {
        documentText: text,
        supplierDisplayId: payeeId,
        operationId: randomUUID(),
      });
      assert.equal(prepared.isError, false, JSON.stringify(prepared));
      assert.equal(prepared.status, "proposal-ready");
      assert.ok(prepared.savedProposalId, JSON.stringify(prepared));
      return prepared.savedProposalId;
    };

    // The label the vault's asset has on this chain (vault_summary shows it).
    let assetSymbol;
    let agentId;
    let signer;
    let credential;
    let mandateId;

    await t.test(
      "signed out: nothing needs login until it is asked for",
      async () => {
        const { tool } = stack;
        const status = await tool("guardian_status");
        assert.equal(status.state, "signed_out");
        for (const [name, args] of [
          ["vault_summary", {}],
          ["request_payment", {}],
          [
            "prepare_proposal",
            { documentText: "x", supplierDisplayId: payeeId },
          ],
        ]) {
          const refused = await tool(name, args);
          assert.equal(refused.isError, true, name);
          assert.equal(refused.error, "login_required", name);
        }
        assert.deepEqual(readdirSync(profileDir), [], "no key or profile yet");
        assert.equal(servedTo("/api/mcp/pair/start"), 0);
      },
    );

    await t.test(
      "guardian_login -> owner approves -> the same session is connected",
      async () => {
        const { tool } = stack;
        const login = await tool("guardian_login", {
          scopes: ["status", "proposals", "payments"],
          deviceLabel: "Integration laptop",
        });
        assert.equal(login.isError, false, JSON.stringify(login));
        assert.equal(login.state, "pending");
        assert.match(login.humanCode, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
        assert.equal(
          login.verificationUrl.split("?")[0],
          `${origin}/connect/mcp`,
        );
        signer = login.signer;
        assert.equal(
          privateKeyToAccount(
            await secretStore.get(`${sha256(origin).slice(0, 32)}:agent-key`),
          ).address,
          signer,
          "the pairing signer is the locally generated key",
        );
        assert.equal((await tool("guardian_status")).state, "pending");

        // The owner would enroll this signer in the browser; here it is the real
        // on-chain enrollment, then the real owner decision.
        agentId = await enroll(signer);
        await ownerApproves(login, ["status", "proposals", "payments"]);

        const connected = await until("connected", async () => {
          const status = await tool("guardian_status");
          assert.notEqual(status.state, "expired", JSON.stringify(status));
          return status.state === "connected" ? status : null;
        });
        mandateId = connected.mandateId;
        assert.equal(mandateId, agentId);
        assert.equal(connected.vault, vault);
        assert.equal(connected.chainId, CHAIN_ID);
        assert.equal(connected.signer, signer);
        assert.deepEqual([...connected.scopes].sort(), [
          "payments",
          "proposals",
          "status",
        ]);
        assert.equal(connected.live.status, "active");
        assert.equal(servedTo("/api/mcp/pair/start"), 1);

        // The bearer token is stored (memory keychain) and written nowhere else.
        credential = await stack.profileStore.getSecret("credential");
        assert.match(credential, /^gak_[A-Za-z0-9_-]{43}$/);
        for (const name of readdirSync(profileDir)) {
          const file = join(profileDir, name);
          if (!/\.(json|lock)$/.test(name)) continue;
          assert.ok(!readFileSync(file, "utf8").includes(credential), name);
        }
      },
    );

    await t.test(
      "vault_summary and supplier_status read the chain",
      async () => {
        const { tool } = stack;
        const summary = await tool("vault_summary");
        assert.equal(summary.isError, false, JSON.stringify(summary));
        assert.equal(summary.vault, vault);
        assert.equal(summary.balance, String(await vaultBalance()));
        assert.equal(summary.balance, "10000000");
        assert.equal(summary.perPaymentCap, "100000");
        assert.equal(summary.dailyCap, "1000000");
        assert.equal(summary.spentToday, "0");
        assert.equal(summary.frozen, false);
        assert.equal(summary.reviewThreshold, null, "holds are off by default");
        assetSymbol = summary.asset.symbol;
        assert.equal(summary.mandate.mandateId, agentId);
        assert.equal(summary.mandate.signer, signer);
        assert.equal(summary.mandate.status, "active");
        const known = await tool("supplier_status", { displayId: payeeId });
        assert.equal(known.known, true);
        assert.equal(known.status, "active");
        assert.equal(known.approvedAddress, payout.address);
        const unknown = await tool("supplier_status", {
          displayId: keccak256(stringToHex("nobody")),
        });
        assert.equal(unknown.known, false);
        assert.equal(unknown.approvedAddress, null);
      },
    );

    const PAY = "0.00000000000003"; // 30 000 wei
    let paid;
    let paidProposal;
    await t.test(
      "a prepared proposal pays once, and the receipt verifies",
      async () => {
        const { tool } = stack;
        paidProposal = await prepare(
          tool,
          "Invoice INV-100",
          payment({
            invoiceReference: "INV-100",
            amount: PAY,
          }),
        );
        const vaultBefore = await vaultBalance();
        const payoutBefore = await payoutBalance();
        paid = await tool("request_payment", { proposalId: paidProposal });
        assert.equal(paid.isError, false, JSON.stringify(paid));
        assert.equal(paid.outcome, "confirmed", JSON.stringify(paid));
        assert.equal(paid.status, "confirmed-executed");
        assert.match(
          paid.verifierUrl,
          new RegExp(`^${origin}/verify/decisions/0x[0-9a-f]{64}$`),
        );
        assert.equal(vaultBefore - (await vaultBalance()), 30_000n);
        assert.equal((await payoutBalance()) - payoutBefore, 30_000n);

        const receipt = await tool("verify_receipt", {
          transactionHash: paid.transactionHash,
        });
        assert.equal(receipt.isError, false, JSON.stringify(receipt));
        assert.equal(receipt.decision, "PaymentExecuted");
        assert.equal(getAddress(receipt.transaction.to), vault);
        assert.equal(
          (await tool("payment_status", { operationId: paid.operationId }))
            .status,
          "confirmed-executed",
        );
        assert.equal((await tool("vault_summary")).spentToday, "30000");
      },
    );

    await t.test("retrying the same request never pays twice", async () => {
      const { tool } = stack;
      const vaultBefore = await vaultBalance();
      const again = await tool("request_payment", { proposalId: paidProposal });
      assert.equal(again.isError, false, JSON.stringify(again));
      assert.equal(again.operationId, paid.operationId, "the same operation");
      assert.equal(again.outcome, "confirmed");
      // With no proposal waiting there is nothing to start.
      const none = await tool("request_payment", {});
      assert.equal(none.error, "no_proposal");
      // The same invoice under a fresh operation ID is refused by Guardian.
      const duplicate = await tool("request_payment", {
        payeeId,
        recipient: payout.address,
        amount: PAY,
        purpose: "again",
        invoiceReference: " inv-100 ",
        operationId: randomUUID(),
      });
      assert.equal(duplicate.isError, true);
      assert.equal(
        duplicate.code,
        "DUPLICATE_INVOICE",
        JSON.stringify(duplicate),
      );
      assert.equal(duplicate.existingOperationId, paid.operationId);
      assert.equal(await vaultBalance(), vaultBefore, "the balance moved once");
      assert.equal(
        (
          await db
            .prepare(
              "SELECT count(*) AS n FROM payment_operations WHERE vault_address = ?",
            )
            .bind(vault.toLowerCase())
            .first()
        ).n,
        1,
        "one payment operation exists",
      );
    });

    await t.test(
      "a changed recipient is refused: locally in review, and by the vault when forced",
      async () => {
        const { tool } = stack;
        // The proposal path stops before anything is submitted.
        const changed = await prepare(
          tool,
          "Invoice INV-200",
          payment({
            invoiceReference: "INV-200",
            amount: PAY,
            recipient: stranger.address,
          }),
        );
        const reviewed = await tool("request_payment", { proposalId: changed });
        assert.equal(reviewed.status, "needs_review", JSON.stringify(reviewed));
        assert.ok(
          reviewed.reasons.some((r) => r.code === "recipient_mismatch"),
          JSON.stringify(reviewed.reasons),
        );
        // The manual form skips that review, so the vault itself must deny it.
        const vaultBefore = await vaultBalance();
        const strangerBefore = await strangerBalance();
        const denied = await tool("request_payment", {
          payeeId,
          recipient: stranger.address,
          amount: PAY,
          purpose: "changed recipient",
          invoiceReference: "INV-201",
          operationId: randomUUID(),
        });
        assert.equal(denied.outcome, "denied", JSON.stringify(denied));
        assert.equal(denied.status, "confirmed-denied");
        assert.equal(denied.fundsMoved, false);
        assert.equal(await vaultBalance(), vaultBefore);
        assert.equal(await strangerBalance(), strangerBefore);
      },
    );

    await t.test(
      "an amount at the review threshold is held for the owner",
      async (sub) => {
        const { tool } = stack;
        // Vault builds before the review threshold cannot hold payments.
        const supportsHolds = await client
          .readContract({
            address: vault,
            abi: set.artifacts.GuardianVault.abi,
            functionName: "reviewThreshold",
          })
          .then(
            () => true,
            () => false,
          );
        if (!supportsHolds) {
          sub.skip(
            "the deployed vault build has no review threshold, so it cannot hold",
          );
          return;
        }
        await send(owner, vault, "GuardianVault", "setReviewThreshold", [
          40_000n,
        ]);
        assert.equal((await tool("vault_summary")).reviewThreshold, "40000");
        const proposal = await prepare(
          tool,
          "Invoice INV-300",
          payment({
            invoiceReference: "INV-300",
            amount: "0.00000000000005", // 50 000 wei, within the per-payment cap
          }),
        );
        const vaultBefore = await vaultBalance();
        const held = await tool("request_payment", { proposalId: proposal });
        assert.equal(held.isError, false, JSON.stringify(held));
        assert.equal(held.status, "held", JSON.stringify(held));
        assert.equal(held.outcome, "held");
        assert.equal(held.fundsMoved, false);
        assert.equal(held.ownerReviewUrl, `${origin}/owner`);
        assert.equal(await vaultBalance(), vaultBefore, "a hold moves nothing");
        // Asking again checks the held operation; it is not paid or re-held.
        const again = await tool("request_payment", { proposalId: proposal });
        assert.equal(again.operationId, held.operationId);
        assert.equal(again.outcome, "held");
        assert.equal(await vaultBalance(), vaultBefore);
        await send(owner, vault, "GuardianVault", "setReviewThreshold", [0n]);
      },
    );

    await t.test(
      "restart: a new stack over the same profile needs no login",
      async () => {
        const starts = servedTo("/api/mcp/pair/start");
        stack = await mcpStack();
        const { tool } = stack;
        const status = await tool("guardian_status");
        assert.equal(status.state, "connected", JSON.stringify(status));
        assert.equal(status.live.status, "active");
        assert.equal((await tool("vault_summary")).vault, vault);
        // The saved proposal survived with its operation: still one payment.
        const vaultBefore = await vaultBalance();
        const again = await tool("request_payment", {
          proposalId: paidProposal,
        });
        assert.equal(again.operationId, paid.operationId);
        assert.equal(again.outcome, "confirmed");
        assert.equal(await vaultBalance(), vaultBefore);
        assert.equal(servedTo("/api/mcp/pair/start"), starts, "no new login");
        assert.equal(
          (
            await db
              .prepare(
                "SELECT count(*) AS n FROM agent_credentials WHERE revoked_at IS NULL",
              )
              .first()
          ).n,
          1,
        );
      },
    );

    await t.test(
      "logout revokes remotely and the next payment fails",
      async () => {
        const { tool } = stack;
        const out = await tool("guardian_logout");
        assert.equal(out.isError, false, JSON.stringify(out));
        assert.equal(out.remoteRevocation, "revoked");
        assert.equal((await tool("guardian_status")).state, "signed_out");
        // Locally: no connection, so no payment is attempted.
        const proposal = await tool("request_payment", {
          payeeId,
          recipient: payout.address,
          amount: PAY,
          purpose: "after logout",
          invoiceReference: "INV-400",
          operationId: randomUUID(),
        });
        assert.equal(proposal.isError, true);
        assert.equal(proposal.error, "login_required");
        // On the server: the old credential is dead, whatever the client does.
        const stale = createGuardianAgent({
          baseUrl: origin,
          chainId: CHAIN_ID,
          vault,
          credential,
          account: await stack.profileStore.getAccount(),
        });
        const before = await vaultBalance();
        await assert.rejects(
          stale.requestPayment({
            operationId: randomUUID(),
            payeeId,
            proposedRecipient: payout.address,
            amount: PAY,
            purpose: "stolen token",
            invoiceReference: "INV-401",
          }),
          (e) => e.status === 401,
        );
        assert.equal(await vaultBalance(), before);
        assert.equal(
          (await createPairingClient({ origin }).connection({ credential }))
            .status,
          "revoked",
        );
      },
    );

    // plan/ME-pass.md section 3: pair with status only, then upgrade in the
    // same session. Before the fix the exchange completed on the server but
    // the client reported "cancelled", deleted the new credential and kept a
    // "connected" profile with no credential.
    await t.test(
      "scope upgrade: status only, then payments in the same session, survives restart",
      async () => {
        const { tool } = stack;
        const activeCredentials = async () =>
          (
            await db
              .prepare(
                "SELECT count(*) AS n FROM agent_credentials WHERE revoked_at IS NULL AND vault_address = ?",
              )
              .bind(vault.toLowerCase())
              .first()
          ).n;
        const starts = servedTo("/api/mcp/pair/start");

        // Step 1: a clean profile paired with status only.
        assert.equal((await tool("guardian_status")).state, "signed_out");
        const first = await tool("guardian_login", { scopes: ["status"] });
        assert.equal(first.state, "pending", JSON.stringify(first));
        assert.equal(first.signer, signer);
        await ownerApproves(first, ["status"]);
        const basic = await until("connected with status", async () => {
          const status = await tool("guardian_status");
          return status.state === "connected" ? status : null;
        });
        assert.deepEqual(basic.scopes, ["status"]);
        assert.equal(basic.live.status, "active");
        const basicCredentialId = basic.credentialId;

        // Payments are not allowed yet, and nothing is submitted.
        const before = await vaultBalance();
        const early = await tool("request_payment", {
          payeeId,
          recipient: payout.address,
          amount: PAY,
          purpose: "before the upgrade",
          invoiceReference: "INV-600",
          operationId: randomUUID(),
        });
        assert.equal(early.isError, true);
        assert.equal(early.error, "scope_missing", JSON.stringify(early));
        assert.equal(await vaultBalance(), before);

        // Asking again for what is granted stays "already connected".
        const same = await tool("guardian_login", { scopes: ["status"] });
        assert.equal(same.state, "connected", JSON.stringify(same));
        assert.equal(same.message, "Already connected.");
        assert.equal(servedTo("/api/mcp/pair/start"), starts + 1);

        // Step 2: the upgrade needs a fresh owner decision.
        const upgrade = await tool("guardian_login", {
          scopes: ["status", "payments"],
        });
        assert.equal(upgrade.state, "pending", JSON.stringify(upgrade));
        assert.equal(upgrade.signer, signer, "the same signer");
        assert.notEqual(upgrade.humanCode, first.humanCode);
        // The old access keeps working while the owner decides.
        const waiting = await tool("guardian_status");
        assert.equal(waiting.state, "connected", JSON.stringify(waiting));
        assert.deepEqual(waiting.scopes, ["status"]);
        assert.equal(waiting.pendingUpgrade.humanCode, upgrade.humanCode);
        assert.equal((await tool("vault_summary")).isError, false);

        await ownerApproves(upgrade, ["status", "payments"]);
        const outcome = await stack.connection.waitForLogin();
        assert.equal(outcome.state, "connected", JSON.stringify(outcome));
        const both = await tool("guardian_status");
        assert.equal(both.state, "connected", JSON.stringify(both));
        assert.deepEqual([...both.scopes].sort(), ["payments", "status"]);
        assert.notEqual(both.credentialId, basicCredentialId);
        assert.equal(both.signer, signer);
        assert.equal(both.live.status, "active");
        assert.deepEqual([...both.live.scopes].sort(), ["payments", "status"]);
        assert.equal(both.pendingUpgrade, undefined);
        assert.match(
          await stack.profileStore.getSecret("credential"),
          /^gak_[A-Za-z0-9_-]{43}$/,
        );
        assert.equal(
          await activeCredentials(),
          1,
          "the replaced one is revoked",
        );

        // Restart: exactly the granted scopes and the same signer.
        stack = await mcpStack();
        const restarted = await stack.tool("guardian_status");
        assert.equal(restarted.state, "connected", JSON.stringify(restarted));
        assert.deepEqual([...restarted.scopes].sort(), ["payments", "status"]);
        assert.equal(restarted.signer, signer);
        assert.equal(restarted.credentialId, both.credentialId);
        assert.equal(restarted.live.status, "active");
        const again = await stack.tool("guardian_login", {
          scopes: ["status", "payments"],
        });
        assert.equal(
          again.message,
          "Already connected.",
          JSON.stringify(again),
        );
        assert.equal(servedTo("/api/mcp/pair/start"), starts + 2);

        // Recovery and restart submitted nothing; a payment works now.
        assert.equal(await vaultBalance(), before);
        const payoutBefore = await payoutBalance();
        const paidNow = await stack.tool("request_payment", {
          payeeId,
          recipient: payout.address,
          amount: PAY,
          purpose: "after the upgrade",
          invoiceReference: "INV-601",
          operationId: randomUUID(),
        });
        assert.equal(paidNow.isError, false, JSON.stringify(paidNow));
        assert.equal(paidNow.outcome, "confirmed", JSON.stringify(paidNow));
        assert.equal(before - (await vaultBalance()), 30_000n);
        assert.equal((await payoutBalance()) - payoutBefore, 30_000n);

        assert.equal(
          (await stack.tool("guardian_logout")).remoteRevocation,
          "revoked",
        );
        assert.equal(await activeCredentials(), 0);
      },
    );

    await t.test(
      "revoking the on-chain mandate makes the connection mandate_inactive",
      async () => {
        // Sign in again with the same kept signer (the mandate is still active).
        const { tool } = stack;
        const startsBefore = servedTo("/api/mcp/pair/start");
        const login = await tool("guardian_login", {
          scopes: ["status", "payments"],
        });
        assert.equal(login.state, "pending", JSON.stringify(login));
        assert.equal(login.signer, signer, "the signer key was kept");
        await ownerApproves(login, ["status", "payments"], 3);
        await until(
          "connected again",
          async () => (await tool("guardian_status")).state === "connected",
        );
        assert.equal(servedTo("/api/mcp/pair/start"), startsBefore + 1);

        await send(owner, set.passport, "AgentPassportRegistry", "revoke", [
          BigInt(agentId),
        ]);
        const status = await tool("guardian_status");
        assert.equal(status.state, "connected", JSON.stringify(status));
        assert.equal(status.live.status, "mandate_inactive");
        // Nothing can be paid or read through it.
        const before = await vaultBalance();
        const refused = await tool("request_payment", {
          payeeId,
          recipient: payout.address,
          amount: PAY,
          purpose: "after mandate revoke",
          invoiceReference: "INV-500",
          operationId: randomUUID(),
        });
        assert.equal(refused.isError, true, JSON.stringify(refused));
        assert.equal(refused.code, "mandate_inactive", JSON.stringify(refused));
        assert.equal(await vaultBalance(), before);
        // Logout still revokes this device's credential.
        assert.equal(
          (await tool("guardian_logout")).remoteRevocation,
          "revoked",
        );
      },
    );
  },
);
