import { getAddress } from "viem";

// The text an agent signs (EIP-191 personal_sign) to ask Guardian to prepare a
// payment from a vault. It must be byte-identical to the server's copy in
// web/shared/agent-request.mjs; tests/agent-request-message.test.mjs checks
// that. Field order is fixed. `issuedAt` is unix seconds; Guardian accepts it
// within 5 minutes of its own clock. `invoiceReference` is signed as sent (a
// missing one as "").
export function agentRequestMessage({
  chainId,
  vault,
  operationId,
  payeeId,
  proposedRecipient,
  amount,
  purpose,
  invoiceReference,
  issuedAt,
}) {
  return [
    "Guardian agent payment request",
    `chainId: ${Number(chainId)}`,
    `vault: ${getAddress(vault)}`,
    `operationId: ${String(operationId).toLowerCase()}`,
    `payeeId: ${String(payeeId).toLowerCase()}`,
    `recipient: ${getAddress(proposedRecipient)}`,
    `amount: ${amount}`,
    `purpose: ${JSON.stringify(purpose)}`,
    `invoiceReference: ${JSON.stringify(invoiceReference ?? "")}`,
    `issuedAt: ${issuedAt}`,
  ].join("\n");
}
