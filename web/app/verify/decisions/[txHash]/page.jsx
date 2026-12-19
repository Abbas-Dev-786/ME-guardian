import { connection } from "next/server"
import Link from "next/link"
import { ArrowLeft } from "lucide-react"
import { verifyPaymentReceipt } from "@/server/verification/receipt.mjs"
import { loadConfig } from "@/scripts/lib/config.mjs"
import { SiteHeader } from "@/components/site-header"
import { DecisionView } from "./decision-view"
import { BrowserDecision } from "./browser-decision"

export const runtime = "nodejs"

export const metadata = { title: "Payment decision" }

// Public, non-secret settings the browser fallback needs to read the chain
// itself when the server read is unavailable. Returns null if the deployment
// manifest is not configured, in which case no fallback is offered.
function browserConfig() {
  try {
    const config = loadConfig()
    const deploymentJson = process.env.GUARDIAN_DEPLOYMENT_JSON
    if (!deploymentJson) return null
    return {
      rpcUrl: config.rpcUrl,
      chainId: config.chainId,
      confirmations: config.confirmations,
      deploymentJson,
      platformJson: process.env.GUARDIAN_PLATFORM_JSON || "",
    }
  } catch {
    return null
  }
}

export default async function DecisionPage({ params }) {
  await connection()
  const { txHash } = await params
  const evidence = await verifyPaymentReceipt(txHash)
  const fallback = evidence.status === "unavailable" ? browserConfig() : null
  return (
    <div className="min-h-screen bg-[#f6f7f3] text-[#172d28]">
      <SiteHeader width="max-w-5xl" />
      <main className="mx-auto max-w-5xl space-y-7 px-5 pt-8 pb-20 sm:px-8 sm:pt-10">
        <Link
          href="/verify"
          className="inline-flex min-h-6 items-center gap-2 py-1 text-sm font-medium text-[#46605a] hover:text-[#1f4933] focus-visible:outline-2 focus-visible:outline-offset-4"
        >
          <ArrowLeft aria-hidden="true" className="size-4" /> Verify another
          payment
        </Link>
        {fallback ? (
          <BrowserDecision txHash={txHash} config={fallback} />
        ) : (
          <DecisionView txHash={txHash} evidence={evidence} />
        )}
      </main>
    </div>
  )
}
