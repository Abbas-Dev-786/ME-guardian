import Link from "next/link"
import { ArrowRight, CircleCheck, CircleX } from "lucide-react"
import { SiteHeader } from "@/components/site-header"
import demoExamples from "@/shared/demo-examples.json" with { type: "json" }
import { DemoSimulator } from "./simulator"
import { AssistantSession } from "./assistant-session"
import { EnrollmentDemo } from "./enrollment-demo"
import { ExternalAgent } from "./external-agent"

export const metadata = { title: "Demo" }

// What to look at on each record, so a visitor knows why they are clicking.
const lookFor = {
  executed: "Look for: the amount, the recorded payout and the policy checked.",
  "changed-address":
    "Look for: the proposed recipient next to the recorded payout, and the denial reason.",
  "revoked-mandate":
    "Look for: the denial reason, and the mandate shown as revoked.",
}

export default function DemoPage() {
  return (
    <div className="min-h-screen bg-[#f6f7f3] text-[#172d28]">
      <SiteHeader />
      <main className="mx-auto max-w-[760px] px-5 pt-8 pb-20 sm:px-10 sm:pt-12">
        <h1 className="text-3xl leading-[1.1] font-semibold tracking-[-0.03em] text-balance sm:text-5xl sm:leading-[1.08]">
          Watch a vault stop a redirected payment.
        </h1>
        <p className="mt-4 text-base leading-7 text-[#46605a] sm:text-lg sm:leading-8">
          No wallet or account needed. Run the simulation, then open the real
          chain 400 run that ended the same way.
        </p>

        <DemoSimulator />

        <AssistantSession />
        <EnrollmentDemo />

        <details className="mt-12 rounded-2xl border border-[#cfd9d0] bg-white p-5 sm:p-7">
          <summary className="cursor-pointer font-semibold">
            More recorded runs and technical details
          </summary>
          <h2 className="mt-12 text-2xl font-semibold tracking-[-0.02em]">
            The recorded runs
          </h2>
          <p className="mt-3 max-w-[60ch] leading-7 text-[#46605a]">
            Three real runs from chain 400, recorded on{" "}
            {demoExamples.recordedOn} with a live language model. Open each
            record and compare what the agent asked for with what the vault did.
          </p>
          <ol className="mt-4 divide-y divide-[#dce3dc] border-y border-[#dce3dc]">
            {demoExamples.scenarios.map((scenario, index) => {
              const paid = scenario.outcome === "Payment executed"
              return (
                <li key={scenario.id} className="py-7">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <h2 className="text-xl font-semibold tracking-[-0.01em]">
                      {index + 1}. {scenario.title}
                    </h2>
                    <span
                      className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-sm font-medium ${paid ? "bg-[#d4ead2] text-[#1f4a2f]" : "bg-[#f8e5d7] text-[#6f4223]"}`}
                    >
                      {paid ? (
                        <CircleCheck aria-hidden="true" className="size-4" />
                      ) : (
                        <CircleX aria-hidden="true" className="size-4" />
                      )}
                      {scenario.outcome}
                    </span>
                  </div>
                  <p className="mt-3 max-w-[60ch] leading-7 text-[#46605a]">
                    {scenario.summary}
                  </p>
                  <p className="mt-2 max-w-[60ch] text-sm leading-6 text-[#55695f]">
                    {lookFor[scenario.id]}
                  </p>
                  <Link
                    href={`/verify/decisions/${scenario.txHash}`}
                    className="mt-4 inline-flex min-h-6 items-center gap-2 text-sm font-semibold text-[#214c40] underline underline-offset-4 hover:text-[#173a30] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#214c40]"
                  >
                    Open the on-chain record
                    <ArrowRight aria-hidden="true" className="size-4" />
                  </Link>
                </li>
              )
            })}
          </ol>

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
