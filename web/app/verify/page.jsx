import { connection } from "next/server"
import Link from "next/link"
import { ArrowUpRight, Fingerprint, ShieldCheck } from "lucide-react"
import {
  configuredMandateId,
  verifiedMandate,
} from "@/server/verification/runtime.mjs"
import { loadConfig } from "@/scripts/lib/config.mjs"
import { ReceiptLookup } from "./receipt-lookup"
import { MandateSection } from "./mandate-view"
import { BrowserMandate } from "./browser-mandate"

export const metadata = { title: "Verify a payment" }

// Public, non-secret settings the browser fallback needs to read a mandate
// itself when the server read is unavailable. Returns null if no deployment
// manifest is configured.
function browserConfig() {
  try {
    const config = loadConfig()
    const deploymentJson = process.env.GUARDIAN_DEPLOYMENT_JSON
    if (!deploymentJson) return null
    return {
      rpcUrl: config.rpcUrl,
      chainId: config.chainId,
      deploymentJson,
      observationJson: process.env.GUARDIAN_IDENTITY_OBSERVATION_JSON || "",
    }
  } catch {
    return null
  }
}

export default async function VerifyPage() {
  await connection()
  const configuredId = await configuredMandateId()
  const valid = configuredId && /^[1-9][0-9]{0,77}$/.test(configuredId)
  let mandate = null
  let error = ""
  let unavailable = false
  if (!valid) {
    error = "No mandate is configured yet."
  } else {
    try {
      mandate = await verifiedMandate(BigInt(configuredId))
    } catch {
      unavailable = true
      error = "Current mandate data is unavailable. Please try again later."
    }
  }
  const fallback = unavailable ? browserConfig() : null

  return (
    <main className="mx-auto max-w-6xl px-5 pt-10 pb-20 text-[#20352b] sm:px-8 sm:pt-16 lg:px-10">
      <Link
        href="/"
        className="mb-8 inline-flex min-h-6 items-center gap-2 py-1 text-sm font-medium text-[#61796a] hover:text-[#1f4933] focus-visible:outline-2 focus-visible:outline-offset-4"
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
            Check an agent or payment.
          </h1>
          <p className="mt-5 max-w-xl text-base leading-7 text-[#68776c] sm:text-lg">
            See whether the agent is currently authorized, then use a
            transaction hash to check the outcome of a payment request.
          </p>
        </div>
        <div className="rounded-2xl bg-[#e9f0e8] p-5 text-sm leading-6 text-[#385646]">
          <Fingerprint aria-hidden="true" className="mb-4 size-5" />A public
          view of Guardian’s payment records. You do not need to connect a
          wallet.
        </div>
      </div>

      <div className="mt-9 grid items-start gap-8 lg:grid-cols-[minmax(0,1fr)_20rem] lg:gap-12">
        {fallback ? (
          <BrowserMandate agentId={configuredId} config={fallback} />
        ) : (
          <MandateSection mandate={mandate} error={error} />
        )}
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
              Paste the transaction hash from a payment to see whether it was
              executed or denied, and what the chain recorded.
            </p>
            <ReceiptLookup />
          </div>
          <p className="px-1 text-xs leading-5 text-[#78877b]">
            Current authorization can change. A payment record shows what
            happened when that particular request was processed.
          </p>
        </aside>
      </div>
    </main>
  )
}
