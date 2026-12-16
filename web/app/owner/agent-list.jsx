"use client"

import { useCallback, useEffect, useState } from "react"
import { decodeFunctionData, getAddress } from "viem"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Bot, TriangleAlert } from "lucide-react"
import passportAbi from "@/shared/abi/AgentPassportRegistry.json"
import { ownerFetch } from "./selected-vault.mjs"
import { verifyWalletNetwork } from "./wallet-providers.mjs"

const state = (m) =>
  m.revoked
    ? "Revoked"
    : m.expired
      ? "Expired"
      : m.active
        ? "Active"
        : "Inactive"

// Every mandate enrolled for this vault, including any enrolled directly on
// the registry outside Guardian.
export function AgentList({ wallet, address }) {
  const [data, setData] = useState(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState("")

  const load = useCallback(async () => {
    try {
      const response = await ownerFetch("/api/owner/agents", {
        cache: "no-store",
      })
      const body = await response.json()
      if (!response.ok) throw new Error(body.error || "Agents unavailable.")
      setData(body)
      setError("")
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Agents unavailable.")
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

  async function revoke(agentId) {
    setBusy(agentId)
    setError("")
    try {
      const response = await ownerFetch("/api/owner/agents/revoke", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agentId }),
      })
      const prepared = await response.json()
      if (!response.ok)
        throw new Error(prepared.error || "Could not prepare revocation.")
      const tx = prepared.transaction
      const decoded = decodeFunctionData({ abi: passportAbi, data: tx.data })
      if (
        decoded.functionName !== "revoke" ||
        String(decoded.args[0]) !== agentId ||
        tx.value !== "0x0"
      )
        throw new Error("Revocation transaction does not match the request.")
      const config = await (
        await fetch("/api/owner/challenges", { cache: "no-store" })
      ).json()
      await verifyWalletNetwork(wallet, tx.chainId, config.checkpoint)
      const [account] = await wallet.request({ method: "eth_accounts" })
      if (!account || getAddress(account) !== getAddress(address))
        throw new Error("Select the vault owner account in your wallet.")
      await wallet.request({
        method: "eth_sendTransaction",
        params: [
          {
            from: address,
            to: tx.to,
            data: tx.data,
            value: tx.value,
            chainId: `0x${Number(tx.chainId).toString(16)}`,
          },
        ],
      })
      // The list reads chain state; give the transaction time to confirm.
      for (let i = 0; i < 30; i++) {
        await new Promise((resolve) => setTimeout(resolve, 3000))
        const refreshed = await (
          await ownerFetch("/api/owner/agents", { cache: "no-store" })
        ).json()
        setData(refreshed)
        if (refreshed.mandates?.find((m) => m.agentId === agentId)?.revoked)
          break
      }
      window.dispatchEvent(new Event("guardian:mandate-updated"))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Revocation failed.")
    } finally {
      setBusy("")
    }
  }

  return (
    <Card className="rounded-[1.5rem] border-[#e0e8e0] bg-white py-0">
      <CardContent className="p-5 sm:p-7">
        <div className="flex items-start gap-4">
          <span className="grid size-11 shrink-0 place-items-center rounded-xl bg-[#eaf1eb] text-[#315f4e]">
            <Bot className="size-5" />
          </span>
          <div>
            <h2 className="text-lg font-semibold tracking-tight">
              Agent mandates
            </h2>
            <p className="mt-1 max-w-xl text-sm leading-6 text-[#73857a]">
              Every agent enrolled for this vault, including any enrolled
              directly on the registry. Guardian uses one active agent per
              vault.
            </p>
          </div>
        </div>
        {data?.warning && (
          <p
            role="alert"
            className="mt-5 flex gap-2 rounded-xl bg-[#fff6e8] p-4 text-sm leading-6 text-[#7a5418]"
          >
            <TriangleAlert className="mt-0.5 size-4 shrink-0" />
            {data.warning}
          </p>
        )}
        {error && (
          <p role="alert" className="mt-4 text-sm text-[#8c302b]">
            {error}
          </p>
        )}
        {data && data.mandates.length === 0 && (
          <p className="mt-5 text-sm text-[#6a7e73]">
            No agent is enrolled yet.
          </p>
        )}
        {data && data.mandates.length > 0 && (
          <ul className="mt-5 divide-y divide-[#e5ebe4] rounded-xl border border-[#e0e8e0]">
            {data.mandates.map((m) => (
              <li
                key={m.agentId}
                className="flex flex-wrap items-center justify-between gap-3 p-4 text-sm"
              >
                <div className="min-w-0">
                  <p className="font-semibold">
                    Agent {m.agentId}{" "}
                    <span className="ml-2 rounded-full bg-[#eef3ee] px-2 py-0.5 text-xs font-medium text-[#456a58]">
                      {state(m)}
                    </span>
                    {m.selected && (
                      <span className="ml-2 text-xs text-[#6a7e73]">
                        used by Guardian
                      </span>
                    )}
                  </p>
                  <p className="mt-1 font-mono text-xs break-all text-[#6a7e73]">
                    Signer {m.signer} � expires{" "}
                    {new Date(Number(m.expiresAt) * 1000).toISOString()}
                  </p>
                </div>
                {!m.revoked && (
                  <Button
                    variant="outline"
                    className="h-9 rounded-lg"
                    disabled={Boolean(busy) || !wallet}
                    onClick={() => revoke(m.agentId)}
                  >
                    {busy === m.agentId ? "Revoking�" : "Revoke"}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  )
}
