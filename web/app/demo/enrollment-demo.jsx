"use client"

import Link from "next/link"
import { useState } from "react"
import { createPublicClient, http } from "viem"
import { ArrowRight, CircleCheck, CircleX } from "lucide-react"
import demoExamples from "@/shared/demo-examples.json" with { type: "json" }
import { HexValue } from "@/app/verify/hex-value"
import { enrollWithoutGuardianClaim } from "@/shared/enrollment-probe.mjs"

const { enrollment, scenarios, recordedOn } = demoExamples
const revokedRun = scenarios.find(
  (scenario) => scenario.id === "revoked-mandate"
)
const day = (iso) => iso.slice(0, 10)

export function EnrollmentDemo() {
  const [state, setState] = useState({ status: "idle" })

  async function run() {
    setState({ status: "running" })
    try {
      const client = createPublicClient({
        transport: http(enrollment.rpcUrl, { timeout: 20000, retryCount: 1 }),
      })
      const result = await enrollWithoutGuardianClaim({ client, ...enrollment })
      setState({ status: "done", result })
    } catch {
      setState({
        status: "error",
        message:
          "The ME testnet RPC did not answer from your browser. Try again in a moment.",
      })
    }
  }

  const { refused, associated } = enrollment.lookups
  return (
    <section
      aria-labelledby="enrollment-heading"
      className="mt-12 rounded-2xl border border-[#cfd9d0] bg-white p-5 sm:p-7"
    >
      <h2
        id="enrollment-heading"
        className="text-2xl font-semibold tracking-[-0.02em]"
      >
        Only an owner with an ME ID can give an agent authority
      </h2>
      <p className="mt-2 max-w-[62ch] leading-7 text-[#46605a]">
        Before an agent can be enrolled, Guardian looks up the owner&rsquo;s
        wallet with the official ME SDK. Only if it finds an ME ID association
        does Guardian&rsquo;s issuer sign a one-hour claim. The ME ID check
        itself runs at Guardian, a trusted attester, not on chain. What the
        chain enforces is the claim: the agent registry accepts only a claim
        signed by Guardian&rsquo;s registered issuer key, for that owner.
      </p>

      <ol className="mt-6 space-y-6">
        <li className="flex gap-3">
          <StepIcon ok={false} />
          <div className="min-w-0 text-sm leading-6">
            <h3 className="text-base font-semibold">
              No ME ID: no claim, no agent
            </h3>
            <p className="mt-1 text-[#2f4a42]">
              Lookup on {day(refused.checkedAt)} for a new wallet{" "}
              <HexValue value={refused.address} />: no ME ID association found.
              Guardian&rsquo;s issuer signs no claim for it.
            </p>
            <p className="mt-2 text-[#2f4a42]">
              Without that claim the registry refuses on its own. Try it: this
              asks the live registry on chain 400 to enroll an agent for the
              demo vault with a claim signed by a throwaway key instead of
              Guardian&rsquo;s issuer.
            </p>
            <button
              type="button"
              onClick={run}
              disabled={state.status === "running"}
              className="mt-3 inline-flex min-h-11 items-center gap-2 rounded-full bg-[#214c40] px-5 text-sm font-semibold text-white hover:bg-[#173a30] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#214c40] disabled:opacity-60"
            >
              {state.status === "running"
                ? "Asking the registry..."
                : "Try enrolling without Guardian's claim"}
            </button>
            <p className="mt-2 text-xs text-[#55695f]">
              A read-only call from your browser. Nothing is sent and no wallet
              is needed.
            </p>
            <div aria-live="polite">
              {state.status === "done" && state.result.refused && (
                <div className="mt-3 rounded-lg bg-[#f8e5d7] p-4 text-[#6f4223]">
                  <p className="font-semibold">
                    Refused by the agent registry at block{" "}
                    {state.result.blockNumber}:{" "}
                    {state.result.errorName || "reverted"}.
                  </p>
                  <p className="mt-1">
                    The claim was signed by{" "}
                    <HexValue value={state.result.claimSigner} />. The registry
                    accepts only Guardian&rsquo;s issuer,{" "}
                    <HexValue value={state.result.registeredIssuer} />.
                  </p>
                </div>
              )}
              {state.status === "done" && !state.result.refused && (
                <p role="alert" className="mt-3 rounded-lg bg-[#fdf3d9] p-4">
                  The registry did not refuse this call. Please report it.
                </p>
              )}
              {state.status === "error" && (
                <p role="alert" className="mt-3 rounded-lg bg-[#fdf3d9] p-4">
                  {state.message}
                </p>
              )}
            </div>
          </div>
        </li>

        <li className="flex gap-3">
          <StepIcon ok />
          <div className="min-w-0 text-sm leading-6">
            <h3 className="text-base font-semibold">
              ME ID found: the agent is enrolled
            </h3>
            <p className="mt-1 text-[#2f4a42]">
              Lookup on {day(associated.checkedAt)} for the demo vault&rsquo;s
              owner <HexValue value={associated.address} />: ME ID association
              found. With Guardian&rsquo;s claim, the owner enrolled agent{" "}
              {enrollment.enrolled.agentId} at block{" "}
              {enrollment.enrolled.blockNumber} (transaction{" "}
              <HexValue value={enrollment.enrolled.transactionHash} />
              ).
            </p>
            <Link
              href="/verify"
              className="mt-2 inline-flex min-h-6 items-center gap-2 font-semibold text-[#214c40] underline underline-offset-4"
            >
              See the agent&rsquo;s mandate and its status now
              <ArrowRight aria-hidden="true" className="size-4" />
            </Link>
          </div>
        </li>

        <li className="flex gap-3">
          <StepIcon ok={false} />
          <div className="min-w-0 text-sm leading-6">
            <h3 className="text-base font-semibold">
              Authority revoked: payments stop
            </h3>
            <p className="mt-1 text-[#2f4a42]">
              The owner revoked agent {enrollment.revoked.agentId} at block{" "}
              {enrollment.revoked.blockNumber} (transaction{" "}
              <HexValue value={enrollment.revoked.transactionHash} />
              ). Its next payment request, recorded on {recordedOn}, was denied
              on chain because the mandate was revoked.
            </p>
            {revokedRun && (
              <Link
                href={`/verify/decisions/${revokedRun.txHash}`}
                className="mt-2 inline-flex min-h-6 items-center gap-2 font-semibold text-[#214c40] underline underline-offset-4"
              >
                Open the denied payment
                <ArrowRight aria-hidden="true" className="size-4" />
              </Link>
            )}
          </div>
        </li>
      </ol>
    </section>
  )
}

function StepIcon({ ok }) {
  return ok ? (
    <CircleCheck
      aria-hidden="true"
      className="mt-0.5 size-6 shrink-0 text-[#27633c]"
    />
  ) : (
    <CircleX
      aria-hidden="true"
      className="mt-0.5 size-6 shrink-0 text-[#9b3d2a]"
    />
  )
}
