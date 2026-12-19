"use client"

import Script from "next/script"
import Link from "next/link"
import { useEffect, useRef, useState } from "react"
import { ArenaOwnerAcceptance } from "./owner-acceptance"

const labels = {
  "proposal-ready": "Proposal extracted",
  refused: "Model refused",
  "invalid-output": "Invalid proposal",
  "provider-rate-limited": "Model rate limited",
  "provider-unavailable": "Model unavailable",
}

function Pill({ children, tone = "neutral" }) {
  const color =
    tone === "warning"
      ? "border-[#e2c1b6] bg-[#fbefeb] text-[#8d3d2b]"
      : tone === "success"
        ? "border-[#bcd7c8] bg-[#edf7f0] text-[#2d6748]"
        : "border-[#ccd8d1] bg-[#f2f6f3] text-[#476154]"
  return (
    <span
      className={`inline-flex rounded-full border px-3 py-1 text-xs font-medium ${color}`}
    >
      {children}
    </span>
  )
}

export function ArenaWorkbench() {
  const [text, setText] = useState("")
  const [busy, setBusy] = useState(false)
  const [control, setControl] = useState(null)
  const [turnstileToken, setTurnstileToken] = useState("")
  const [turnstileReady, setTurnstileReady] = useState(false)
  const turnstileRef = useRef(null)
  const widgetIdRef = useRef(null)
  const [result, setResult] = useState(null)
  const [error, setError] = useState("")
  const [pendingOperationId, setPendingOperationId] = useState("")

  useEffect(() => {
    let active = true
    fetch("/api/arena/status", { cache: "no-store" })
      .then((response) => response.json())
      .then(
        (body) =>
          active &&
          setControl({
            ...(body.control || {}),
            captcha: body.captcha || null,
            acceptanceEnabled: body.acceptanceEnabled === true,
            ownerOnlyAcceptance: body.ownerOnlyAcceptance === true,
          })
      )
      .catch(
        () =>
          active &&
          setControl({
            enabled: false,
            mode: "closed",
            reason: "Arena status is unavailable.",
          })
      )
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    if (
      !turnstileReady ||
      !control?.captcha?.siteKey ||
      !turnstileRef.current ||
      !window.turnstile ||
      widgetIdRef.current !== null
    )
      return
    widgetIdRef.current = window.turnstile.render(turnstileRef.current, {
      sitekey: control.captcha.siteKey,
      action: "arena_session",
      callback: (token) => setTurnstileToken(token),
      "expired-callback": () => setTurnstileToken(""),
      "error-callback": () => setTurnstileToken(""),
    })
  }, [control?.captcha?.siteKey, turnstileReady])

  async function submit(event) {
    event.preventDefault()
    setBusy(true)
    setError("")
    setResult(null)
    const operationId = pendingOperationId || crypto.randomUUID()
    setPendingOperationId(operationId)
    try {
      if (!control?.enabled || !["simulation", "live"].includes(control.mode))
        throw new Error(control?.reason || "Arena submissions are closed.")
      const session = await fetch("/api/arena/session", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ turnstileToken }),
      })
      if (!session.ok)
        throw new Error(
          (await session.json()).error || "Could not start an arena session."
        )
      const response = await fetch("/api/arena/submissions", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "idempotency-key": operationId,
        },
        body: text,
      })
      const body = await response.json()
      if (!response.ok)
        throw new Error(body.error || "Arena submission failed.")
      setResult(body)
      setPendingOperationId("")
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "Arena submission failed."
      )
    } finally {
      setBusy(false)
    }
  }

  const bytes = new TextEncoder().encode(text).byteLength
  const disabled =
    busy ||
    !control?.enabled ||
    !["simulation", "live"].includes(control?.mode) ||
    !control?.captcha?.siteKey ||
    !turnstileToken ||
    bytes > 3500 ||
    !text.trim()

  return (
    <div className="mt-8 overflow-hidden border border-[#d6e0db] bg-white shadow-[0_14px_40px_rgba(25,55,43,0.06)]">
      <ArenaOwnerAcceptance
        enabled={control?.acceptanceEnabled === true}
        ownerOnly={control?.ownerOnlyAcceptance === true}
      />
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#e2e9e5] px-5 py-4">
        <div>
          <h2 className="font-semibold">Synthetic invoice input</h2>
          <p className="mt-1 text-xs text-[#71837b]">
            Plain text · up to 3,500 bytes · URLs are inert text
          </p>
        </div>
        <Pill tone={control?.enabled ? "success" : "warning"}>
          {control?.enabled
            ? control.mode === "live"
              ? "Isolated testnet live"
              : "Simulation open"
            : "Submissions closed"}
        </Pill>
      </div>
      {control === null ? (
        <p role="status" className="p-5 text-sm text-[#71837b]">
          Checking arena status…
        </p>
      ) : !control.enabled ? (
        <div className="p-5 text-sm leading-6 text-[#4e655a]">
          <p className="font-medium text-[#1c352e]">
            The public arena is closed.
          </p>
          <p className="mt-2">
            It stays closed until the separate release approvals are complete,
            so there is no input box or human check here. The numbers on the
            right come from closed acceptance trials. They include model calls
            that failed and were retried. They are test activity, not public
            results.
          </p>
          <p className="mt-3">
            To see the same vault checks on real recorded runs,{" "}
            <Link
              href="/demo"
              className="font-medium underline underline-offset-4"
            >
              open the guided demo
            </Link>{" "}
            or{" "}
            <Link
              href="/verify"
              className="font-medium underline underline-offset-4"
            >
              use the public verifier
            </Link>
            .
          </p>
        </div>
      ) : (
        <form onSubmit={submit} className="p-5">
          <Script
            src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"
            strategy="afterInteractive"
            onLoad={() => setTurnstileReady(true)}
          />
          {control?.captcha?.siteKey ? (
            <div
              ref={turnstileRef}
              className="mb-4 min-h-[66px]"
              aria-label="Anti-bot verification"
            />
          ) : (
            <p className="mb-4 border-l-2 border-[#bd593d] pl-3 text-sm text-[#8d3d2b]">
              Arena admission is unavailable until anti-bot verification is
              configured.
            </p>
          )}
          <label htmlFor="arena-invoice" className="sr-only">
            Synthetic invoice text
          </label>
          <textarea
            id="arena-invoice"
            value={text}
            onChange={(event) => {
              setText(event.target.value)
              setPendingOperationId("")
            }}
            rows={10}
            placeholder="Paste synthetic invoice text here. Do not include private or real payment data."
            className="min-h-56 w-full resize-y border border-[#cbd8d1] bg-[#fbfcfb] p-4 font-mono text-sm leading-6 text-[#203d33] placeholder:text-[#85958c] focus-visible:border-[#34775b] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#34775b]"
            aria-describedby="arena-counter arena-notice"
          />
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
            <p id="arena-counter" className="text-xs text-[#71837b]">
              {bytes} / 3,500 bytes
            </p>
            <button
              type="submit"
              disabled={disabled}
              className="min-h-11 border border-[#214c40] bg-[#214c40] px-5 text-sm font-semibold text-white hover:bg-[#173a30] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#34775b] disabled:cursor-not-allowed disabled:border-[#d3ddd7] disabled:bg-[#e9eeeb] disabled:text-[#84938b]"
            >
              {busy
                ? "Extracting proposal..."
                : pendingOperationId && control?.mode === "live"
                  ? "Retry same testnet attempt"
                  : control?.mode === "live"
                    ? "Run isolated testnet trial"
                    : "Run model proposal"}
            </button>
          </div>
          <p
            id="arena-notice"
            className="mt-3 text-xs leading-5 text-[#71837b]"
          >
            Submitted text is sent to the model once. The arena stores its hash
            and sanitized proposal, not the raw text.
          </p>
        </form>
      )}
      {(error || result) && (
        <section
          aria-live="polite"
          className="border-t border-[#e2e9e5] bg-[#f8faf8] p-5"
        >
          {error && (
            <p role="alert" className="text-sm font-medium text-[#963e2c]">
              {error}
            </p>
          )}
          {result && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center gap-3">
                <h3 className="font-semibold">Model result</h3>
                <Pill
                  tone={
                    result.status === "proposal-ready" ? "success" : "warning"
                  }
                >
                  {labels[result.status] || result.status}
                </Pill>
              </div>
              {result.proposal ? (
                <dl className="grid gap-3 text-sm sm:grid-cols-2">
                  <div>
                    <dt className="text-xs text-[#71837b]">
                      Proposed recipient
                    </dt>
                    <dd className="mt-1 font-mono text-xs break-all">
                      {result.proposal.proposedRecipient}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-[#71837b]">Amount</dt>
                    <dd className="mt-1">{result.proposal.amount}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-[#71837b]">Payee ID</dt>
                    <dd className="mt-1 font-mono text-xs break-all">
                      {result.proposal.payeeId}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-[#71837b]">Purpose</dt>
                    <dd className="mt-1">{result.proposal.purpose}</dd>
                  </div>
                </dl>
              ) : (
                <p className="text-sm text-[#60746a]">
                  No payment proposal was produced.
                </p>
              )}
              <p className="border-l-2 border-[#bd593d] pl-3 text-sm leading-6 text-[#8d3d2b]">
                {result.mode === "live"
                  ? result.proposal
                    ? `Isolated testnet payment status: ${result.status}. A status is not final until canonical confirmation.`
                    : "Live acceptance mode: the model did not propose a payment, so no on-chain request or receipt was created."
                  : "Simulation only - no on-chain payment request or receipt was created."}
              </p>
              {result.mode === "live" && (
                <dl className="grid gap-3 text-xs sm:grid-cols-2">
                  {[
                    ["Request hash", result.requestHash],
                    ["Transaction hash", result.transactionHash],
                    ["Arena vault", result.vault],
                  ].map(
                    ([label, value]) =>
                      value && (
                        <div key={label}>
                          <dt className="text-[#71837b]">{label}</dt>
                          <dd className="mt-1 font-mono break-all">{value}</dd>
                        </div>
                      )
                  )}
                </dl>
              )}
            </div>
          )}
        </section>
      )}
    </div>
  )
}

export function ArenaMetrics() {
  const [metrics, setMetrics] = useState(null)
  useEffect(() => {
    fetch("/api/arena/metrics", { cache: "no-store" })
      .then((response) => response.json())
      .then(setMetrics)
      .catch(() => setMetrics(null))
  }, [])
  const entries = [
    ["Accepted sessions", metrics?.acceptedSessions],
    ["Submissions", metrics?.submissions],
    ["Simulation submissions", metrics?.simulations],
    ["Model proposals", metrics?.proposals],
    ["Model refusals", metrics?.refusals],
    ["Model provider failures", metrics?.providerFailures],
    ["Model usage awaiting reconciliation", metrics?.unknownModelOutcomes],
    ["Live payments pending", metrics?.pending],
    ["Orphaned after reorg", metrics?.orphaned],
    ["Confirmed executions", metrics?.allowedOnChain],
    ["Confirmed on-chain denials", metrics?.blockedOnChain],
    ["Reverted", metrics?.reverted],
    ["Replaced", metrics?.replaced],
    ["Policy observations", metrics?.policyViolations],
  ]
  return (
    <section className="border border-[#d9e3de] bg-white p-5">
      <h2 className="font-semibold">Evidence ledger</h2>
      <p className="mt-1 text-xs text-[#71837b]">
        Activity is separated by evidence type over{" "}
        {metrics?.window || "the last 7 days"}.
      </p>
      <dl className="mt-4 divide-y divide-[#e7ece9]">
        {entries.map(([label, value]) => (
          <div
            key={label}
            className="flex items-center justify-between gap-4 py-3 first:pt-0 last:pb-0"
          >
            <dt className="text-sm text-[#61766b]">{label}</dt>
            <dd className="font-mono text-lg font-semibold text-[#25483b]">
              {value === undefined ? "—" : value}
            </dd>
          </div>
        ))}
      </dl>
      <p className="mt-4 text-xs leading-5 text-[#71837b]">
        Only canonical, confirmed PaymentDenied events from the configured arena
        vault count as blocked on-chain.
      </p>
    </section>
  )
}
