"use client"

import { ownerFetch } from "./selected-vault.mjs"
import { useState } from "react"
import { decodeFunctionData, encodeFunctionData, getAddress } from "viem"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Badge } from "@/components/ui/badge"
import { BadgeCheck, KeyRound } from "lucide-react"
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
import { verifyWalletNetwork } from "./wallet-providers.mjs"
import passportAbi from "@/shared/abi/AgentPassportRegistry.json"

// initialSigner prefills the agent signer. lockSigner makes it read-only (the
// MCP connect page already knows the public signer).
export function EnrollmentConsole({
  wallet,
  address,
  observation,
  initialSigner = "",
  lockSigner = false,
}) {
  const [replaceId, setReplaceId] = useState("")
  const [agentSigner, setAgentSigner] = useState(initialSigner)
  const [agentName, setAgentName] = useState("")
  const [mandateDays, setMandateDays] = useState("7")
  const [draft, setDraft] = useState(null)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [message, setMessage] = useState("")

  async function prepare() {
    setBusy(true)
    setError("")
    setMessage("")
    try {
      const response = await ownerFetch("/api/owner/claims", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          replacesAgentId: replaceId.trim(),
          mandateDays: Number(mandateDays),
          ...(agentSigner.trim() ? { agentSigner: agentSigner.trim() } : {}),
        }),
      })
      const result = await response.json()
      if (!response.ok)
        throw new Error(
          result.activeMandates?.length
            ? `${result.error} Active: ${result.activeMandates.map((m) => m.agentId).join(", ")}.`
            : result.error || "Could not prepare enrollment."
        )
      setDraft(result)
      setOpen(true)
    } catch (prepareError) {
      setError(
        prepareError instanceof Error
          ? prepareError.message
          : "Could not prepare enrollment."
      )
    } finally {
      setBusy(false)
    }
  }

  async function signEnrollment() {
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
      await verifyWalletNetwork(
        wallet,
        draft.transaction.chainId,
        config.checkpoint
      )
      const [account] = await wallet.request({ method: "eth_accounts" })
      if (
        !account ||
        getAddress(account) !== getAddress(address) ||
        getAddress(account) !== getAddress(draft.claim.owner)
      )
        throw new Error(
          "Select the verified vault owner account in your wallet."
        )
      const tx = draft.transaction
      if (
        tx.chainId !== config.chainId ||
        getAddress(tx.to) !== getAddress(draft.passportRegistry) ||
        tx.value !== "0x0"
      )
        throw new Error(
          "Enrollment transaction target, chain or value changed."
        )
      const decoded = decodeFunctionData({ abi: passportAbi, data: tx.data })
      if (decoded.functionName !== "enroll")
        throw new Error(
          "Wallet request is not the reviewed enrollment function."
        )
      const [vault, signer, , replacesAgentId, claim] = decoded.args
      if (
        getAddress(vault) !== getAddress(draft.vault) ||
        getAddress(signer) !== getAddress(draft.agentSigner) ||
        BigInt(replacesAgentId) !== BigInt(draft.replacesAgentId) ||
        getAddress(claim.owner) !== getAddress(address) ||
        claim.claimType.toLowerCase() !== draft.claim.claimType.toLowerCase() ||
        claim.issuerId.toLowerCase() !== draft.claim.issuerId.toLowerCase() ||
        BigInt(claim.epoch).toString() !== draft.claim.epoch ||
        BigInt(claim.checkedAt).toString() !== draft.claim.checkedAt ||
        BigInt(claim.issuedAt).toString() !== draft.claim.issuedAt ||
        BigInt(claim.expiresAt).toString() !== draft.claim.expiresAt ||
        BigInt(claim.nonce).toString() !== draft.claim.nonce ||
        claim.evidenceDigest.toLowerCase() !==
          draft.claim.evidenceDigest.toLowerCase() ||
        encodeFunctionData({
          abi: passportAbi,
          functionName: "enroll",
          args: decoded.args,
        }).toLowerCase() !== tx.data.toLowerCase()
      )
        throw new Error(
          "Enrollment data no longer matches the reviewed identity observation."
        )
      if (
        BigInt(await wallet.request({ method: "eth_chainId" })) !==
        BigInt(tx.chainId)
      )
        throw new Error(
          "Wallet chain changed during review. Prepare the enrollment again."
        )
      const hash = await wallet.request({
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
      setMessage(`Enrollment submitted · ${hash}`)
      setOpen(false)
      let outcome
      for (let i = 0; i < 90; i++) {
        const response = await ownerFetch(
          `/api/owner/enrollments?txHash=${encodeURIComponent(hash)}`,
          { cache: "no-store" }
        )
        outcome = await response.json()
        if (outcome.status === "confirmed") {
          const activation = await ownerFetch(
            "/api/owner/enrollments/activate",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                transactionHash: hash,
                agentId: outcome.agentId,
                label: agentName.trim() || undefined,
              }),
            }
          )
          if (!activation.ok)
            throw new Error(
              "Enrollment is confirmed, but its active payment mandate could not be updated. Refresh the page and try again."
            )
          window.dispatchEvent(new Event("guardian:mandate-updated"))
          setMessage(
            `Agent ${outcome.agentId} enrolled and mandate read back · ${hash}`
          )
          setDraft(null)
          break
        }
        if (outcome.status === "orphaned" || outcome.status === "unavailable")
          throw new Error(
            outcome.error || "Enrollment readback is unavailable."
          )
        await new Promise((resolve) => setTimeout(resolve, 2000))
      }
      if (outcome?.status !== "confirmed")
        setError(
          `Enrollment is still pending. Check this transaction before trying again: ${hash}`
        )
    } catch (signError) {
      setError(
        signError instanceof Error ? signError.message : "Enrollment failed."
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="overflow-hidden rounded-2xl border border-[#d8ded5] bg-[#fbfcf8]">
      <div className="grid lg:grid-cols-[1fr_1.05fr]">
        <div className="border-b border-[#dce3d9] bg-[#eaf0e8] p-6 sm:p-8 lg:border-r lg:border-b-0">
          <span className="inline-flex size-10 items-center justify-center rounded-xl bg-[#d4e1d5] text-[#294b39]">
            <KeyRound className="size-5" aria-hidden="true" />
          </span>
          <h2 className="mt-5 text-2xl font-semibold tracking-tight text-[#1e3025]">
            Enroll an agent signer
          </h2>
          <p className="mt-2 max-w-sm text-sm leading-6 text-[#526459]">
            Give your agent an identity-backed mandate to request payments
            through your vault.
          </p>
          <Badge
            variant="outline"
            className="mt-5 h-auto rounded-full border-[#b6ccba] bg-white/60 px-3 py-1.5 text-xs text-[#365742]"
          >
            <BadgeCheck className="size-3.5" aria-hidden="true" /> Identity
            association checked
          </Badge>
          <p className="mt-2 text-xs leading-5 break-words text-[#687b6d]">
            {observation.checkedAt}
          </p>
        </div>
        <div className="p-6 sm:p-8">
          <p className="text-sm leading-6 text-[#59685c]">
            Guardian signs a one-hour claim. Your wallet then signs the
            enrollment transaction.
          </p>
          <label className="mt-5 block space-y-2 text-sm font-medium text-[#263c2c]">
            <span>Mandate lasts</span>
            <select
              value={mandateDays}
              onChange={(event) => setMandateDays(event.target.value)}
              className="h-11 w-full rounded-lg border border-[#d4ded3] bg-white px-3 text-sm"
            >
              {["1", "7", "14", "30"].map((days) => (
                <option key={days} value={days}>
                  {days} {days === "1" ? "day" : "days"}
                </option>
              ))}
            </select>
          </label>
          <label className="mt-5 block space-y-2 text-sm font-medium text-[#263c2c]">
            <span>Your agent&apos;s wallet address</span>
            <Input
              value={agentSigner}
              readOnly={lockSigner}
              onChange={(event) => setAgentSigner(event.target.value)}
              placeholder="0x… (the key your agent signs payments with)"
              className="h-11 rounded-lg border-[#d4ded3] bg-white px-3 font-mono text-sm focus-visible:ring-[#5c8065]"
            />
          </label>
          <p className="mt-2 text-xs leading-5 text-[#718074]">
            This is the wallet your agent uses to approve each payment. Your
            agent keeps its key. Guardian never holds it.
          </p>
          <details className="mt-5 rounded-lg border border-[#d5e0d7] px-4 py-3 text-sm">
            <summary className="cursor-pointer font-medium text-[#263c2c]">
              More options
            </summary>
            <label className="mt-4 block space-y-2 text-sm font-medium text-[#263c2c]">
              <span>
                Agent name{" "}
                <span className="font-normal text-[#78887b]">
                  (optional, only you see it)
                </span>
              </span>
              <Input
                value={agentName}
                onChange={(event) => setAgentName(event.target.value)}
                maxLength={40}
                placeholder="e.g. Invoice agent"
                className="h-11 rounded-lg border-[#d4ded3] bg-white px-3 text-sm focus-visible:ring-[#5c8065]"
              />
            </label>
            <label className="mt-4 block space-y-2 text-sm font-medium text-[#263c2c]">
              <span>
                Replace an existing mandate{" "}
                <span className="font-normal text-[#78887b]">(optional)</span>
              </span>
              <Input
                value={replaceId}
                onChange={(event) => setReplaceId(event.target.value)}
                inputMode="numeric"
                placeholder="Enter mandate ID"
                className="h-11 rounded-lg border-[#d4ded3] bg-white px-3 font-mono text-sm focus-visible:ring-[#5c8065]"
              />
            </label>
            <p className="mt-2 text-xs leading-5 text-[#718074]">
              Replacing a mandate revokes it and creates a new agent ID.
            </p>
          </details>
          <Button
            className="mt-5 h-10 rounded-lg bg-[#234b36] px-4 text-white hover:bg-[#173c29]"
            disabled={busy}
            onClick={prepare}
          >
            {busy ? "Preparing…" : "Prepare enrollment"}
          </Button>
        </div>
      </div>
      {error && (
        <p
          role="alert"
          className="mx-6 mb-6 rounded-lg bg-[#fff2f0] p-3 text-sm text-[#8c302b] sm:mx-8"
        >
          {error}
        </p>
      )}
      {message && (
        <p
          aria-live="polite"
          className="mx-6 mb-6 rounded-lg bg-[#edf4eb] p-3 text-sm break-all text-[#31553a] sm:mx-8"
        >
          {message}
        </p>
      )}

      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent className="max-h-[90dvh] overflow-y-auto rounded-2xl border-[#d6e0d4] bg-[#fbfcf8] sm:max-w-lg">
          <AlertDialogHeader>
            <AlertDialogTitle>Review agent enrollment</AlertDialogTitle>
            <AlertDialogDescription>
              The wallet signs this enrollment. The agent key cannot change
              vault policy or recover funds.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {draft && (
            <dl className="space-y-3 rounded-xl border border-[#dce5d9] bg-[#f1f5ee] p-4 text-sm">
              <div className="flex justify-between gap-3">
                <dt className="text-[#66737D]">Chain</dt>
                <dd className="font-mono">{draft.transaction.chainId}</dd>
              </div>
              <div className="space-y-1">
                <dt className="text-[#66737D]">Vault</dt>
                <dd className="font-mono text-xs break-all">{draft.vault}</dd>
              </div>
              <div className="space-y-1">
                <dt className="text-[#66737D]">Agent signer</dt>
                <dd className="font-mono text-xs break-all">
                  {draft.agentSigner}
                </dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-[#66737D]">Replaces</dt>
                <dd className="font-mono">
                  {draft.replacesAgentId === "0"
                    ? "None"
                    : `Mandate ${draft.replacesAgentId}`}
                </dd>
              </div>
              <div className="space-y-1">
                <dt className="text-[#66737D]">Identity observation</dt>
                <dd>
                  {draft.observation.checkedAt} · {draft.observation.method}
                </dd>
              </div>
              <div className="space-y-1">
                <dt className="text-[#66737D]">Claim expires</dt>
                <dd className="font-mono">
                  {new Date(Number(draft.claim.expiresAt) * 1000).toISOString()}
                </dd>
              </div>
            </dl>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Review again</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy || !draft}
              onClick={signEnrollment}
            >
              {busy ? "Waiting…" : "Confirm in wallet"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}
