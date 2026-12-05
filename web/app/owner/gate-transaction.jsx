"use client"

import { useEffect, useState } from "react"
import { formatEther } from "viem"
import { Button } from "@/components/ui/button"
import { verifyWalletNetwork } from "./wallet-providers.mjs"

async function action(input) {
  const res = await fetch("/api/owner/transactions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
    cache: "no-store",
  })
  if (res.status === 401 || res.status === 403)
    throw new Error("Local wallet session unavailable. Connect and sign again.")
  if (res.status === 409)
    throw new Error(
      "This transaction is already under review. Check MetaMask activity for its hash."
    )
  if (!res.ok)
    throw new Error(
      "Could not verify the transaction. Check the hash in MetaMask and retry."
    )
  return res.json()
}

export function GateTransaction({ wallet, address }) {
  const [row, setRow] = useState(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState("")
  const [sessionError, setSessionError] = useState("")
  const [savedHash, setSavedHash] = useState("")
  useEffect(() => {
    let active = true
    async function refresh() {
      try {
        const current = await action({ action: "pending" })
        if (active) {
          setRow(current)
          setSessionError("")
        }
      } catch (error) {
        if (active) setSessionError(error.message)
      }
    }
    refresh()
    const timer = setInterval(refresh, 2500)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [address])
  async function submit() {
    setBusy(true)
    setMessage("")
    try {
      const configResponse = await fetch("/api/owner/challenges", {
        cache: "no-store",
      })
      if (!configResponse.ok)
        throw new Error(
          "ME Hub checkpoint unavailable. Restart the owner console and retry."
        )
      const config = await configResponse.json()
      if (window.location.origin !== config.origin)
        throw new Error(
          `Open the owner page at ${config.origin}; wallet sessions are bound to that exact origin.`
        )
      await verifyWalletNetwork(wallet, config.chainId, config.checkpoint)
      const [current] = await wallet.request({ method: "eth_accounts" })
      if (
        current?.toLowerCase() !== address.toLowerCase() ||
        row.transaction.from.toLowerCase() !== address.toLowerCase()
      )
        throw new Error("Select the verified owner in MetaMask.")
      await action({ action: "reserve", id: row.id })
      let hash
      try {
        hash = await wallet.request({
          method: "eth_sendTransaction",
          params: [row.transaction],
        })
      } catch (error) {
        if (error.code === 4001)
          await action({ action: "rejected", id: row.id })
        throw error
      }
      setSavedHash(hash)
      await action({ action: "submitted", id: row.id, hash })
      setMessage(row.label + " submitted · " + hash)
      setSavedHash("")
    } catch (error) {
      setMessage(error.message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section aria-label="Owner transactions" className="space-y-3">
      {row && (
        <>
          <h2 className="font-semibold">{row.label}</h2>
          <p>
            ME Hub testnet (chain {Number(row.transaction.chainId)}) ·{" "}
            {formatEther(BigInt(row.transaction.value))} test MEC plus network
            gas
          </p>
          {row.transaction.to && (
            <p className="break-all">Destination {row.transaction.to}</p>
          )}
          {row.state === "ready" ? (
            <Button disabled={busy} onClick={submit}>
              Review in MetaMask
            </Button>
          ) : (
            <form
              onSubmit={async (e) => {
                e.preventDefault()
                try {
                  await action({
                    action: "submitted",
                    id: row.id,
                    hash: savedHash.trim(),
                  })
                  setSavedHash("")
                  setMessage("Transaction submitted for verification.")
                } catch (err) {
                  setMessage(err.message)
                }
              }}
            >
              <label>
                Already submitted? Paste the public transaction hash from
                MetaMask activity.
                <input
                  className="w-full border p-2"
                  value={savedHash}
                  onChange={(e) => setSavedHash(e.target.value)}
                />
              </label>
              <Button
                type="submit"
                disabled={busy || !/^0x[0-9a-f]{64}$/i.test(savedHash.trim())}
              >
                Verify transaction hash
              </Button>
            </form>
          )}
        </>
      )}
      <p aria-live="polite" className="break-all">
        {sessionError || message}
      </p>
    </section>
  )
}
