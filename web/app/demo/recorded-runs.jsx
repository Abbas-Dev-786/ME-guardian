import Link from "next/link"
import { ArrowRight, CircleCheck, CircleX } from "lucide-react"
import demoExamples from "@/shared/demo-examples.json" with { type: "json" }

// Block numbers and reason codes come from evidence/acceptance/DEMO-01.json
// as listed in docs/submission.md.
const details = {
  "changed-address": {
    block: "5769508",
    reason: "10 RECIPIENT_MISMATCH",
    look: "Look for: the proposed recipient next to the recorded payout, and the denial reason.",
  },
  executed: {
    block: "5769479",
    reason: null,
    look: "Look for: the amount, the recorded payout and the policy checked.",
  },
  "revoked-mandate": {
    block: "5769575",
    reason: "2 MANDATE_REVOKED",
    look: "Look for: the denial reason, and the mandate shown as revoked.",
  },
}

const order = ["changed-address", "executed", "revoked-mandate"]
const scenarios = order.map((id) =>
  demoExamples.scenarios.find((item) => item.id === id)
)

export function RecordedRuns() {
  return (
    <section aria-labelledby="runs-heading" className="mt-8">
      <h2
        id="runs-heading"
        className="text-2xl font-semibold tracking-[-0.02em]"
      >
        Three real runs on chain 400
      </h2>
      <p className="mt-2 max-w-[60ch] text-sm leading-6 text-[#46605a]">
        Recorded on {demoExamples.recordedOn} with a live language model. Open
        each record and compare what the agent asked for with what the vault
        did.
      </p>
      <ol className="mt-4 space-y-4">
        {scenarios.map((scenario, index) => {
          const info = details[scenario.id]
          const paid = scenario.outcome === "Payment executed"
          const lead = index === 0
          return (
            <li
              key={scenario.id}
              className={`rounded-2xl border bg-white p-5 sm:p-6 ${lead ? "border-2 border-[#214c40]" : "border-[#cfd9d0]"}`}
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <h3
                  className={`font-semibold tracking-[-0.01em] ${lead ? "text-xl" : "text-lg"}`}
                >
                  {scenario.title}
                </h3>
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
              <p className="mt-2 text-sm text-[#55695f]">
                {info.reason ? `Reason code ${info.reason}. ` : ""}Block{" "}
                {info.block}.
              </p>
              <p className="mt-1 max-w-[60ch] text-sm leading-6 text-[#55695f]">
                {info.look}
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
    </section>
  )
}
