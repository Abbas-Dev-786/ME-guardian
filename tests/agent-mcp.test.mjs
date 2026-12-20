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
      invoiceReference: 'INV "0042" ✓',
      issuedAt: 1797400000,
    },
    {
      chainId: 31337,
      vault,
      operationId: randomUUID(),
      payeeId,
      proposedRecipient: recipient.toLowerCase(),
      amount: "12",
      purpose: "ünïcode ✓",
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
      "list_pending_payments",
      "payment_status",
      "prepare_proposal",
      "request_payment",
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
