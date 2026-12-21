"use client"

import { useEffect, useRef, useState } from "react"
import Link from "next/link"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { ArrowDown, CheckCircle2, Fingerprint, Wallet } from "lucide-react"
import { GateTransaction } from "./gate-transaction"
import { MeAddress } from "./me-address"
import { MePassConnect } from "./me-pass-connect"
import { PaymentConsole } from "./payment-console"
import { VaultControls } from "./vault-controls"
import { EnrollmentConsole } from "./enrollment-console"
import { PayeeConsole } from "./payee-console"
import { VaultPicker } from "./vault-picker"
import { AgentList } from "./agent-list"
import { OnboardingChecklist } from "./onboarding-checklist"
import { WorkspaceTabs } from "./workspace-tabs"
import {
  subscribeWalletProviders,
  verifyWalletNetwork,
} from "./wallet-providers.mjs"

// afterVault (optional) replaces the owner workspace below the vault picker. It
// receives { wallet, address, vault, association }. Only the MCP connect page
// passes it; the owner console is unchanged.
export function WalletChallenge({ children, afterVault }) {
  const [message, setMessage] = useState("")
  const [busy, setBusy] = useState(false)
  const [wallets, setWallets] = useState([])
  const [selectedId, setSelectedId] = useState("")
  const [verifiedAddress, setVerifiedAddress] = useState("")
  const [association, setAssociation] = useState(null)
  // The chosen vault belongs to the wallet it was chosen for.
  const [vaultChoice, setVaultChoice] = useState({ address: "", vault: "" })
  const vault =
    vaultChoice.address && vaultChoice.address === verifiedAddress
      ? vaultChoice.vault
      : ""
  const version = useRef(0)
  // The wallet fires chainChanged when this page asks it to switch network.
  const connecting = useRef(false)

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
      if (connecting.current) return
      version.current += 1
      setVerifiedAddress("")
      setAssociation(null)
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
    connecting.current = true
    setMessage("")
    setAssociation(null)
    try {
      const configResponse = await fetch("/api/owner/challenges", {
        cache: "no-store",
      })
      if (!configResponse.ok)
        throw new Error(
          "The network check is unavailable. Wait a moment and try again."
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
      setMessage(
        `Wallet connected: ${result.address}. Vault actions require the account that owns the vault.`
      )
      setVerifiedAddress(result.address)
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "Wallet connection failed."
      )
    } finally {
      connecting.current = false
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
      setAssociation(result)
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "ME identity check failed."
      )
      setAssociation(null)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-7">
      <Card className="overflow-hidden rounded-[1.5rem] border-[#e0e8e0] bg-white py-0 shadow-[0_12px_40px_-30px_rgba(26,58,42,.3)]">
        <CardContent className="p-5 sm:p-7">
          <div className="flex flex-wrap items-start justify-between gap-5">
            <div className="flex items-start gap-4">
              <span className="grid size-11 shrink-0 place-items-center rounded-xl bg-[#eaf1eb] text-[#315f4e]">
                <Wallet className="size-5" />
              </span>
              <div>
                <h2 className="text-lg font-semibold tracking-tight">
                  Owner wallet
                </h2>
                <p className="mt-1 max-w-lg text-sm leading-6 text-[#46605a]">
                  {verifiedAddress ? (
                    <>
                      Connected as{" "}
                      <span className="font-mono break-all">
                        {verifiedAddress}
                      </span>
                    </>
                  ) : (
                    "Connect the account that owns your vault. Signing a message proves it is yours. It does not move funds."
                  )}
                </p>
              </div>
            </div>
            {verifiedAddress && (
              <span className="inline-flex items-center gap-1.5 rounded-full bg-[#eaf4ed] px-3 py-1.5 text-xs font-semibold text-[#397556]">
                <CheckCircle2 className="size-3.5" /> Connected
              </span>
            )}
          </div>
          <div className="mt-6 flex flex-wrap items-end gap-3">
            <div className="min-w-0 flex-1 basis-56">
              <label
                htmlFor="wallet"
                className="mb-2 block text-xs font-semibold text-[#61776c]"
              >
                Wallet provider
              </label>
              <div className="relative">
                <select
                  id="wallet"
                  className="h-11 w-full appearance-none rounded-xl border border-[#dce5dd] bg-[#fbfcfa] px-4 pr-10 text-sm outline-none focus-visible:ring-2 focus-visible:ring-[#7eac91]"
                  value={selectedId}
                  disabled={busy}
                  onChange={(event) => {
                    version.current += 1
                    setSelectedId(event.target.value)
                    setVerifiedAddress("")
                    setAssociation(null)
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
                <ArrowDown className="pointer-events-none absolute top-3.5 right-4 size-4 text-[#8a9b91]" />
              </div>
            </div>
            <Button
              className="h-11 rounded-xl px-5 text-sm"
              type="button"
              onClick={connect}
              disabled={busy || !selectedId}
            >
              {busy
                ? "Waiting for wallet…"
                : verifiedAddress
                  ? "Reconnect wallet"
                  : "Connect owner wallet"}
            </Button>
            {verifiedAddress && (
              <Button
                className="h-11 rounded-xl px-5 text-sm"
                type="button"
                variant="outline"
                onClick={checkAssociation}
                disabled={busy}
              >
                <Fingerprint className="size-4" /> Check ME ID
              </Button>
            )}
          </div>
          <MePassConnect
            walletAddress={verifiedAddress}
            association={association}
          />
          {wallets.length === 0 && (
            <div className="mt-3 rounded-xl bg-[#f6f1e8] px-4 py-3 text-sm leading-6 text-[#6f5a38]">
              <p>
                No browser wallet was found. Setting up a vault needs one, with
                a wallet that has an ME ID. To look around without a wallet:
              </p>
              <ul className="mt-2 list-disc space-y-1 pl-5">
                <li>
                  <Link
                    href="/demo"
                    className="font-medium underline underline-offset-4"
                  >
                    Try the guided demo
                  </Link>{" "}
                  and open three recorded payment decisions.
                </li>
                <li>
                  <Link
                    href="/verify"
                    className="font-medium underline underline-offset-4"
                  >
                    Check an agent or payment
                  </Link>{" "}
                  on the public verifier.
                </li>
              </ul>
              <p className="mt-2">
                If you have a wallet, unlock the extension and refresh this
                page.
              </p>
            </div>
          )}
          {verifiedAddress && <MeAddress address={verifiedAddress} />}
          {message && (
            <p
              aria-live="polite"
              className="mt-4 rounded-xl bg-[#f3f7f2] px-4 py-3 text-sm break-all text-[#506e5e]"
            >
              {message}
            </p>
          )}
          {verifiedAddress && !association && (
            <p className="mt-3 text-sm leading-6 text-[#597266]">
              To enroll or replace an agent, select <strong>Check ME ID</strong>
              . The agent setup section appears after a successful check.
            </p>
          )}
        </CardContent>
      </Card>
      {!verifiedAddress && children}
      {verifiedAddress && (
        <VaultPicker
          key={verifiedAddress}
          wallet={wallet}
          address={verifiedAddress}
          onSelect={(chosen) =>
            setVaultChoice({ address: verifiedAddress, vault: chosen })
          }
        />
      )}
      {verifiedAddress &&
        afterVault?.({ wallet, address: verifiedAddress, vault, association })}
      {verifiedAddress && vault && !afterVault && (
        <>
          <OnboardingChecklist key={vault} />
          {window.location.hostname === "127.0.0.1" && (
            <GateTransaction wallet={wallet} address={verifiedAddress} />
          )}
          <WorkspaceTabs
            initial="vault"
            tabs={[
              {
                id: "vault",
                label: "Vault and limits",
                hint: "Add test funds and set how much the agent can spend.",
                anchors: ["vault"],
                content: (
                  <div id="vault" className="scroll-mt-6">
                    <VaultControls
                      key={vault}
                      wallet={wallet}
                      address={verifiedAddress}
                    />
                  </div>
                ),
              },
              {
                id: "suppliers",
                label: "Suppliers",
                hint: "Approve the payout addresses your agent is allowed to pay.",
                anchors: ["suppliers"],
                content: (
                  <div id="suppliers" className="scroll-mt-6">
                    <PayeeConsole
                      key={vault}
                      wallet={wallet}
                      address={verifiedAddress}
                    />
                  </div>
                ),
              },
              {
                id: "agent",
                label: "Agent",
                hint: "Give your AI agent permission to request payments, and manage its access.",
                anchors: ["agents", "agent"],
                content: (
                  <>
                    <div id="agents" className="scroll-mt-6">
                      <AgentList
                        key={vault}
                        wallet={wallet}
                        address={verifiedAddress}
                      />
                    </div>
                    {association?.status === "associated" && (
                      <div id="agent" className="scroll-mt-6">
                        <EnrollmentConsole
                          key={vault}
                          wallet={wallet}
                          address={verifiedAddress}
                          observation={association}
                        />
                      </div>
                    )}
                  </>
                ),
              },
              {
                id: "payments",
                label: "Pay",
                hint: "Send a payment request and see what the vault decides.",
                anchors: ["payments"],
                content: (
                  <div id="payments" className="scroll-mt-6">
                    <PaymentConsole
                      key={`${verifiedAddress}:${vault}`}
                      address={verifiedAddress}
                    />
                  </div>
                ),
              },
            ]}
          />{" "}
        </>
      )}
    </div>
  )
}
