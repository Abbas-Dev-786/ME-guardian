"use client"

import { useEffect, useState } from "react"
import { browserPaymentReceipt } from "@/shared/browser-verify.mjs"
import { DecisionView } from "./decision-view"

// Fallback used when the server could not read the chain. It reads the decision
// from the visitor's browser, which reaches the RPC directly, and renders the
// same view. When the server path recovers this component is never shown.
export function BrowserDecision({ txHash, config }) {
  const [evidence, setEvidence] = useState(null)

  useEffect(() => {
    let active = true
    browserPaymentReceipt({ ...config, transactionHash: txHash })
      .then((result) => active && setEvidence(result))
      .catch(
        () =>
          active &&
          setEvidence({
            status: "unavailable",
            error: "Payment evidence is currently unavailable.",
          })
      )
    return () => {
      active = false
    }
  }, [txHash, config])

  if (!evidence)
    return (
      <>
        <header className="overflow-hidden rounded-[1.5rem] bg-[#203c2e] p-6 text-[#f7faf4] sm:p-10">
          <p className="text-sm font-medium text-[#afc5ad]">
            Guardian payment record
          </p>
          <h1 className="mt-3 text-3xl font-medium tracking-[-0.035em] sm:text-4xl">
            Payment decision
          </h1>
          <p role="status" className="mt-6 text-sm leading-6 text-[#dceadd]">
            Reading this decision from the chain in your browser…
          </p>
          <p className="mt-7 text-xs text-[#adc2b1]">Transaction hash</p>
          <p className="mt-2 font-mono text-xs leading-6 break-all text-[#eef6ea]">
            {txHash}
          </p>
        </header>
      </>
    )

  return (
    <DecisionView
      txHash={txHash}
      evidence={evidence}
      notice={
        <p className="rounded-xl border border-[#dbe6dd] bg-[#eef4ec] p-4 text-xs leading-5 text-[#44515b]">
          Read directly from the chain in your browser, because the hosted
          reader is temporarily unable to reach the network.
        </p>
      }
    />
  )
}
