"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { Card, CardContent } from "@/components/ui/card"
import { Landmark } from "lucide-react"
import { setSelectedVault } from "./selected-vault.mjs"
import { CreateVault } from "./create-vault"

const short = (address) => `${address.slice(0, 6)}...${address.slice(-4)}`

async function listVaults() {
  const response = await fetch("/api/owner/vaults", { cache: "no-store" })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(body.error || "Vaults are unavailable.")
  return body.vaults || []
}

// Lists the signed-in wallet's own vaults and reports the chosen one. A single
// vault is chosen automatically. A wallet can create a vault here. Mount it
// with key={address}.
export function VaultPicker({ wallet, address, onSelect }) {
  const [vaults, setVaults] = useState(null)
  const [chosen, setChosen] = useState("")
  const [error, setError] = useState("")
  const [creating, setCreating] = useState(false)
  const select = useRef(onSelect)

  const choose = useCallback((vault) => {
    setChosen(vault)
    setSelectedVault(vault)
    select.current(vault)
  }, [])

  useEffect(() => {
    let active = true
    setSelectedVault(null)
    listVaults()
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
  }, [choose])

  // A new vault appears once the server has read the factory event. Discovery
  // runs at most every 20 seconds, so poll for up to two minutes.
  async function created() {
    setCreating(false)
    const before = new Set((vaults || []).map((v) => v.vault))
    for (let i = 0; i < 24; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5000))
      try {
        const list = await listVaults()
        const fresh = list.find((v) => !before.has(v.vault))
        if (fresh) {
          setVaults(list)
          choose(fresh.vault)
          return
        }
      } catch {
        // Keep polling.
      }
    }
    setError("The vault is created but not listed yet. Reconnect in a minute.")
  }

  return (
    <Card className="rounded-[1.5rem] border-[#e0e8e0] bg-white py-0">
      <CardContent className="flex flex-wrap items-start gap-4 p-5 sm:p-7">
        <span className="grid size-11 shrink-0 place-items-center rounded-xl bg-[#eaf1eb] text-[#315f4e]">
          <Landmark className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-lg font-semibold tracking-tight">Vault</h2>
          {error ? (
            <p className="mt-1 text-sm text-[#8c302b]">{error}</p>
          ) : vaults === null ? (
            <p className="mt-1 text-sm text-[#73857a]">
              Finding your vaults...
            </p>
          ) : vaults.length === 0 ? (
            <>
              <p className="mt-1 text-sm text-[#5d7266]">
                This wallet has no Guardian vault yet. Create one on chain 400
                (test MEC only).
              </p>
              <CreateVault
                wallet={wallet}
                address={address}
                onCreated={created}
              />
            </>
          ) : (
            <>
              {vaults.length === 1 ? (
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
              {creating ? (
                <CreateVault
                  wallet={wallet}
                  address={address}
                  onCreated={created}
                />
              ) : (
                <button
                  type="button"
                  className="mt-3 text-sm font-medium text-[#315f4e] underline-offset-4 hover:underline"
                  onClick={() => setCreating(true)}
                >
                  Create another vault
                </button>
              )}
            </>
          )}
        </div>
      </CardContent>
    </Card>
  )
}
