import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { GuardianApiError } from "./client.mjs";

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

const guarded = (work) => async (args) => {
  try {
    return result(await work(args));
  } catch (error) {
    return failure(error);
  }
};

const uuid = z.string().uuid();
const hash32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);

export function createGuardianMcpServer({ agent, version = "1.0.0" }) {
  const server = new McpServer({ name: "guardian-agent", version });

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
      }) => {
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
      }) => {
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
    guarded(async () => {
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
    guarded(async ({ operationId, wait = true }) => {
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
    guarded(({ operationId }) => agent.paymentStatus(operationId)),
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
    guarded(({ transactionHash }) => agent.receipt(transactionHash)),
  );

  return server;
}
