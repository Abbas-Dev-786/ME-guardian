import { connection } from "next/server"
import {
  configuredMandateId,
  verifiedMandate,
} from "@/server/verification/runtime.mjs"
import { loadConfig } from "@/scripts/lib/config.mjs"
import { SiteHeader } from "@/components/site-header"
import { ReceiptLookup } from "./receipt-lookup"
import { MandateSection } from "./mandate-view"
import { BrowserMandate } from "./browser-mandate"
import { VaultLookup } from "./vault-lookup"

export const metadata = { title: "Verify" }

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

// The configured (demo) agent's authorization. Shown when no vault is looked up.
async function ConfiguredMandate() {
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
  return fallback ? (
    <BrowserMandate agentId={configuredId} config={fallback} />
  ) : (
    <MandateSection mandate={mandate} error={error} />
  )
}

function queryValue(value) {
  return typeof value === "string" ? value.trim().slice(0, 200) : ""
}

export default async function VerifyPage({ searchParams }) {
  await connection()
  const query = await searchParams
  const vault = queryValue(query.vault)
  const agent = queryValue(query.agent)

  return (
    <div className="min-h-screen bg-[#f6f7f3] text-[#172d28]">
      <SiteHeader />
      <main className="mx-auto max-w-[860px] px-5 pt-12 pb-20 sm:px-10 sm:pt-16">
        <h1 className="text-4xl leading-[1.08] font-semibold tracking-[-0.03em] text-balance sm:text-5xl">
          Verify a payment or an agent
        </h1>
        <p className="mt-4 max-w-[60ch] text-lg leading-8 text-[#46605a]">
          Everything here is read from the chain. You do not need a wallet.
        </p>

        <section aria-labelledby="lookup-heading" className="mt-10">
          <h2
            id="lookup-heading"
            className="text-2xl font-semibold tracking-[-0.02em]"
          >
            Was a payment paid or denied?
          </h2>
          <p className="mt-2 mb-5 max-w-[60ch] text-[#46605a]">
            Paste the transaction hash to see what the agent asked for and what
            the vault decided.
          </p>
          <ReceiptLookup />
        </section>

        <div className="mt-14 border-t border-[#dce3dc] pt-10">
          <VaultLookup key={`${vault}|${agent}`} vault={vault} agent={agent} />
          {!vault && (
            <div className="mt-12">
              <ConfiguredMandate />
            </div>
          )}
          <p className="mt-4 text-sm text-[#55695f]">
            Authorization can change. A payment record shows what was true when
            that request was processed.
          </p>
        </div>
      </main>
    </div>
  )
}
