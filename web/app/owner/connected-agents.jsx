"use client"

import { useCallback, useEffect, useState } from "react"
import { MonitorSmartphone } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ownerFetch } from "./selected-vault.mjs"
import { connectedAgents } from "./connected-agents.mjs"

// Coding agents paired through the Guardian MCP. They are ordinary agent
// credentials (label "MCP <device>"), listed and revoked through the same
// owner routes as the credential manager below.
export function ConnectedAgents() {
  const [list, setList] = useState(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState("")

  const load = useCallback(async () => {
    try {
      const response = await ownerFetch("/api/owner/agent-credentials", {
        cache: "no-store",
      })
      const body = await response.json()
      if (!response.ok)
        throw new Error(body.error || "Connected agents unavailable.")
      setList(connectedAgents(body.credentials))
      setError("")
    } catch (reason) {
      setError(
        reason instanceof Error
          ? reason.message
          : "Connected agents unavailable."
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

  async function revoke(credentialId) {
    setBusy(credentialId)
    setError("")
    try {
      const response = await ownerFetch("/api/owner/agent-credentials/revoke", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ credentialId }),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || "Request failed.")
      await load()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Request failed.")
    } finally {
      setBusy("")
    }
  }

  return (
    <section
      aria-labelledby="connected-agents-heading"
      className="mt-6 rounded-xl border border-[#e0e8e0] p-4 text-sm"
    >
      <h3
        id="connected-agents-heading"
        className="flex items-center gap-2 font-semibold text-[#234b3c]"
      >
        <MonitorSmartphone className="size-4" aria-hidden="true" />
        Connected coding agents
      </h3>
      <p className="mt-1 leading-6 text-[#5d7266]">
        Coding tools that signed in to this vault through the Guardian MCP.
        Revoking one disconnects that installation. It does not remove the
        agent&apos;s on-chain mandate. To end the mandate, revoke the agent in
        the agent list above.
      </p>

      {error && (
        <p role="alert" className="mt-3 text-[#8c302b]">
          {error}
        </p>
      )}

      {list && list.length === 0 && !error && (
        <p className="mt-3 text-[#6a7e73]">No coding agents connected.</p>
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
                  {c.device} (agent {c.agentId}){" "}
                  <span className="ml-1 rounded-full bg-[#eef3ee] px-2 py-0.5 text-xs font-medium text-[#456a58]">
                    {c.state}
                  </span>
                </p>
                <p className="mt-1 text-xs text-[#6a7e73]">
                  {c.scopes.join(", ")}
                </p>
                <p className="mt-1 text-xs text-[#6a7e73]">
                  Created {c.created} - expires {c.expires} - last used{" "}
                  {c.lastUsed}
                </p>
              </div>
              {c.canRevoke && (
                <Button
                  variant="outline"
                  className="h-8 rounded-lg"
                  disabled={Boolean(busy)}
                  aria-label={`Revoke ${c.device}`}
                  onClick={() => revoke(c.credentialId)}
                >
                  {busy === c.credentialId ? "Revoking..." : "Revoke"}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
