"use client"

import { useEffect, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { HexValue } from "@/app/verify/hex-value"
import { formatUnixTime } from "@/app/verify/mandate-view"
import { mandateStatus } from "@/app/verify/vault-lookup"

// Lists the vault's agent mandates from the public verify API (no sign-in).
// If that call fails, shows the recorded enrollment evidence with a note.
// There are no actions here: revoking and enrolling live in /owner.
export function PreviewMandates({ vault, caps, recorded }) {
  const [state, setState] = useState({ loading: true })

  useEffect(() => {
    const controller = new AbortController()
    fetch(`/api/verify/vaults/${encodeURIComponent(vault)}/mandates`, {
      signal: controller.signal,
      cache: "no-store",
    })
      .then(async (response) => {
        const body = await response.json().catch(() => null)
        if (!response.ok || !Array.isArray(body?.mandates))
          throw new Error("unavailable")
        setState({ data: body })
      })
      .catch(() => {
        if (!controller.signal.aborted) setState({ failed: true })
      })
    return () => controller.abort()
  }, [vault])

  return (
    <div aria-live="polite">
      {state.loading && (
        <p role="status" className="text-sm text-[#46605a]">
          Reading mandates from the chain&hellip;
        </p>
      )}
      {state.failed && (
        <>
          <p className="mb-3 rounded-xl bg-[#fdf3d9] p-4 text-sm leading-6 text-[#6b4e0a]">
            Live mandate data is unavailable right now. Showing the recorded
            evidence instead; it may be out of date.
          </p>
          <ul className="space-y-3">
            {recorded.map((m) => (
              <li
                key={m.agentId}
                className="rounded-2xl bg-white p-5 ring-1 ring-[#dfe7df]"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="mr-auto font-semibold text-[#20392b]">
                    Agent {m.agentId}
                  </h3>
                  <Badge className="h-auto rounded-full border-0 bg-[#f4ebe0] px-3 py-1 text-xs font-medium text-[#8a5a2a]">
                    {m.status}
                  </Badge>
                </div>
                <dl className="mt-3 grid gap-x-5 gap-y-1 text-sm sm:grid-cols-[8rem_minmax(0,1fr)]">
                  <dt className="text-[#68766e]">Recorded</dt>
                  <dd className="font-medium text-[#23382e]">{m.note}</dd>
                  <dt className="text-[#68766e]">Transaction</dt>
                  <dd className="font-medium break-all text-[#23382e]">
                    <HexValue value={m.txHash} />
                  </dd>
                  <dt className="text-[#68766e]">Caps</dt>
                  <dd className="font-medium text-[#23382e]">{caps}</dd>
                </dl>
              </li>
            ))}
          </ul>
        </>
      )}
      {state.data &&
        (state.data.mandates.length === 0 ? (
          <p className="text-sm text-[#46605a]">
            No agent mandates are enrolled for this vault.
          </p>
        ) : (
          <ul className="space-y-3">
            {state.data.mandates.map((m) => {
              const canPay = m.canPayNow ?? m.active
              return (
                <li
                  key={m.agentId}
                  className="rounded-2xl bg-white p-5 ring-1 ring-[#dfe7df]"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="mr-auto font-semibold text-[#20392b]">
                      Agent {m.agentId}
                    </h3>
                    <Badge
                      className={`h-auto rounded-full border-0 px-3 py-1 text-xs font-medium ${canPay ? "bg-[#e3f1e5] text-[#27633c]" : "bg-[#f4ebe0] text-[#8a5a2a]"}`}
                    >
                      {mandateStatus(m)}
                    </Badge>
                  </div>
                  <dl className="mt-3 grid gap-x-5 gap-y-1 text-sm sm:grid-cols-[8rem_minmax(0,1fr)]">
                    <dt className="text-[#68766e]">Agent signer</dt>
                    <dd className="font-medium break-all text-[#23382e]">
                      <HexValue value={m.signer} />
                    </dd>
                    <dt className="text-[#68766e]">
                      {m.expired ? "Expired" : "Expires"}
                    </dt>
                    <dd className="font-medium text-[#23382e]">
                      {formatUnixTime(m.expiresAt)}
                    </dd>
                    <dt className="text-[#68766e]">Caps</dt>
                    <dd className="font-medium text-[#23382e]">{caps}</dd>
                  </dl>
                </li>
              )
            })}
          </ul>
        ))}
    </div>
  )
}
