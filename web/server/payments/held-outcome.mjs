import vaultAbi from "../../shared/abi/GuardianVault.json" with { type: "json" }

// An operation whose request transaction ended in PaymentHeld is waiting for the
// owner. The vault records how that hold ended (HoldStatus), so read it from
// the chain instead of guessing. Returns null while the hold is still open.
const OUTCOMES = {
  3: { status: "held-declined", decision: "HeldPaymentDeclined" },
  4: { status: "confirmed-executed", decision: "PaymentExecuted" },
  5: { status: "held-expired", decision: "HeldPaymentExpired" },
}

export async function heldOutcome(client, deployment, requestHash) {
  const held = await client.readContract({
    address: deployment.vault,
    abi: vaultAbi,
    functionName: "getHeldPayment",
    args: [requestHash],
  })
  return OUTCOMES[Number(held[1])] ?? null
}

// Statuses that end an operation. "held" is not one of them: it stays open
// until the owner approves, declines or lets the hold expire.
export const HELD_RESOLVED = ["held-declined", "held-expired"]
