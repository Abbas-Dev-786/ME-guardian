import { getAddress } from "viem"

// The message an agent signs (EIP-191 personal_sign) to ask Guardian to
// prepare a payment from a vault. Field order is fixed, so the agent and the
// server build byte-identical text. The chain ID keeps a request for one
// deployment from being replayed on another. `issuedAt` is unix seconds; Guardian
// accepts it within 5 minutes of its own clock. `invoiceReference` is signed
// as sent (a missing one as ""), so Guardian matches duplicates on the
// reference the agent's key approved.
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
  ].join("\n")
}

// An invoice reference is the supplier's invoice number or another ID that is
// unique per invoice. Guardian refuses a second live payment to the same
// supplier from the same vault with the same reference.
export const INVOICE_REFERENCE_MAX_LENGTH = 128

// No control, format (zero-width), private-use or unassigned characters and
// no line breaks, so two references that look the same compare the same.
const UNPRINTABLE = /[\p{C}\p{Zl}\p{Zp}]/u

// Why `value` is not a valid invoice reference, or null when it is.
export function invoiceReferenceProblem(value) {
  if (typeof value !== "string") return "invoiceReference must be a string"
  const trimmed = value.trim()
  if (trimmed.length < 1 || trimmed.length > INVOICE_REFERENCE_MAX_LENGTH)
    return `invoiceReference must be 1 to ${INVOICE_REFERENCE_MAX_LENGTH} characters`
  if (UNPRINTABLE.test(trimmed))
    return "invoiceReference must contain only printable characters"
  return null
}

// The form references are matched in: Unicode NFKC, trimmed, runs of
// whitespace as one space, lower case. "INV 0042" and " inv  0042" match.
export function normalizeInvoiceReference(value) {
  // Invoice references are often copied from PDFs with separators inserted
  // inconsistently. Compatibility-normalize, then disregard separators so
  // INV-42, INV 42 and INV42 reserve the same invoice.
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/[^\p{L}\p{N}]/gu, "")
}
