// A browser-side replay of part of the vault's payment policy for the demo
// page. It implements 4 of the 14 checks in PolicyChecks.firstFailure (reasons
// 2, 10, 11 and 12), in the contract's order and with its reason codes. The
// other checks (frozen vault, expired mandate or intent, stale policy, payee
// state, daily cap, balance and so on) are not modelled. It sends nothing
// anywhere. The vault on chain is the authority; this exists so a visitor can
// see why it decides as it does, next to a real recorded run of the same rule.

const ADDRESS = /^0x[0-9a-fA-F]{40}$/
const DECIMAL = /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/

// MEC has 18 decimals. Returns null for anything that is not a plain amount.
export function toBaseUnits(text, decimals = 18) {
  const value = String(text ?? "").trim()
  if (!DECIMAL.test(value)) return null
  const [whole, fraction = ""] = value.split(".")
  if (fraction.length > decimals) return null
  return BigInt(whole + fraction.padEnd(decimals, "0"))
}

export function simulateVault({
  proposedRecipient,
  amount,
  approvedPayout,
  perTransactionCap,
  mandateRevoked,
}) {
  const recipient = String(proposedRecipient ?? "").trim()
  if (!ADDRESS.test(recipient))
    return { outcome: "invalid", reasonCode: null, input: "recipient" }
  const units = toBaseUnits(amount)
  if (units === null)
    return { outcome: "invalid", reasonCode: null, input: "amount" }
  if (mandateRevoked) return { outcome: "denied", reasonCode: 2 }
  if (recipient.toLowerCase() !== approvedPayout.toLowerCase())
    return { outcome: "denied", reasonCode: 10 }
  if (units === 0n) return { outcome: "denied", reasonCode: 11 }
  if (units > BigInt(perTransactionCap))
    return { outcome: "denied", reasonCode: 12 }
  return { outcome: "executed", reasonCode: null }
}

// The recorded run that exercised the same rule, if one exists.
export function matchingRecord(result, scenarios) {
  const id =
    result.outcome === "executed"
      ? "executed"
      : result.reasonCode === 10
        ? "changed-address"
        : result.reasonCode === 2
          ? "revoked-mandate"
          : null
  return scenarios.find((scenario) => scenario.id === id) ?? null
}
import { groundProposal } from "./proposal-grounding.mjs"

export function validateDemoInvoice({ preset, payout, amount }) {
  return groundProposal(
    {
      payeeId: preset.supplierId,
      proposedRecipient: payout,
      amount,
      purpose: preset.purpose,
    },
    preset.text.replace("{payout}", payout).replace("{amount}", amount),
    { currencyLabel: "MEC", supplierId: preset.supplierId }
  )
}
