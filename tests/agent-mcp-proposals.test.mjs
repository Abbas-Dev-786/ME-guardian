import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  getAddress,
  keccak256,
  parseUnits,
  stringToHex,
  zeroAddress,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createGuardianAgent } from "guardian-agent-mcp/client";
import { createGuardianMcpServer } from "../packages/guardian-agent-mcp/src/mcp.mjs";
import { createProposalStore } from "../packages/guardian-agent-mcp/src/proposals.mjs";
import { paymentIntentTypes } from "../web/shared/typed-data.mjs";

const vault = "0x1111111111111111111111111111111111111111";
const payeeId = keccak256(stringToHex("supplier"));
const recipient = "0x2222222222222222222222222222222222222222";
const credential = `gak_${"a".repeat(43)}`;
const settlementHash = `0x${"cd".repeat(32)}`;
const submittedHash = `0x${"ab".repeat(32)}`;
const WAIT = { timeoutMs: 40, intervalMs: 5 };

// A fake Guardian v1 API. It counts every payment request and signature so a
// test can prove that funds were asked to move exactly once.
async function fakeGuardian(account, { dir } = {}) {
  const g = {
    requests: [],
    signatures: 0,
    persistedBefore: [],
    paymentPolls: [],
    ops: new Map(),
    jobs: new Map(),
    nextProposal: {},
    summary: {},
    supplier: {},
    status: "submitted",
    extra: {},
    mandateId: "2",
    seen: [],
    setStatus(status, extra = {}) {
      g.status = status;
      g.extra = extra;
    },
  };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
    g.seen.push(`${req.method} ${req.url}`);
    const send = (status, value) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (req.headers.authorization !== `Bearer ${credential}`)
      return send(401, {
        error: "Invalid credential",
        code: "credential_invalid",
      });
    if (req.method === "GET" && req.url === "/api/v1/agent/vault")
      return send(200, {
        vault: getAddress(vault),
        chainId: 400,
        asset: { symbol: "MEC", decimals: 18 },
        frozen: false,
        balance: parseUnits("10", 18).toString(),
        perPaymentCap: parseUnits("0.5", 18).toString(),
        dailyCap: parseUnits("0.9", 18).toString(),
        spentToday: "0",
        dailyResetsAt: null,
        reviewThreshold: null,
        mandate: {
          mandateId: g.mandateId,
          agentId: "9",
          signer: account.address,
          expiresAt: null,
          status: "active",
        },
        ...g.summary,
      });
    const supplier = req.url.match(
      /^\/api\/v1\/agent\/suppliers\/(0x[0-9a-f]{64})$/,
    );
    if (req.method === "GET" && supplier)
      return send(200, {
        displayId: supplier[1],
        known: true,
        status: "active",
        approvedAddress: recipient,
        version: 1,
        ...g.supplier,
      });
    if (req.method === "POST" && req.url === "/api/v1/agent/proposals") {
      const jobId = randomUUID();
      const job = {
        jobId,
        operationId: body.operationId,
        status: "proposal-ready",
        proposal: {
          payeeId: body.proposalInput.supplierDisplayId,
          proposedRecipient: recipient,
          amount: "0.0001",
          purpose: "Invoice 42",
          invoiceReference: "INV-42",
          ...g.nextProposal,
        },
        errorCode: null,
      };
      g.nextProposal = {};
      g.jobs.set(jobId, job);
      return send(202, { ...job, status: "processing", proposal: undefined });
    }
    const job = req.url.match(/^\/api\/v1\/agent\/proposals\/([0-9a-f-]{36})$/);
    if (req.method === "GET" && job) return send(200, g.jobs.get(job[1]));
    if (req.method === "POST" && req.url === "/api/v1/agent/payment-requests") {
      g.requests.push(body);
      if (g.duplicate)
        return send(409, {
          error: "This invoice reference is already used",
          code: "DUPLICATE_INVOICE",
          existingOperationId: "9b9b9b9b-1111-4222-8333-444455556666",
          existingStatus: "submitted",
        });
      // Was the operation ID already saved on disk when it was submitted?
      const saved = dir
        ? readdirSync(dir)
            .filter((name) => name.startsWith("proposals-"))
            .map((name) => readFileSync(join(dir, name), "utf8"))
            .join("")
        : "";
      g.persistedBefore.push(saved.includes(body.operationId));
      const existing = g.ops.get(body.operationId);
      if (existing?.signed)
        return send(200, {
          operationId: body.operationId,
          status: g.status,
          transactionHash: submittedHash,
        });
      const message = {
        agentId: "9",
        agentSigner: account.address,
        asset: zeroAddress,
        payeeId: body.payeeId,
        payeeVersion: "1",
        proposedRecipient: getAddress(body.proposedRecipient),
        amount: parseUnits(body.amount, 18).toString(),
        nonce: "5",
        deadline: String(Math.floor(Date.now() / 1000) + 300),
        policyVersion: "1",
        purposeHash: keccak256(stringToHex(body.purpose)),
      };
      const requestHash = keccak256(stringToHex(body.operationId));
      g.ops.set(body.operationId, { requestHash, signed: false });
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
      g.signatures += 1;
      const entry = [...g.ops.entries()].find(
        ([, op]) => op.requestHash === body.requestHash,
      );
      entry[1].signed = true;
      return send(200, {
        operationId: entry[0],
        status: "submitted",
        transactionHash: submittedHash,
      });
    }
    const payment = req.url.match(
      /^\/api\/v1\/agent\/payments\/([0-9a-f-]{36})$/,
    );
    if (req.method === "GET" && payment) {
      g.paymentPolls.push(payment[1]);
      const op = g.ops.get(payment[1]);
      if (!op?.signed)
        return send(404, { error: "Not found", code: "not_found" });
      return send(200, {
        operationId: payment[1],
        status: g.status,
        transactionHash: submittedHash,
        ...g.extra,
      });
    }
    return send(404, { error: "Not found", code: "not_found" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  g.url = `http://127.0.0.1:${server.address().port}`;
  g.close = () => server.close();
  return g;
}

// Connects an MCP client to a server that talks to the fake. `reconnect()`
// builds a fresh server and agent over the same proposal directory, as a
// restart would.
async function setup(
  t,
  {
    scopes = ["status", "proposals", "payments"],
    mandateId = "2",
    dir,
    fetcher,
  } = {},
) {
  const account = privateKeyToAccount(generatePrivateKey());
  const proposalsDir =
    dir ?? mkdtempSync(join(tmpdir(), "guardian-proposals-"));
  if (!dir)
    t.after(() => rmSync(proposalsDir, { recursive: true, force: true }));
  const guardian = await fakeGuardian(account, { dir: proposalsDir });
  t.after(guardian.close);
  const transcript = [];
  async function connect() {
    const agent = createGuardianAgent({
      baseUrl: guardian.url,
      vault,
      credential,
      account,
      ...(fetcher ? { fetcher } : {}),
      sleep: (ms) =>
        new Promise((resolve) => setTimeout(resolve, Math.min(ms, 5))),
    });
    const connection = {
      resolve: async () => ({
        mode: "profile",
        agent,
        status: {
          state: "connected",
          origin: guardian.url,
          vault,
          scopes,
          mandateId,
        },
      }),
    };
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    for (const transport of [clientT, serverT]) {
      const send = transport.send.bind(transport);
      transport.send = (message, options) => {
        transcript.push(JSON.stringify(message));
        return send(message, options);
      };
    }
    await createGuardianMcpServer({
      connection,
      proposalsDir,
      paymentWait: WAIT,
    }).connect(serverT);
    const client = new Client({ name: "t", version: "1.0.0" });
    await client.connect(clientT);
    t.after(() => client.close());
    return (name, args = {}) => client.callTool({ name, arguments: args });
  }
  return {
    account,
    guardian,
    proposalsDir,
    call: await connect(),
    reconnect: connect,
    transcript: () => transcript.join("\n"),
  };
}

const prepare = async (call, proposal = {}, guardian) => {
  if (guardian) guardian.nextProposal = proposal;
  const result = await call("prepare_proposal", {
    documentText: "Invoice 42",
    supplierDisplayId: payeeId,
  });
  assert.equal(result.isError, undefined, JSON.stringify(result.content));
  return result.structuredContent;
};

const proposalFiles = (dir) =>
  readdirSync(dir).filter((name) => name.startsWith("proposals-"));

test("preparing and reading proposals never pays and saves a non-secret file", async (t) => {
  const { call, guardian, proposalsDir, account } = await setup(t);
  const job = await prepare(call);
  assert.equal(job.status, "proposal-ready");
  assert.equal(job.savedProposalId, job.jobId);
  assert.equal(job.proposalState, "proposed");
  for (const name of ["vault_summary", "list_pending_payments"])
    await call(name);
  await call("supplier_status", { displayId: payeeId });
  assert.equal(guardian.requests.length, 0);
  assert.equal(guardian.signatures, 0);

  const [file] = proposalFiles(proposalsDir);
  const text = readFileSync(join(proposalsDir, file), "utf8");
  const saved = JSON.parse(text).proposals[0];
  assert.deepEqual(Object.keys(saved).sort(), [
    "amount",
    "asset",
    "createdAt",
    "invoiceReference",
    "issues",
    "operationId",
    "paymentOperationId",
    "proposalId",
    "purpose",
    "recipient",
    "state",
    "supplierDisplayId",
  ]);
  assert.equal(saved.state, "proposed");
  assert.equal(saved.paymentOperationId, null);
  assert.equal(saved.supplierDisplayId, payeeId);
  assert.ok(!text.includes(credential));
  assert.ok(!text.toLowerCase().includes("gak_"));
  assert.ok(!text.includes(account.address.slice(2).toLowerCase()));
  if (process.platform !== "win32")
    assert.equal(statSync(join(proposalsDir, file)).mode & 0o777, 0o600);
});

test("the store keeps proposals per origin and vault and drops secrets", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "guardian-proposals-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const a = createProposalStore({ dir, origin: "https://a.example", vault });
  const b = createProposalStore({ dir, origin: "https://b.example", vault });
  const id = randomUUID();
  await a.save({
    proposalId: id,
    supplierDisplayId: payeeId,
    recipient,
    amount: "1",
    privateKey: `0x${"11".repeat(32)}`,
    credential,
  });
  assert.equal((await b.list()).length, 0);
  assert.equal((await a.get(id)).state, "proposed");
  const text = readFileSync(join(dir, proposalFiles(dir)[0]), "utf8");
  assert.ok(!text.includes("privateKey") && !text.includes(credential));
  await assert.rejects(
    a.save({ proposalId: randomUUID(), purpose: `token ${credential}` }),
    /credential/,
  );
});

test("request_payment refuses missing, unknown and ambiguous proposals", async (t) => {
  const { call, guardian } = await setup(t);
  const none = await call("request_payment", {});
  assert.equal(none.isError, true);
  assert.equal(none.structuredContent.error, "no_proposal");
  const unknown = await call("request_payment", { proposalId: randomUUID() });
  assert.equal(unknown.structuredContent.error, "no_proposal");

  const first = await prepare(call);
  const second = await prepare(call);
  const ambiguous = await call("request_payment", {});
  assert.equal(ambiguous.isError, true);
  assert.equal(ambiguous.structuredContent.error, "ambiguous_proposal");
  assert.deepEqual(
    ambiguous.structuredContent.candidates.map((c) => c.proposalId).sort(),
    [first.jobId, second.jobId].sort(),
  );
  const mixed = await call("request_payment", {
    proposalId: first.jobId,
    amount: "1",
  });
  assert.equal(mixed.structuredContent.error, "invalid_arguments");
  assert.equal(guardian.requests.length, 0);
});

test("proposals that fail review go to needs_review and nothing is submitted", async (t) => {
  const cases = [
    [
      "wrong recipient",
      { proposedRecipient: "0x3333333333333333333333333333333333333333" },
      "recipient_mismatch",
    ],
    ["over the per-payment cap", { amount: "0.6" }, "over_per_payment_cap"],
    ["zero amount", { amount: "0" }, "amount_not_positive"],
    ["negative amount", { amount: "-5" }, "amount_invalid"],
    [
      "too many decimals",
      { amount: "0.0000000000000000001" },
      "amount_invalid",
    ],
    [
      "missing invoice reference",
      { invoiceReference: null },
      "invoice_reference_missing",
    ],
    [
      "issues present",
      { issues: ["Total differs from line items"] },
      "issues_present",
    ],
    [
      "different supplier",
      { payeeId: `0x${"cd".repeat(32)}` },
      "issues_present",
    ],
  ];
  for (const [label, proposal, code] of cases) {
    const { call, guardian, proposalsDir } = await setup(t);
    const job = await prepare(call, proposal, guardian);
    const result = await call("request_payment", { proposalId: job.jobId });
    assert.equal(result.isError, undefined, label);
    assert.equal(result.structuredContent.status, "needs_review", label);
    assert.ok(
      result.structuredContent.reasons.some((r) => r.code === code),
      `${label}: ${JSON.stringify(result.structuredContent.reasons)}`,
    );
    assert.equal(guardian.requests.length, 0, label);
    assert.equal(guardian.signatures, 0, label);
    const saved = JSON.parse(
      readFileSync(join(proposalsDir, proposalFiles(proposalsDir)[0]), "utf8"),
    ).proposals[0];
    assert.equal(
      saved.paymentOperationId,
      null,
      `${label}: no operation created`,
    );
    assert.equal(saved.state, "proposed", label);
  }

  // Server side facts also stop a payment: unapproved supplier, frozen vault,
  // amount over today's remaining cap.
  for (const [label, override, code] of [
    [
      "unknown supplier",
      { supplier: { known: false, status: "unknown", approvedAddress: null } },
      "supplier_not_approved",
    ],
    ["frozen vault", { summary: { frozen: true } }, "vault_frozen"],
    [
      "daily cap",
      { summary: { spentToday: parseUnits("0.9", 18).toString() } },
      "over_daily_cap",
    ],
  ]) {
    const { call, guardian } = await setup(t);
    const job = await prepare(call);
    Object.assign(guardian, override);
    const result = await call("request_payment", { proposalId: job.jobId });
    assert.equal(result.structuredContent.status, "needs_review", label);
    assert.ok(
      result.structuredContent.reasons.some((r) => r.code === code),
      label,
    );
    assert.equal(guardian.requests.length, 0, label);
  }

  // A reference given at payment time fills a missing one; it is saved first.
  const { call, guardian } = await setup(t);
  const job = await prepare(call, { invoiceReference: null }, guardian);
  const paid = await call("request_payment", {
    proposalId: job.jobId,
    invoiceReference: "INV-99",
  });
  assert.equal(paid.structuredContent.outcome, "pending");
  assert.equal(guardian.requests[0].invoiceReference, "INV-99");
});

test("a reviewed proposal pays once with the operation saved before submission", async (t) => {
  const { call, guardian, proposalsDir } = await setup(t);
  const job = await prepare(call);
  guardian.setStatus("confirmed-executed");
  const paid = await call("request_payment", {});
  assert.equal(paid.isError, undefined, JSON.stringify(paid.content));
  const out = paid.structuredContent;
  assert.equal(out.outcome, "confirmed");
  assert.equal(out.proposalId, job.jobId);
  assert.equal(
    out.verifierUrl,
    `${guardian.url}/verify/decisions/${submittedHash}`,
  );
  assert.equal(guardian.requests.length, 1);
  assert.equal(guardian.signatures, 1);
  assert.deepEqual(guardian.persistedBefore, [true]);
  const body = guardian.requests[0];
  assert.equal(body.operationId, out.operationId);
  assert.equal(body.payeeId, payeeId);
  assert.equal(body.proposedRecipient, recipient);
  assert.equal(body.amount, "0.0001");
  assert.equal(body.invoiceReference, "INV-42");
  const saved = JSON.parse(
    readFileSync(join(proposalsDir, proposalFiles(proposalsDir)[0]), "utf8"),
  ).proposals[0];
  assert.equal(saved.state, "final");
  assert.equal(saved.paymentOperationId, out.operationId);
  assert.notEqual(saved.paymentOperationId, saved.operationId);
});

test("a duplicate request_payment for the same proposal reuses the operation and moves funds once", async (t) => {
  const { call, guardian } = await setup(t);
  const job = await prepare(call);
  guardian.setStatus("confirmed-executed");
  const first = await call("request_payment", { proposalId: job.jobId });
  for (let i = 0; i < 3; i += 1) {
    const again = await call("request_payment", { proposalId: job.jobId });
    assert.equal(
      again.structuredContent.operationId,
      first.structuredContent.operationId,
    );
    assert.equal(again.structuredContent.outcome, "confirmed");
  }
  // Without an ID the finished proposal is no candidate for a new payment.
  const bare = await call("request_payment", {});
  assert.equal(bare.structuredContent.error, "no_proposal");
  assert.equal(guardian.requests.length, 1, "one submission");
  assert.equal(guardian.signatures, 1, "one signature");
});

test("a timeout returns the operation and a retry checks the same operation", async (t) => {
  const { call, guardian } = await setup(t);
  const job = await prepare(call);
  guardian.setStatus("submitted");
  const first = await call("request_payment", { proposalId: job.jobId });
  assert.equal(first.structuredContent.status, "submitted");
  assert.equal(first.structuredContent.outcome, "pending");
  const operationId = first.structuredContent.operationId;
  assert.match(operationId, /^[0-9a-f-]{36}$/);
  assert.ok(guardian.paymentPolls.length > 1, "waited for the result");

  const retry = await call("request_payment", {});
  assert.equal(retry.structuredContent.operationId, operationId);
  assert.equal(retry.structuredContent.outcome, "pending");
  guardian.setStatus("confirmed-executed");
  const done = await call("request_payment", { proposalId: job.jobId });
  assert.equal(done.structuredContent.operationId, operationId);
  assert.equal(done.structuredContent.outcome, "confirmed");
  assert.ok(guardian.paymentPolls.every((id) => id === operationId));
  assert.equal(guardian.requests.length, 1);
  assert.equal(guardian.signatures, 1);
});

test("wait false returns the operation ID and current status at once", async (t) => {
  const { call, guardian } = await setup(t);
  const job = await prepare(call);
  const out = (
    await call("request_payment", { proposalId: job.jobId, wait: false })
  ).structuredContent;
  assert.equal(out.status, "submitted");
  assert.equal(guardian.paymentPolls.length, 1);
});

test("reconnecting after a restart reuses the saved operation", async (t) => {
  const { call, reconnect, guardian } = await setup(t);
  const job = await prepare(call);
  guardian.setStatus("submitted");
  const first = await call("request_payment", { proposalId: job.jobId });
  const restarted = await reconnect();
  guardian.setStatus("confirmed-executed");
  const again = await restarted("request_payment", {});
  assert.equal(
    again.structuredContent.operationId,
    first.structuredContent.operationId,
  );
  assert.equal(again.structuredContent.outcome, "confirmed");
  assert.equal(guardian.requests.length, 1);
  assert.equal(guardian.signatures, 1);
});

test("a crash after saving but before sending resends under the same operation", async (t) => {
  const { call, guardian, proposalsDir } = await setup(t);
  const job = await prepare(call);
  // The operation ID is on disk but Guardian never heard of it.
  const store = createProposalStore({
    dir: proposalsDir,
    origin: guardian.url,
    vault: getAddress(vault),
  });
  const operationId = randomUUID();
  await store.update(job.jobId, {
    paymentOperationId: operationId,
    state: "reviewed",
  });
  guardian.setStatus("confirmed-executed");
  const paid = await call("request_payment", {});
  assert.equal(paid.structuredContent.operationId, operationId);
  assert.equal(paid.structuredContent.outcome, "confirmed");
  assert.equal(guardian.requests.length, 1);
  assert.equal(guardian.requests[0].operationId, operationId);
});

test("outcomes are named and a hold carries the owner link, then the verifier link", async (t) => {
  const { call, guardian } = await setup(t);
  const job = await prepare(call);
  guardian.setStatus("held");
  const held = (await call("request_payment", { proposalId: job.jobId }))
    .structuredContent;
  assert.equal(held.outcome, "held");
  assert.equal(held.ownerReviewUrl, `${guardian.url}/owner`);
  assert.equal(held.fundsMoved, false);
  assert.equal(held.verifierUrl, undefined);
  guardian.setStatus("confirmed-executed", {
    settlementTransactionHash: settlementHash,
  });
  const paid = (await call("request_payment", { proposalId: job.jobId }))
    .structuredContent;
  assert.equal(paid.outcome, "confirmed");
  assert.equal(
    paid.verifierUrl,
    `${guardian.url}/verify/decisions/${settlementHash}`,
  );
  assert.equal(guardian.requests.length, 1);

  for (const [status, extra, outcome, finalState] of [
    ["held-declined", {}, "declined", "final"],
    ["confirmed-denied", { reasonCode: 12 }, "denied", "final"],
    ["held-expired", {}, "expired", "final"],
    ["expired-signed", {}, "expired", "final"],
    ["ambiguous", {}, "unknown", "submitted"],
    ["dropped", {}, "unknown", "submitted"],
  ]) {
    const ctx = await setup(t);
    const j = await prepare(ctx.call);
    ctx.guardian.setStatus(status, extra);
    const result = (await ctx.call("request_payment", { proposalId: j.jobId }))
      .structuredContent;
    assert.equal(result.outcome, outcome, status);
    assert.equal(result.fundsMoved === true, false, status);
    const stored = JSON.parse(
      readFileSync(
        join(ctx.proposalsDir, proposalFiles(ctx.proposalsDir)[0]),
        "utf8",
      ),
    ).proposals[0];
    assert.equal(stored.state, finalState, status);
    // Asking again never starts a second payment, whatever the outcome.
    await ctx.call("request_payment", { proposalId: j.jobId });
    assert.equal(ctx.guardian.requests.length, 1, status);
    assert.equal(ctx.guardian.signatures, 1, status);
  }
  const denied = await setup(t);
  const dj = await prepare(denied.call);
  denied.guardian.setStatus("confirmed-denied", { reasonCode: 12 });
  const dr = (await denied.call("request_payment", { proposalId: dj.jobId }))
    .structuredContent;
  assert.match(dr.message, /reason code 12/);
});

test("a duplicate invoice is reported with the operation that holds it", async (t) => {
  const { call, guardian } = await setup(t);
  const job = await prepare(call);
  guardian.duplicate = true;
  const result = await call("request_payment", { proposalId: job.jobId });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.code, "DUPLICATE_INVOICE");
  assert.equal(
    result.structuredContent.existingOperationId,
    "9b9b9b9b-1111-4222-8333-444455556666",
  );
  assert.equal(guardian.signatures, 0);
});

test("a lost submission reports an unknown outcome and a retry reuses the operation", async (t) => {
  const net = { fail: true };
  const { call, guardian, proposalsDir } = await setup(t, {
    fetcher: (url, init) =>
      net.fail && init?.method === "POST" && url.endsWith("/payment-requests")
        ? Promise.reject(new TypeError("network down"))
        : fetch(url, init),
  });
  const job = await prepare(call);
  const lost = await call("request_payment", { proposalId: job.jobId });
  assert.equal(lost.isError, true);
  assert.equal(lost.structuredContent.error, "submission_uncertain");
  assert.equal(lost.structuredContent.outcome, "unknown");
  const saved = JSON.parse(
    readFileSync(join(proposalsDir, proposalFiles(proposalsDir)[0]), "utf8"),
  ).proposals[0];
  assert.equal(saved.paymentOperationId, lost.structuredContent.operationId);
  net.fail = false;
  guardian.setStatus("confirmed-executed");
  const retry = await call("request_payment", { proposalId: job.jobId });
  assert.equal(
    retry.structuredContent.operationId,
    lost.structuredContent.operationId,
  );
  assert.equal(retry.structuredContent.outcome, "confirmed");
  assert.equal(guardian.requests.length, 1);
  assert.equal(guardian.signatures, 1);
});

test("scope_missing is returned locally before any request", async (t) => {
  const { call, guardian } = await setup(t, { scopes: ["status"] });
  const before = guardian.seen.length;
  const prepared = await call("prepare_proposal", {
    documentText: "x",
    supplierDisplayId: payeeId,
  });
  assert.equal(prepared.isError, true);
  assert.equal(prepared.structuredContent.error, "scope_missing");
  assert.deepEqual(prepared.structuredContent.missing, ["proposals"]);
  assert.match(
    prepared.structuredContent.message,
    /guardian_login with scopes/,
  );
  assert.match(prepared.structuredContent.message, /proposals/);
  for (const [name, args, missing] of [
    ["request_payment", {}, ["payments"]],
    ["list_pending_payments", {}, ["payments"]],
    ["confirm_pending_payment", { operationId: randomUUID() }, ["payments"]],
  ]) {
    const result = await call(name, args);
    assert.equal(result.structuredContent.error, "scope_missing", name);
    assert.deepEqual(result.structuredContent.missing, missing, name);
  }
  assert.equal(guardian.seen.length, before, "no request was made");
  // Status tools still work.
  const summary = await call("vault_summary");
  assert.equal(summary.isError, undefined);
  assert.equal(summary.structuredContent.mandate.mandateId, "2");
});

test("a changed mandate stops the payment", async (t) => {
  const { call, guardian } = await setup(t, { mandateId: "7" });
  const job = await prepare(call);
  const result = await call("request_payment", { proposalId: job.jobId });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.error, "mandate_mismatch");
  const manual = await call("request_payment", {
    payeeId,
    recipient,
    amount: "0.0001",
    purpose: "Invoice 42",
    invoiceReference: "INV-42",
    operationId: randomUUID(),
  });
  assert.equal(manual.structuredContent.error, "mandate_mismatch");
  assert.equal(guardian.requests.length, 0);
});

test("a manual request stays separate and still names the outcome", async (t) => {
  const { call, guardian, proposalsDir } = await setup(t);
  guardian.setStatus("held");
  const operationId = randomUUID();
  const args = {
    payeeId,
    recipient,
    amount: "0.0001",
    purpose: "Invoice 43",
    invoiceReference: "INV-43",
    operationId,
  };
  const held = await call("request_payment", args);
  assert.equal(held.structuredContent.outcome, "held");
  assert.equal(held.structuredContent.operationId, operationId);
  const incomplete = await call("request_payment", { payeeId, operationId });
  assert.equal(incomplete.structuredContent.error, "invalid_arguments");
  assert.equal(
    proposalFiles(proposalsDir).length,
    0,
    "no proposal was involved",
  );
});

test("transcripts and saved files contain no secrets", async (t) => {
  const { call, guardian, proposalsDir, transcript } = await setup(t);
  const job = await prepare(call);
  guardian.setStatus("confirmed-executed");
  await call("request_payment", { proposalId: job.jobId });
  await call("vault_summary");
  const all = `${transcript()}\n${readFileSync(join(proposalsDir, proposalFiles(proposalsDir)[0]), "utf8")}`;
  assert.ok(!all.includes(credential));
  assert.ok(!/gak_[A-Za-z0-9_-]{8,}/.test(all));
  assert.ok(!/"?(privateKey|agentKey|authorization)"?/i.test(all));
});

test(
  "the real CLI saves and pays a proposal over stdio with MCP-only output",
  { timeout: 60000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "guardian-mcp-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const key = generatePrivateKey();
    const account = privateKeyToAccount(key);
    const guardian = await fakeGuardian(account);
    t.after(guardian.close);
    const errors = [];
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["packages/guardian-agent-mcp/src/cli.mjs"],
      env: {
        PATH: process.env.PATH || "",
        SYSTEMROOT: process.env.SYSTEMROOT || "",
        HOME: dir,
        USERPROFILE: dir,
        APPDATA: dir,
        XDG_DATA_HOME: dir,
        XDG_CONFIG_HOME: dir,
        GUARDIAN_URL: guardian.url,
        GUARDIAN_VAULT: vault,
        GUARDIAN_CREDENTIAL: credential,
        GUARDIAN_AGENT_KEY: key,
      },
      stderr: "pipe",
    });
    transport.onerror = (error) => errors.push(error);
    const client = new Client({ name: "guardian-test", version: "1.0.0" });
    await client.connect(transport);
    t.after(() => client.close());
    const call = (name, args = {}) =>
      client.callTool({ name, arguments: args });
    const job = (
      await call("prepare_proposal", {
        documentText: "Invoice 42",
        supplierDisplayId: payeeId,
      })
    ).structuredContent;
    assert.equal(job.proposalState, "proposed");
    guardian.setStatus("confirmed-executed");
    const paid = (await call("request_payment", { proposalId: job.jobId }))
      .structuredContent;
    assert.equal(paid.outcome, "confirmed");
    assert.equal(guardian.requests.length, 1);
    assert.deepEqual(errors, [], "stdout carried only MCP messages");
    const files = [];
    const walk = (base) => {
      for (const name of readdirSync(base, { withFileTypes: true }))
        if (name.isDirectory()) walk(join(base, name.name));
        else files.push(join(base, name.name));
    };
    walk(dir);
    assert.ok(files.some((file) => /proposals-[0-9a-f]{32}\.json$/.test(file)));
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      assert.ok(!text.includes(key) && !text.includes(credential), file);
    }
  },
);
