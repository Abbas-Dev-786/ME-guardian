import { getAddress } from "viem"

// The message an agent signs (EIP-191 personal_sign) to ask Guardian to
// prepare a payment from a vault. Field order is fixed, so the agent and the
// server build byte-identical text. The chain ID keeps a request for one
// deployment from being replayed on another. `issuedAt` is unix seconds; Guardian
// accepts it within 5 minutes of its own clock.
export function agentRequestMessage({
  chainId,
  vault,
  operationId,
  payeeId,
  proposedRecipient,
  amount,
  purpose,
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
    `issuedAt: ${issuedAt}`,
  ].join("\n")
}
