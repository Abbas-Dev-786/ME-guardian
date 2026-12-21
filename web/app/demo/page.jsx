import Link from "next/link"
import { ArrowRight } from "lucide-react"
import { SiteHeader } from "@/components/site-header"
import { RecordedRuns } from "./recorded-runs"
import { WhatIsReal } from "./what-is-real"
import { DemoSimulator } from "./simulator"
import { AssistantSession } from "./assistant-session"
import { EnrollmentDemo } from "./enrollment-demo"
import { ExternalAgent } from "./external-agent"

export const metadata = { title: "Demo" }

export default function DemoPage() {
  return (
    <div className="min-h-screen bg-[#f6f7f3] text-[#172d28]">
      <SiteHeader />
      <main className="mx-auto max-w-[760px] px-5 pt-8 pb-20 sm:px-10 sm:pt-12">
        <h1 className="text-3xl leading-[1.1] font-semibold tracking-[-0.03em] text-balance sm:text-5xl sm:leading-[1.08]">
          Watch a vault stop a redirected payment.
        </h1>
        <p className="mt-4 text-base leading-7 text-[#46605a] sm:text-lg sm:leading-8">
          No wallet or account needed. Start with the real chain 400 runs, then
          try the browser preview yourself.
        </p>

        <WhatIsReal />
        <RecordedRuns />
        <DemoSimulator />

        <AssistantSession />
        <EnrollmentDemo />

        <details className="mt-12 rounded-2xl border border-[#cfd9d0] bg-white p-5 sm:p-7">
          <summary className="cursor-pointer font-semibold">
            Technical notes and the external agent demo
          </summary>
          <ExternalAgent />

          <section aria-labelledby="demo-notes" className="mt-12">
            <h2 id="demo-notes" className="text-xl font-semibold">
              Before you read the records
            </h2>
            <ul className="mt-4 max-w-[62ch] list-disc space-y-3 pl-5 leading-7 text-[#46605a]">
              <li>
                The agent&rsquo;s authority is a numbered <em>mandate</em>. In
                run 3 the owner revoked mandate 2 on purpose to show a refusal.
                A replacement mandate was enrolled afterwards, so the old
                records show &ldquo;Revoked&rdquo;. The{" "}
                <Link
                  className="font-medium text-[#214c40] underline underline-offset-4"
                  href="/verify"
                >
                  current status page
                </Link>{" "}
                reads the current mandate from the chain and shows its live
                status (Active, Expired or Revoked). Mandates expire, so check
                that page for today&rsquo;s status.
              </li>
              <li>
                The owner&rsquo;s ME ID association is checked by Guardian, a
                trusted attester, before an agent can be enrolled. The chain
                does not verify it.
              </li>
              <li>
                This is a testnet with test MEC only. The ME RPC gives no
                transaction traces for native MEC, so a record says when a
                transfer is confirmed by the vault&rsquo;s event but not traced
                separately.
              </li>
            </ul>
          </section>
        </details>

        <div className="mt-10 flex flex-wrap items-center gap-x-6 gap-y-4">
          <Link
            href="/owner"
            className="inline-flex items-center gap-3 rounded-full bg-[#214c40] px-6 py-3.5 text-sm font-semibold text-white transition-colors hover:bg-[#173a30] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#214c40]"
          >
            Set up your own vault
            <ArrowRight aria-hidden="true" className="size-4" />
          </Link>
          <Link
            href="/owner/preview"
            className="text-sm font-semibold text-[#214c40] underline underline-offset-4 hover:text-[#173a30] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#214c40]"
          >
            Explore the owner console without a wallet (read-only)
          </Link>
          <Link
            href="/verify"
            className="text-sm font-semibold text-[#214c40] underline underline-offset-4 hover:text-[#173a30] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#214c40]"
          >
            Check any payment or agent
          </Link>
        </div>
        <p className="mt-3 text-sm text-[#55695f]">
          Setting up a vault needs a wallet with an ME ID.
        </p>
      </main>
    </div>
  )
}
