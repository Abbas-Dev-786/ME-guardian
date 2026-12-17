"use client"

import { useCallback, useEffect, useState } from "react"
import { KeyRound } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ownerFetch } from "./selected-vault.mjs"

const SCOPES = [
  ["payments", "Request payments"],
  ["status", "Read payment status and receipts"],
  ["proposals", "Prepare proposals from invoices (uses your model budget)"],
]

// Credentials for the vault's active agent (API v1). A credential identifies
// the agent to Guardian; the agent key still signs every payment. The token is
// shown once and only its hash is stored.
export function AgentCredentials({ activeAgent }) {
  const [list, setList] = useState(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState("")
  const [issued, setIssued] = useState(null)
  const [scopes, setScopes] = useState(["payments", "status"])
  const [days, setDays] = useState(7)
  const [label, setLabel] = useState("")

  const load = useCallback(async () => {
    try {
      const response = await ownerFetch("/api/owner/agent-credentials", {
        cache: "no-store",
      })
      const body = await response.json()
      if (!response.ok)
        throw new Error(body.error || "Credentials unavailable.")
      setList(body.credentials)
      setError("")
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : "Credentials unavailable."
      )
    }
  }, [])

  useEffect(() => {
    const refresh = () => {
      load()
    }
    refresh()
    window.addEventListener("guardian:mandate-updated", refresh)
    return () => window.removeEventListener("guardian:mandate-updated", refresh)
  }, [load])

  async function send(path, body, action) {
    setBusy(action)
    setError("")
    setIssued(null)
    try {
      const response = await ownerFetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || "Request failed.")
      if (result.token) setIssued(result)
      await load()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Request failed.")
    } finally {
      setBusy("")
    }
  }

  const toggle = (scope) =>
    setScopes((current) =>
      current.includes(scope)
        ? current.filter((s) => s !== scope)
        : [...current, scope]
    )

  return (
    <section className="mt-6 rounded-xl border border-[#e0e8e0] p-4 text-sm">
      <h3 className="flex items-center gap-2 font-semibold text-[#234b3c]">
        <KeyRound className="size-4" />
        Agent credentials
      </h3>
      <p className="mt-1 leading-6 text-[#5d7266]">
        Your agent sends a credential with every API call. It works only for
        this vault and the active agent, until it expires, you revoke it, or the
        agent&apos;s mandate ends. The agent key still signs each payment.
      </p>

      {error && (
        <p role="alert" className="mt-3 text-[#8c302b]">
          {error}
        </p>
      )}

      {issued && (
        <div
          role="status"
          className="mt-3 rounded-lg bg-[#fff6e8] p-3 leading-6 text-[#7a5418]"
        >
          <p className="font-medium">
            Copy this credential now. Guardian does not show it again.
          </p>
          <code className="mt-1 block font-mono text-xs break-all">
            {issued.token}
          </code>
          <Button
            variant="outline"
            className="mt-2 h-8 rounded-lg"
            onClick={() => navigator.clipboard?.writeText(issued.token)}
          >
            Copy
          </Button>
        </div>
      )}

      {activeAgent ? (
        <form
          className="mt-4 space-y-3"
          onSubmit={(event) => {
            event.preventDefault()
            send(
              "/api/owner/agent-credentials",
              { agentId: activeAgent.agentId, scopes, days, label },
              "issue"
            )
          }}
        >
          <fieldset>
            <legend className="font-medium">
              New credential for agent {activeAgent.agentId}
            </legend>
            {SCOPES.map(([scope, text]) => (
              <label key={scope} className="mt-1 flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={scopes.includes(scope)}
                  onChange={() => toggle(scope)}
                />
                {text}
              </label>
            ))}
          </fieldset>
          <label className="flex items-center gap-2">
            Lasts
            <input
              type="number"
              min={1}
              max={30}
              value={days}
              onChange={(event) => setDays(Number(event.target.value))}
              className="w-16 rounded-md border border-[#d5dfd6] px-2 py-1"
            />
            days (never longer than the mandate)
          </label>
          <label className="flex items-center gap-2">
            Name
            <input
              value={label}
              maxLength={40}
              onChange={(event) => setLabel(event.target.value)}
              className="flex-1 rounded-md border border-[#d5dfd6] px-2 py-1"
              placeholder="for example: invoice bot"
            />
          </label>
          <Button
            type="submit"
            className="h-9 rounded-lg"
            disabled={Boolean(busy) || scopes.length === 0}
          >
            {busy === "issue" ? "Issuing..." : "Issue credential"}
          </Button>
        </form>
      ) : (
        <p className="mt-3 text-[#6a7e73]">
          Enroll and activate an agent to issue credentials.
        </p>
      )}

      {list && list.length > 0 && (
        <ul className="mt-4 divide-y divide-[#e5ebe4] rounded-lg border border-[#e0e8e0]">
          {list.map((c) => (
            <li
              key={c.credentialId}
              className="flex flex-wrap items-center justify-between gap-2 p-3"
            >
              <div className="min-w-0">
                <p className="font-medium">
                  {c.label || "Credential"} (agent {c.agentId}){" "}
                  <span className="ml-1 rounded-full bg-[#eef3ee] px-2 py-0.5 text-xs font-medium text-[#456a58]">
                    {c.state}
                  </span>
                </p>
                <p className="mt-1 text-xs text-[#6a7e73]">
                  {c.scopes.join(", ")} - expires{" "}
                  {c.expiresAt.slice(0, 16).replace("T", " ")} UTC
                  {c.lastUsedAt
                    ? ` - last used ${c.lastUsedAt.slice(0, 16).replace("T", " ")} UTC`
                    : " - not used yet"}
                </p>
              </div>
              {c.state === "active" && (
                <div className="flex gap-2">
                  <Button
                    variant="outline"
                    className="h-8 rounded-lg"
                    disabled={Boolean(busy)}
                    onClick={() =>
                      send(
                        "/api/owner/agent-credentials/rotate",
                        { credentialId: c.credentialId },
                        `rotate-${c.credentialId}`
                      )
                    }
                  >
                    {busy === `rotate-${c.credentialId}`
                      ? "Rotating..."
                      : "Rotate"}
                  </Button>
                  <Button
                    variant="outline"
                    className="h-8 rounded-lg"
                    disabled={Boolean(busy)}
                    onClick={() =>
                      send(
                        "/api/owner/agent-credentials/revoke",
                        { credentialId: c.credentialId },
                        `revoke-${c.credentialId}`
                      )
                    }
                  >
                    {busy === `revoke-${c.credentialId}`
                      ? "Revoking..."
                      : "Revoke"}
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
