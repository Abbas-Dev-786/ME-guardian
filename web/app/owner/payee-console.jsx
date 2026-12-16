"use client"

import { ownerFetch } from "./selected-vault.mjs"
import { useState } from "react"
import {
  decodeEventLog,
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  hashTypedData,
  recoverTypedDataAddress,
} from "viem"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Badge } from "@/components/ui/badge"
import { BadgeCheck, Copy, UsersRound } from "lucide-react"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import vaultAbi from "@/shared/abi/GuardianVault.json"
import { verifyWalletNetwork } from "./wallet-providers.mjs"

function abbreviate(value) {
  return value ? `${value.slice(0, 10)}...${value.slice(-8)}` : ""
}

export function PayeeConsole({ wallet, address }) {
  const [supplierId, setSupplierId] = useState("")
  const [vendorKey, setVendorKey] = useState("")
  const [payoutAddress, setPayoutAddress] = useState("")
  const [vendorSignature, setVendorSignature] = useState("")
  const [payoutSignature, setPayoutSignature] = useState("")
  const [challenge, setChallenge] = useState(null)
  const [draft, setDraft] = useState(null)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [message, setMessage] = useState("")

  async function createChallenge() {
    setBusy(true)
    setError("")
    setMessage("")
    try {
      const response = await ownerFetch("/api/owner/vendor-challenges", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ supplierId, vendorKey, payoutAddress }),
      })
      const result = await response.json()
      if (!response.ok)
        throw new Error(result.error || "Could not prepare supplier proof.")
      setChallenge(result)
      setDraft(null)
      setVendorSignature("")
      setPayoutSignature("")
      setMessage(
        `Signing request ready for ${result.supplierId}. Copy it and ask your supplier to sign it.`
      )
    } catch (createError) {
      setError(
        createError instanceof Error
          ? createError.message
          : "Could not prepare supplier proof."
      )
    } finally {
      setBusy(false)
    }
  }

  async function verifyProof() {
    if (!challenge) return
    setBusy(true)
    setError("")
    try {
      const response = await fetch("/api/vendor/proofs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          challengeId: challenge.challengeId,
          vendorSignature: vendorSignature.trim(),
          payoutSignature: payoutSignature.trim() || null,
        }),
      })
      const result = await response.json()
      if (!response.ok)
        throw new Error(result.error || "Vendor proof was rejected.")
      setDraft(result)
      setDialogOpen(true)
    } catch (proofError) {
      setError(
        proofError instanceof Error
          ? proofError.message
          : "Vendor proof was rejected."
      )
    } finally {
      setBusy(false)
    }
  }

  async function waitForConfirmation(hash, config) {
    for (let attempt = 0; attempt < 90; attempt++) {
      const raw = await wallet.request({
        method: "eth_getTransactionReceipt",
        params: [hash],
      })
      if (raw) {
        if (BigInt(raw.status) !== 1n)
          throw new Error(`Approval reverted: ${hash}`)
        const [latest, canonical] = await Promise.all([
          wallet.request({ method: "eth_blockNumber" }),
          wallet.request({
            method: "eth_getBlockByNumber",
            params: [raw.blockNumber, false],
          }),
        ])
        if (
          !canonical?.hash ||
          canonical.hash.toLowerCase() !== raw.blockHash.toLowerCase()
        )
          throw new Error(
            "Approval receipt was reorganized. Check the transaction before retrying."
          )
        const confirmations = BigInt(latest) - BigInt(raw.blockNumber) + 1n
        if (confirmations >= BigInt(config.confirmations)) return raw
      }
      await new Promise((resolve) => setTimeout(resolve, 2000))
    }
    throw new Error(
      `Approval is still pending. Check ${hash} before trying again.`
    )
  }

  async function approve() {
    if (!draft || !wallet?.request) return
    setBusy(true)
    setError("")
    try {
      const configResponse = await fetch("/api/owner/challenges", {
        cache: "no-store",
      })
      if (!configResponse.ok)
        throw new Error("Configured chain checkpoint unavailable.")
      const config = await configResponse.json()
      if (window.location.origin !== config.origin)
        throw new Error(`Open this page at ${config.origin} before signing.`)
      await verifyWalletNetwork(wallet, draft.chainId, config.checkpoint)
      const [current] = await wallet.request({ method: "eth_accounts" })
      if (!current || getAddress(current) !== getAddress(address))
        throw new Error("Select the verified vault owner in your wallet.")
      const freshResponse = await fetch("/api/vendor/proofs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          challengeId: challenge.challengeId,
          vendorSignature: vendorSignature.trim(),
          payoutSignature: payoutSignature.trim() || null,
        }),
      })
      const fresh = await freshResponse.json()
      if (
        !freshResponse.ok ||
        fresh.proofDigest !== draft.proofDigest ||
        fresh.transaction?.data !== draft.transaction.data ||
        fresh.chainId !== draft.chainId ||
        getAddress(fresh.vault) !== getAddress(draft.vault)
      )
        throw new Error(
          "Supplier proof or payee state changed. Create a new challenge."
        )
      const signed = challenge.typedData
      if (
        hashTypedData(signed).toLowerCase() !==
          draft.proofDigest.toLowerCase() ||
        challenge.payeeId.toLowerCase() !== draft.payeeId.toLowerCase() ||
        getAddress(challenge.vendorKey) !== getAddress(draft.vendorKey) ||
        getAddress(challenge.payoutAddress) !==
          getAddress(draft.payoutAddress) ||
        challenge.chainId !== draft.chainId ||
        getAddress(challenge.vault) !== getAddress(draft.vault) ||
        getAddress(
          await recoverTypedDataAddress({
            ...signed,
            signature: vendorSignature.trim(),
          })
        ) !== getAddress(challenge.vendorKey)
      )
        throw new Error(
          "The reviewed supplier proof does not match the signed challenge."
        )
      if (
        getAddress(challenge.vendorKey) !==
          getAddress(challenge.payoutAddress) &&
        getAddress(
          await recoverTypedDataAddress({
            ...signed,
            signature: payoutSignature.trim(),
          })
        ) !== getAddress(challenge.payoutAddress)
      )
        throw new Error("The reviewed payout key did not sign the challenge.")
      const tx = draft.transaction
      if (getAddress(tx.to) !== getAddress(draft.vault) || tx.value !== "0x0")
        throw new Error("Approval target or value changed.")
      const decoded = decodeFunctionData({ abi: vaultAbi, data: tx.data })
      if (decoded.functionName !== "approvePayee")
        throw new Error("Wallet request is not payee approval.")
      const [payeeId, payout, proofDigest, expectedVersion, deadline] =
        decoded.args
      if (
        payeeId.toLowerCase() !== draft.payeeId.toLowerCase() ||
        getAddress(payout) !== getAddress(draft.payoutAddress) ||
        proofDigest.toLowerCase() !== draft.proofDigest.toLowerCase() ||
        BigInt(expectedVersion) + 1n !== BigInt(signed.message.proofVersion) ||
        BigInt(deadline) !== BigInt(signed.message.deadline) ||
        encodeFunctionData({
          abi: vaultAbi,
          functionName: "approvePayee",
          args: decoded.args,
        }).toLowerCase() !== tx.data.toLowerCase()
      )
        throw new Error(
          "Approval fields differ from the reviewed supplier proof."
        )
      if (
        BigInt(await wallet.request({ method: "eth_chainId" })) !==
        BigInt(draft.chainId)
      )
        throw new Error("Wallet chain changed during review.")
      const hash = await wallet.request({
        method: "eth_sendTransaction",
        params: [
          {
            from: address,
            to: tx.to,
            data: tx.data,
            value: tx.value,
            chainId: `0x${Number(draft.chainId).toString(16)}`,
          },
        ],
      })
      setDialogOpen(false)
      setMessage(`Approval submitted - ${hash}`)
      const receipt = await waitForConfirmation(hash, config)
      const approvals = receipt.logs
        .flatMap((log) => {
          if (log.address.toLowerCase() !== draft.vault.toLowerCase()) return []
          try {
            return [
              decodeEventLog({
                abi: vaultAbi,
                data: log.data,
                topics: log.topics,
                eventName: "PayeeApproved",
              }).args,
            ]
          } catch {
            return []
          }
        })
        .filter(
          (event) => event.payeeId.toLowerCase() === draft.payeeId.toLowerCase()
        )
      if (
        approvals.length !== 1 ||
        getAddress(approvals[0].payout) !== getAddress(draft.payoutAddress) ||
        approvals[0].proofDigest.toLowerCase() !==
          draft.proofDigest.toLowerCase()
      )
        throw new Error(
          `Receipt does not contain the expected payee approval. Inspect ${hash}`
        )
      const readbackResponse = await ownerFetch(
        `/api/owner/payment-config?payeeId=${encodeURIComponent(draft.payeeId)}`,
        { cache: "no-store" }
      )
      const readback = await readbackResponse.json()
      if (
        !readbackResponse.ok ||
        !readback.payee?.active ||
        getAddress(readback.payee.payoutAddress) !==
          getAddress(draft.payoutAddress) ||
        readback.payee.proofDigest.toLowerCase() !==
          draft.proofDigest.toLowerCase() ||
        BigInt(readback.payee.version) !== BigInt(approvals[0].version)
      )
        throw new Error(
          `Approval was mined, but live payee readback did not match. Inspect ${hash}`
        )
      setMessage(
        `${draft.supplierId} approved for ${abbreviate(draft.payoutAddress)}. Payee ID: ${draft.payeeId}. Use this ID to create a payment. Transaction: ${hash}`
      )
      setChallenge(null)
      setDraft(null)
      setVendorSignature("")
      setPayoutSignature("")
    } catch (approvalError) {
      setError(
        approvalError instanceof Error
          ? approvalError.message
          : "Payee approval failed."
      )
    } finally {
      setBusy(false)
    }
  }

  async function copyTypedData() {
    try {
      await navigator.clipboard.writeText(
        JSON.stringify(challenge.typedData, null, 2)
      )
      setMessage(
        "Signing request copied. Ask the supplier to sign it using their signing address."
      )
    } catch {
      setError(
        "Clipboard is unavailable. Select and copy the typed challenge below."
      )
    }
  }

  return (
    <section className="space-y-6 rounded-2xl border border-[#dce3da] bg-[#fbfcf8] p-6 sm:p-8">
      <header className="flex items-start gap-4">
        <span className="inline-flex size-11 shrink-0 items-center justify-center rounded-xl bg-[#e7eee6] text-[#345d40]">
          <UsersRound className="size-5" aria-hidden="true" />
        </span>
        <div>
          <h2 className="text-2xl font-semibold tracking-tight text-[#1e3025]">
            Approve a supplier
          </h2>
          <p className="mt-2 max-w-2xl text-sm leading-6 text-[#627064]">
            Confirm where your supplier should be paid. They sign a request,
            then you review and approve the address in your wallet.
          </p>
        </div>
      </header>
      <ol className="grid gap-2 rounded-xl border border-[#d5e2d4] bg-[#f0f5ee] p-4 text-sm leading-6 text-[#405d4a] sm:grid-cols-3">
        <li>1. Enter the supplier details.</li>
        <li>2. Ask the supplier to sign.</li>
        <li>3. Review and approve in your wallet.</li>
      </ol>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="space-y-2 text-sm font-medium text-[#34483a] sm:col-span-2">
          Supplier ID
          <Input
            value={supplierId}
            onChange={(event) => setSupplierId(event.target.value)}
            placeholder="e.g. northwind_tools"
            className="h-11 rounded-lg border-[#d4ded3] bg-white px-3 text-sm"
          />
        </label>
        <p className="-mt-2 text-xs leading-5 text-[#647869] sm:col-span-2">
          Choose a unique name for this supplier. Guardian creates a separate
          payee ID that you will use when making a payment.
        </p>
        <label className="space-y-2 text-sm font-medium text-[#34483a]">
          Supplier signing address
          <Input
            value={vendorKey}
            onChange={(event) => setVendorKey(event.target.value)}
            placeholder="0x..."
            spellCheck={false}
            className="h-11 rounded-lg border-[#d4ded3] bg-white px-3 font-mono text-xs"
          />
        </label>
        <label className="space-y-2 text-sm font-medium text-[#34483a]">
          Supplier payout address
          <Input
            value={payoutAddress}
            onChange={(event) => setPayoutAddress(event.target.value)}
            placeholder="0x..."
            spellCheck={false}
            className="h-11 rounded-lg border-[#d4ded3] bg-white px-3 font-mono text-xs"
          />
        </label>
      </div>
      <p className="-mt-3 text-xs leading-5 text-[#647869]">
        The signing address can be the same as the payout address. Both are
        public wallet addresses.
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <Button
          className="h-10 rounded-lg bg-[#234b36] px-4 text-white hover:bg-[#173c29]"
          disabled={busy || !supplierId || !vendorKey || !payoutAddress}
          onClick={createChallenge}
        >
          Create signing request
        </Button>
        {challenge && (
          <Badge
            variant="outline"
            className="h-auto max-w-full rounded-full border-[#cad9c8] bg-[#edf4eb] px-3 py-1.5 text-[#3f6147]"
          >
            <BadgeCheck aria-hidden="true" />
            Signing request ready
          </Badge>
        )}
      </div>
      {challenge && (
        <div className="space-y-4 rounded-xl border border-[#d5e2d4] bg-[#eef4ec] p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="font-semibold text-[#253f2e]">
                Ask your supplier to sign
              </p>
              <p className="mt-1 text-xs leading-5 text-[#687c6b]">
                Payee {abbreviate(challenge.payeeId)} · Expires{" "}
                {new Date(Number(challenge.deadline) * 1000).toISOString()}
              </p>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-9 rounded-lg border-[#cad8c9] bg-white"
              onClick={copyTypedData}
            >
              <Copy className="size-3.5" aria-hidden="true" />
              Copy signing request
            </Button>
          </div>
          <pre className="max-h-40 overflow-auto rounded-lg border border-[#dce7da] bg-white p-4 text-[11px] leading-5 break-all whitespace-pre-wrap text-[#445a49]">
            {JSON.stringify(challenge.typedData, null, 2)}
          </pre>
          <p className="text-xs leading-5 text-[#647869]">
            Send this request to your supplier. If their signing and payout
            addresses differ, both wallets must sign the same request.
          </p>
          <label className="block space-y-2 text-sm font-medium text-[#34483a]">
            Supplier signature
            <Input
              value={vendorSignature}
              onChange={(event) => setVendorSignature(event.target.value)}
              placeholder="0x signature"
              spellCheck={false}
              className="h-11 rounded-lg border-[#d4ded3] bg-white px-3 font-mono text-xs"
            />
          </label>
          {getAddressOrEmpty(vendorKey) !==
            getAddressOrEmpty(payoutAddress) && (
            <label className="block space-y-2 text-sm font-medium text-[#34483a]">
              Payout address signature
              <Input
                value={payoutSignature}
                onChange={(event) => setPayoutSignature(event.target.value)}
                placeholder="0x signature from the payout address"
                spellCheck={false}
                className="h-11 rounded-lg border-[#d4ded3] bg-white px-3 font-mono text-xs"
              />
            </label>
          )}
          <Button
            variant="outline"
            className="h-10 rounded-lg border-[#c6d6c5] bg-white px-4"
            disabled={busy || !vendorSignature}
            onClick={verifyProof}
          >
            Verify signatures and review approval
          </Button>
        </div>
      )}
      {error && (
        <p
          role="alert"
          className="rounded-md bg-[#FFF2F1] p-3 text-sm break-all text-[#8C302B]"
        >
          {error}
        </p>
      )}
      {message && (
        <p
          aria-live="polite"
          className="rounded-md bg-[#F7F8F6] p-3 text-sm break-all text-[#17212B]"
        >
          {message}
        </p>
      )}
      <AlertDialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <AlertDialogContent className="max-h-[90dvh] overflow-y-auto rounded-2xl border-[#d6e0d4] bg-[#fbfcf8] sm:max-w-xl">
          <AlertDialogHeader>
            <AlertDialogTitle>
              Approve verified supplier destination
            </AlertDialogTitle>
            <AlertDialogDescription>
              Review the signed vendor proof and exact on-chain destination.
              Approval authorizes this address for the payee ID.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {draft && (
            <dl className="space-y-3 rounded-xl border border-[#dce5d9] bg-[#f1f5ee] p-4 text-sm">
              <Row label="Supplier" value={draft.supplierId} />
              <Row label="Payee ID" value={draft.payeeId} />
              <Row label="Vendor key" value={draft.vendorKey} />
              <Row label="Payout address" value={draft.payoutAddress} />
              <Row
                label="Vault / chain"
                value={`${draft.vault} / ${draft.chainId}`}
              />
              <Row label="Proof digest" value={draft.proofDigest} />
              <Row
                label="Approval expires"
                value={new Date(
                  Number(challenge.deadline) * 1000
                ).toISOString()}
              />
              <Row
                label="Payee version after approval"
                value={String(challenge.typedData.message.proofVersion)}
              />
            </dl>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Review again</AlertDialogCancel>
            <AlertDialogAction disabled={busy || !draft} onClick={approve}>
              {busy ? "Waiting..." : "Confirm in owner wallet"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}

function getAddressOrEmpty(value) {
  try {
    return getAddress(value)
  } catch {
    return ""
  }
}

function Row({ label, value }) {
  return (
    <div className="space-y-1">
      <dt className="text-[#66737D]">{label}</dt>
      <dd className="font-mono text-xs break-all text-[#17212B]">{value}</dd>
    </div>
  )
}
