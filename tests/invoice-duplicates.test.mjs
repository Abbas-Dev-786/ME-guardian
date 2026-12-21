import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { getAddress, keccak256, stringToHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { d1OwnerDatabase } from "../web/server/owner-state.mjs";
import {
  AgentRequestRejected,
  handleAgentPaymentRequest,
} from "../web/server/payments/agent-request.mjs";
import {
  INVOICE_RELEASE_GRACE_SECONDS,
  insertOperation,
  invoiceHolder,
  invoiceKey,
  canonicalInvoiceKey,
  postCloudflarePayment,
  proposalPayloadHash,
} from "../web/server/payments/cloudflare-owner-route.mjs";
import {
  agentRequestMessage,
  invoiceReferenceProblem,
  normalizeInvoiceReference,
} from "../web/shared/agent-request.mjs";
import { openTestD1 } from "./helpers/d1.mjs";

const chainId = 400;
const vault = getAddress("0x1111111111111111111111111111111111111111");
const owner = getAddress("0x3333333333333333333333333333333333333333");
const recipient = getAddress("0x2222222222222222222222222222222222222222");
const payeeA = keccak256(stringToHex("supplier-a"));
const payeeB = keccak256(stringToHex("supplier-b"));
const config = { chainId };

// Preparation stops at the first chain read: the fake chain is offline. That
// is enough to record the operation and run the idempotency and invoice
// checks, which happen before any chain read.
const offlineClient = {
  getBlock: async () => {
    throw new Error("chain offline");
  },
};

function access() {
  return {
    owner,
    vault,
    deployment: {
      chainId,
      vault,
      passportRegistry: getAddress(
        "0x5555555555555555555555555555555555555555",
      ),
    },
    client: offlineClient,
    tenant: { source: "factory", owner, vault },
  };
}

async function setup(t) {
  const { db: binding } = await openTestD1(t);
  const state = {
    db: d1OwnerDatabase(binding),
    env: {
      GUARDIAN_IDENTITY_DB: binding,
      GUARDIAN_PAYMENT_OPERATIONS_PER_UTC_DAY: "100",
    },
  };
  const pay = async (proposal) => {
    const response = await postCloudflarePayment(null, state, config, {
      access: access(),
      proposal: {
        operationId: randomUUID(),
        payeeId: payeeA,
        proposedRecipient: recipient,
        amount: "0.0001",
        purpose: "Invoice payment",
        ...proposal,
      },
    });
    return { status: response.status, body: await response.json() };
  };
  const row = (operationId) =>
    binding
      .prepare("SELECT * FROM payment_operations WHERE operation_id = ?")
      .bind(operationId)
      .first();
  const setStatus = (operationId, status, extra = {}) =>
    binding
      .prepare(
        "UPDATE payment_operations SET status = ?, intent_json = ?, signature = ? WHERE operation_id = ?",
      )
      .bind(
        status,
        extra.intentJson ?? null,
        extra.signature ?? null,
        operationId,
      )
      .run();
  return { binding, state, pay, row, setStatus };
}

test("references are validated and normalized", () => {
  assert.equal(invoiceReferenceProblem("INV-0042"), null);
  assert.match(invoiceReferenceProblem(""), /1 to 128/);
  assert.match(invoiceReferenceProblem("   "), /1 to 128/);
  assert.match(invoiceReferenceProblem("x".repeat(129)), /1 to 128/);
  assert.match(invoiceReferenceProblem("INV\n42"), /printable/);
  assert.match(invoiceReferenceProblem("INV\u200b42"), /printable/);
  assert.match(invoiceReferenceProblem(42), /string/);
  assert.equal(
    normalizeInvoiceReference(" inv  0042 "),
    normalizeInvoiceReference("INV 0042"),
  );
  // Full-width characters fold to ASCII under NFKC.
  assert.equal(normalizeInvoiceReference("ＩＮＶ０４２"), "inv042");
  assert.equal(
    invoiceKey({ chainId, vault, payeeId: payeeA, invoiceReference: "INV 1" }),
    invoiceKey({
      chainId,
      vault: vault.toLowerCase(),
      payeeId: payeeA.toUpperCase().replace("0X", "0x"),
      invoiceReference: " inv 1",
    }),
  );
  assert.notEqual(
    invoiceKey({ chainId, vault, payeeId: payeeA, invoiceReference: "INV 1" }),
    invoiceKey({ chainId, vault, payeeId: payeeB, invoiceReference: "INV 1" }),
  );
  assert.equal(
    canonicalInvoiceKey({
      chainId,
      vault,
      payeeId: payeeA,
      invoiceReference: "INV-42",
    }),
    canonicalInvoiceKey({
      chainId,
      vault,
      payeeId: payeeA,
      invoiceReference: "INV 42",
    }),
  );
  assert.equal(
    canonicalInvoiceKey({
      chainId,
      vault,
      payeeId: payeeA,
      invoiceReference: "INV 42",
    }),
    canonicalInvoiceKey({
      chainId,
      vault,
      payeeId: payeeA,
      invoiceReference: "INV42",
    }),
  );
});

test("a proposal without a reference keeps the payload hash it had before references", () => {
  const proposal = {
    payeeId: payeeA,
    proposedRecipient: recipient,
    amount: "0.0001",
    purpose: "Invoice payment",
  };
  const before = createHash("sha256")
    .update(
      JSON.stringify({
        payeeId: payeeA,
        proposedRecipient: recipient.toLowerCase(),
        amount: "0.0001",
        purpose: "Invoice payment",
      }),
    )
    .digest("hex");
  assert.equal(proposalPayloadHash(proposal), before);
  assert.notEqual(
    proposalPayloadHash({ ...proposal, invoiceReference: "INV-1" }),
    before,
  );
});

test("an old invoice hash still blocks a punctuation variant after rollout", async (t) => {
  const { binding, pay, row, setStatus } = await setup(t);
  const priorOperation = randomUUID();
  await pay({ operationId: priorOperation, invoiceReference: "INV 0042" });
  await binding
    .prepare(
      "UPDATE payment_operations SET canonical_invoice_key=NULL,payload_json=? WHERE operation_id=?",
    )
    .bind(
      JSON.stringify({ payeeId: payeeA, invoiceReference: "INV 0042" }),
      priorOperation,
    )
    .run();
  await setStatus(priorOperation, "submitted");

  const attemptedOperation = randomUUID();
  const duplicate = await pay({
    operationId: attemptedOperation,
    invoiceReference: "INV-0042",
  });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.code, "DUPLICATE_INVOICE");
  assert.equal(duplicate.body.existingOperationId, priorOperation);
  assert.equal(await row(attemptedOperation), null);
});

test("the same invoice under a new operationId is refused; a retry of the same operationId is not", async (t) => {
  const { pay, row, setStatus } = await setup(t);
  const first = randomUUID();
  await pay({ operationId: first, invoiceReference: "INV 0042" });
  const recorded = await row(first);
  assert.equal(
    recorded.invoice_key,
    invoiceKey({
      chainId,
      vault,
      payeeId: payeeA,
      invoiceReference: "INV 0042",
    }),
  );
  assert.equal(
    recorded.payload_hash,
    proposalPayloadHash({
      payeeId: payeeA,
      proposedRecipient: recipient,
      amount: "0.0001",
      purpose: "Invoice payment",
      invoiceReference: "INV 0042",
    }),
  );
  // The first payment is in flight.
  await setStatus(first, "submitted");

  const second = randomUUID();
  const duplicate = await pay({
    operationId: second,
    invoiceReference: "INV 0042",
  });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.code, "DUPLICATE_INVOICE");
  assert.equal(duplicate.body.existingOperationId, first);
  assert.equal(duplicate.body.existingStatus, "submitted");
  assert.match(duplicate.body.error, new RegExp(first));
  assert.match(duplicate.body.error, /submitted/);
  assert.equal(await row(second), null, "nothing was recorded");

  // Case and spacing do not make it a different invoice.
  const spaced = await pay({ invoiceReference: " inv  0042" });
  assert.equal(spaced.status, 409);
  assert.equal(spaced.body.existingOperationId, first);

  // A retry with the same operationId returns the existing operation.
  const retry = await pay({ operationId: first, invoiceReference: "INV 0042" });
  assert.notEqual(retry.status, 409);
  assert.equal(retry.body.operationId, first);
  assert.equal(retry.body.status, "submitted");
  assert.equal(retry.body.code, undefined);

  // The same operationId with another reference is different input.
  const changed = await pay({ operationId: first, invoiceReference: "INV 9" });
  assert.equal(changed.status, 409);
  assert.equal(changed.body.code, undefined);
  assert.match(changed.body.error, /different input/);

  // Another supplier may use the same invoice number.
  const otherPayee = randomUUID();
  const other = await pay({
    operationId: otherPayee,
    payeeId: payeeB,
    invoiceReference: "INV 0042",
  });
  assert.notEqual(other.status, 409);
  assert.ok(await row(otherPayee), "recorded for the other supplier");

  // A new owner payment without a reference is refused with a clear message,
  // and nothing is recorded.
  const plain = randomUUID();
  const missing = await pay({ operationId: plain });
  assert.equal(missing.status, 400);
  assert.equal(missing.body.code, "INVALID_INVOICE_REFERENCE");
  assert.match(missing.body.error, /invoiceReference is required/);
  assert.equal(await row(plain), null, "nothing was recorded");
  for (const invoiceReference of ["", "   ", "INV\n1", 42]) {
    const invalid = await pay({ invoiceReference });
    assert.equal(invalid.status, 400, JSON.stringify(invoiceReference));
    assert.equal(invalid.body.code, "INVALID_INVOICE_REFERENCE");
    assert.match(invalid.body.error, /invoiceReference must/);
  }
});

test("an operation stored without a reference still resumes without one", async (t) => {
  const { binding, pay, row } = await setup(t);
  // Recorded before references were required.
  const legacyProposal = {
    payeeId: payeeA,
    proposedRecipient: recipient,
    amount: "0.0001",
    purpose: "Invoice payment",
  };
  const stored = randomUUID();
  await binding
    .prepare(
      "INSERT INTO payment_operations (operation_id,owner_address,payload_hash,status,created_at,updated_at,chain_id,vault_address,tx_hash) VALUES (?,?,?,'submitted',0,0,?,?,?)",
    )
    .bind(
      stored,
      owner.toLowerCase(),
      proposalPayloadHash(legacyProposal),
      chainId,
      vault.toLowerCase(),
      `0x${"ab".repeat(32)}`,
    )
    .run();
  const resumed = await pay({ operationId: stored });
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  assert.equal(resumed.body.operationId, stored);
  assert.equal(resumed.body.status, "submitted");
  assert.equal((await row(stored)).invoice_key, null);
  // Changed input under the same ID is still different input.
  const changed = await pay({ operationId: stored, amount: "0.0002" });
  assert.equal(changed.status, 409);
  assert.match(changed.body.error, /different input/);
});

test("a reference is free again once its operation ended without moving funds", async (t) => {
  const { pay, row, setStatus } = await setup(t);
  const first = randomUUID();
  await pay({ operationId: first, invoiceReference: "INV-7" });
  await setStatus(first, "confirmed-denied");
  const next = randomUUID();
  const allowed = await pay({ operationId: next, invoiceReference: "inv-7" });
  assert.notEqual(allowed.status, 409, JSON.stringify(allowed.body));
  assert.ok(await row(next));

  // A failed request with no intent (the chain read failed) releases it too.
  assert.equal((await row(next)).status, "failed");
  const third = randomUUID();
  assert.notEqual(
    (await pay({ operationId: third, invoiceReference: "INV-7" })).status,
    409,
  );
});

test("the release policy holds every status that may still pay", async (t) => {
  const { db: binding } = await openTestD1(t);
  const db = d1OwnerDatabase(binding);
  const now = Date.now();
  const nowSeconds = Math.floor(now / 1000);
  const key = invoiceKey({
    chainId,
    vault,
    payeeId: payeeA,
    invoiceReference: "INV-1",
  });
  const recent = JSON.stringify({ deadline: String(nowSeconds + 600) });
  const longPast = JSON.stringify({
    deadline: String(nowSeconds - INVOICE_RELEASE_GRACE_SECONDS - 60),
  });
  const justPast = JSON.stringify({ deadline: String(nowSeconds - 60) });
  const cases = [
    // [status, intent_json, signature, legacy, released]
    ["queued", null, null, false, false],
    ["processing", null, null, false, false],
    ["signing-requested", recent, null, false, false],
    ["signed", recent, "0xsig", false, false],
    ["relaying", recent, "0xsig", false, false],
    ["submitted", recent, "0xsig", false, false],
    ["confirming", recent, "0xsig", false, false],
    ["submission-unknown", recent, "0xsig", false, false],
    ["dropped", longPast, "0xsig", false, false],
    ["orphaned", longPast, "0xsig", false, false],
    ["replaced", longPast, "0xsig", false, false],
    ["ambiguous", longPast, "0xsig", false, false],
    ["cancelling", longPast, "0xsig", false, false],
    ["held", recent, "0xsig", false, false],
    ["confirmed-executed", recent, "0xsig", false, false],
    ["confirmed-denied", recent, "0xsig", false, true],
    ["held-declined", recent, "0xsig", false, true],
    ["held-expired", recent, "0xsig", false, true],
    ["held-expired-unclosed", recent, "0xsig", false, true],
    ["expired-unsigned", recent, null, false, true],
    ["expired-signed", recent, "0xsig", false, true],
    ["cancelled", longPast, "0xsig", false, true],
    // The intent was handed to the agent, which could still sign and send
    // it, until its deadline has passed.
    ["failed", null, null, false, true],
    ["failed", recent, null, false, false],
    ["failed", justPast, null, false, false],
    ["failed", longPast, null, false, true],
    // The hosted signer of the legacy vault never hands an intent out.
    ["failed", recent, null, true, true],
    // Anyone can resend a reverted request until its deadline.
    ["reverted", recent, "0xsig", false, false],
    ["reverted", longPast, "0xsig", false, true],
    ["reverted", longPast, "0xsig", true, true],
  ];
  for (const [status, intentJson, signature, legacy, released] of cases) {
    await binding.prepare("DELETE FROM payment_operations").run();
    const holder = randomUUID();
    await binding
      .prepare(
        "INSERT INTO payment_operations (operation_id,owner_address,payload_hash,status,created_at,updated_at,chain_id,vault_address,invoice_key,intent_json,signature) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      )
      .bind(
        holder,
        owner.toLowerCase(),
        "hash",
        status,
        now,
        now,
        chainId,
        vault.toLowerCase(),
        key,
        intentJson,
        signature,
      )
      .run();
    const label = `${status} ${intentJson ? JSON.parse(intentJson).deadline - nowSeconds : "no intent"} legacy=${legacy}`;
    const found = await invoiceHolder(db, key, { legacy, now });
    assert.equal(
      found ? found.operation_id : null,
      released ? null : holder,
      label,
    );
    const next = randomUUID();
    await insertOperation(
      db,
      { operationId: next },
      owner.toLowerCase(),
      "hash-2",
      100,
      now,
      {
        chainId,
        vault,
        legacy,
        invoiceKey: key,
        canonicalInvoiceKey: key,
      },
    );
    const inserted = await binding
      .prepare("SELECT 1 FROM payment_operations WHERE operation_id = ?")
      .bind(next)
      .first();
    assert.equal(Boolean(inserted), released, label);
  }
});

test("concurrent requests for one invoice record one operation", async (t) => {
  const { db: binding } = await openTestD1(t);
  const db = d1OwnerDatabase(binding);
  const now = Date.now();
  const key = invoiceKey({
    chainId,
    vault,
    payeeId: payeeA,
    invoiceReference: "INV-1",
  });
  await Promise.all(
    Array.from({ length: 10 }, () =>
      insertOperation(
        db,
        { operationId: randomUUID() },
        owner.toLowerCase(),
        "h",
        100,
        now,
        {
          chainId,
          vault,
          legacy: false,
          invoiceKey: key,
          canonicalInvoiceKey: key,
        },
      ),
    ),
  );
  const { n } = await binding
    .prepare(
      "SELECT COUNT(*) AS n FROM payment_operations WHERE invoice_key = ?",
    )
    .bind(key)
    .first();
  assert.equal(n, 1);
});

test("an agent request needs an invoice reference, and its signature covers it", async (t) => {
  const { db } = await openTestD1(t);
  const agent = privateKeyToAccount(generatePrivateKey());
  await db
    .prepare(
      "INSERT INTO vault_agents (chain_id,vault_address,agent_id,signer_address,enrolled_block,selected) VALUES (?,?,?,?,?,1)",
    )
    .bind(chainId, vault.toLowerCase(), "7", agent.address.toLowerCase(), 1)
    .run();
  const issuedAt = 1_797_400_000;
  // Reaching the chain means every check before it passed.
  const reachedChain = new Error("reached the chain");
  const client = {
    getChainId: async () => {
      throw reachedChain;
    },
  };
  const request = async (fields, signed = fields) => {
    const base = {
      vault,
      operationId: randomUUID(),
      payeeId: payeeA,
      proposedRecipient: recipient,
      amount: "0.0001",
      purpose: "Invoice payment",
      issuedAt,
    };
    const input = { ...base, ...fields };
    const signature = await agent.signMessage({
      message: agentRequestMessage({ ...input, ...signed, chainId }),
    });
    return handleAgentPaymentRequest({
      env: { GUARDIAN_IDENTITY_DB: db },
      config,
      input: { ...input, signature },
      client,
      now: () => issuedAt,
    });
  };
  const rejected = (status, message) => (error) =>
    error instanceof AgentRequestRejected &&
    error.status === status &&
    message.test(error.message);

  await assert.rejects(
    request({}),
    rejected(400, /invoiceReference is required/),
  );
  await assert.rejects(
    request({ invoiceReference: "INV\n1" }),
    rejected(400, /printable/),
  );
  await assert.rejects(
    request({ invoiceReference: "" }),
    rejected(400, /1 to 128/),
  );
  // Sent with one reference, signed with another: the signature recovers to
  // another key.
  await assert.rejects(
    request({ invoiceReference: "INV-2" }, { invoiceReference: "INV-1" }),
    rejected(403, /selected active agent/),
  );
  await assert.rejects(request({ invoiceReference: "INV-1" }), reachedChain);

  // Without a reference Guardian only continues an operation it already has
  // in this vault (for example one the owner prepared without one).
  const existing = randomUUID();
  await db
    .prepare(
      "INSERT INTO payment_operations (operation_id,owner_address,payload_hash,status,created_at,updated_at,chain_id,vault_address) VALUES (?,?,?,'signed',0,0,?,?)",
    )
    .bind(existing, owner.toLowerCase(), "hash", chainId, vault.toLowerCase())
    .run();
  await assert.rejects(request({ operationId: existing }), reachedChain);
});
