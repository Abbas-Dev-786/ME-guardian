import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  getAddress,
  keccak256,
  recoverMessageAddress,
  recoverTypedDataAddress,
  stringToHex,
  zeroAddress,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { agentRequestMessage as serverMessage } from "../web/shared/agent-request.mjs";
import { agentRequestMessage as clientMessage } from "guardian-agent-mcp/request-message";
import { createGuardianAgent } from "guardian-agent-mcp/client";
import { paymentIntentTypes } from "../web/shared/typed-data.mjs";

const vault = "0x1111111111111111111111111111111111111111";
const payeeId = keccak256(stringToHex("supplier"));
const recipient = "0x2222222222222222222222222222222222222222";
const credential = `gak_${"a".repeat(43)}`;
const ownerOperation = "7a7a7a7a-1111-4222-8333-444455556666";

test("the client builds byte-identical request text to the server", () => {
  for (const input of [
    {
      chainId: 400,
      vault: vault.toLowerCase(),
      operationId: randomUUID().toUpperCase(),
      payeeId: payeeId.toUpperCase().replace("0X", "0x"),
      proposedRecipient: recipient,
      amount: "0.0001",
      purpose: 'Invoice "42"\nline two',
      invoiceReference: 'INV "0042" Ã¢Å“â€œ',
      issuedAt: 1797400000,
    },
    {
      chainId: 31337,
      vault,
      operationId: randomUUID(),
      payeeId,
      proposedRecipient: recipient.toLowerCase(),
      amount: "12",
      purpose: "ÃƒÂ¼nÃƒÂ¯code Ã¢Å“â€œ",
      issuedAt: 1,
    },
  ])
    assert.equal(clientMessage(input), serverMessage(input));
});

// A fake Guardian v1 API that checks what a real deployment would check about
// the client's requests: the credential, the request signature and the intent
// signature.
function fakeGuardian(agent, { tamper = null } = {}) {
  const seen = [];
  const operations = new Map();
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
    seen.push({
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization,
    });
    const send = (status, value) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (req.headers.authorization !== `Bearer ${credential}`)
      return send(401, {
        error: "A valid agent credential is required",
        code: "credential_invalid",
      });
    if (req.method === "POST" && req.url === "/api/v1/agent/payment-requests") {
      const signer = await recoverMessageAddress({
        message: serverMessage({ ...body, chainId: 400 }),
        signature: body.signature,
      });
      if (signer !== agent.address)
        return send(401, { error: "Invalid agent signature" });
      if (body.invoiceReference === "INV-DUP")
        return send(409, {
          error:
            "This invoice reference is already used for this supplier by operation 9b9b9b9b-1111-4222-8333-444455556666 (status: submitted).",
          code: "DUPLICATE_INVOICE",
          existingOperationId: "9b9b9b9b-1111-4222-8333-444455556666",
          existingStatus: "submitted",
        });
      const message = {
        agentId: "9",
        agentSigner: agent.address,
        asset: zeroAddress,
        payeeId: body.payeeId,
        payeeVersion: "1",
        proposedRecipient: getAddress(body.proposedRecipient),
        amount: "100000000000000",
        nonce: "5",
        deadline: String(Math.floor(Date.now() / 1000) + 300),
        policyVersion: "1",
        purposeHash: keccak256(stringToHex(body.purpose)),
        ...(tamper || {}),
      };
      const requestHash = keccak256(stringToHex(body.operationId));
      operations.set(requestHash, { operationId: body.operationId, message });
      return send(202, {
        operationId: body.operationId,
        status: "awaiting-agent-signature",
        requestHash,
        typedData: {
          domain: {
            name: "GuardianVault",
            version: "1",
            chainId: 400,
            verifyingContract: getAddress(body.vault),
          },
          types: paymentIntentTypes,
          primaryType: "PaymentIntent",
          message,
        },
      });
    }
    if (
      req.method === "POST" &&
      req.url === "/api/v1/agent/payment-signatures"
    ) {
      const op = operations.get(body.requestHash);
      const message = { ...op.message };
      for (const key of [
        "agentId",
        "payeeVersion",
        "amount",
        "nonce",
        "deadline",
        "policyVersion",
      ])
        message[key] = BigInt(message[key]);
      const signer = await recoverTypedDataAddress({
        domain: {
          name: "GuardianVault",
          version: "1",
          chainId: 400,
          verifyingContract: getAddress(vault),
        },
        types: paymentIntentTypes,
        primaryType: "PaymentIntent",
        message,
        signature: body.signature,
      });
      if (signer !== agent.address) return send(403, { error: "Wrong key" });
      op.status = "submitted";
      return send(200, {
        operationId: op.operationId,
        status: "submitted",
        transactionHash: `0x${"ab".repeat(32)}`,
      });
    }
    if (
      req.method === "GET" &&
      req.url === "/api/v1/agent/pending-signatures"
    ) {
      // One payment the owner prepared in the console.
      const pending = {
        payeeId,
        proposedRecipient: recipient,
        amount: "0.0001",
        purpose: "Owner invoice 7",
      };
      const message = {
        agentId: "9",
        agentSigner: agent.address,
        asset: zeroAddress,
        payeeId,
        payeeVersion: "1",
        proposedRecipient: getAddress(recipient),
        amount: "100000000000000",
        nonce: "6",
        deadline: String(Math.floor(Date.now() / 1000) + 300),
        policyVersion: "1",
        purposeHash: keccak256(stringToHex(pending.purpose)),
        ...(tamper || {}),
      };
      const requestHash = keccak256(stringToHex(ownerOperation));
      operations.set(requestHash, { operationId: ownerOperation, message });
      return send(200, {
        requests: [
          {
            operationId: ownerOperation,
            status: "awaiting-agent-signature",
            requestHash,
            payment: pending,
            expiresAt: new Date(Number(message.deadline) * 1000).toISOString(),
            typedData: {
              domain: {
                name: "GuardianVault",
                version: "1",
                chainId: 400,
                verifyingContract: getAddress(vault),
              },
              types: paymentIntentTypes,
              primaryType: "PaymentIntent",
              message,
            },
          },
        ],
      });
    }
    const payment = req.url.match(
      /^\/api\/v1\/agent\/payments\/([0-9a-f-]{36})$/,
    );
    if (req.method === "GET" && payment)
      return send(200, {
        operationId: payment[1],
        status: "confirmed-executed",
        transactionHash: `0x${"ab".repeat(32)}`,
      });
    if (req.method === "GET" && req.url.startsWith("/api/v1/agent/receipts/"))
      return send(200, {
        status: "confirmed-executed",
        decision: "PaymentExecuted",
        transaction: { to: getAddress(vault) },
      });
    if (req.method === "POST" && req.url === "/api/v1/agent/proposals")
      return send(202, {
        jobId: "11111111-1111-4111-8111-111111111111",
        operationId: body.operationId,
        status: "processing",
      });
    if (req.method === "GET" && req.url.startsWith("/api/v1/agent/proposals/"))
      return send(200, {
        jobId: "11111111-1111-4111-8111-111111111111",
        status: "proposal-ready",
        proposal: { payeeId, amount: "0.0001", purpose: "Invoice 42" },
      });
    if (req.method === "GET" && req.url === "/api/v1/agent/vault")
      return send(200, {
        vault: getAddress(vault),
        chainId: 400,
        asset: { symbol: "MEC", decimals: 18 },
        frozen: false,
        balance: "1000000000000000000",
        perPaymentCap: "500000000000000000",
        dailyCap: "900000000000000000",
        spentToday: "0",
        dailyResetsAt: null,
        reviewThreshold: null,
        mandate: {
          mandateId: "2",
          agentId: "9",
          signer: agent.address,
          expiresAt: null,
          status: "active",
        },
      });
    const supplier = req.url.match(
      /^\/api\/v1\/agent\/suppliers\/(0x[0-9a-f]{64})$/,
    );
    if (req.method === "GET" && supplier)
      return send(200, {
        displayId: supplier[1],
        known: supplier[1] === payeeId,
        status: supplier[1] === payeeId ? "active" : "unknown",
        approvedAddress: supplier[1] === payeeId ? recipient : null,
        version: supplier[1] === payeeId ? 1 : null,
      });
    return send(404, { error: "Not found", code: "not_found" });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        seen,
        close: () => server.close(),
      }),
    ),
  );
}

test("the client refuses to sign an intent that differs from its request", async (t) => {
  const account = privateKeyToAccount(generatePrivateKey());
  for (const [tamper, problem] of [
    [{ amount: "999" }, /amount/],
    [
      { proposedRecipient: "0x3333333333333333333333333333333333333333" },
      /recipient/,
    ],
    [
      { agentSigner: "0x3333333333333333333333333333333333333333" },
      /agent key/,
    ],
    [{ asset: "0x4444444444444444444444444444444444444444" }, /asset/],
    [{ purposeHash: keccak256(stringToHex("something else")) }, /purpose/],
    [{ deadline: String(Math.floor(Date.now() / 1000) + 86_400) }, /deadline/],
    [{ deadline: String(Math.floor(Date.now() / 1000) - 7_200) }, /deadline/],
  ]) {
    const guardian = await fakeGuardian(account, { tamper });
    t.after(guardian.close);
    const agent = createGuardianAgent({
      baseUrl: guardian.url,
      vault,
      credential,
      account,
    });
    await assert.rejects(
      agent.requestPayment({
        operationId: randomUUID(),
        payeeId,
        proposedRecipient: recipient,
        amount: "0.0001",
        purpose: "x",
        invoiceReference: "INV-1",
      }),
      problem,
    );
    // The same checks guard a payment the owner prepared.
    await assert.rejects(
      agent.confirmPendingSignature(ownerOperation),
      problem,
    );
    assert.ok(
      !guardian.seen.some((r) => r.url.endsWith("/payment-signatures")),
      "nothing was signed or sent",
    );
  }
  assert.throws(
    () =>
      createGuardianAgent({
        baseUrl: "http://guardian.example",
        vault,
        credential,
        account,
      }),
    /https/,
  );
  assert.throws(
    () =>
      createGuardianAgent({
        baseUrl: "https://g.example",
        vault,
        credential: "x",
        account,
      }),
    /credential/,
  );
});

test(
  "the MCP server runs over stdio with the agent's key and exposes only agent tools",
  { timeout: 60000 },
  async (t) => {
    const key = generatePrivateKey();
    const account = privateKeyToAccount(key);
    const guardian = await fakeGuardian(account);
    t.after(guardian.close);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["packages/guardian-agent-mcp/src/cli.mjs"],
      env: {
        PATH: process.env.PATH || "",
        SYSTEMROOT: process.env.SYSTEMROOT || "",
        GUARDIAN_URL: guardian.url,
        GUARDIAN_VAULT: vault,
        GUARDIAN_CREDENTIAL: credential,
        GUARDIAN_AGENT_KEY: key,
      },
      stderr: "pipe",
    });
    const client = new Client({ name: "guardian-test", version: "1.0.0" });
    await client.connect(transport);
    t.after(() => client.close());

    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), [
      "confirm_pending_payment",
      "guardian_login",
      "guardian_logout",
      "guardian_status",
      "list_pending_payments",
      "payment_status",
      "prepare_proposal",
      "request_payment",
      "supplier_status",
      "vault_summary",
      "verify_receipt",
    ]);
    for (const tool of tools)
      assert.doesNotMatch(
        JSON.stringify(tool),
        new RegExp(key.slice(2)),
        "no tool exposes the key",
      );

    const operationId = randomUUID();
    const paid = await client.callTool({
      name: "request_payment",
      arguments: {
        payeeId,
        recipient,
        amount: "0.0001",
        purpose: "Invoice 42",
        invoiceReference: "INV-42",
        operationId,
      },
    });
    assert.equal(paid.isError, undefined, JSON.stringify(paid.content));
    assert.equal(paid.structuredContent.status, "confirmed-executed");
    assert.equal(paid.structuredContent.operationId, operationId);
    assert.ok(
      guardian.seen.every((r) => r.authorization === `Bearer ${credential}`),
    );
    assert.deepEqual(
      guardian.seen.map(
        (r) => `${r.method} ${r.url.replace(/[0-9a-f-]{36}$/, "<id>")}`,
      ),
      [
        "POST /api/v1/agent/payment-requests",
        "POST /api/v1/agent/payment-signatures",
        "GET /api/v1/agent/payments/<id>",
      ],
    );

    // A payment the owner prepared: the agent lists it and confirms it.
    const listed = await client.callTool({
      name: "list_pending_payments",
      arguments: {},
    });
    assert.deepEqual(listed.structuredContent.requests, [
      {
        operationId: ownerOperation,
        payeeId,
        proposedRecipient: recipient,
        amount: "0.0001",
        purpose: "Owner invoice 7",
        expiresAt: listed.structuredContent.requests[0].expiresAt,
      },
    ]);
    const confirmed = await client.callTool({
      name: "confirm_pending_payment",
      arguments: { operationId: ownerOperation },
    });
    assert.equal(
      confirmed.isError,
      undefined,
      JSON.stringify(confirmed.content),
    );
    assert.equal(confirmed.structuredContent.status, "confirmed-executed");

    const status = await client.callTool({
      name: "payment_status",
      arguments: { operationId },
    });
    assert.equal(status.structuredContent.status, "confirmed-executed");
    const receipt = await client.callTool({
      name: "verify_receipt",
      arguments: { transactionHash: `0x${"ab".repeat(32)}` },
    });
    assert.equal(receipt.structuredContent.decision, "PaymentExecuted");
    const proposal = await client.callTool({
      name: "prepare_proposal",
      arguments: {
        documentText: "Invoice 42: 0.0001 MEC",
        supplierDisplayId: payeeId,
      },
    });
    assert.equal(proposal.structuredContent.status, "proposal-ready");
    // A supplier name instead of the 0x payee ID is refused before any call.
    const byName = await client.callTool({
      name: "prepare_proposal",
      arguments: { documentText: "Invoice 42", supplierDisplayId: "ACME" },
    });
    assert.equal(byName.isError, true);

    // Bad input is refused by the tool schema, and API errors come back as tool errors.
    const invalid = await client.callTool({
      name: "request_payment",
      arguments: { payeeId: "0x12", recipient, amount: "1", purpose: "x" },
    });
    assert.equal(invalid.isError, true);
    // A payment without an operationId is refused, so a retry can never pay twice.
    const noId = await client.callTool({
      name: "request_payment",
      arguments: {
        payeeId,
        recipient,
        amount: "0.0001",
        purpose: "Invoice 42",
        invoiceReference: "INV-42",
      },
    });
    assert.equal(noId.isError, true);
    assert.match(JSON.stringify(noId.content), /operationId/);
    // So is one without an invoice reference.
    const noReference = await client.callTool({
      name: "request_payment",
      arguments: {
        payeeId,
        recipient,
        amount: "0.0001",
        purpose: "Invoice 42",
        operationId: randomUUID(),
      },
    });
    assert.equal(noReference.isError, true);
    assert.match(JSON.stringify(noReference.content), /invoiceReference/);
    // A duplicate invoice names the payment that already holds it.
    const duplicate = await client.callTool({
      name: "request_payment",
      arguments: {
        payeeId,
        recipient,
        amount: "0.0001",
        purpose: "Invoice 42",
        invoiceReference: "INV-DUP",
        operationId: randomUUID(),
      },
    });
    assert.equal(duplicate.isError, true);
    const duplicateError = JSON.parse(duplicate.content[0].text);
    assert.equal(duplicateError.code, "DUPLICATE_INVOICE");
    assert.equal(duplicateError.status, 409);
    assert.equal(
      duplicateError.existingOperationId,
      "9b9b9b9b-1111-4222-8333-444455556666",
    );
    assert.equal(duplicateError.existingStatus, "submitted");
    const missing = await client.callTool({
      name: "payment_status",
      arguments: { operationId: randomUUID() },
    });
    assert.equal(missing.isError, undefined);
  },
);

test("the MCP server refuses to start without its configuration", async () => {
  const { spawnSync } = await import("node:child_process");
  const run = spawnSync(
    process.execPath,
    ["packages/guardian-agent-mcp/src/cli.mjs"],
    {
      env: { PATH: process.env.PATH || "", GUARDIAN_URL: "https://g.example" },
      encoding: "utf8",
      timeout: 20000,
    },
  );
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Set GUARDIAN_VAULT/);
  assert.equal(run.stdout, "", "nothing but MCP messages on stdout");
});

// ---------------------------------------------------------------------------
// MCP login: connection manager, tools and CLI with in-memory fakes.
// ---------------------------------------------------------------------------
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  createConnectionManager,
  legacyEnvState,
} from "../packages/guardian-agent-mcp/src/connection.mjs";
import { createGuardianMcpServer } from "../packages/guardian-agent-mcp/src/mcp.mjs";
import { main as cliMain } from "../packages/guardian-agent-mcp/src/cli.mjs";

const ORIGIN = "https://guardian.example";
const DEVICE_CODE = "DEVCODE-very-secret-0123456789";
const HUMAN_CODE = "ABCD-1234";
const loginUrl = `${ORIGIN}/connect/mcp?code=${HUMAN_CODE}`;
const NOW = Date.parse("2027-01-01T00:00:00Z");
const token = () => `gak_${"b".repeat(43)}`;

function fakeStore({ persistent = true, unreadableKey = false } = {}) {
  const store = {
    origin: ORIGIN,
    storageKind: persistent ? "keychain" : "memory",
    persistent,
    profile: null,
    secrets: new Map(),
    calls: { ensureSigner: 0, reads: 0 },
    async read() {
      store.calls.reads++;
      return store.profile ? structuredClone(store.profile) : null;
    },
    async update(mutator) {
      store.profile = mutator(
        store.profile ? structuredClone(store.profile) : null,
      );
      return structuredClone(store.profile);
    },
    async clear() {
      store.profile = null;
    },
    async getSecret(name) {
      return store.secrets.get(name) ?? null;
    },
    async setSecret(name, value) {
      store.secrets.set(name, value);
    },
    async deleteSecret(name) {
      store.secrets.delete(name);
    },
    async ensureSigner() {
      store.calls.ensureSigner++;
      if (unreadableKey)
        throw Object.assign(new Error("locked"), {
          code: "signer_unavailable",
        });
      if (!store.secrets.has("agent-key"))
        store.secrets.set("agent-key", generatePrivateKey());
      return {
        address: privateKeyToAccount(store.secrets.get("agent-key")).address,
        created: false,
      };
    },
    async getAccount() {
      const key = store.secrets.get("agent-key");
      return key ? privateKeyToAccount(key) : null;
    },
  };
  return store;
}

function fakePairing({ replies = [], startError = null } = {}) {
  const pairing = {
    started: [],
    exchanges: 0,
    disconnects: [],
    connectionError: null,
    disconnectError: null,
    gate: null,
    replies,
    async start(input) {
      pairing.started.push(input);
      if (startError) throw startError;
      return {
        deviceCode: DEVICE_CODE,
        humanCode: HUMAN_CODE,
        verificationUrl: loginUrl,
        expiresAt: new Date(NOW + 600_000).toISOString(),
        intervalSeconds: 5,
      };
    },
    async exchange() {
      pairing.exchanges++;
      if (pairing.gate) await pairing.gate;
      return pairing.replies.shift() ?? { status: "pending" };
    },
    async connection() {
      if (pairing.connectionError) throw pairing.connectionError;
      return { vault, chainId: 400, mandateId: "2", status: "active" };
    },
    async disconnect(input) {
      pairing.disconnects.push(input);
      if (pairing.disconnectError) throw pairing.disconnectError;
      return { revoked: true };
    },
  };
  return pairing;
}

const approved = (extra = {}) => ({
  status: "approved",
  credential: token(),
  vault,
  chainId: 400,
  mandateId: "2",
  scopes: ["status", "payments"],
  credentialId: "cred-1",
  expiresAt: new Date(NOW + 86_400_000).toISOString(),
  ...extra,
});

function setup({
  store = fakeStore(),
  pairing = fakePairing(),
  env = {},
} = {}) {
  const delays = [];
  const opened = [];
  const agentCalls = [];
  const connection = createConnectionManager({
    env,
    profileStore: store,
    pairing,
    now: () => NOW,
    sleep: async (ms) => {
      delays.push(ms);
      await new Promise((resolve) => setImmediate(resolve));
    },
    openBrowser: async (url) => opened.push(url),
    createAgent: (options) => {
      agentCalls.push({ ...options, account: undefined });
      return {
        vault: options.vault,
        paymentStatus: async (operationId) => {
          agentCalls.push({ paymentStatus: operationId });
          return { operationId, status: "confirmed-executed" };
        },
      };
    },
  });
  return { store, pairing, connection, delays, opened, agentCalls };
}

async function connectClient(connection, t) {
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const transcript = [];
  for (const transport of [clientT, serverT]) {
    const send = transport.send.bind(transport);
    transport.send = (message, options) => {
      transcript.push(JSON.stringify(message));
      return send(message, options);
    };
  }
  const server = createGuardianMcpServer({ connection, version: "9.9.9" });
  await server.connect(serverT);
  const client = new Client({ name: "t", version: "1.0.0" });
  await client.connect(clientT);
  t.after(() => client.close());
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  return { client, call, transcript: () => transcript.join("\n") };
}

const payArgs = { operationId: randomUUID() };

test("signed out: all eleven tools are listed with no network, key, browser or storage write", async (t) => {
  const { connection, store, pairing, opened } = setup();
  const { client } = await connectClient(connection, t);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    "confirm_pending_payment",
    "guardian_login",
    "guardian_logout",
    "guardian_status",
    "list_pending_payments",
    "payment_status",
    "prepare_proposal",
    "request_payment",
    "supplier_status",
    "vault_summary",
    "verify_receipt",
  ]);
  assert.equal(store.calls.ensureSigner, 0, "no key generated");
  assert.equal(store.secrets.size, 0);
  assert.equal(store.profile, null);
  assert.deepEqual(
    [pairing.started.length, pairing.exchanges, opened.length],
    [0, 0, 0],
  );
  for (const tool of tools)
    for (const forbidden of [
      "origin",
      "vault",
      "credential",
      "key",
      "baseUrl",
      "url",
    ])
      assert.ok(
        !Object.keys(tool.inputSchema.properties ?? {}).some(
          (name) => name.toLowerCase() === forbidden.toLowerCase(),
        ),
        `${tool.name} must not accept ${forbidden}`,
      );
});

test("signed out: protected tools return a structured login_required error", async (t) => {
  const { connection, store, pairing } = setup();
  const { call } = await connectClient(connection, t);
  const calls = [
    ["payment_status", payArgs],
    ["list_pending_payments", {}],
    ["verify_receipt", { transactionHash: `0x${"ab".repeat(32)}` }],
    ["confirm_pending_payment", payArgs],
    ["prepare_proposal", { documentText: "x", supplierDisplayId: payeeId }],
    [
      "request_payment",
      {
        payeeId,
        recipient,
        amount: "1",
        purpose: "x",
        invoiceReference: "I1",
        operationId: randomUUID(),
      },
    ],
  ];
  for (const [name, args] of calls) {
    const result = await call(name, args);
    assert.equal(result.isError, true, name);
    assert.equal(result.structuredContent.error, "login_required", name);
    assert.equal(
      result.structuredContent.message,
      "Call guardian_login first.",
    );
  }
  assert.equal(store.calls.ensureSigner, 0);
  assert.equal(pairing.started.length, 0);
});

test("partial legacy variables fail naming what is missing and never fall back to a profile", async (t) => {
  const store = fakeStore();
  store.profile = {
    version: 1,
    state: "connected",
    origin: ORIGIN,
    chainId: 400,
    vault,
    mandateId: "2",
    signer: zeroAddress,
    scopes: ["status"],
    credentialId: "c",
    expiresAt: new Date(NOW + 1e9).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
  };
  store.secrets.set("credential", token());
  for (const [env, missing] of [
    [
      { GUARDIAN_URL: ORIGIN },
      ["GUARDIAN_VAULT", "GUARDIAN_CREDENTIAL", "GUARDIAN_AGENT_KEY"],
    ],
    [
      {
        GUARDIAN_CREDENTIAL: credential,
        GUARDIAN_VAULT: vault,
        GUARDIAN_URL: ORIGIN,
      },
      ["GUARDIAN_AGENT_KEY"],
    ],
    [
      {
        GUARDIAN_VAULT: vault,
        GUARDIAN_URL: ORIGIN,
        GUARDIAN_AGENT_KEY_FILE: "/nope",
      },
      ["GUARDIAN_CREDENTIAL"],
    ],
  ]) {
    const { connection } = setup({ store, env });
    await assert.rejects(
      connection.resolve(),
      (error) =>
        missing.every((name) => error.message.includes(name)) &&
        /^Set /.test(error.message),
    );
    const { call } = await connectClient(connection, t);
    const result = await call("payment_status", payArgs);
    assert.equal(result.isError, true);
    for (const name of missing)
      assert.match(result.content[0].text, new RegExp(name));
    const login = await call("guardian_login", {});
    assert.equal(login.isError, true, "login refuses in a broken legacy setup");
  }
  assert.equal(store.calls.reads, 0, "the stored profile was never consulted");
  assert.equal(legacyEnvState({}).mode, "none");
});

test("login returns pending at once, reuses the attempt, polls with backoff and slow_down, then works without a restart", async (t) => {
  const store = fakeStore();
  const pairing = fakePairing({
    replies: [{ status: "pending" }, { status: "slow_down" }, approved()],
  });
  let release;
  pairing.gate = new Promise((resolve) => (release = resolve));
  const { connection, delays, opened, agentCalls } = setup({ store, pairing });
  const { call, transcript } = await connectClient(connection, t);

  assert.equal(
    (await call("payment_status", payArgs)).structuredContent.error,
    "login_required",
  );
  const first = await call("guardian_login", { scopes: ["payments"] });
  assert.equal(first.isError, undefined);
  assert.deepEqual(
    {
      ...first.structuredContent,
      message: undefined,
      expiresAt: undefined,
      signer: undefined,
    },
    {
      state: "pending",
      verificationUrl: loginUrl,
      humanCode: HUMAN_CODE,
      signer: undefined,
      expiresAt: undefined,
      browserOpened: false,
      message: undefined,
    },
  );
  assert.match(first.structuredContent.signer, /^0x[0-9a-fA-F]{40}$/);
  assert.deepEqual(opened, [], "no browser unless asked");
  assert.deepEqual(pairing.started[0].scopes, ["status", "payments"]);
  assert.deepEqual(Object.keys(pairing.started[0]).sort(), [
    "deviceLabel",
    "scopes",
    "signer",
  ]);

  const again = await call("guardian_login", {});
  assert.equal(again.structuredContent.humanCode, HUMAN_CODE);
  assert.equal(again.structuredContent.reused, true);
  assert.equal(pairing.started.length, 1, "pending attempt reused");
  assert.equal(store.calls.ensureSigner, 1);

  const pending = await call("guardian_status");
  assert.equal(pending.structuredContent.state, "pending");
  assert.equal(
    (await call("payment_status", payArgs)).structuredContent.state,
    "pending",
  );

  release();
  const outcome = await connection.waitForLogin();
  assert.equal(outcome.state, "connected");
  assert.deepEqual(
    delays,
    [5000, 6000, 11000],
    "backoff grows and slow_down adds more",
  );
  assert.equal(store.secrets.get("credential"), token());
  assert.doesNotMatch(JSON.stringify(store.profile), /gak_/);
  assert.equal(store.profile.state, "connected");

  const paid = await call("payment_status", payArgs);
  assert.equal(paid.isError, undefined, JSON.stringify(paid));
  assert.equal(paid.structuredContent.status, "confirmed-executed");
  assert.equal(agentCalls.find((c) => c.credential).credential, token());
  assert.equal(agentCalls.find((c) => c.credential).baseUrl, ORIGIN);

  const status = (await call("guardian_status")).structuredContent;
  assert.equal(status.state, "connected");
  assert.equal(status.vault, vault);
  assert.deepEqual(status.storage, { kind: "keychain", persistent: true });
  assert.equal(status.live.valid, true);

  const logout = (await call("guardian_logout")).structuredContent;
  assert.equal(logout.remoteRevocation, "revoked");
  const all = transcript();
  assert.doesNotMatch(all, /gak_/, "no token in the transcript");
  assert.doesNotMatch(
    all,
    new RegExp(DEVICE_CODE),
    "no device code in the transcript",
  );
  assert.ok(
    !all.includes(store.secrets.get("agent-key").slice(2)),
    "no key in the transcript",
  );
});

test("login can open the browser only when asked, and stops polling on denied or expired", async (t) => {
  for (const finalStatus of ["denied", "expired"]) {
    const pairing = fakePairing({
      replies: [{ status: "pending" }, { status: finalStatus }],
    });
    const { connection, opened, store } = setup({ pairing });
    const { call } = await connectClient(connection, t);
    await call("guardian_login", { openBrowser: true });
    assert.deepEqual(opened, [loginUrl]);
    const outcome = await connection.waitForLogin();
    assert.equal(outcome.state, finalStatus);
    assert.equal(pairing.exchanges, 2, "polling stopped");
    assert.equal(store.secrets.has("credential"), false);
    assert.equal(store.profile.state, "signed_out");
    const status = (await call("guardian_status")).structuredContent;
    assert.equal(status.state, "signed_out");
    assert.equal(status.lastLogin.state, finalStatus);
    const blocked = await call("payment_status", payArgs);
    assert.equal(blocked.structuredContent.error, "login_required");
  }
});

test("pairing 404 or 501 reports pairing_unavailable and leaves nothing pending", async (t) => {
  const startError = Object.assign(new Error("not found"), {
    code: "pairing_unavailable",
    status: 404,
  });
  const { connection, store } = setup({ pairing: fakePairing({ startError }) });
  const { call } = await connectClient(connection, t);
  const result = await call("guardian_login", {});
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.error, "pairing_unavailable");
  assert.equal(store.profile, null);
});

test("an unreadable stored key is never replaced", async (t) => {
  const store = fakeStore({ unreadableKey: true });
  const { connection, pairing } = setup({ store });
  const { call } = await connectClient(connection, t);
  const result = await call("guardian_login", {});
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.error, "signer_unavailable");
  assert.equal(pairing.started.length, 0);
  assert.equal(store.secrets.size, 0);
});

test("memory-only storage is reported in login and status", async (t) => {
  const store = fakeStore({ persistent: false });
  const { connection } = setup({
    store,
    pairing: fakePairing({ replies: [approved()] }),
  });
  const { call } = await connectClient(connection, t);
  const login = (await call("guardian_login", {})).structuredContent;
  assert.match(login.storageWarning, /memory/);
  assert.match(login.storageWarning, /re-paired/);
  await connection.waitForLogin();
  const status = (await call("guardian_status")).structuredContent;
  assert.match(status.storageWarning, /re-paired/);
  assert.deepEqual(status.storage, { kind: "memory", persistent: false });
});

test("logout is idempotent; offline it disables local use at once and reports pending revocation", async (t) => {
  const store = fakeStore();
  const pairing = fakePairing({ replies: [approved()] });
  const { connection } = setup({ store, pairing });
  const { call } = await connectClient(connection, t);

  const noop = (await call("guardian_logout")).structuredContent;
  assert.equal(noop.alreadySignedOut, true);

  await call("guardian_login", {});
  await connection.waitForLogin();
  assert.equal((await call("payment_status", payArgs)).isError, undefined);
  const signer = store.secrets.get("agent-key");

  pairing.disconnectError = Object.assign(new Error("offline"), {
    code: "network",
  });
  const out = (await call("guardian_logout")).structuredContent;
  assert.equal(out.remoteRevocation, "pending");
  assert.match(out.note, /on-chain mandate/);
  assert.equal(store.secrets.has("credential"), false);
  assert.equal(store.secrets.get("agent-key"), signer, "signer kept");
  assert.equal(pairing.disconnects[0].credential, token());
  assert.equal(
    (await call("payment_status", payArgs)).structuredContent.error,
    "login_required",
  );

  const second = (await call("guardian_logout")).structuredContent;
  assert.equal(second.alreadySignedOut, true);
  assert.equal(pairing.disconnects.length, 1);
});

test("status reports an unreachable live check as data, and an expired profile as expired", async (t) => {
  const store = fakeStore();
  const pairing = fakePairing({ replies: [approved()] });
  const { connection } = setup({ store, pairing });
  const { call } = await connectClient(connection, t);
  await call("guardian_login", {});
  await connection.waitForLogin();
  pairing.connectionError = Object.assign(new Error("down"), {
    code: "network",
  });
  const offline = await call("guardian_status");
  assert.equal(offline.isError, undefined);
  assert.equal(offline.structuredContent.live, "unreachable");
  assert.equal(offline.structuredContent.state, "connected");

  store.profile.expiresAt = new Date(NOW - 1000).toISOString();
  const expired = await call("guardian_status");
  assert.equal(expired.structuredContent.state, "expired");
  const blocked = await call("payment_status", payArgs);
  assert.equal(blocked.structuredContent.error, "login_required");
  assert.equal(blocked.structuredContent.state, "expired");
});

test("tool arguments cannot choose the origin, vault, credential or key", async (t) => {
  const pairing = fakePairing({ replies: [approved()] });
  const { connection, agentCalls } = setup({ pairing });
  const { call } = await connectClient(connection, t);
  const evil = {
    origin: "https://evil.example",
    baseUrl: "https://evil.example",
    vault: "0x9999999999999999999999999999999999999999",
    credential: `gak_${"z".repeat(43)}`,
    key: `0x${"1".repeat(64)}`,
  };
  const login = (await call("guardian_login", { ...evil, scopes: ["status"] }))
    .structuredContent;
  assert.equal(login.state, "pending");
  assert.deepEqual(Object.keys(pairing.started[0]).sort(), [
    "deviceLabel",
    "scopes",
    "signer",
  ]);
  await connection.waitForLogin();
  const status = (await call("guardian_status", evil)).structuredContent;
  assert.equal(status.origin, ORIGIN);
  assert.equal(status.vault, vault);
  await call("payment_status", { ...payArgs, ...evil });
  const made = agentCalls.find((c) => c.credential);
  assert.equal(made.baseUrl, ORIGIN);
  assert.equal(made.vault, vault);
  assert.equal(made.credential, token());
  assert.deepEqual(
    agentCalls.find((c) => c.paymentStatus),
    { paymentStatus: payArgs.operationId },
  );
});

test("the CLI login command prints the link to stdout; serve prints only MCP messages", async () => {
  const store = fakeStore();
  const pairing = fakePairing({ replies: [{ status: "pending" }, approved()] });
  const out = [];
  const err = [];
  const io = {
    stdout: { write: (s) => out.push(s) },
    stderr: { write: (s) => err.push(s) },
    stdin: { isTTY: false },
  };
  const code = await cliMain(
    [
      "login",
      "--origin",
      ORIGIN,
      "--scopes",
      "status,payments",
      "--no-browser",
    ],
    {
      env: {},
      io,
      deps: {
        profileStore: store,
        pairingClient: pairing,
        sleep: async () => {},
        now: () => NOW,
        isInteractive: () => false,
        noSignalHandlers: true,
        openBrowser: async () => assert.fail("no browser"),
      },
    },
  );
  const text = out.join("");
  assert.equal(code, 0, err.join(""));
  assert.ok(text.includes(loginUrl) && text.includes(HUMAN_CODE));
  assert.doesNotMatch(text + err.join(""), new RegExp(`${DEVICE_CODE}|gak_`));

  // Serve mode with an empty profile directory: stdout stays empty.
  const dir = mkdtempSync(join(tmpdir(), "guardian-mcp-"));
  try {
    const run = spawnSync(
      process.execPath,
      ["packages/guardian-agent-mcp/src/cli.mjs", "serve"],
      {
        env: {
          PATH: process.env.PATH || "",
          SYSTEMROOT: process.env.SYSTEMROOT || "",
          HOME: dir,
          USERPROFILE: dir,
          APPDATA: dir,
          XDG_CONFIG_HOME: dir,
        },
        input: "",
        encoding: "utf8",
        timeout: 20000,
      },
    );
    assert.equal(run.stdout, "");
    assert.equal(
      readdirSync(dir).length,
      0,
      "serving signed out wrote nothing",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "the real CLI starts signed out over stdio and lists every tool",
  { timeout: 60000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "guardian-mcp-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["packages/guardian-agent-mcp/src/cli.mjs"],
      env: {
        PATH: process.env.PATH || "",
        SYSTEMROOT: process.env.SYSTEMROOT || "",
        HOME: dir,
        USERPROFILE: dir,
        APPDATA: dir,
        XDG_CONFIG_HOME: dir,
      },
      stderr: "pipe",
    });
    const client = new Client({ name: "guardian-test", version: "1.0.0" });
    await client.connect(transport);
    t.after(() => client.close());
    const { tools } = await client.listTools();
    assert.equal(tools.length, 11);
    const blocked = await client.callTool({
      name: "payment_status",
      arguments: payArgs,
    });
    assert.equal(blocked.isError, true);
    assert.equal(blocked.structuredContent.error, "login_required");
    const status = await client.callTool({
      name: "guardian_status",
      arguments: {},
    });
    assert.equal(status.structuredContent.state, "signed_out");
    assert.equal(readdirSync(dir).length, 0, "no key or profile was written");
  },
);

test("the CLI refuses a partly configured legacy environment", () => {
  const run = spawnSync(
    process.execPath,
    ["packages/guardian-agent-mcp/src/cli.mjs"],
    {
      env: {
        PATH: process.env.PATH || "",
        GUARDIAN_URL: "https://g.example",
        GUARDIAN_VAULT: vault,
        GUARDIAN_CREDENTIAL: credential,
      },
      encoding: "utf8",
      timeout: 20000,
    },
  );
  assert.equal(run.status, 1);
  assert.match(run.stderr, /GUARDIAN_AGENT_KEY/);
  assert.equal(run.stdout, "");
});

test("an agent passed directly still works as a legacy connection", async (t) => {
  const agent = {
    vault,
    paymentStatus: async (id) => ({ operationId: id, status: "submitted" }),
  };
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await createGuardianMcpServer({ agent }).connect(serverT);
  const client = new Client({ name: "t", version: "1.0.0" });
  await client.connect(clientT);
  t.after(() => client.close());
  const ok = await client.callTool({
    name: "payment_status",
    arguments: payArgs,
  });
  assert.equal(ok.structuredContent.status, "submitted");
  const logout = await client.callTool({
    name: "guardian_logout",
    arguments: {},
  });
  assert.equal(logout.isError, true);
});

test("vault_summary and supplier_status read through the client and move no funds", async (t) => {
  const account = privateKeyToAccount(generatePrivateKey());
  const guardian = await fakeGuardian(account);
  t.after(guardian.close);
  const agent = createGuardianAgent({
    baseUrl: guardian.url,
    vault,
    credential,
    account,
  });
  assert.throws(() => agent.supplierStatus("0x1234"), /32 bytes/);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await createGuardianMcpServer({ agent }).connect(serverT);
  const client = new Client({ name: "t", version: "1.0.0" });
  await client.connect(clientT);
  t.after(() => client.close());
  const summary = await client.callTool({
    name: "vault_summary",
    arguments: {},
  });
  assert.equal(summary.structuredContent.perPaymentCap, "500000000000000000");
  assert.equal(summary.structuredContent.mandate.mandateId, "2");
  const known = await client.callTool({
    name: "supplier_status",
    arguments: { displayId: payeeId },
  });
  assert.equal(known.structuredContent.approvedAddress, recipient);
  const unknown = await client.callTool({
    name: "supplier_status",
    arguments: { displayId: `0x${"cd".repeat(32)}` },
  });
  assert.equal(unknown.isError, undefined);
  assert.equal(unknown.structuredContent.known, false);
  assert.deepEqual(
    guardian.seen.map((r) => r.method),
    ["GET", "GET", "GET"],
  );
});
