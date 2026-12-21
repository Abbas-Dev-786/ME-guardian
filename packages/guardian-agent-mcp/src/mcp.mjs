import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { GuardianApiError } from "./client.mjs";
import { legacyConnectionFromAgent } from "./connection.mjs";
import {
  classifyPayment,
  createProposalStore,
  entryFromJob,
  reviewProposal,
} from "./proposals.mjs";

// MCP tools over the Guardian agent API v1. The server runs on the agent's own
// machine with the agent's key and credential. It has no tool for owner
// administration: it cannot change suppliers, limits or mandates.

const result = (value) => ({
  content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
  structuredContent: value,
});

const failure = (error) => ({
  isError: true,
  content: [
    {
      type: "text",
      text: JSON.stringify(
        error instanceof GuardianApiError
          ? {
              error: error.message,
              code: error.code,
              status: error.status,
              // A duplicate invoice names the payment that holds it.
              ...(error.details?.existingOperationId
                ? {
                    existingOperationId: error.details.existingOperationId,
                    existingStatus: error.details.existingStatus,
                  }
                : {}),
            }
          : { error: error?.message || "Request failed" },
        null,
        2,
      ),
    },
  ],
});

const loginRequired = (status = {}) => {
  const state = status.state === "signed_out" ? undefined : status.state;
  const value = {
    error: "login_required",
    message:
      state === "expired"
        ? "The Guardian sign-in expired. Call guardian_login to reconnect."
        : state === "pending"
          ? "Sign-in is waiting for approval in the browser. Call guardian_status for progress."
          : status.reason && status.message
            ? status.message
            : "Call guardian_login first.",
    ...(state ? { state } : {}),
  };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
    structuredContent: value,
  };
};

// Management results carry `error` when they did not succeed.
const managed = (value) =>
  value && value.error ? { ...result(value), isError: true } : result(value);

// Scopes each protected tool needs. The server enforces them too; this local
// check only gives a clearer answer. Legacy mode does not know its scopes.
const REQUIRED_SCOPES = {
  prepare_proposal: ["proposals"],
  request_payment: ["payments", "status"],
  list_pending_payments: ["payments"],
  confirm_pending_payment: ["payments", "status"],
  payment_status: ["status"],
  verify_receipt: ["status"],
  vault_summary: ["status"],
  supplier_status: ["status"],
};

const scopeMissing = (granted, missing) => {
  const value = {
    error: "scope_missing",
    missing,
    message: `This sign-in does not allow that. Run guardian_login with scopes ${[...new Set([...granted, ...missing])].join(", ")}.`,
  };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
    structuredContent: value,
  };
};

// Existing tools resolve the connection on every call, so a login completed
// while the server runs takes effect without a restart.
const makeGuarded = (connection) => (tool, work) => async (args) => {
  try {
    const resolved = await connection.resolve();
    if (!resolved.agent) return loginRequired(resolved.status);
    const granted = resolved.status?.scopes;
    if (Array.isArray(granted)) {
      const missing = (REQUIRED_SCOPES[tool] ?? []).filter(
        (scope) => !granted.includes(scope),
      );
      if (missing.length) return scopeMissing(granted, missing);
    }
    const value = await work(args, resolved.agent, resolved.status ?? {});
    return value && value.error
      ? { ...result(value), isError: true }
      : result(value);
  } catch (error) {
    return failure(error);
  }
};

const uuid = z.string().uuid();
const hash32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);

// Pass `connection` (see connection.mjs). `agent` alone is still accepted and
// is wrapped as a legacy connection.
// `proposalsDir` is where saved proposals are kept (the profile directory).
// Without it they are kept in memory only. `paymentWait` sets the short wait
// for a payment result before the operation ID and status are returned.
export function createGuardianMcpServer({
  connection,
  agent,
  version = "1.0.0",
  proposalsDir,
  paymentWait = { timeoutMs: 20_000, intervalMs: 2_000 },
  newId = () => crypto.randomUUID(),
}) {
  if (!connection && !agent)
    throw new Error("A connection or an agent is required");
  const server = new McpServer({ name: "guardian-agent", version });
  const conn = connection ?? legacyConnectionFromAgent(agent);
  const guarded = makeGuarded(conn);
  const stores = new Map();
  const proposalStore = (status, agentClient) => {
    const origin = agentClient.origin ?? status.origin ?? "unknown";
    const vault = agentClient.vault ?? status.vault ?? "unknown";
    const key = `${origin}\n${String(vault).toLowerCase()}`;
    if (!stores.has(key))
      stores.set(
        key,
        createProposalStore({ dir: proposalsDir, origin, vault }),
      );
    return stores.get(key);
  };

  const view = (entry) => ({
    proposalId: entry.proposalId,
    supplierDisplayId: entry.supplierDisplayId,
    recipient: entry.recipient,
    amount: entry.amount,
    asset: entry.asset,
    purpose: entry.purpose,
    invoiceReference: entry.invoiceReference,
    state: entry.state,
    createdAt: entry.createdAt,
  });

  // Reads the payment, names the outcome and keeps the saved proposal in step.
  async function report(agent, status, store, entry, operationId, wait) {
    const payment = wait
      ? await agent.waitForPayment(operationId, paymentWait)
      : await agent.paymentStatus(operationId);
    const { final, ...outcome } = classifyPayment(payment, {
      origin: agent.origin ?? status.origin,
    });
    if (entry)
      await store
        .update(entry.proposalId, { state: final ? "final" : "submitted" })
        .catch(() => {});
    return {
      ...payment,
      operationId: payment.operationId ?? operationId,
      ...(entry ? { proposalId: entry.proposalId } : {}),
      ...outcome,
    };
  }

  // The agent's vault must still be under the mandate this sign-in was
  // approved for. Legacy mode does not know a mandate, so it skips the check.
  async function activeMandate(agent, status) {
    if (status.mandateId === undefined || status.mandateId === null)
      return { summary: null };
    const summary = await agent.vaultSummary();
    if (String(summary?.mandate?.mandateId) !== String(status.mandateId))
      return {
        summary,
        mismatch: {
          error: "mandate_mismatch",
          message:
            "The vault's active mandate is not the one this sign-in was approved for. Nothing was submitted. Call guardian_login to reconnect.",
        },
      };
    return { summary };
  }

  async function requestPayment(args, agent, status) {
    const { proposalId, wait = true } = args;
    const manualFields = [
      "payeeId",
      "recipient",
      "amount",
      "purpose",
      "operationId",
    ];
    const manual = manualFields.some((name) => args[name] !== undefined);
    if (manual) {
      if (proposalId)
        return {
          error: "invalid_arguments",
          message:
            "Pass either proposalId or the full payment fields, not both.",
        };
      const missing = [...manualFields, "invoiceReference"].filter(
        (name) => args[name] === undefined,
      );
      if (missing.length)
        return {
          error: "invalid_arguments",
          message: `Missing: ${missing.join(", ")}. Or omit all payment fields to pay a saved proposal.`,
        };
      const { mismatch } = await activeMandate(agent, status);
      if (mismatch) return mismatch;
      const submitted = await agent.requestPayment({
        operationId: args.operationId,
        invoiceReference: args.invoiceReference,
        payeeId: args.payeeId,
        proposedRecipient: args.recipient,
        amount: args.amount,
        purpose: args.purpose,
      });
      const operationId = submitted.operationId ?? args.operationId;
      return report(agent, status, null, null, operationId, wait);
    }
    return payProposal(args, agent, status);
  }

  async function payProposal(args, agent, status) {
    const { proposalId, wait = true } = args;
    const store = proposalStore(status, agent);
    let entry;
    if (proposalId) {
      entry = await store.get(proposalId);
      if (!entry)
        return {
          error: "no_proposal",
          message: "No saved proposal has that ID. Run prepare_proposal first.",
        };
    } else {
      const all = await store.list();
      let candidates = all.filter((e) =>
        ["proposed", "reviewed"].includes(e.state),
      );
      // With none waiting, a retry may target a payment that was submitted.
      if (!candidates.length)
        candidates = all.filter((e) => e.state === "submitted");
      if (!candidates.length)
        return {
          error: "no_proposal",
          message:
            "No saved proposal is waiting. Run prepare_proposal on the invoice first, or pass the full payment fields.",
        };
      if (candidates.length > 1)
        return {
          error: "ambiguous_proposal",
          message:
            "More than one saved proposal could be meant. Pass proposalId.",
          candidates: candidates.map(view),
        };
      entry = candidates[0];
    }

    const { summary, mismatch } = await activeMandate(agent, status);
    if (mismatch) return mismatch;

    // A payment already started for this proposal is only ever checked, and
    // re-sent under the same operation ID when Guardian never recorded it.
    if (entry.paymentOperationId) {
      let current = null;
      try {
        current = await agent.paymentStatus(entry.paymentOperationId);
      } catch (error) {
        if (!(error instanceof GuardianApiError && error.status === 404))
          throw error;
      }
      const resend =
        !current ||
        ["awaiting-agent-signature", "signed"].includes(current.status);
      if (!resend)
        return report(
          agent,
          status,
          store,
          entry,
          entry.paymentOperationId,
          wait,
        );
    }
    return submitProposal(args, agent, status, store, entry, summary);
  }

  async function submitProposal(
    args,
    agent,
    status,
    store,
    entry,
    knownSummary,
  ) {
    const { wait = true } = args;
    const summary = knownSummary ?? (await agent.vaultSummary());
    const supplier = entry.supplierDisplayId
      ? await agent.supplierStatus(entry.supplierDisplayId)
      : null;
    let reviewed = entry;
    if (args.invoiceReference !== undefined) {
      if (!entry.invoiceReference)
        reviewed = { ...entry, invoiceReference: args.invoiceReference };
      else if (
        entry.invoiceReference.trim().toLowerCase() !==
        args.invoiceReference.trim().toLowerCase()
      )
        reviewed = {
          ...entry,
          issues: [
            ...entry.issues,
            "invoiceReference differs from the saved proposal",
          ],
        };
    }
    const reasons = reviewProposal({ entry: reviewed, summary, supplier });
    if (reasons.length)
      return {
        status: "needs_review",
        outcome: "needs_review",
        proposalId: entry.proposalId,
        reasons,
        message:
          "Nothing was submitted. A person must check these points; fix the proposal or prepare a new one.",
      };
    const operationId = entry.paymentOperationId ?? newId();
    // Written before anything is sent: a crash or timeout after this point
    // finds the same operation instead of creating another.
    await store.update(entry.proposalId, {
      invoiceReference: reviewed.invoiceReference,
      paymentOperationId: operationId,
      state: "reviewed",
    });
    try {
      await agent.requestPayment({
        operationId,
        invoiceReference: reviewed.invoiceReference,
        payeeId: reviewed.supplierDisplayId,
        proposedRecipient: reviewed.recipient,
        amount: reviewed.amount,
        purpose: reviewed.purpose,
      });
    } catch (error) {
      const base = { operationId, proposalId: entry.proposalId };
      if (error instanceof GuardianApiError)
        return {
          error: error.message,
          code: error.code,
          status: error.status,
          ...base,
          ...(error.details?.existingOperationId
            ? {
                existingOperationId: error.details.existingOperationId,
                existingStatus: error.details.existingStatus,
              }
            : {}),
        };
      return {
        error: "submission_uncertain",
        outcome: "unknown",
        ...base,
        message:
          "The request may or may not have reached Guardian. Call request_payment again with the same proposalId: it checks this operation first and never starts a second payment.",
      };
    }
    await store.update(entry.proposalId, { state: "submitted" });
    return report(agent, status, store, entry, operationId, wait);
  }

  server.registerTool(
    "prepare_proposal",
    {
      title: "Prepare a payment proposal",
      description:
        "Reads invoice text with Guardian's model and returns a suggested payment (payee, recipient, amount, purpose). It moves no funds. supplierDisplayId is the 0x payee ID (32 bytes) of the expected supplier. The model is instructed to refuse ambiguous invoices, and Guardian rejects a proposal with a different supplier ID. Review every field because the model can misread the invoice. Pass jobId to check an earlier proposal. Invoice text is sent to Guardian's model provider; use synthetic invoices on testnet.",
      inputSchema: {
        documentText: z.string().min(1).max(12000).optional(),
        supplierDisplayId: hash32
          .describe(
            "The approved supplier's 0x payee ID (32 bytes), as the invoice shows it",
          )
          .optional(),
        currencyLabel: z.string().min(1).max(32).optional(),
        operationId: uuid.optional(),
        jobId: uuid.optional(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    guarded(
      "prepare_proposal",
      async (
        { documentText, supplierDisplayId, currencyLabel, operationId, jobId },
        agent,
        status,
      ) => {
        let job;
        if (jobId) job = await agent.getProposal(jobId);
        else {
          if (!documentText || !supplierDisplayId)
            throw new Error("documentText and supplierDisplayId are required");
          const started = await agent.prepareProposal({
            operationId,
            documentText,
            supplierDisplayId,
            currencyLabel,
          });
          job = await agent.waitForProposal(started.jobId);
        }
        // A ready proposal is saved so "pay that invoice" can resolve to it
        // later. Saving moves no funds.
        const entry = entryFromJob(job, { supplierDisplayId, currencyLabel });
        if (!entry) return job;
        try {
          const saved = await proposalStore(status, agent).save(entry);
          return {
            ...job,
            savedProposalId: saved.proposalId,
            proposalState: saved.state,
          };
        } catch {
          return {
            ...job,
            saved: false,
            saveError:
              "The proposal could not be saved, so request_payment cannot use it.",
          };
        }
      },
    ),
  );

  server.registerTool(
    "request_payment",
    {
      title: "Request a payment from the vault",
      description:
        "Asks Guardian to pay an approved supplier from this agent's vault, signs the exact payment intent Guardian returns, and submits it. The vault's on-chain limits and approved suppliers decide whether it pays. To pay an invoice, first call prepare_proposal and have the proposal reviewed, then call request_payment with no payment fields (or with proposalId). Guardian re-checks the saved proposal against the supplier and limits, returns status needs_review with reasons instead of paying when anything is off, and saves the payment's operation ID before it submits. Calling it again for the same proposal checks that same operation and never pays twice. Manual form: pass payeeId, recipient, amount, purpose, invoiceReference and operationId together; generate one UUID per intended payment and reuse that same operationId on every retry (timeouts, errors). A retry with the same operationId never pays twice; a new operationId is a new payment. invoiceReference is required: Guardian refuses a second payment to the same supplier from this vault with the same invoice reference (code DUPLICATE_INVOICE, with existingOperationId and existingStatus) while the earlier payment is in progress, held or paid; check that operation with payment_status instead of paying again. A reference becomes free again only once the earlier payment ended without moving funds (for example denied, declined, expired or cancelled). The result has an outcome: confirmed (with a verifierUrl), held (with an ownerReviewUrl; the owner must approve), declined, denied, expired, unknown or pending. It waits briefly, then returns the operationId and current status; check payment_status later. Amount is in MEC, for example \"0.0001\".",
      inputSchema: {
        proposalId: uuid
          .describe(
            "A saved proposal from prepare_proposal (its jobId). Omit it to use the single saved proposal that is waiting. Do not pass payment fields with it.",
          )
          .optional(),
        payeeId: hash32.optional(),
        recipient: address.optional(),
        amount: z
          .string()
          .regex(/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/)
          .optional(),
        purpose: z.string().min(1).max(240).optional(),
        invoiceReference: z
          .string()
          .min(1)
          .max(128)
          .describe(
            "The supplier's invoice number as printed on the invoice (or another ID unique to this invoice). Matched ignoring case and extra spaces.",
          )
          .optional(),
        operationId: uuid.optional(),
        wait: z.boolean().optional(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    guarded("request_payment", requestPayment),
  );

  server.registerTool(
    "list_pending_payments",
    {
      title: "Payments waiting for this agent",
      description:
        "Payments the owner prepared in the Guardian owner console (or this agent started) that wait for this agent's signature. Each shows the supplier ID, recipient, amount in MEC, purpose and when it expires (10 minutes after it was prepared). It moves no funds; use confirm_pending_payment to pay one.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guarded("list_pending_payments", async (_args, agent) => {
      const { requests } = await agent.pendingSignatures();
      return {
        requests: requests.map((item) => ({
          operationId: item.operationId,
          ...item.payment,
          expiresAt: item.expiresAt,
        })),
      };
    }),
  );

  server.registerTool(
    "confirm_pending_payment",
    {
      title: "Confirm a payment the owner prepared",
      description:
        "Signs one waiting payment with this agent's key and submits it, after checking that the intent Guardian returns matches the payment as listed (vault, chain, key, supplier, recipient, amount, purpose, deadline). The vault's on-chain limits and approved suppliers still decide whether it pays. Confirming again returns the existing status; it never pays twice.",
      inputSchema: { operationId: uuid, wait: z.boolean().optional() },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    guarded(
      "confirm_pending_payment",
      async ({ operationId, wait = true }, agent, status) => {
        const { mismatch } = await activeMandate(agent, status);
        if (mismatch) return mismatch;
        const submitted = await agent.confirmPendingSignature(operationId);
        if (!wait || !submitted.operationId) return submitted;
        return report(agent, status, null, null, submitted.operationId, true);
      },
    ),
  );

  server.registerTool(
    "payment_status",
    {
      title: "Payment status",
      description:
        "The current status of one of this agent's payments, checked against the chain: for example submitted, confirmed-executed or confirmed-denied with a reason code. held means the owner is reviewing it; it later becomes confirmed-executed (settlementTransactionHash is the paying transaction), held-declined or held-expired; held-expired-unclosed means it passed its deadline and can no longer pay. expired-unsigned means a prepared payment was not signed before its deadline. expired-signed means a signed payment expired before a relayer nonce was reserved or a transaction sent; nothing was sent.",
      inputSchema: { operationId: uuid },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guarded("payment_status", async ({ operationId }, agent, status) => {
      const payment = await agent.paymentStatus(operationId);
      const outcome = classifyPayment(payment, {
        origin: agent.origin ?? status.origin,
      });
      delete outcome.final;
      return { ...payment, ...outcome };
    }),
  );

  server.registerTool(
    "verify_receipt",
    {
      title: "Verify a payment receipt",
      description:
        "Guardian's verifier evidence for a payment transaction from this agent's vault: the vault's decision, the signed intent and the funds movement, read from the chain.",
      inputSchema: { transactionHash: hash32 },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guarded("verify_receipt", ({ transactionHash }, agent) =>
      agent.receipt(transactionHash),
    ),
  );

  server.registerTool(
    "vault_summary",
    {
      title: "Vault limits and balance",
      description:
        "Reads this agent's vault: the asset, balance, per-payment cap, daily cap, spent today, owner review threshold, whether the vault is frozen and the agent's mandate. Amounts are in the asset's smallest unit (wei). It moves no funds.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guarded("vault_summary", (_args, agent) => agent.vaultSummary()),
  );

  server.registerTool(
    "supplier_status",
    {
      title: "Check one supplier",
      description:
        "Says whether a supplier ID (the 0x payee ID, 32 bytes) is approved in this vault, and the approved payout address. An unknown ID returns known: false. It moves no funds.",
      inputSchema: {
        displayId: hash32.describe("The supplier's 0x payee ID (32 bytes)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guarded("supplier_status", ({ displayId }, agent) =>
      agent.supplierStatus(displayId),
    ),
  );

  server.registerTool(
    "guardian_login",
    {
      title: "Connect this installation to Guardian",
      description:
        "Starts browser sign-in for this installation. It returns at once with a verification link and a code. The owner opens the link, checks the code and signer, and approves; then call guardian_status. Show the link and code to the user and never approve on their behalf. Scopes: status (default), proposals, payments. Ask only for what is needed. A payment interrupted by sign-in is not retried automatically.",
      inputSchema: {
        scopes: z
          .array(z.enum(["status", "proposals", "payments"]))
          .max(3)
          .optional(),
        deviceLabel: z.string().min(1).max(64).optional(),
        openBrowser: z.boolean().optional(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    async ({ scopes, deviceLabel, openBrowser } = {}) => {
      try {
        return managed(
          await conn.login({
            scopes,
            deviceLabel,
            openBrowser: openBrowser === true,
          }),
        );
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "guardian_status",
    {
      title: "Guardian connection status",
      description:
        "Shows whether this installation is connected, the vault, signer, permissions and expiry, and sign-in progress. It never shows keys or tokens.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => {
      try {
        return managed(await conn.status());
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "guardian_logout",
    {
      title: "Disconnect this installation",
      description:
        "Signs this installation out and revokes only its own credential. The local signer key is kept. It does not revoke the on-chain mandate; that is a separate owner action.",
      inputSchema: {},
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async () => {
      try {
        return managed(await conn.logout());
      } catch (error) {
        return failure(error);
      }
    },
  );

  return server;
}
