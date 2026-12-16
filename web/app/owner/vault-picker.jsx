"use client"

import { useEffect, useState } from "react"
import { Card, CardContent } from "@/components/ui/card"
import { Landmark } from "lucide-react"
import { setSelectedVault } from "./selected-vault.mjs"

const short = (address) => `${address.slice(0, 6)}�${address.slice(-4)}`

// Lists the signed-in wallet's own vaults and reports the chosen one. A single
// vault is chosen automatically. Mount it with key={address}.
export function VaultPicker({ onSelect }) {
  const [vaults, setVaults] = useState(null)
  const [chosen, setChosen] = useState("")
  const [error, setError] = useState("")

  useEffect(() => {
    let active = true
    setSelectedVault(null)
    fetch("/api/owner/vaults", { cache: "no-store" })
      .then(async (response) => {
        const body = await response.json().catch(() => ({}))
        if (!response.ok)
          throw new Error(body.error || "Vaults are unavailable.")
        return body.vaults || []
      })
      .then((list) => {
        if (!active) return
        setVaults(list)
        if (list.length === 1) choose(list[0].vault)
      })
      .catch((reason) => {
        if (active)
          setError(
            reason instanceof Error ? reason.message : "Vaults are unavailable."
          )
      })
    return () => {
      active = false
    }
    // The parent remounts this component per wallet (key={address}).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function choose(vault) {
    setChosen(vault)
    setSelectedVault(vault)
    onSelect(vault)
  }

  return (
    <Card className="rounded-[1.5rem] border-[#e0e8e0] bg-white py-0">
      <CardContent className="flex flex-wrap items-center gap-4 p-5 sm:p-7">
        <span className="grid size-11 shrink-0 place-items-center rounded-xl bg-[#eaf1eb] text-[#315f4e]">
          <Landmark className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-lg font-semibold tracking-tight">Vault</h2>
          {error ? (
            <p className="mt-1 text-sm text-[#8a6f49]">{error}</p>
          ) : vaults === null ? (
            <p className="mt-1 text-sm text-[#73857a]">Finding your vaults�</p>
          ) : vaults.length === 0 ? (
            <p className="mt-1 text-sm text-[#8a6f49]">
              This wallet owns no vault from the Guardian factory yet. Create
              one, wait for it to confirm, then reconnect.
            </p>
          ) : vaults.length === 1 ? (
            <p className="mt-1 text-sm break-all text-[#506e5e]">
              {vaults[0].vault}
            </p>
          ) : (
            <select
              aria-label="Vault"
              className="mt-2 h-11 w-full rounded-xl border border-[#dce5dd] bg-[#fbfcfa] px-4 text-sm"
              value={chosen}
              onChange={(event) => choose(event.target.value)}
            >
              <option value="">Choose a vault</option>
              {vaults.map((item) => (
                <option key={item.vault} value={item.vault}>
                  {short(item.vault)}
                  {item.source === "legacy" ? " (original vault)" : ""}
                </option>
              ))}
            </select>
          )}
        </div>
      </CardContent>
    </Card>
  )
}
