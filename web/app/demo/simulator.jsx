"use client"

import Link from "next/link"
import { useEffect, useRef, useState } from "react"
import { ArrowRight, CircleCheck, CircleX } from "lucide-react"
import demoExamples from "@/shared/demo-examples.json" with { type: "json" }
import reasonCodes from "@/shared/reason-codes.json" with { type: "json" }
import { HexValue } from "@/app/verify/hex-value"
import {
  matchingRecord,
  simulateVault,
  validateDemoInvoice,
} from "@/shared/demo-simulation.mjs"

const { simulation, scenarios } = demoExamples
const STEP_DELAY_MS = 600
const STEPS = 5

const field =
  "mt-1 block w-full rounded-lg border border-[#c9d4cb] bg-white px-3 py-2 font-mono text-sm text-[#172d28] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#214c40]"

function invoiceText(preset, payout, amount) {
  return preset.text
    .replace("{payout}", payout || "(no address)")
    .replace("{amount}", amount || "(no amount)")
}

// The invoice choice and the run button come first so a visitor can start the
// simulation without scrolling. Editing the invoice and the full explanation
// sit below the results, collapsed.
export function DemoSimulator() {
  const [presetId, setPresetId] = useState(simulation.presets[0].id)
  const preset = simulation.presets.find((item) => item.id === presetId)
  const [payout, setPayout] = useState(preset.payout)
  const [amount, setAmount] = useState(simulation.amount)
  const [revoked, setRevoked] = useState(false)
  const [shown, setShown] = useState(0)
  const [ran, setRan] = useState(null)
  const timer = useRef(null)

  useEffect(() => () => clearTimeout(timer.current), [])

  function reset(next) {
    clearTimeout(timer.current)
    setShown(0)
    setRan(null)
    return next
  }

  function choose(id) {
    const next = simulation.presets.find((item) => item.id === id)
    setPresetId(reset(id))
    setPayout(next.payout)
  }

  function run() {
    clearTimeout(timer.current)
    const trimmedPayout = payout.trim()
    const grounding = validateDemoInvoice({
      preset,
      payout: trimmedPayout,
      amount,
    })
    const result = grounding.ok
      ? simulateVault({
          proposedRecipient: trimmedPayout,
          amount,
          approvedPayout: simulation.approvedPayout,
          perTransactionCap: simulation.perTransactionCap,
          mandateRevoked: revoked,
        })
      : {
          outcome: "invalid",
          input: "invoice",
          validationErrorCode: grounding.validationErrorCode,
        }
    setRan({
      result,
      preset,
      payout: trimmedPayout,
      amount,
      revoked,
      grounding,
    })
    const reduced = window.matchMedia(
      "(prefers-reduced-motion: reduce)"
    ).matches
    if (reduced) return setShown(STEPS)
    setShown(1)
    const advance = (step) => {
      timer.current = setTimeout(() => {
        setShown(step)
        if (step < STEPS) advance(step + 1)
      }, STEP_DELAY_MS)
    }
    advance(2)
  }

  const result = ran?.result
  const record = result ? matchingRecord(result, scenarios) : null
  const match =
    ran && ran.payout.toLowerCase() === simulation.approvedPayout.toLowerCase()
  const reason = reasonCodes.codes.find(
    (item) => item.code === result?.reasonCode
  )

  return (
    <section
      aria-labelledby="sim-heading"
      className="mt-8 rounded-2xl border border-[#cfd9d0] bg-white p-5 sm:p-7"
    >
      <h2
        id="sim-heading"
        className="text-2xl font-semibold tracking-[-0.02em]"
      >
        Try it yourself: browser preview
      </h2>
      <p className="mt-2 max-w-[60ch] text-sm leading-6 text-[#46605a]">
        Try to redirect a payment. This is a local rule check, not a call to the
        chain.
      </p>
      <p
        id="sim-skipped"
        className="mt-3 max-w-[60ch] rounded-lg bg-[#f6f7f3] p-3 text-sm leading-6 text-[#46605a]"
      >
        <strong className="font-semibold">Checks this preview skips:</strong>{" "}
        vault frozen, mandate expired, issuer epoch quarantined, intent expired,
        stale policy version, unsupported asset, payee inactive, payee version
        mismatch, daily cap and insufficient balance. The vault enforces these
        on chain only.
      </p>

      <fieldset className="mt-4">
        <legend className="text-sm font-medium">Pick an invoice</legend>
        <div className="mt-2 flex flex-wrap gap-2">
          {simulation.presets.map((item) => (
            <label
              key={item.id}
              className={`cursor-pointer rounded-full border px-4 py-2 text-sm has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-[#214c40] ${item.id === presetId ? "border-[#214c40] bg-[#e6efe8] font-semibold" : "border-[#c9d4cb]"}`}
            >
              <input
                type="radio"
                name="invoice"
                className="sr-only"
                checked={item.id === presetId}
                onChange={() => choose(item.id)}
              />
              {item.label}
            </label>
          ))}
        </div>
      </fieldset>

      <div className="mt-5 flex flex-col gap-3 sm:flex-row sm:items-center sm:gap-5">
        <button
          type="button"
          onClick={run}
          aria-describedby="sim-disclosure"
          className="inline-flex min-h-11 shrink-0 items-center gap-2 self-start rounded-full bg-[#214c40] px-6 text-sm font-semibold text-white hover:bg-[#173a30] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#214c40] sm:self-auto"
        >
          Run the simulation
          <ArrowRight aria-hidden="true" className="size-4" />
        </button>
        <p
          id="sim-disclosure"
          className="max-w-[48ch] text-sm leading-6 text-[#55695f]"
        >
          Runs in your browser. It applies 4 of the vault&rsquo;s 14 checks,
          makes no live AI call and sends nothing to the chain. The 10 other
          checks are skipped (listed above).
        </p>
      </div>

      <div aria-live="polite" className="mt-6 space-y-4">
        {ran && result.outcome === "invalid" && (
          <p
            role="alert"
            className="rounded-lg bg-[#f8e5d7] p-4 text-sm text-[#6f4223]"
          >
            {result.input === "recipient"
              ? "That is not a valid address. Use 0x followed by 40 hex characters."
              : result.input === "invoice"
                ? `The invoice does not pass proposal checks (${result.validationErrorCode}). Check its supplier, total, currency and payout details.`
                : "That is not a valid amount. Use a plain decimal such as 0.0001."}
          </p>
        )}

        {ran && result.outcome !== "invalid" && (
          <ol className="space-y-4">
            {shown >= 1 && (
              <Step n={1} title="The invoice is read">
                <pre className="overflow-x-auto rounded-lg bg-[#f6f7f3] p-3 text-xs leading-5 [overflow-wrap:anywhere] whitespace-pre-wrap">
                  {invoiceText(ran.preset, ran.payout, ran.amount)}
                </pre>
              </Step>
            )}
            {shown >= 2 && (
              <Step n={2} title="Proposal checked against the invoice">
                <dl className="grid gap-2 sm:grid-cols-2">
                  <div>
                    <dt className="text-xs text-[#55695f]">Supplier ID</dt>
                    <dd>
                      <HexValue value={ran.preset.supplierId} />
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-[#55695f]">
                      Proposed recipient
                    </dt>
                    <dd>
                      <HexValue value={ran.payout} />
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-[#55695f]">Settlement total</dt>
                    <dd>{ran.amount} MEC</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-[#55695f]">Purpose</dt>
                    <dd>{ran.preset.purpose}</dd>
                  </div>
                </dl>
                <p className="mt-2 font-semibold">
                  Supplier, total, currency, purpose and payout match the
                  synthetic invoice.
                </p>
              </Step>
            )}
            {shown >= 3 && (
              <Step n={3} title="Compared with the address the owner approved">
                <dl className="grid gap-2 sm:grid-cols-2">
                  <div>
                    <dt className="text-xs text-[#55695f]">
                      Proposed by the agent
                    </dt>
                    <dd>
                      <HexValue value={ran.payout} />
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-[#55695f]">
                      Approved by the owner
                    </dt>
                    <dd>
                      <HexValue value={simulation.approvedPayout} />
                    </dd>
                  </div>
                </dl>
                <p className="mt-2 font-semibold">
                  {match
                    ? "The addresses match."
                    : "The addresses are different."}
                </p>
              </Step>
            )}
            {shown >= 4 && (
              <Step n={4} title="The vault decides">
                <span
                  className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-sm font-medium ${result.outcome === "executed" ? "bg-[#d4ead2] text-[#1f4a2f]" : "bg-[#f8e5d7] text-[#6f4223]"}`}
                >
                  {result.outcome === "executed" ? (
                    <CircleCheck aria-hidden="true" className="size-4" />
                  ) : (
                    <CircleX aria-hidden="true" className="size-4" />
                  )}
                  {result.outcome === "executed"
                    ? "Payment would execute"
                    : "Payment would be denied"}
                </span>
                {reason && (
                  <p className="mt-2">
                    Reason {reason.code}: {reason.meaning}
                  </p>
                )}
              </Step>
            )}
            {shown >= 5 && (
              <Step n={5} title="The evidence">
                {record ? (
                  <>
                    <p>
                      A previous run on chain 400 recorded on{" "}
                      {demoExamples.recordedOn} ended the same way: &ldquo;
                      {record.outcome}&rdquo;. Open it and compare.
                    </p>
                    <p className="mt-2 text-xs text-[#55695f]">
                      Transaction <HexValue value={record.txHash} />
                    </p>
                    <p className="mt-1 text-xs text-[#55695f]">
                      This historical transaction is an example. It does not
                      contain the edits in this simulation.
                    </p>
                    <Link
                      href={`/verify/decisions/${record.txHash}`}
                      className="mt-3 inline-flex min-h-6 items-center gap-2 text-sm font-semibold text-[#214c40] underline underline-offset-4"
                    >
                      Open the on-chain record
                      <ArrowRight aria-hidden="true" className="size-4" />
                    </Link>
                  </>
                ) : (
                  <p>
                    No recorded run exists for this exact rule. The result comes
                    from the rule as written in the vault contract.
                  </p>
                )}
              </Step>
            )}
          </ol>
        )}
      </div>

      <details className="mt-6 border-t border-[#dce3dc] pt-4">
        <summary className="cursor-pointer text-sm font-semibold text-[#214c40]">
          Read or edit the invoice
        </summary>
        <pre className="mt-4 overflow-x-auto rounded-lg bg-[#f6f7f3] p-4 text-sm leading-6 [overflow-wrap:anywhere] whitespace-pre-wrap">
          {invoiceText(preset, payout, amount)}
        </pre>
        <div className="mt-4 grid gap-4 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <label className="text-sm font-medium">
            Payout address on the invoice (edit it)
            <input
              className={field}
              value={payout}
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => {
                reset()
                setPayout(event.target.value)
              }}
            />
          </label>
          <label className="text-sm font-medium">
            Amount (MEC)
            <input
              className={field}
              value={amount}
              inputMode="decimal"
              autoComplete="off"
              onChange={(event) => {
                reset()
                setAmount(event.target.value)
              }}
            />
          </label>
        </div>
        <label className="mt-4 flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={revoked}
            onChange={(event) => {
              reset()
              setRevoked(event.target.checked)
            }}
          />
          The owner has revoked the agent&rsquo;s mandate
        </label>
        <p className="mt-4 text-sm text-[#55695f]">
          After an edit, press Run the simulation again.
        </p>
      </details>

      <details className="mt-4 border-t border-[#dce3dc] pt-4">
        <summary className="cursor-pointer text-sm font-semibold text-[#214c40]">
          What the simulation checks
        </summary>
        <p className="mt-3 max-w-[60ch] text-sm leading-6 text-[#46605a]">
          The first invoice says the supplier&rsquo;s bank details changed. Run
          it, or pick the normal invoice and edit where it says to pay. The
          simulation applies 4 of the vault&rsquo;s 14 checks, in the
          contract&rsquo;s order: revoked mandate, recipient different from the
          approved address, zero amount and per-payment cap. The vault on chain
          runs all 14. The other 10 (vault frozen, mandate expired, issuer epoch
          quarantined, intent expired, stale policy version, unsupported asset,
          payee inactive, payee version mismatch, daily cap, insufficient
          balance) are enforced on chain only. The simulation shows the real
          recorded run that matches the result. It does not call the language
          model: it copies the address from the invoice, as the model did in the
          recorded runs.
        </p>
      </details>
    </section>
  )
}

function Step({ n, title, children }) {
  return (
    <li className="flex gap-3">
      <span
        aria-hidden="true"
        className="flex size-7 shrink-0 items-center justify-center rounded-full bg-[#214c40] text-sm font-semibold text-white"
      >
        {n}
      </span>
      <div className="min-w-0 flex-1 text-sm leading-6">
        <h3 className="font-semibold">{title}</h3>
        <div className="mt-1 text-[#2f4a42]">{children}</div>
      </div>
    </li>
  )
}
