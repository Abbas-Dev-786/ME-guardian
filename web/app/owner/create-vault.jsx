"use client"

import { useState } from "react"
import { encodeFunctionData, getAddress, keccak256, toHex } from "viem"
import { Button } from "@/components/ui/button"
import factoryAbi from "@/shared/abi/GuardianVaultFactory.json"
import { verifyWalletNetwork } from "./wallet-providers.mjs"

// Creates a vault owned by the connected wallet through the pinned factory.
// The factory makes the caller the owner; nobody can create a vault for
// someone else.
export function CreateVault({ wallet, address, onCreated }) {
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState("")
  const [error, setError] = useState("")

  async function create() {
    setBusy(true)
    setError("")
    setMessage("")
    try {
      const response = await fetch("/api/vault-factory", { cache: "no-store" })
      const factory = await response.json()
      if (!response.ok)
        throw new Error(factory.error || "Vault creation is unavailable.")
      // Loaded on demand: the vault creation code is about 24 KB.
      const { bytecode } = (
        await import("@/shared/abi/GuardianVault.creation.json")
      ).default
      if (
        keccak256(bytecode).toLowerCase() !==
        factory.vaultCreationCodeHash.toLowerCase()
      )
        throw new Error(
          "This page's vault code does not match the factory. Refresh and try again."
        )
      const config = await (
        await fetch("/api/owner/challenges", { cache: "no-store" })
      ).json()
      await verifyWalletNetwork(wallet, factory.chainId, config.checkpoint)
      const [account] = await wallet.request({ method: "eth_accounts" })
      if (!account || getAddress(account) !== getAddress(address))
        throw new Error("Select the connected account in your wallet.")
      const salt = toHex(crypto.getRandomValues(new Uint8Array(32)))
      const hash = await wallet.request({
        method: "eth_sendTransaction",
        params: [
          {
            from: address,
            to: factory.factory,
            value: "0x0",
            data: encodeFunctionData({
              abi: factoryAbi,
              functionName: "createVault",
              args: [bytecode, factory.asset, salt],
            }),
            chainId: `0x${Number(factory.chainId).toString(16)}`,
          },
        ],
      })
      setMessage(`Vault creation sent: ${hash}. Waiting for confirmation...`)
      for (let i = 0; i < 60; i++) {
        await new Promise((resolve) => setTimeout(resolve, 3000))
        const receipt = await wallet.request({
          method: "eth_getTransactionReceipt",
          params: [hash],
        })
        if (!receipt) continue
        if (receipt.status !== "0x1")
          throw new Error(`Vault creation failed on chain: ${hash}`)
        setMessage("Vault created. Loading it...")
        onCreated()
        return
      }
      setError(`Still waiting for ${hash}. Reconnect once it confirms.`)
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : "Vault creation failed."
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mt-3 space-y-2">
      <p className="text-sm leading-6 text-[#5d7266]">
        Your wallet becomes the vault owner. Only it can change limits, approve
        suppliers, freeze the vault and recover funds. Guardian and your agent
        cannot.
      </p>
      <Button
        className="h-10 rounded-lg"
        disabled={busy || !wallet}
        onClick={create}
      >
        {busy ? "Creating vault..." : "Create vault"}
      </Button>
      {message && (
        <p aria-live="polite" className="text-sm break-all text-[#506e5e]">
          {message}
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm break-all text-[#8c302b]">
          {error}
        </p>
      )}
    </div>
  )
}
