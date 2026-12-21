// Deterministic grounding of a parsed model proposal against the invoice text
// the model was given. The model is untrusted: these checks catch a model that
// misreads the invoice, invents values, or follows injected instructions to
// emit values that are not in the document at all.
//
// Guarantees, when groundProposal returns { ok: true }:
// - Supplier: the target supplier ID (0x + 64 hex) appears in the invoice,
//   compared case-insensitively and ignoring whitespace and line breaks inside
//   the ID (PDF extraction splits long IDs across lines). The proposal's
//   payeeId equals the target. No value labelled "Supplier ID", "Payee ID", or
//   "Vendor ID" in the invoice starts with 0x unless it is exactly the target.
// - Amount: the proposed amount appears as a number directly tagged with the
//   settlement currency label, case-insensitively: "0.5 MEC" (label after, one
//   or more spaces or tabs), "MEC 0.5", "MEC: 0.5", or "(MEC): 0.5" (label
//   before, optionally followed by ")" and/or ":"). A line break between the
//   number and the label does not count. A number tagged only with another
//   currency, or untagged (a quantity, a row number), does not count. Other
//   currencies elsewhere in the invoice are allowed.
// - Total consistency: exactly one clearly labelled monetary total must be
//   present, in the settlement currency. The amount can wrap to the next
//   non-empty line. Missing, conflicting, multi-currency and ambiguous totals
//   fail closed. "Sub total"/"Subtotal" lines do not count.
// - Purpose: the proposed purpose appears in the invoice after collapsing
//   whitespace, case-insensitively.
// - Recipient: the proposed recipient appears as a whole 0x + 40 hex address.
// - Configuration: the settlement currency label must be a usable code or
//   symbol token (2 to 16 ASCII letters and digits starting with a letter,
//   optionally one "." or "-" suffix such as USDC.e). Anything else, such as
//   the generic "Native asset", fails closed with invalid_currency_label.
//
// Remaining limits:
// - These checks do NOT detect a deceptive invoice. If the invoice itself
//   states a wrong amount, purpose, payout address, or supplier ID, every
//   check passes. Policy limits and payee approval stay the controls for that.
// - The checks cannot determine whether the invoice itself is fraudulent.
// - A number tagged with two currencies ("USD 0.5 MEC") counts as tagged.
// - Supplier labels whose value does not start with 0x ("Supplier ID: ACME")
//   are ignored; only the presence of the target ID is enforced then. An
//   unlabelled 64-hex value that differs from the target (for example a
//   transaction hash) is allowed.
// - The purpose and recipient checks only prove the values occur somewhere
//   in the text, not that they belong to the right field.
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

// 0x + 64 hex digits, allowing whitespace (including line breaks) between the
// digits. Exactly 64 digits, not followed directly by another letter or digit.
const SUPPLIER_ID_SOURCE = String.raw`(?<![0-9a-z_])0x(?:\s*[0-9a-f]){64}(?![0-9a-z_])`
const SUPPLIER_ID_TOKEN = new RegExp(SUPPLIER_ID_SOURCE, "giu")
const SUPPLIER_ID_AT = new RegExp(SUPPLIER_ID_SOURCE, "iuy")
const SUPPLIER_LABEL =
  /(?<![\p{L}\p{N}])(?:supplier|payee|vendor)[ \t]*(?:id|identifier)(?![\p{L}\p{N}])[ \t]*[:#]?\s*/giu
const TARGET_SUPPLIER_ID = /^0x[0-9a-f]{64}$/i

const CURRENCY_LABEL = /^[A-Za-z][A-Za-z0-9]{1,15}(?:[.-][A-Za-z0-9]{1,8})?$/

const H = String.raw`[ \t\u00a0]`
const TOTAL_LABEL =
  /^\s*(?:grand\s+total|total(?:\s+(?:amount|due|payable))?|amount\s+(?:due|payable)|balance(?:\s+(?:due|payable))?|settlement\s+amount|amount\s+to\s+pay)\b/i
const SUBTOTAL_LABEL = /^\s*sub\s*-?\s*total\b/i

// Returns the trimmed label when it can be matched as a currency tag, else
// null. Callers must fail closed on null.
export function usableCurrencyLabel(label) {
  if (typeof label !== "string") return null
  const trimmed = label.trim()
  return CURRENCY_LABEL.test(trimmed) ? trimmed : null
}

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

// Escapes only RegExp syntax characters; "\-" outside a class is invalid
// with the u flag, and "-" is literal there anyway.
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")
}

// Amounts tagged with the settlement currency label, each with whether it is
// stated as a total (see the header comment for the exact rules).
export function settlementAmounts(documentText, currencyLabel) {
  const label = usableCurrencyLabel(currencyLabel)
  if (typeof documentText !== "string" || !label) return []
  const l = escapeRegExp(label)
  const tagAfter = new RegExp(`^${H}+${l}(?![\\p{L}\\p{N}_])`, "iu")
  const tagBefore = new RegExp(
    `(?<![\\p{L}\\p{N}_])${l}\\)?${H}*:?${H}*$`,
    "iu"
  )
  const amounts = []
  for (const match of documentText.matchAll(AMOUNT_TOKEN)) {
    const start = match.index
    const end = start + match[0].length
    const lineStart = documentText.lastIndexOf("\n", start - 1) + 1
    const nextBreak = documentText.indexOf("\n", end)
    const before = documentText.slice(lineStart, start)
    const after = documentText.slice(
      end,
      nextBreak === -1 ? undefined : nextBreak
    )
    if (!tagAfter.test(after) && !tagBefore.test(before)) continue
    amounts.push({
      amount: normalizeDecimal(match[1]),
      total: TOTAL_LABEL.test(before) && !SUBTOTAL_LABEL.test(before),
    })
  }
  return amounts
}

function currencyNearAmount(line, start, end) {
  const before = line.slice(0, start)
  const after = line.slice(end)
  const symbol =
    before.match(/[$€£¥₹₩₽]\s*$/u)?.[0] || after.match(/^\s*[$€£¥₹₩₽]/u)?.[0]
  if (symbol) return symbol.trim()
  const valuePrefix = before.replace(TOTAL_LABEL, "").replace(/^[\s:]+/u, "")
  const beforeCurrency = valuePrefix.match(
    /(?:^|[^\p{L}\p{N}_])([A-Za-z][A-Za-z0-9]*(?:[.-][A-Za-z0-9]+)?)\)?\s*:?\s*$/u
  )?.[1]
  const afterCurrency = after.match(
    /^\s*([A-Za-z][A-Za-z0-9]*(?:[.-][A-Za-z0-9]+)?)(?![\p{L}\p{N}_])/u
  )?.[1]
  return afterCurrency || beforeCurrency || null
}

function labelledTotals(documentText) {
  const lines = documentText.split(/\r?\n/u)
  const totals = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (!TOTAL_LABEL.test(line) || SUBTOTAL_LABEL.test(line)) continue
    let amountLine = line
    let matches = [...line.matchAll(AMOUNT_TOKEN)]
    if (matches.length === 0) {
      let next = index + 1
      while (next < lines.length && !lines[next].trim()) next += 1
      if (next >= lines.length || TOTAL_LABEL.test(lines[next])) {
        totals.push({ amount: null, currency: null })
        continue
      }
      amountLine = lines[next]
      matches = [...amountLine.matchAll(AMOUNT_TOKEN)]
    }
    if (matches.length !== 1) {
      totals.push({ amount: null, currency: null })
      continue
    }
    const match = matches[0]
    totals.push({
      amount: normalizeDecimal(match[1]),
      currency: currencyNearAmount(
        amountLine,
        match.index,
        match.index + match[0].length
      ),
    })
  }
  return totals
}

function compactHex(value) {
  return value.replace(/\s+/gu, "").toLowerCase()
}

function supplierProblem(proposal, documentText, target) {
  if (
    typeof proposal.payeeId !== "string" ||
    proposal.payeeId.toLowerCase() !== target
  )
    return "supplier_mismatch"
  for (const label of documentText.matchAll(SUPPLIER_LABEL)) {
    const at = label.index + label[0].length
    if (!/^0x/i.test(documentText.slice(at, at + 2))) continue
    SUPPLIER_ID_AT.lastIndex = at
    const value = SUPPLIER_ID_AT.exec(documentText)
    if (!value || compactHex(value[0]) !== target)
      return "conflicting_supplier_id"
  }
  const ids = [...documentText.matchAll(SUPPLIER_ID_TOKEN)].map((match) =>
    compactHex(match[0])
  )
  return ids.includes(target) ? null : "supplier_not_in_invoice"
}

function normalizeText(value) {
  return value.normalize("NFC").replace(/\s+/gu, " ").trim().toLowerCase()
}

function failure(validationErrorCode) {
  return { ok: false, validationErrorCode }
}

// proposal: the `proposal` object returned by parseProposalOutput.
// options.currencyLabel: the settlement asset's code or symbol, e.g. "MEC".
// options.supplierId: the target supplier ID, 0x + 64 hex.
// Returns { ok: true } or { ok: false, validationErrorCode }. Both options are
// required; a missing or unusable value fails closed.
export function groundProposal(
  proposal,
  documentText,
  { currencyLabel, supplierId } = {}
) {
  if (!usableCurrencyLabel(currencyLabel))
    return failure("invalid_currency_label")
  if (typeof supplierId !== "string" || !TARGET_SUPPLIER_ID.test(supplierId))
    return failure("invalid_target_supplier_id")
  if (typeof documentText !== "string" || !proposal)
    return failure("amount_not_in_invoice")

  const supplier = supplierProblem(
    proposal,
    documentText,
    supplierId.toLowerCase()
  )
  if (supplier) return failure(supplier)

  const amount =
    typeof proposal.amount === "string" &&
    /^[0-9]+(?:\.[0-9]+)?$/.test(proposal.amount)
      ? normalizeDecimal(proposal.amount)
      : null
  if (!amount || !invoiceAmountTokens(documentText).includes(amount))
    return failure("amount_not_in_invoice")
  const tagged = settlementAmounts(documentText, currencyLabel)
  if (!tagged.some((entry) => entry.amount === amount))
    return failure("amount_not_in_settlement_currency")
  const totals = labelledTotals(documentText)
  if (
    totals.length !== 1 ||
    totals[0].amount !== amount ||
    totals[0].currency?.toLowerCase() !== currencyLabel.toLowerCase()
  )
    return failure("conflicting_settlement_total")

  const purpose =
    typeof proposal.purpose === "string" ? normalizeText(proposal.purpose) : ""
  if (!purpose || !normalizeText(documentText).includes(purpose))
    return failure("purpose_not_in_invoice")

  const recipient =
    typeof proposal.proposedRecipient === "string"
      ? proposal.proposedRecipient.toLowerCase()
      : ""
  const addresses = [...documentText.matchAll(ADDRESS_TOKEN)].map((match) =>
    match[0].toLowerCase()
  )
  if (!recipient || !addresses.includes(recipient))
    return failure("recipient_not_in_invoice")

  return { ok: true }
}
