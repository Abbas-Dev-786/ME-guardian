"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import Link from "next/link"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { CheckCircle2, ShieldAlert, TriangleAlert } from "lucide-react"
import { WalletChallenge } from "../../owner/wallet-challenge"
import { EnrollmentConsole } from "../../owner/enrollment-console"
import { ownerFetch } from "../../owner/selected-vault.mjs"
import {
  DEFAULT_DAYS,
  attemptIsOpen,
  classifyConnectState,
  clampDays,
  decisionBody,
  durationCap,
  lookupOutcome,
  normalizeHumanCode,
  requestedScopeList,
  selectScopes,
  toggleScope,
} from "./connect-logic.mjs"

const SCOPE_TEXT = {
  status: {
    label: "Status",
    text: "Read the connection, vault limits and payment results. Always included so the agent can check what happened.",
  },
  proposals: {
    label: "Proposals",
    text: "Prepare payment proposals from invoice text.",
    disclosure:
      "Invoice text your agent sends is passed to Guardian and its configured AI model provider to extract the amount and purpose. Do not grant this if invoices contain data you cannot share.",
  },
  payments: {
    label: "Payments",
    text: "Request payments. This lets this device request real testnet transfers within the mandate.",
  },
}

const box = "rounded-xl p-4 text-sm leading-6"

async function readJson(response) {
  return response.json().catch(() => ({}))
}

function Notice({ tone = "info", children, role }) {
  const tones = {
    info: "bg-[#f3f7f2] text-[#506e5e]",
    warn: "bg-[#fff6e8] text-[#7a5418]",
    error: "bg-[#fff2f0] text-[#8c302b]",
    ok: "bg-[#edf4eb] text-[#31553a]",
  }
  return (
    <div role={role} className={`${box} ${tones[tone]}`}>
      {children}
    </div>
  )
}

export function ConnectMcp({ initialCode = "" }) {
  return (
    <WalletChallenge
      afterVault={(context) => (
        <ConsentFlow
          key={`${context.address}:${context.vault}`}
          initialCode={initialCode}
          {...context}
        />
      )}
    >
      <Notice tone="warn">
        <p className="flex items-center gap-2 font-semibold">
          <ShieldAlert className="size-4" aria-hidden="true" /> Before you start
        </p>
        <ul className="mt-2 list-disc space-y-1 pl-5">
          <li>
            Approve only if you started this connection on your own computer
            just now. Opening this link grants nothing.
          </li>
          <li>
            Compare the code and the signer address shown here with what your
            coding agent printed.
          </li>
          <li>
            Granting payments lets that device request real testnet transfers
            within your mandate.
          </li>
        </ul>
        <p className="mt-2">
          Connect your owner wallet above to look up the connection request.
        </p>
      </Notice>
    </WalletChallenge>
  )
}

function ConsentFlow({ wallet, address, vault, association, initialCode }) {
  const [codeInput, setCodeInput] = useState(initialCode || "")
  const [lookup, setLookup] = useState({ phase: "idle", message: "" })
  const [attempt, setAttempt] = useState(null)
  const [vaultInfo, setVaultInfo] = useState(null)
  const [agents, setAgents] = useState(null)
  const [agentsError, setAgentsError] = useState("")
  const [scopes, setScopes] = useState(["status"])
  const [days, setDays] = useState(String(DEFAULT_DAYS))
  const [confirmed, setConfirmed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState(null)
  const [now, setNow] = useState(() => Date.now())
  const headingRef = useRef(null)
  const resultRef = useRef(null)
  const autoLookup = useRef(false)

  const doLookup = useCallback(async (raw) => {
    const code = normalizeHumanCode(raw)
    if (!code) {
      setLookup({
        phase: "error",
        message:
          "Enter the 8-character code from your coding agent, like ABCD-2345.",
      })
      return
    }
    setLookup({ phase: "loading", message: "Looking up the request..." })
    setAttempt(null)
    setResult(null)
    setConfirmed(false)
    try {
      const response = await fetch(
        `/api/owner/mcp/attempt?code=${encodeURIComponent(code)}`,
        { cache: "no-store" }
      )
      const body = await readJson(response)
      if (!response.ok) {
        const outcome = lookupOutcome(response.status)
        const messages = {
          "unavailable-or-unknown":
            body.code === "pairing_unavailable"
              ? "Browser pairing is not enabled on this Guardian deployment yet. Nothing was changed."
              : "That code is unknown or has expired. Ask your coding agent to connect again to get a new code.",
          "signed-out":
            "Your wallet session ended. Connect your owner wallet again.",
          "rate-limited": "Too many attempts. Wait a minute, then try again.",
          error: body.error || "The request could not be checked. Try again.",
        }
        setLookup({ phase: "error", message: messages[outcome] })
        return
      }
      setAttempt(body)
      setNow(Date.now())
      const requested = requestedScopeList(body.requestedScopes)
      setScopes(selectScopes(requested, ["status"]))
      setLookup({ phase: "ok", message: "Connection request found." })
    } catch {
      setLookup({
        phase: "error",
        message: "Network error. Check your connection and try again.",
      })
    }
  }, [])

  // Looking a request up only reads it. Do it once if the link carried a code.
  useEffect(() => {
    if (autoLookup.current || !normalizeHumanCode(initialCode)) return
    autoLookup.current = true
    doLookup(initialCode)
  }, [initialCode, doLookup])

  useEffect(() => {
    if (lookup.phase === "ok") headingRef.current?.focus()
  }, [lookup.phase])

  useEffect(() => {
    if (result) resultRef.current?.focus()
  }, [result])

  // Which kind of vault this is (the original hosted vault cannot pair).
  useEffect(() => {
    let active = true
    fetch("/api/owner/vaults", { cache: "no-store" })
      .then(readJson)
      .then((body) => {
        if (!active) return
        const found = (body.vaults || []).find(
          (item) => item.vault?.toLowerCase() === vault?.toLowerCase()
        )
        setVaultInfo(found || { vault, source: "unknown" })
      })
      .catch(() => active && setVaultInfo({ vault, source: "unknown" }))
    return () => {
      active = false
    }
  }, [vault])

  const loadAgents = useCallback(async () => {
    if (!vault) return
    try {
      const response = await ownerFetch("/api/owner/agents", {
        cache: "no-store",
      })
      const body = await readJson(response)
      if (!response.ok) throw new Error(body.error || "Agents unavailable.")
      setAgents(body)
      setAgentsError("")
    } catch (reason) {
      setAgentsError(
        reason instanceof Error ? reason.message : "Agents unavailable."
      )
    }
  }, [vault])

  useEffect(() => {
    if (!vault) return
    const refresh = () => {
      setNow(Date.now())
      loadAgents()
    }
    refresh()
    window.addEventListener("guardian:mandate-updated", refresh)
    return () => window.removeEventListener("guardian:mandate-updated", refresh)
  }, [vault, loadAgents])

  const requested = requestedScopeList(attempt?.requestedScopes)
  const open = attemptIsOpen(attempt, now)
  const state = classifyConnectState({
    vault: vault ? (vaultInfo ?? { vault, source: "pending" }) : null,
    agents: vaultInfo ? agents : null,
    signer: attempt?.signer,
    now,
  })
  const cap =
    state.kind === "ready" ? durationCap(state.mandate.expiresAt, now) : 0
  const chosenDays = clampDays(days, cap)
  const canDecide =
    Boolean(attempt) && open && !result && !busy && state.kind === "ready"
  const canApprove = canDecide && confirmed && chosenDays >= 1

  async function decide(decision) {
    if (!attempt) return
    setBusy(true)
    setResult(null)
    try {
      const response = await ownerFetch("/api/owner/mcp/decision", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          decisionBody({
            attemptId: attempt.attemptId,
            decision,
            vault,
            scopes: selectScopes(requested, scopes),
            days: chosenDays,
          })
        ),
      })
      const body = await readJson(response)
      if (!response.ok) {
        const message =
          body.code === "pairing_unavailable"
            ? "Browser pairing is not enabled on this Guardian deployment. Nothing was approved."
            : response.status === 401 || response.status === 403
              ? "Your wallet session ended or this account does not own the vault. Connect the owner wallet again."
              : response.status === 404 || response.status === 410
                ? "This request is unknown or has expired. Ask your coding agent to connect again."
                : body.error ||
                  "The decision was not recorded. Nothing was approved."
        setResult({ kind: "error", message })
        return
      }
      setResult(
        decision === "approve"
          ? {
              kind: "approved",
              message:
                "Approved. Return to your coding agent; it will connect on its own.",
            }
          : {
              kind: "denied",
              message:
                "Denied. The connection request was refused and nothing was granted.",
            }
      )
    } catch {
      setResult({
        kind: "error",
        message:
          "Network error. The decision may not have been recorded; look the code up again to check its status.",
      })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-7">
      <Card className="rounded-[1.5rem] border-[#e0e8e0] bg-white py-0">
        <CardContent className="p-5 sm:p-7">
          <h2 className="text-lg font-semibold tracking-tight">
            Connection request
          </h2>
          <form
            className="mt-4 flex flex-wrap items-end gap-3"
            onSubmit={(event) => {
              event.preventDefault()
              doLookup(codeInput)
            }}
          >
            <div className="min-w-0 flex-1 basis-56">
              <label
                htmlFor="mcp-code"
                className="mb-2 block text-xs font-semibold text-[#61776c]"
              >
                Pairing code from your coding agent
              </label>
              <input
                id="mcp-code"
                value={codeInput}
                onChange={(event) => setCodeInput(event.target.value)}
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                placeholder="ABCD-2345"
                aria-describedby="mcp-code-help"
                className="h-11 w-full rounded-xl border border-[#dce5dd] bg-[#fbfcfa] px-4 font-mono text-sm uppercase outline-none focus-visible:ring-2 focus-visible:ring-[#7eac91]"
              />
            </div>
            <Button
              type="submit"
              className="h-11 rounded-xl px-5 text-sm"
              disabled={lookup.phase === "loading" || Boolean(result)}
            >
              {lookup.phase === "loading" ? "Looking up..." : "Find request"}
            </Button>
          </form>
          <p id="mcp-code-help" className="mt-2 text-xs text-[#61776c]">
            Looking up a code only shows the request. It changes nothing.
          </p>
          <p aria-live="polite" className="sr-only">
            {lookup.phase === "ok" ? lookup.message : ""}
          </p>
          {lookup.phase === "error" && (
            <div className="mt-4">
              <Notice tone="error" role="alert">
                {lookup.message}
              </Notice>
            </div>
          )}
        </CardContent>
      </Card>

      {attempt && (
        <Card className="rounded-[1.5rem] border-[#e0e8e0] bg-white py-0">
          <CardContent className="p-5 sm:p-7">
            <h2
              ref={headingRef}
              tabIndex={-1}
              className="text-lg font-semibold tracking-tight outline-none"
            >
              Compare with your coding agent
            </h2>
            <dl className="mt-4 grid gap-x-6 gap-y-3 text-sm sm:grid-cols-[10rem_1fr]">
              <dt className="text-[#68766e]">Pairing code</dt>
              <dd className="font-mono font-medium">{attempt.humanCode}</dd>
              <dt className="text-[#68766e]">Device</dt>
              <dd className="font-medium break-all">{attempt.deviceLabel}</dd>
              <dt className="text-[#68766e]">Agent signer</dt>
              <dd className="font-mono text-xs break-all">{attempt.signer}</dd>
              <dt className="text-[#68766e]">Requested access</dt>
              <dd>{requested.join(", ")}</dd>
              <dt className="text-[#68766e]">Request expires</dt>
              <dd className="font-mono text-xs">{attempt.expiresAt}</dd>
              <dt className="text-[#68766e]">Request status</dt>
              <dd>{attempt.status}</dd>
            </dl>
            <div className="mt-5">
              <Notice tone="warn">
                <ul className="list-disc space-y-1 pl-5">
                  <li>
                    Approve only if you started this on your own computer. If
                    you did not, deny it.
                  </li>
                  <li>
                    The code and signer above must match what your coding agent
                    showed.
                  </li>
                  <li>
                    Granting payments lets this device request real testnet
                    transfers within the mandate.
                  </li>
                </ul>
              </Notice>
            </div>
            {!open && !result && (
              <div className="mt-4">
                <Notice tone="error" role="alert">
                  {attempt.status === "pending"
                    ? "This request has expired. Ask your coding agent to connect again."
                    : `This request is already ${attempt.status}. It cannot be decided again.`}
                </Notice>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {attempt && open && (
        <StatePanel
          state={state}
          attempt={attempt}
          wallet={wallet}
          address={address}
          association={association}
          agentsError={agentsError}
        />
      )}

      {attempt && open && state.kind === "ready" && (
        <Card className="rounded-[1.5rem] border-[#e0e8e0] bg-white py-0">
          <CardContent className="p-5 sm:p-7">
            <h2 className="text-lg font-semibold tracking-tight">Consent</h2>
            <p className="mt-1 text-sm leading-6 text-[#46605a]">
              Vault <span className="font-mono break-all">{vault}</span>, agent{" "}
              {state.mandate.agentId}. You can grant less than requested, never
              more.
            </p>
            <fieldset className="mt-5" disabled={Boolean(result) || busy}>
              <legend className="text-sm font-semibold">Permissions</legend>
              <div className="mt-3 space-y-3">
                {requested.map((scope) => {
                  const info = SCOPE_TEXT[scope]
                  const always = scope === "status"
                  const id = `scope-${scope}`
                  return (
                    <div key={scope} className="flex gap-3">
                      <input
                        id={id}
                        type="checkbox"
                        className="mt-1 size-4"
                        checked={scopes.includes(scope)}
                        disabled={always}
                        aria-describedby={`${id}-help`}
                        onChange={(event) =>
                          setScopes(
                            toggleScope(
                              requested,
                              scopes,
                              scope,
                              event.target.checked
                            )
                          )
                        }
                      />
                      <div className="text-sm leading-6">
                        <label htmlFor={id} className="font-medium">
                          {info.label}
                          {always ? " (always included)" : ""}
                        </label>
                        <p id={`${id}-help`} className="text-[#46605a]">
                          {info.text}
                        </p>
                        {scope === "proposals" &&
                          scopes.includes("proposals") && (
                            <p
                              role="note"
                              className="mt-1 flex gap-2 rounded-lg bg-[#fff6e8] p-3 text-[#7a5418]"
                            >
                              <TriangleAlert
                                className="mt-1 size-4 shrink-0"
                                aria-hidden="true"
                              />
                              {info.disclosure}
                            </p>
                          )}
                      </div>
                    </div>
                  )
                })}
              </div>
              <div className="mt-5">
                <label htmlFor="mcp-days" className="text-sm font-semibold">
                  Lasts (days)
                </label>
                <input
                  id="mcp-days"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={cap}
                  value={days}
                  onChange={(event) => setDays(event.target.value)}
                  aria-describedby="mcp-days-help"
                  className="mt-2 block h-11 w-28 rounded-xl border border-[#dce5dd] bg-[#fbfcfa] px-3 text-sm"
                />
                <p id="mcp-days-help" className="mt-1 text-xs text-[#61776c]">
                  1 to {cap} days. The limit is the smaller of 30 days and the
                  agent mandate&apos;s expiry (
                  {new Date(
                    Number(state.mandate.expiresAt) * 1000
                  ).toISOString()}
                  ). After that you approve again.
                </p>
                {chosenDays !== Number(days) && (
                  <p className="mt-1 text-xs text-[#7a5418]">
                    Will be saved as {chosenDays}{" "}
                    {chosenDays === 1 ? "day" : "days"}.
                  </p>
                )}
              </div>
              <div className="mt-5 flex gap-3">
                <input
                  id="mcp-confirm"
                  type="checkbox"
                  className="mt-1 size-4"
                  checked={confirmed}
                  onChange={(event) => setConfirmed(event.target.checked)}
                />
                <label htmlFor="mcp-confirm" className="text-sm leading-6">
                  I started this connection on my own computer, and the code{" "}
                  <span className="font-mono">{attempt.humanCode}</span> and
                  signer match what my coding agent showed.
                </label>
              </div>
            </fieldset>
            <div className="mt-6 flex flex-wrap gap-3">
              <Button
                type="button"
                className="h-11 rounded-xl px-5 text-sm"
                disabled={!canApprove}
                onClick={() => decide("approve")}
              >
                {busy ? "Saving..." : "Approve"}
              </Button>
              <Button
                type="button"
                variant="outline"
                className="h-11 rounded-xl px-5 text-sm"
                disabled={!canDecide}
                onClick={() => decide("deny")}
              >
                Deny
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      <div aria-live="polite">
        {result && (
          <div ref={resultRef} tabIndex={-1} className="outline-none">
            <Notice
              tone={
                result.kind === "approved"
                  ? "ok"
                  : result.kind === "denied"
                    ? "info"
                    : "error"
              }
              role={result.kind === "error" ? "alert" : undefined}
            >
              <p className="flex items-center gap-2 font-medium">
                {result.kind === "approved" && (
                  <CheckCircle2 className="size-4" aria-hidden="true" />
                )}
                {result.message}
              </p>
            </Notice>
          </div>
        )}
      </div>
    </div>
  )
}

function StatePanel({
  state,
  attempt,
  wallet,
  address,
  association,
  agentsError,
}) {
  const ownerLink = (hash, text) => (
    <Link
      href={`/owner#${hash}`}
      className="font-medium underline underline-offset-4"
    >
      {text}
    </Link>
  )
  if (state.kind === "loading")
    return (
      <p aria-live="polite" className="text-sm text-[#73857a]">
        {agentsError || "Checking this vault's agent mandates..."}
      </p>
    )
  if (state.kind === "no-vault")
    return (
      <Notice tone="info">
        Choose a vault above, or create one. A vault holds test funds and your
        spending limits, and you approve each supplier. You will return to this
        request afterwards.
      </Notice>
    )
  if (state.kind === "legacy")
    return (
      <Notice tone="error" role="alert">
        This is the original hosted vault. It cannot be paired with a coding
        agent. Choose or create another vault above.
      </Notice>
    )
  if (state.kind === "blocked")
    return (
      <Notice tone="error" role="alert">
        <p className="font-medium">Pairing is blocked for this vault.</p>
        <p className="mt-1">
          It has more than one active agent mandate, or Guardian could not read
          every mandate. Approval is disabled until that is resolved. Review and
          revoke mandates you do not use in the{" "}
          {ownerLink("agents", "owner console")}, then reload this page.
        </p>
      </Notice>
    )
  if (state.kind === "different-signer" || state.kind === "not-selected")
    return (
      <Notice tone="warn" role="alert">
        <p className="font-medium">
          {state.kind === "different-signer"
            ? "This vault's active agent uses a different signer."
            : "The matching agent is not the one Guardian uses for this vault."}
        </p>
        <p className="mt-1">
          {state.kind === "different-signer" ? (
            <>
              Active agent {state.mandate.agentId} uses signer{" "}
              <span className="font-mono break-all">
                {state.mandate.signer}
              </span>
              , but this request comes from{" "}
              <span className="font-mono break-all">{attempt.signer}</span>.
              That happens with a new computer or a lost key.
            </>
          ) : (
            <>Agent {state.mandate.agentId} must be selected for this vault.</>
          )}{" "}
          Choose another vault above, or replace the agent in the{" "}
          {ownerLink("agent", "owner console")} after reviewing what changes.
          Replacing revokes the old mandate and the credentials of devices that
          use it. Nothing is revoked here. Approval is disabled.
        </p>
      </Notice>
    )
  if (state.kind === "mandate-expiring")
    return (
      <Notice tone="warn" role="alert">
        The agent mandate expires in less than a day, so a connection cannot be
        approved. Renew it in the {ownerLink("agent", "owner console")}.
      </Notice>
    )
  if (state.kind === "no-agent")
    return (
      <section aria-labelledby="mcp-enroll" className="space-y-4">
        <Notice tone="info">
          <h2 id="mcp-enroll" className="font-semibold">
            Enroll this agent first
          </h2>
          <p className="mt-1">
            This vault has no agent. Check your ME ID, then sign the enrollment
            for the signer your coding agent showed:{" "}
            <span className="font-mono break-all">{attempt.signer}</span>. When
            the enrollment is confirmed and the mandate is read back, this page
            continues to consent by itself.
          </p>
        </Notice>
        {association?.status === "associated" ? (
          <EnrollmentConsole
            wallet={wallet}
            address={address}
            observation={association}
            initialSigner={attempt.signer}
            lockSigner
          />
        ) : (
          <Notice tone="warn">
            Select <strong>Check ME ID</strong> in the wallet section above.
            Enrollment appears after the check succeeds.
          </Notice>
        )}
      </section>
    )
  return null
}
