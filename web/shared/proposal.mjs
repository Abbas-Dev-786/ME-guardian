import { getAddress, zeroAddress } from "viem"

const fields = ["kind", "payeeId", "proposedRecipient", "amount", "purpose"]
export const MAX_INVOICE_DOCUMENT_CHARACTERS = 12000
export const MAX_INVOICE_DOCUMENT_JSON_BYTES = 3500

export function fitsInvoiceDocumentBudget(value) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_INVOICE_DOCUMENT_CHARACTERS
  )
    return false
  return (
    new TextEncoder().encode(JSON.stringify(value)).byteLength <=
    MAX_INVOICE_DOCUMENT_JSON_BYTES
  )
}

function hasExactFields(value) {
  return (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === fields.length &&
    fields.every((field) => Object.hasOwn(value, field))
  )
}

export function parseProposalOutput(value, { decimals }) {
  if (!hasExactFields(value)) throw new Error("Invalid proposal schema")
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255)
    throw new Error("Invalid asset precision")

  if (value.kind === "refusal") {
    if (fields.slice(1).some((field) => value[field] !== null))
      throw new Error("Refusal must not include payment data")
    return { kind: "refused" }
  }

  if (value.kind !== "payment") throw new Error("Invalid proposal kind")
  if (
    typeof value.payeeId !== "string" ||
    !/^0x[0-9a-f]{64}$/i.test(value.payeeId) ||
    /^0x0{64}$/i.test(value.payeeId)
  )
    throw new Error("Invalid supplier ID")

  let proposedRecipient
  try {
    proposedRecipient = getAddress(value.proposedRecipient)
  } catch {
    throw new Error("Invalid proposed recipient")
  }
  if (proposedRecipient === zeroAddress)
    throw new Error("Invalid proposed recipient")

  if (
    typeof value.amount !== "string" ||
    !/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(value.amount) ||
    !/[1-9]/.test(value.amount) ||
    (value.amount.includes(".") && value.amount.split(".")[1].length > decimals)
  )
    throw new Error("Invalid payment amount")
  if (
    typeof value.purpose !== "string" ||
    value.purpose.trim().length < 1 ||
    value.purpose.length > 240
  )
    throw new Error("Invalid payment purpose")

  return {
    kind: "proposal",
    proposal: {
      payeeId: value.payeeId.toLowerCase(),
      proposedRecipient,
      amount: value.amount,
      purpose: value.purpose.trim(),
    },
  }
}
