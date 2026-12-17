import {
  MAX_INVOICE_DOCUMENT_CHARACTERS,
  fitsInvoiceDocumentBudget,
} from "../../shared/proposal.mjs"

// The input of a proposal job, the same for the owner page and for agents.
// Returns null when valid, otherwise { status, error }.
const KEYS = ["documentText", "supplierDisplayId", "currencyLabel", "decimals"]

export function proposalInputProblem(input) {
  const proposalInput = input?.proposalInput
  if (
    typeof proposalInput?.documentText === "string" &&
    proposalInput.documentText.length > 0 &&
    !fitsInvoiceDocumentBudget(proposalInput.documentText)
  )
    return {
      status: 413,
      error: "Invoice text exceeds the safe model request budget.",
    }
  if (
    !input ||
    typeof input.operationId !== "string" ||
    !/^[0-9a-f-]{36}$/i.test(input.operationId) ||
    !proposalInput ||
    typeof proposalInput !== "object" ||
    Object.keys(proposalInput).some((key) => !KEYS.includes(key)) ||
    typeof proposalInput.documentText !== "string" ||
    proposalInput.documentText.length < 1 ||
    proposalInput.documentText.length > MAX_INVOICE_DOCUMENT_CHARACTERS ||
    typeof proposalInput.supplierDisplayId !== "string" ||
    proposalInput.supplierDisplayId.length < 1 ||
    proposalInput.supplierDisplayId.length > 128 ||
    typeof proposalInput.currencyLabel !== "string" ||
    proposalInput.currencyLabel.length < 1 ||
    proposalInput.currencyLabel.length > 32 ||
    !Number.isInteger(proposalInput.decimals) ||
    proposalInput.decimals < 0 ||
    proposalInput.decimals > 36
  )
    return { status: 400, error: "Invalid payment job input." }
  return null
}
