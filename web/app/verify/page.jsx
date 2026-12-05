import { connection } from "next/server"
import Link from "next/link"
import {
  ArrowUpRight,
  CircleHelp,
  Fingerprint,
  ShieldCheck,
} from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent } from "@/components/ui/card"
import {
  configuredMandateId,
  verifiedMandate,
} from "@/server/verification/runtime.mjs"
import { ReceiptLookup } from "./receipt-lookup"

function Detail({ label, children }) {
  return (
    <div className="grid gap-1 border-b border-[#e8ece7] py-4 last:border-0 sm:grid-cols-[12rem_minmax(0,1fr)] sm:gap-5">
      <dt className="text-sm text-[#68766e]">{label}</dt>
      <dd className="text-sm leading-6 font-medium break-all text-[#23382e]">
        {children}
      </dd>
    </div>
  )
}

export default async function VerifyPage() {
  await connection()
  const configuredId = await configuredMandateId()
  let mandate = null
  let error = ""
  if (!configuredId || !/^[1-9][0-9]{0,77}$/.test(configuredId)) {
    error = "No mandate is configured yet."
  } else {
    try {
      mandate = await verifiedMandate(BigInt(configuredId))
    } catch {
      error = "Current mandate data is unavailable. Please try again later."
    }
  }
  const active = mandate?.authorization === "Active"

  return (
    <main className="mx-auto max-w-6xl px-5 pt-10 pb-20 text-[#20352b] sm:px-8 sm:pt-16 lg:px-10">
      <Link
        href="/"
        className="mb-8 inline-flex items-center gap-2 text-sm font-medium text-[#61796a] hover:text-[#1f4933] focus-visible:outline-2 focus-visible:outline-offset-4"
      >
        ← Back to Guardian
      </Link>
      <div className="grid items-end gap-8 border-b border-[#dce4dc] pb-10 md:grid-cols-[1fr_19rem] md:pb-14">
        <div>
          <div className="mb-5 flex items-center gap-2 text-sm font-medium text-[#6a7e70]">
            <ShieldCheck aria-hidden="true" className="size-4" /> Guardian
            verification
          </div>
          <h1 className="max-w-2xl text-4xl leading-[1.08] font-medium tracking-[-0.04em] text-[#1d3428] sm:text-5xl lg:text-6xl">
            Clarity for every payment.
          </h1>
          <p className="mt-5 max-w-xl text-base leading-7 text-[#68776c] sm:text-lg">
            Review the agent’s current authority and inspect a payment decision
            using its transaction hash.
          </p>
        </div>
        <div className="rounded-2xl bg-[#e9f0e8] p-5 text-sm leading-6 text-[#385646]">
          <Fingerprint aria-hidden="true" className="mb-4 size-5" />A public
          view of the evidence behind Guardian’s payment decisions. No wallet
          required.
        </div>
      </div>

      <div className="mt-9 grid items-start gap-8 lg:grid-cols-[minmax(0,1fr)_20rem] lg:gap-12">
        <section aria-labelledby="mandate-heading">
          <div className="mb-5 flex flex-wrap items-end justify-between gap-4">
            <div>
              <p className="text-sm font-medium text-[#9a744e]">
                Current authority
              </p>
              <h2
                id="mandate-heading"
                className="mt-1 text-2xl font-medium tracking-[-0.03em]"
              >
                Agent mandate
              </h2>
            </div>
            {mandate && (
              <Badge
                className={`h-auto rounded-full border-0 px-3 py-1.5 text-xs font-medium ${active ? "bg-[#e3f1e5] text-[#27633c]" : "bg-[#f4ebe0] text-[#8a5a2a]"}`}
              >
                {mandate.authorization}
              </Badge>
            )}
          </div>
          {error ? (
            <Card className="rounded-2xl bg-white py-0 ring-[#dfe7df]">
              <CardContent className="flex items-start gap-3 p-6 text-sm leading-6 text-[#68776c]">
                <CircleHelp
                  aria-hidden="true"
                  className="mt-0.5 size-5 shrink-0 text-[#9a744e]"
                />
                <p role="status">{error}</p>
              </CardContent>
            </Card>
          ) : (
            <Card className="rounded-2xl bg-white py-0 shadow-[0_12px_40px_rgba(31,55,39,0.04)] ring-[#dfe7df]">
              <CardContent className="p-5 sm:p-7">
                <div className="flex items-start gap-4 border-b border-[#e8ece7] pb-6">
                  <div className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-[#eaf1e9] text-[#3f7151]">
                    <Fingerprint aria-hidden="true" className="size-5" />
                  </div>
                  <div>
                    <p className="font-medium text-[#20392b]">
                      {mandate.observation?.label ||
                        "Identity observation unavailable"}
                    </p>
                    <p className="mt-1 text-sm leading-6 text-[#6c7a70]">
                      {mandate.observation?.assurance ||
                        "No matching observation is available for this mandate."}
                    </p>
                  </div>
                </div>
                <dl>
                  <Detail label="Association checked">
                    {mandate.observation?.checkedAt || "Unavailable"}
                  </Detail>
                  <Detail label="Enrollment attestation">
                    Issuer {mandate.enrollment.issuerId}, epoch{" "}
                    {mandate.enrollment.epoch}, expires at Unix time{" "}
                    {mandate.enrollment.expiresAt}
                    {mandate.enrollment.expired ? " (expired)" : ""}
                    {mandate.enrollment.revoked ? " (revoked)" : ""}
                  </Detail>
                  <Detail label="Current agent authorization">
                    {mandate.authorization}
                  </Detail>
                  <Detail label="Assurance level">
                    {mandate.observation?.assurance || "Unavailable"}
                  </Detail>
                  <Detail label="Owner">{mandate.owner}</Detail>
                  <Detail label="Agent signer">{mandate.agentSigner}</Detail>
                  <Detail label="Vault">{mandate.vault}</Detail>
                  <Detail label="Source block">
                    {mandate.source.blockNumber} · {mandate.source.blockHash}
                  </Detail>
                </dl>
              </CardContent>
            </Card>
          )}
        </section>
        <aside className="space-y-4">
          <div className="rounded-2xl bg-[#213b2e] p-6 text-[#f5f8f2]">
            <ArrowUpRight
              aria-hidden="true"
              className="mb-7 size-5 text-[#a8c0a6]"
            />
            <h2 className="text-xl font-medium tracking-[-0.02em]">
              Look up a payment
            </h2>
            <p className="mt-2 text-sm leading-6 text-[#c1cfc0]">
              Enter a transaction hash to see the decision and its on-chain
              context.
            </p>
            <ReceiptLookup />
          </div>
          <p className="px-1 text-xs leading-5 text-[#78877b]">
            The mandate shows current authority. A payment receipt records the
            state when that decision was made.
          </p>
        </aside>
      </div>
    </main>
  )
}
