"use client"

import { useEffect, useState } from "react"
import {
  subscribeWalletProviders,
  verifyWalletNetwork,
} from "../owner/wallet-providers.mjs"
import { VaultControls } from "../owner/vault-controls"

export function ArenaOwnerAcceptance({ enabled, ownerOnly }) {
  const [wallets, setWallets] = useState([])
  const [selectedId, setSelectedId] = useState("")
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState("")
  const [ownerAddress, setOwnerAddress] = useState("")
  const activeWalletId =
    selectedId || (wallets.length === 1 ? wallets[0].id : "")

  useEffect(
    () =>
      subscribeWalletProviders(window, (candidate) =>
        setWallets((current) =>
          current.some(
            (item) =>
              item.id === candidate.id || item.provider === candidate.provider
          )
            ? current
            : [...current, candidate]
        )
      ),
    []
  )
  async function authenticateOwner() {
    const wallet = wallets.find((item) => item.id === activeWalletId)?.provider
    if (!wallet?.request) throw new Error("Choose an injected owner wallet.")
    const configResponse = await fetch("/api/owner/challenges", {
      cache: "no-store",
    })
    if (!configResponse.ok) throw new Error("Owner wallet service unavailable.")
    const config = await configResponse.json()
    if (window.location.origin !== config.origin)
      throw new Error("Open this arena at its configured origin.")
    const accounts = await wallet.request({ method: "eth_requestAccounts" })
    if (!accounts?.[0]) throw new Error("Wallet returned no account.")
    await verifyWalletNetwork(wallet, config.chainId, config.checkpoint)
    const challengeResponse = await fetch("/api/owner/challenges", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ address: accounts[0], chainId: config.chainId }),
    })
    if (!challengeResponse.ok)
      throw new Error("Could not create owner challenge.")
    const challenge = await challengeResponse.json()
    const signature = await wallet.request({
      method: "personal_sign",
      params: [challenge.message, accounts[0]],
    })
    const sessionResponse = await fetch("/api/owner/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ challengeId: challenge.challengeId, signature }),
    })
    if (!sessionResponse.ok)
      throw new Error("Owner wallet verification failed.")
    const session = await sessionResponse.json()
    return session.address
  }

  async function setAcceptance(action) {
    setBusy(true)
    setMessage("")
    try {
      const owner = await authenticateOwner()
      setOwnerAddress(owner)
      const response = await fetch("/api/arena/acceptance/control", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action }),
      })
      const result = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(result.error || "Arena control failed.")
      setMessage(
        action === "open"
          ? `Owner-only acceptance opened for ${owner}. Public submissions remain disabled.`
          : "Owner-only acceptance closed."
      )
      window.location.reload()
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "Arena control failed."
      )
    } finally {
      setBusy(false)
    }
  }

  async function connectOwner() {
    setBusy(true)
    setMessage("")
    try {
      const owner = await authenticateOwner()
      setOwnerAddress(owner)
      setMessage(`Arena owner wallet connected: ${owner}`)
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "Wallet connection failed."
      )
    } finally {
      setBusy(false)
    }
  }

  if (!enabled || !ownerOnly) return null

  return (
    <section className="mb-5 border border-[#cbd8d1] bg-white p-5">
      <h2 className="font-semibold">Owner-only acceptance control</h2>
      <p className="mt-2 text-sm leading-6 text-[#60746a]">
        Live acceptance is restricted to the configured arena owner wallet.
        Public writes remain disabled until the release gates pass.
      </p>
      <div className="mt-4 flex flex-wrap gap-3">
        {wallets.length > 1 && (
          <select
            aria-label="Owner wallet"
            value={activeWalletId}
            onChange={(event) => setSelectedId(event.target.value)}
            className="min-h-10 border border-[#cbd8d1] bg-white px-3 text-sm"
          >
            <option value="">Choose a wallet</option>
            {wallets.map((wallet) => (
              <option key={wallet.id} value={wallet.id}>
                {wallet.name}
              </option>
            ))}
          </select>
        )}
        <button
          type="button"
          disabled={busy || !activeWalletId || Boolean(ownerAddress)}
          onClick={() => void connectOwner()}
          className="min-h-10 border border-[#214c40] bg-white px-4 text-sm font-semibold text-[#214c40] disabled:opacity-50"
        >
          {ownerAddress
            ? "Owner wallet connected"
            : "Connect arena owner wallet"}
        </button>
        <button
          type="button"
          disabled={busy || !ownerAddress}
          onClick={() => void setAcceptance("open")}
          className="min-h-10 border border-[#214c40] bg-[#214c40] px-4 text-sm font-semibold text-white disabled:opacity-50"
        >
          Open owner-only acceptance
        </button>
        <button
          type="button"
          disabled={busy || !ownerAddress}
          onClick={() => void setAcceptance("close")}
          className="min-h-10 border border-[#9b4b3a] bg-white px-4 text-sm font-semibold text-[#8d3d2b] disabled:opacity-50"
        >
          Close acceptance
        </button>
      </div>
      {message && (
        <p role="status" className="mt-3 text-sm text-[#476154]">
          {message}
        </p>
      )}
      {ownerAddress && (
        <div className="mt-6">
          <VaultControls
            wallet={
              wallets.find((item) => item.id === activeWalletId)?.provider
            }
            address={ownerAddress}
            stateEndpoint="/api/owner/vault?arena=1"
          />
        </div>
      )}
    </section>
  )
}
