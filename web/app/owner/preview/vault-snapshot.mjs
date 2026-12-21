import { createPublicClient, formatEther, getAddress, http } from "viem"
import vaultAbi from "@/shared/abi/GuardianVault.json" with { type: "json" }
import demoExamples from "@/shared/demo-examples.json" with { type: "json" }

// Recorded evidence for the demo vault, used when the chain cannot be read.
// Every value comes from files already shipped with the app.
export const PREVIEW_VAULT = getAddress(demoExamples.vault)
export const SUPPLIER = {
  name: "Guardian Demo Supplies",
  id: demoExamples.simulation.presets[0].supplierId,
}

export const RECORDED = {
  owner: demoExamples.enrollment.owner,
  payout: demoExamples.simulation.approvedPayout,
  perTxCap: demoExamples.simulation.perTransactionCap,
  recordedOn: demoExamples.recordedOn,
  mandates: [
    {
      agentId: demoExamples.enrollment.enrolled.agentId,
      status: "Active when recorded",
      note: `Enrolled at block ${demoExamples.enrollment.enrolled.blockNumber}`,
      txHash: demoExamples.enrollment.enrolled.transactionHash,
    },
    {
      agentId: demoExamples.enrollment.revoked.agentId,
      status: "Revoked",
      note: `Revoked at block ${demoExamples.enrollment.revoked.blockNumber}`,
      txHash: demoExamples.enrollment.revoked.transactionHash,
    },
  ],
}

// Recorded decisions with the reason code the vault gave (0 = allowed).
const REASON = { executed: 0, "changed-address": 10, "revoked-mandate": 2 }
export const DECISIONS = demoExamples.scenarios.map((scenario) => ({
  id: scenario.id,
  title: scenario.title,
  executed: scenario.outcome === "Payment executed",
  reasonCode: REASON[scenario.id] ?? null,
  txHash: scenario.txHash,
}))

const TIMEOUT_MS = 6000

// Reads public vault state straight from the chain with a short timeout.
// Never throws: on any failure `live` is false and the caller shows recorded
// evidence instead.
export async function readVaultSnapshot() {
  try {
    const client = createPublicClient({
      transport: http(demoExamples.enrollment.rpcUrl, {
        timeout: TIMEOUT_MS,
        retryCount: 0,
      }),
    })
    const base = { address: PREVIEW_VAULT, abi: vaultAbi }
    const [balance, perTxCap, dailyCap, frozen, owner, payee] =
      await Promise.all([
        client.getBalance({ address: PREVIEW_VAULT }),
        client.readContract({ ...base, functionName: "perTxCap" }),
        client.readContract({ ...base, functionName: "dailyCap" }),
        client.readContract({ ...base, functionName: "frozen" }),
        client.readContract({ ...base, functionName: "owner" }),
        client.readContract({
          ...base,
          functionName: "approvedPayees",
          args: [SUPPLIER.id],
        }),
      ])
    return {
      live: true,
      balance: balance.toString(),
      perTxCap: perTxCap.toString(),
      dailyCap: dailyCap.toString(),
      frozen,
      owner,
      payout: payee[2] ? payee[0] : null,
      payoutActive: payee[2],
    }
  } catch {
    return { live: false }
  }
}

export function formatMec(wei) {
  try {
    return `${formatEther(BigInt(wei))} MEC`
  } catch {
    return "Unavailable"
  }
}
