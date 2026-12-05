"use client"

import { useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { GateTransaction } from "./gate-transaction"
import {
  subscribeWalletProviders,
  verifyWalletNetwork,
} from "./wallet-providers.mjs"

export function WalletChallenge() {
  const [message, setMessage] = useState("")
  const [busy, setBusy] = useState(false)
  const [wallets, setWallets] = useState([])
  const [selectedId, setSelectedId] = useState("")
  const [verifiedAddress, setVerifiedAddress] = useState("")
  const version = useRef(0)

  useEffect(() => {
    return subscribeWalletProviders(window, (candidate) => {
      setWallets((current) => {
        if (
          current.some(
            (item) =>
              item.id === candidate.id || item.provider === candidate.provider
          )
        ) {
          return current
        }
        return [...current, candidate]
      })
    })
  }, [])

  const wallet = wallets.find((item) => item.id === selectedId)?.provider
  useEffect(() => {
    if (!wallet?.on) return
    const reset = () => {
      version.current += 1
      setVerifiedAddress("")
      setMessage("Wallet account or network changed. Connect again.")
    }
    wallet.on("accountsChanged", reset)
    wallet.on("chainChanged", reset)
    return () => {
      wallet.removeListener?.("accountsChanged", reset)
      wallet.removeListener?.("chainChanged", reset)
    }
  }, [wallet])

  async function connect() {
    if (!wallet?.request) {
      setMessage("Choose a wallet to continue.")
      return
    }
    setBusy(true)
    setMessage("")
    try {
      const configResponse = await fetch("/api/owner/challenges", {
        cache: "no-store",
      })
      if (!configResponse.ok)
        throw new Error(
          "ME Hub checkpoint unavailable. Make sure the local owner console is running and retry."
        )
      const config = await configResponse.json()
      if (window.location.origin !== config.origin)
        throw new Error(
          `Open the owner page at ${config.origin}; wallet sessions are bound to that exact origin.`
        )
      const accounts = await wallet.request({ method: "eth_requestAccounts" })
      if (!accounts?.[0]) {
        throw new Error(
          "The wallet did not return an account. Unlock it and connect again."
        )
      }
      await verifyWalletNetwork(wallet, config.chainId, config.checkpoint)
      const attempt = version.current
      const challengeResponse = await fetch("/api/owner/challenges", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ address: accounts[0], chainId: config.chainId }),
      })
      if (!challengeResponse.ok)
        throw new Error("Could not create wallet challenge.")
      const challenge = await challengeResponse.json()
      const signature = await wallet.request({
        method: "personal_sign",
        params: [challenge.message, accounts[0]],
      })
      if (version.current !== attempt)
        throw new Error("Wallet changed. Connect again.")
      const response = await fetch("/api/owner/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ challengeId: challenge.challengeId, signature }),
      })
      if (!response.ok) throw new Error("Wallet verification failed.")
      const result = await response.json()
      if (version.current !== attempt)
        throw new Error("Wallet changed. Connect again.")
      setMessage(`Wallet verified: ${result.address}`)
      setVerifiedAddress(result.address)
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "Wallet connection failed."
      )
    } finally {
      setBusy(false)
    }
  }

  async function checkAssociation() {
    const attempt = version.current
    setBusy(true)
    try {
      const response = await fetch("/api/owner/association", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      })
      if (!response.ok) throw new Error("ME identity check is unavailable.")
      const result = await response.json()
      if (version.current !== attempt)
        throw new Error("Wallet changed. Connect again.")
      const messages = {
        associated: `ME ID association checked by Guardian (trusted attester) at ${result.checkedAt}.`,
        missing:
          "No ME ID association was found for this wallet on the configured testnet.",
        incomplete: "The identity service returned an incomplete association.",
        mismatch: "The identity service returned a different account.",
        unavailable: "The ME identity service is unavailable.",
      }
      setMessage(
        messages[result.status] ||
          "The ME identity service returned an unknown result."
      )
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "ME identity check failed."
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-4">
      <label htmlFor="wallet" className="block text-sm font-medium">
        Wallet
      </label>
      <select
        id="wallet"
        className="w-full rounded-md border bg-background p-2 text-sm"
        value={selectedId}
        disabled={busy}
        onChange={(event) => {
          version.current += 1
          setSelectedId(event.target.value)
          setVerifiedAddress("")
          setMessage("")
        }}
      >
        <option value="">Choose a wallet</option>
        {wallets.map((item) => (
          <option key={item.id} value={item.id}>
            {item.name}
          </option>
        ))}
      </select>
      {wallets.length === 0 && (
        <p className="text-sm">
          No compatible browser wallet was found. Unlock your extension and
          refresh.
        </p>
      )}
      <Button type="button" onClick={connect} disabled={busy || !selectedId}>
        {busy ? "Waiting for wallet…" : "Connect and sign"}
      </Button>
      {verifiedAddress && (
        <Button
          type="button"
          variant="outline"
          onClick={checkAssociation}
          disabled={busy}
        >
          Check ME ID association
        </Button>
      )}
      <p aria-live="polite" className="text-sm break-all">
        {message}
      </p>
      {verifiedAddress && window.location.hostname === "127.0.0.1" && (
        <GateTransaction wallet={wallet} address={verifiedAddress} />
      )}
    </div>
  )
}
