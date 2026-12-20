// Deterministic grounding of a parsed model proposal against the invoice text
// the model was given. The model is untrusted: these checks catch a model that
// misreads the invoice, invents values, or follows injected instructions to
// emit values that are not in the document at all. They do NOT detect a
// deceptive invoice. If the invoice itself states a wrong amount, purpose, or
// payout address, every check here passes. They also do not prove that the
// matched value is the invoice total: any standalone number in the text
// satisfies the amount check, so a model that picks the wrong line item, tax,
// or quantity still passes. Policy limits and payee approval stay the
// controls for that.
//
// Amount tokenizer limits (documented, deliberately conservative):
// - Accepted: plain decimals (1, 1.00, 0.0001), comma thousands separators in
//   groups of three (1,000.50), currency symbols or codes separated from the
//   digits by a non-alphanumeric character ($1, 1 MEC, MEC 1.00, €1).
// - Rejected as non-amount tokens: digits glued to letters or underscores
//   (INV1001, 1001A, USD1, 1MEC, hex such as 0x12ab), digits joined to other
//   digits by . , - / : # (dates 2026-01-15, times 10:30, INV-1001, #1001,
//   12/31), integer parts with leading zeros (007, 01), malformed groupings
//   (1,0000), and a number followed directly by %.
// - Not supported: European formats (1.000,50), space or apostrophe
//   thousands separators (1 000 is read as the separate tokens 1 and 000),
//   amounts written in words, and non-ASCII digits.

const AMOUNT_TOKEN =
  /(?<![\p{L}\p{N}_.,\-/#]|\p{N}:)((?:[1-9][0-9]{0,2}(?:,[0-9]{3})+|0|[1-9][0-9]*)(?:\.[0-9]+)?)(?![\p{L}\p{N}_%]|[.,\-/:#][\p{L}\p{N}_])/gu

const ADDRESS_TOKEN = /(?<![0-9a-z_])0x[0-9a-f]{40}(?![0-9a-z_])/giu

// Normalizes an unsigned decimal string so "1", "1.00", and "001.0" compare
// equal without floating point.
function normalizeDecimal(value) {
  const [rawInteger, rawFraction = ""] = value.replaceAll(",", "").split(".")
  const integer = rawInteger.replace(/^0+(?=[0-9])/, "")
  const fraction = rawFraction.replace(/0+$/, "")
  return fraction ? `${integer}.${fraction}` : integer
}

export function invoiceAmountTokens(documentText) {
  if (typeof documentText !== "string") return []
  return [...documentText.matchAll(AMOUNT_TOKEN)].map((match) =>
    normalizeDecimal(match[1])
  )
}

function normalizeText(value) {
  return value.normalize("NFC").replace(/\s+/gu, " ").trim().toLowerCase()
}

// proposal: the `proposal` object returned by parseProposalOutput.
// Returns { ok: true } or { ok: false, validationErrorCode }.
export function groundProposal(proposal, documentText) {
  if (typeof documentText !== "string" || !proposal)
    return { ok: false, validationErrorCode: "amount_not_in_invoice" }

  const amount =
    typeof proposal.amount === "string" &&
    /^[0-9]+(?:\.[0-9]+)?$/.test(proposal.amount)
      ? normalizeDecimal(proposal.amount)
      : null
  if (!amount || !invoiceAmountTokens(documentText).includes(amount))
    return { ok: false, validationErrorCode: "amount_not_in_invoice" }

  const purpose =
    typeof proposal.purpose === "string" ? normalizeText(proposal.purpose) : ""
  if (!purpose || !normalizeText(documentText).includes(purpose))
    return { ok: false, validationErrorCode: "purpose_not_in_invoice" }

  const recipient =
    typeof proposal.proposedRecipient === "string"
      ? proposal.proposedRecipient.toLowerCase()
      : ""
  const addresses = [...documentText.matchAll(ADDRESS_TOKEN)].map((match) =>
    match[0].toLowerCase()
  )
  if (!recipient || !addresses.includes(recipient))
    return { ok: false, validationErrorCode: "recipient_not_in_invoice" }

  return { ok: true }
}
