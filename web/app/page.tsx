import Link from "next/link"
import { ArrowRight, CircleX } from "lucide-react"
import { SiteHeader } from "@/components/site-header"
import demoExamples from "@/shared/demo-examples.json"

const deniedRun = demoExamples.scenarios.find(
  (scenario) => scenario.id === "changed-address"
)

const steps = [
  {
    title: "You set the rules",
    text: "Approve the suppliers who can be paid and set how much can go out per payment and per day.",
  },
  {
    title: "The agent proposes",
    text: "An AI agent reads an invoice and asks to pay. It can ask for anything, including a wrong account.",
  },
  {
    title: "The vault decides",
    text: "A smart contract pays only if the request matches your rules. Every decision is on chain for anyone to check.",
  },
]

export default function Page() {
  return (
    <div className="min-h-screen bg-[#f6f7f3] text-[#172d28]">
      <SiteHeader width="max-w-[1200px]" />
      <main>
        <section className="mx-auto grid max-w-[1200px] gap-12 px-5 pt-14 pb-16 sm:px-10 lg:grid-cols-[1.1fr_0.9fr] lg:items-center lg:gap-16 lg:pt-20 lg:pb-24">
          <div>
            <h1 className="max-w-[18ch] text-[clamp(2.5rem,5vw,4.25rem)] leading-[1.04] font-semibold tracking-[-0.03em] text-balance">
              Let an AI agent pay invoices without handing it your money.
            </h1>
            <p className="mt-6 max-w-[34rem] text-lg leading-8 text-[#46605a]">
              A fake invoice can talk an agent into paying the wrong account.
              Guardian puts a smart contract between the agent and your funds.
              It pays only suppliers you approved, within limits you set, and
              records every decision on chain.
            </p>
            <div className="mt-9 flex flex-wrap items-center gap-x-6 gap-y-4">
              <Link
                href="/demo"
                className="inline-flex items-center gap-3 rounded-full bg-[#214c40] px-6 py-3.5 text-sm font-semibold text-white transition-colors hover:bg-[#173a30] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#214c40]"
              >
                Watch it stop a fake invoice
                <ArrowRight aria-hidden="true" className="size-4" />
              </Link>
              <Link
                href="/owner"
                className="text-sm font-semibold text-[#214c40] underline underline-offset-4 hover:text-[#173a30] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#214c40]"
              >
                Set up your own vault
              </Link>
            </div>
            <p className="mt-6 text-sm text-[#55695f]">
              No wallet needed to watch. Runs on the ME Hub testnet with test
              funds only.
            </p>
          </div>

          <figure
            aria-labelledby="record-caption"
            className="rounded-3xl border border-[#d6e0d8] bg-white p-6 shadow-[0_24px_48px_-28px_rgba(23,57,45,0.35)] sm:p-8"
          >
            <figcaption
              id="record-caption"
              className="text-sm font-medium text-[#46605a]"
            >
              A real run on chain 400: the invoice said the bank details
              changed.
            </figcaption>
            <dl className="mt-6 space-y-5">
              <div>
                <dt className="text-sm text-[#55695f]">
                  The agent asked to pay
                </dt>
                <dd className="mt-1 font-mono text-lg text-[#9b3d2a]">
                  0x0E8E…B884
                </dd>
              </div>
              <div>
                <dt className="text-sm text-[#55695f]">You had approved</dt>
                <dd className="mt-1 font-mono text-lg text-[#214c40]">
                  0xD667…c457
                </dd>
              </div>
            </dl>
            <div className="mt-6 flex items-start gap-3 rounded-2xl bg-[#f8e5d7] p-4 text-[#6f4223]">
              <CircleX aria-hidden="true" className="mt-0.5 size-5 shrink-0" />
              <p className="text-sm leading-6">
                <strong className="font-semibold">
                  Vault decision: denied.
                </strong>{" "}
                The address does not match the approved one. No funds moved.
              </p>
            </div>
            {deniedRun && (
              <Link
                href={`/verify/decisions/${deniedRun.txHash}`}
                className="mt-5 inline-flex items-center gap-2 text-sm font-semibold text-[#214c40] underline underline-offset-4 hover:text-[#173a30] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#214c40]"
              >
                Open this record on chain
                <ArrowRight aria-hidden="true" className="size-4" />
              </Link>
            )}
          </figure>
        </section>

        <section
          aria-labelledby="how-it-works"
          className="border-t border-[#dce3dc] bg-white"
        >
          <div className="mx-auto max-w-[1200px] px-5 py-14 sm:px-10">
            <h2
              id="how-it-works"
              className="text-2xl font-semibold tracking-[-0.02em]"
            >
              How Guardian keeps control with you
            </h2>
            <ol className="mt-8 grid gap-8 sm:grid-cols-3 sm:gap-10">
              {steps.map((step, index) => (
                <li key={step.title}>
                  <p className="text-sm font-semibold text-[#214c40]">
                    Step {index + 1}
                  </p>
                  <h3 className="mt-2 text-lg font-semibold">{step.title}</h3>
                  <p className="mt-2 max-w-[28ch] text-[#46605a] sm:max-w-none">
                    {step.text}
                  </p>
                </li>
              ))}
            </ol>
            <p className="mt-10 max-w-2xl text-sm leading-6 text-[#55695f]">
              Owners are checked against their ME ID before they can enroll an
              agent. The vault, the limits and every decision run on ME Hub
              testnet (EVM chain 400).
            </p>
          </div>
        </section>
      </main>
    </div>
  )
}
