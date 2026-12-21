import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { GuardianApiError } from "./client.mjs";
import { legacyConnectionFromAgent } from "./connection.mjs";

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

// Existing tools resolve the connection on every call, so a login completed
// while the server runs takes effect without a restart.
const makeGuarded = (connection) => (work) => async (args) => {
  try {
    const resolved = await connection.resolve();
    if (!resolved.agent) return loginRequired(resolved.status);
    return result(await work(args, resolved.agent));
  } catch (error) {
    return failure(error);
  }
};

const uuid = z.string().uuid();
const hash32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);

// Pass `connection` (see connection.mjs). `agent` alone is still accepted and
// is wrapped as a legacy connection.
export function createGuardianMcpServer({
  connection,
  agent,
  version = "1.0.0",
}) {
  if (!connection && !agent)
    throw new Error("A connection or an agent is required");
  const server = new McpServer({ name: "guardian-agent", version });
  const conn = connection ?? legacyConnectionFromAgent(agent);
  const guarded = makeGuarded(conn);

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
      async ({
        documentText,
        supplierDisplayId,
        currencyLabel,
        operationId,
        jobId,
      }, agent) => {
        if (jobId) return agent.getProposal(jobId);
        if (!documentText || !supplierDisplayId)
          throw new Error("documentText and supplierDisplayId are required");
        const job = await agent.prepareProposal({
          operationId,
          documentText,
          supplierDisplayId,
          currencyLabel,
        });
        return agent.waitForProposal(job.jobId);
      },
    ),
  );

  server.registerTool(
    "request_payment",
    {
      title: "Request a payment from the vault",
      description:
        "Asks Guardian to pay an approved supplier from this agent's vault, signs the exact payment intent Guardian returns, and submits it. The vault's on-chain limits and approved suppliers decide whether it pays. operationId is required: generate one UUID per intended payment and reuse that same operationId on every retry (timeouts, errors). A retry with the same operationId never pays twice; a new operationId is a new payment. invoiceReference is required: Guardian refuses a second payment to the same supplier from this vault with the same invoice reference (code DUPLICATE_INVOICE, with existingOperationId and existingStatus) while the earlier payment is in progress, held or paid; check that operation with payment_status instead of paying again. A reference becomes free again only once the earlier payment ended without moving funds (for example denied, declined, expired or cancelled). A held result means the owner must review it; check payment_status later. Amount is in MEC, for example \"0.0001\".",
      inputSchema: {
        payeeId: hash32,
        recipient: address,
        amount: z.string().regex(/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/),
        purpose: z.string().min(1).max(240),
        invoiceReference: z
          .string()
          .min(1)
          .max(128)
          .describe(
            "The supplier's invoice number as printed on the invoice (or another ID unique to this invoice). Matched ignoring case and extra spaces.",
          ),
        operationId: uuid,
        wait: z.boolean().optional(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    guarded(
      async ({
        payeeId,
        recipient,
        amount,
        purpose,
        invoiceReference,
        operationId,
        wait = true,
      }, agent) => {
        const submitted = await agent.requestPayment({
          operationId,
          invoiceReference,
          payeeId,
          proposedRecipient: recipient,
          amount,
          purpose,
        });
        if (!wait || !submitted.operationId) return submitted;
        return agent.waitForPayment(submitted.operationId);
      },
    ),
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
    guarded(async (_args, agent) => {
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
    guarded(async ({ operationId, wait = true }, agent) => {
      const submitted = await agent.confirmPendingSignature(operationId);
      if (!wait || !submitted.operationId) return submitted;
      return agent.waitForPayment(submitted.operationId);
    }),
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
    guarded(({ operationId }, agent) => agent.paymentStatus(operationId)),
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
    guarded(({ transactionHash }, agent) => agent.receipt(transactionHash)),
  );

  server.registerTool(
    "guardian_login",
    {
      title: "Connect this installation to Guardian",
      description:
        "Starts browser sign-in for this installation. It returns at once with a verification link and a code. The owner opens the link, checks the code and signer, and approves; then call guardian_status. Show the link and code to the user and never approve on their behalf. Scopes: status (default), proposals, payments. Ask only for what is needed. A payment interrupted by sign-in is not retried automatically.",
      inputSchema: {
        scopes: z.array(z.enum(["status", "proposals", "payments"])).max(3).optional(),
        deviceLabel: z.string().min(1).max(64).optional(),
        openBrowser: z.boolean().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ scopes, deviceLabel, openBrowser } = {}) => {
      try {
        return managed(
          await conn.login({ scopes, deviceLabel, openBrowser: openBrowser === true }),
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
