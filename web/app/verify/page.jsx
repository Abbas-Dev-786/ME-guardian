import { connection } from "next/server"
import { verifiedMandate } from "@/server/verification/runtime.mjs"

export default async function VerifyPage() {
  await connection()
  const configuredId = process.env.GUARDIAN_AGENT_ID
  if (!configuredId || !/^[1-9][0-9]{0,77}$/.test(configuredId)) {
    return (
      <main className="mx-auto max-w-xl p-6">
        <h1 className="text-2xl font-semibold">Mandate verification</h1>
        <p className="mt-4">No mandate is configured yet.</p>
      </main>
    )
  }
  let mandate
  try {
    mandate = await verifiedMandate(BigInt(configuredId))
  } catch {
    return (
      <main className="mx-auto max-w-xl p-6">
        <h1 className="text-2xl font-semibold">Mandate verification</h1>
        <p className="mt-4">Current mandate data is unavailable.</p>
      </main>
    )
  }
  return (
    <main className="mx-auto max-w-xl space-y-4 p-6 break-all">
      <h1 className="text-2xl font-semibold">Mandate verification</h1>
      <p>{mandate.observation?.label || "Identity observation unavailable"}</p>
      <dl className="space-y-3">
        <div>
          <dt>Association checked at</dt>
          <dd>{mandate.observation?.checkedAt || "Unavailable"}</dd>
        </div>
        <div>
          <dt>Enrollment attestation</dt>
          <dd>
            Issuer {mandate.enrollment.issuerId}, epoch{" "}
            {mandate.enrollment.epoch}, expires at Unix time{" "}
            {mandate.enrollment.expiresAt}
            {mandate.enrollment.expired ? " (expired)" : ""}
            {mandate.enrollment.revoked ? " (revoked)" : ""}
          </dd>
        </div>
        <div>
          <dt>Current agent authorization</dt>
          <dd>{mandate.authorization}</dd>
        </div>
        <div>
          <dt>Assurance level</dt>
          <dd>{mandate.observation?.assurance || "Unavailable"}</dd>
        </div>
        <div>
          <dt>Owner</dt>
          <dd>{mandate.owner}</dd>
        </div>
        <div>
          <dt>Agent signer</dt>
          <dd>{mandate.agentSigner}</dd>
        </div>
        <div>
          <dt>Vault</dt>
          <dd>{mandate.vault}</dd>
        </div>
        <div>
          <dt>Source block</dt>
          <dd>
            {mandate.source.blockNumber} · {mandate.source.blockHash}
          </dd>
        </div>
      </dl>
    </main>
  )
}
