"use client"

import { ownerFetch } from "./selected-vault.mjs"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { toPayeeId } from "./payee-id.mjs"
import {
  decodeEventLog,
  decodeFunctionData,
  encodeFunctionData,
  zeroAddress,
} from "viem"
import { exactBaseUnits } from "@/shared/asset-amount.mjs"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Badge } from "@/components/ui/badge"
import { LockKeyhole, ShieldCheck, WalletCards } from "lucide-react"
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
import vaultAbi from "@/shared/abi/GuardianVault.json"
import passportAbi from "@/shared/abi/AgentPassportRegistry.json"

const erc20Abi = [
  {
    type: "function",
    name: "approve",
    stateMutability: "nonpayable",
    inputs: [
      { name: "spender", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
]

const transferEventAbi = [
  {
    type: "event",
    name: "Transfer",
    anonymous: false,
    inputs: [
      { name: "from", type: "address", indexed: true },
      { name: "to", type: "address", indexed: true },
      { name: "value", type: "uint256", indexed: false },
    ],
  },
]

async function fundingEvidence(provider, hash, receipt, pending, state, owner) {
  try {
    const transaction = await provider.request({
      method: "eth_getTransactionByHash",
      params: [hash],
    })
    if (
      !transaction ||
      transaction.from?.toLowerCase() !== owner.toLowerCase() ||
      transaction.to?.toLowerCase() !== state.vault.toLowerCase() ||
      transaction.input?.toLowerCase() !== pending.data.toLowerCase() ||
      BigInt(transaction.value) !== pending.value ||
      transaction.blockHash?.toLowerCase() !== receipt.blockHash.toLowerCase()
    )
      return false

    if (pending.functionName === "depositNative")
      return pending.value === pending.amount
    if (pending.functionName !== "depositToken") return false
    const matches = (receipt.logs || []).filter((log) => {
      if (log.address?.toLowerCase() !== state.asset.toLowerCase()) return false
      try {
        const event = decodeEventLog({
          abi: transferEventAbi,
          data: log.data,
          topics: log.topics,
        })
        return (
          event.args.from.toLowerCase() === owner.toLowerCase() &&
          event.args.to.toLowerCase() === state.vault.toLowerCase() &&
          BigInt(event.args.value) === pending.amount
        )
      } catch {
        return false
      }
    })
    return matches.length === 1
  } catch {
    return false
  }
}

function shortAmount(value, decimals) {
  try {
    const base = BigInt(value)
    const whole = base / 10n ** BigInt(decimals)
    const fraction = (base % 10n ** BigInt(decimals))
      .toString()
      .padStart(decimals, "0")
      .replace(/0+$/, "")
    return fraction ? `${whole}.${fraction}` : whole.toString()
  } catch {
    return "—"
  }
}

export function VaultControls({
  wallet,
  address,
  stateEndpoint = "/api/owner/vault",
}) {
  const [state, setState] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [message, setMessage] = useState("")
  const [depositAmount, setDepositAmount] = useState("")
  const [perTxInput, setPerTxInput] = useState("")
  const [dailyInput, setDailyInput] = useState("")
  const [reviewThresholdInput, setReviewThresholdInput] = useState("")
  const [heldHash, setHeldHash] = useState("")
  const heldDetailsRef = useRef(null)
  const [recoveryRecipient, setRecoveryRecipient] = useState("")
  const [recoveryAmount, setRecoveryAmount] = useState("")
  const [payeeId, setPayeeId] = useState("")
  const resolvedPayeeId = useMemo(() => toPayeeId(payeeId), [payeeId])
  const [payee, setPayee] = useState(null)
  const [pending, setPending] = useState(null)
  const [dialogOpen, setDialogOpen] = useState(false)

  const loadState = useCallback(
    async (requestHash = heldHash) => {
      const params = new URLSearchParams()
      if (/^0x[0-9a-f]{64}$/i.test(resolvedPayeeId))
        params.set("payeeId", resolvedPayeeId)
      if (/^0x[0-9a-f]{64}$/i.test(requestHash.trim()))
        params.set("heldHash", requestHash.trim())
      const endpoint = new URL(stateEndpoint, window.location.origin)
      for (const [key, value] of params) endpoint.searchParams.set(key, value)
      const response = await ownerFetch(endpoint, {
        cache: "no-store",
      })
      const result = await response.json()
      if (!response.ok)
        throw new Error(result.error || "Vault state unavailable")
      setState(result)
      setPayee(result.payee || null)
      setPerTxInput(shortAmount(result.perTxCap, result.assetDecimals))
      setDailyInput(shortAmount(result.dailyCap, result.assetDecimals))
      setReviewThresholdInput(
        shortAmount(result.reviewThreshold || "0", result.assetDecimals)
      )
    },
    [heldHash, resolvedPayeeId, stateEndpoint]
  )

  const reviewHeldOperation = useCallback(
    async (payment) => {
      setBusy(true)
      setError("")
      setMessage("")
      try {
        const response = await ownerFetch(
          `/api/owner/payment-operations?operationId=${encodeURIComponent(payment.operationId)}`,
          { cache: "no-store" }
        )
        const result = await response.json()
        if (!response.ok)
          throw new Error(result.error || "Payment status unavailable")
        if (!result.requestHash) {
          await loadState()
          setMessage(
            "This payment has no confirmed hold request yet. Its status has been refreshed."
          )
          return
        }
        setHeldHash(result.requestHash)
        await loadState(result.requestHash)
        if (heldDetailsRef.current) heldDetailsRef.current.open = true
        heldDetailsRef.current?.scrollIntoView({
          behavior: "smooth",
          block: "start",
        })
        if (!["held", "held-expired-unclosed"].includes(result.status))
          setMessage(`Payment status refreshed: ${result.status}.`)
      } catch (reviewError) {
        setError(
          reviewError instanceof Error
            ? reviewError.message
            : "Payment status unavailable."
        )
      } finally {
        setBusy(false)
      }
    },
    [loadState]
  )

  useEffect(() => {
    let active = true
    const timer = setTimeout(
      () =>
        loadState().catch((loadError) => {
          if (active) setError(loadError.message)
        }),
      0
    )
    const refresh = () =>
      loadState().catch((loadError) => setError(loadError.message))
    window.addEventListener("guardian:mandate-updated", refresh)
    return () => {
      active = false
      clearTimeout(timer)
      window.removeEventListener("guardian:mandate-updated", refresh)
    }
  }, [loadState])

  const assetIsNative =
    state?.asset?.toLowerCase() === zeroAddress.toLowerCase()
  const controlsFrozen = state?.frozen === true
  const currentPayee =
    payee?.payeeId?.toLowerCase() === resolvedPayeeId.toLowerCase()
      ? payee
      : null
  const utcReset = state?.resetsAtUtc
    ? new Date(state.resetsAtUtc).toLocaleString(undefined, {
        timeZone: "UTC",
        timeZoneName: "short",
      })
    : "—"

  const heldDeadlinePassed = Boolean(
    state?.heldPayment &&
    state?.source &&
    BigInt(state.source.timestamp) >= BigInt(state.heldPayment.intent.deadline)
  )

  function queueTransaction({
    title,
    to,
    abi,
    functionName,
    args,
    value = 0n,
    amount,
    recipient,
  }) {
    if (!state) return
    const data = encodeFunctionData({ abi, functionName, args })
    const decoded = decodeFunctionData({ abi, data })
    if (
      decoded.functionName !== functionName ||
      (to.toLowerCase() === state.vault.toLowerCase() &&
        !vaultAbi.some(
          (item) => item.type === "function" && item.name === functionName
        ))
    ) {
      setError("Transaction does not match the reviewed vault action.")
      return
    }
    setError("")
    setMessage("")
    setPending({
      title,
      to,
      data,
      value,
      amount,
      recipient,
      functionName,
      args,
    })
    setDialogOpen(true)
  }

  function prepare(action) {
    if (!state) return
    try {
      const decimals = Number(state.assetDecimals)
      if (action === "deposit") {
        const amount = exactBaseUnits(depositAmount.trim(), decimals)
        if (amount <= 0n) throw new Error("Enter an amount greater than zero.")
        if (assetIsNative) {
          queueTransaction({
            title: "Deposit to Guardian vault",
            to: state.vault,
            abi: vaultAbi,
            functionName: "depositNative",
            args: [],
            value: amount,
            amount,
          })
        } else {
          const allowance = BigInt(state.allowance || "0")
          if (allowance < amount) {
            const approval = allowance > 0n ? 0n : amount
            queueTransaction({
              title:
                allowance > 0n
                  ? "Reset token allowance"
                  : "Approve exact vault deposit",
              to: state.asset,
              abi: erc20Abi,
              functionName: "approve",
              args: [state.vault, approval],
              amount: approval,
              recipient: state.vault,
            })
          } else {
            queueTransaction({
              title: "Deposit approved token amount",
              to: state.vault,
              abi: vaultAbi,
              functionName: "depositToken",
              args: [amount],
              amount,
            })
          }
        }
      } else if (action === "caps") {
        if (controlsFrozen)
          throw new Error("Unfreeze the vault before changing policy.")
        const perTx = exactBaseUnits(perTxInput.trim(), decimals)
        const daily = exactBaseUnits(dailyInput.trim(), decimals)
        if (perTx <= 0n || daily < perTx)
          throw new Error(
            "Daily cap must be at least the positive per-payment cap."
          )
        queueTransaction({
          title: "Update vault spending limits",
          to: state.vault,
          abi: vaultAbi,
          functionName: "setSpendingCaps",
          args: [perTx, daily],
        })
      } else if (action === "review-threshold") {
        if (controlsFrozen)
          throw new Error("Unfreeze the vault before changing policy.")
        const threshold = exactBaseUnits(
          reviewThresholdInput.trim() || "0",
          decimals
        )
        queueTransaction({
          title:
            threshold === 0n
              ? "Disable payment review holds"
              : "Set payment review threshold",
          to: state.vault,
          abi: vaultAbi,
          functionName: "setReviewThreshold",
          args: [threshold],
        })
      } else if (action.startsWith("held-")) {
        if (!/^0x[0-9a-f]{64}$/i.test(heldHash.trim()))
          throw new Error("Enter the held request hash from its verifier link.")
        const held = state.heldPayment
        if (
          !held ||
          held.requestHash.toLowerCase() !== heldHash.trim().toLowerCase()
        )
          throw new Error("Load the held request before choosing an action.")
        const actionConfig = {
          "held-approve": ["Approve held payment", "pending", "approveHeld"],
          "held-decline": ["Decline held payment", "pending", "declineHeld"],
          "held-finalize": [
            "Finalize approved payment",
            "approved",
            "finalizeHeld",
          ],
          "held-expire": ["Close expired hold", "pending", "closeExpiredHold"],
        }[action]
        if (!actionConfig) throw new Error("Unknown held payment action.")
        if (
          action === "held-expire"
            ? !["pending", "approved"].includes(held.status)
            : held.status !== actionConfig[1]
        )
          throw new Error(
            `This request is ${held.status} and cannot use that action.`
          )
        if (
          action === "held-expire" &&
          BigInt(state.source.timestamp) < BigInt(held.intent.deadline)
        )
          throw new Error("This hold has not reached its exclusive deadline.")
        if (
          action === "held-approve" &&
          BigInt(state.source.timestamp) >= BigInt(held.intent.deadline)
        )
          throw new Error("This hold has reached its exclusive deadline.")
        queueTransaction({
          title: actionConfig[0],
          to: state.vault,
          abi: vaultAbi,
          functionName: actionConfig[2],
          args: [heldHash.trim()],
          amount: BigInt(held.intent.amount),
          recipient: held.intent.proposedRecipient,
        })
      } else if (action === "freeze") {
        queueTransaction({
          title: state.frozen
            ? "Unfreeze Guardian vault"
            : "Freeze Guardian vault",
          to: state.vault,
          abi: vaultAbi,
          functionName: "setFrozen",
          args: [!state.frozen],
        })
      } else if (action === "revoke-payee") {
        if (!/^0x[0-9a-f]{64}$/i.test(resolvedPayeeId))
          throw new Error("Enter the name of the supplier to revoke.")
        queueTransaction({
          title: "Revoke approved payee",
          to: state.vault,
          abi: vaultAbi,
          functionName: "revokePayee",
          args: [resolvedPayeeId],
        })
      } else if (action === "revoke-mandate") {
        if (!state.mandate)
          throw new Error("No configured agent mandate is available.")
        queueTransaction({
          title: "Revoke agent mandate",
          to: state.passportRegistry,
          abi: passportAbi,
          functionName: "revoke",
          args: [BigInt(state.mandate.agentId)],
        })
      } else if (action === "recover") {
        const amount = exactBaseUnits(recoveryAmount.trim(), decimals)
        if (amount <= 0n || amount > BigInt(state.balance))
          throw new Error("Recovery amount exceeds the current vault balance.")
        if (!/^0x[0-9a-f]{40}$/i.test(recoveryRecipient.trim()))
          throw new Error("Enter a valid recovery address.")
        queueTransaction({
          title: "Recover vault funds",
          to: state.vault,
          abi: vaultAbi,
          functionName: "recover",
          args: [recoveryRecipient.trim(), amount],
          amount,
          recipient: recoveryRecipient.trim(),
        })
      }
    } catch (prepareError) {
      setError(
        prepareError instanceof Error
          ? prepareError.message
          : "Could not prepare transaction."
      )
    }
  }

  async function waitForReceipt(provider, hash, confirmations) {
    for (let attempt = 0; attempt < 90; attempt++) {
      const receipt = await provider.request({
        method: "eth_getTransactionReceipt",
        params: [hash],
      })
      if (receipt) {
        if (BigInt(receipt.status) !== 1n)
          throw new Error(
            "Transaction reverted. No owner state change was confirmed."
          )
        const latest = BigInt(
          await provider.request({ method: "eth_blockNumber" })
        )
        const mined = BigInt(receipt.blockNumber)
        const canonical = await provider.request({
          method: "eth_getBlockByNumber",
          params: [receipt.blockNumber, false],
        })
        if (
          !canonical?.hash ||
          canonical.hash.toLowerCase() !== receipt.blockHash.toLowerCase()
        )
          throw new Error(
            "Transaction receipt was reorganized; state was not accepted as final."
          )
        if (latest - mined + 1n >= BigInt(confirmations)) return receipt
      }
      await new Promise((resolve) => setTimeout(resolve, 2000))
    }
    throw new Error(
      "Transaction remains pending. Its hash is retained below; do not submit the action again."
    )
  }

  async function execute() {
    if (!pending || !wallet?.request || !state) return
    setBusy(true)
    setError("")
    setMessage("")
    try {
      const configResponse = await fetch("/api/owner/challenges", {
        cache: "no-store",
      })
      if (!configResponse.ok)
        throw new Error("Configured chain checkpoint unavailable.")
      const config = await configResponse.json()
      if (window.location.origin !== config.origin)
        throw new Error(`Open this page at ${config.origin} before signing.`)
      await verifyWalletNetwork(wallet, state.chainId, config.checkpoint)
      const [current] = await wallet.request({ method: "eth_accounts" })
      if (
        !current ||
        current.toLowerCase() !== address.toLowerCase() ||
        current.toLowerCase() !== state.owner.toLowerCase()
      )
        throw new Error(
          "Select the verified current vault owner account in your wallet."
        )
      const expectedData = encodeFunctionData({
        abi:
          pending.functionName === "approve"
            ? erc20Abi
            : pending.to.toLowerCase() === state.passportRegistry.toLowerCase()
              ? passportAbi
              : vaultAbi,
        functionName: pending.functionName,
        args: pending.args,
      })
      if (expectedData.toLowerCase() !== pending.data.toLowerCase())
        throw new Error("Prepared calldata changed after review.")
      const activeChainId = await wallet.request({ method: "eth_chainId" })
      if (BigInt(activeChainId) !== BigInt(state.chainId))
        throw new Error(
          "Wallet chain changed during review. Reopen the action and confirm again."
        )
      const tx = {
        from: address,
        to: pending.to,
        data: pending.data,
        value: `0x${pending.value.toString(16)}`,
        chainId: `0x${Number(state.chainId).toString(16)}`,
      }
      const hash = await wallet.request({
        method: "eth_sendTransaction",
        params: [tx],
      })
      setMessage(`${pending.title} submitted · ${hash}`)
      setDialogOpen(false)
      const receipt = await waitForReceipt(wallet, hash, config.confirmations)
      const isDeposit =
        pending.functionName === "depositNative" ||
        pending.functionName === "depositToken"
      const fundingVerified = isDeposit
        ? await fundingEvidence(wallet, hash, receipt, pending, state, address)
        : false
      let refreshed = false
      try {
        await loadState()
        refreshed = true
      } catch {
        // The on-chain receipt remains confirmed even when the session expires.
      }
      if (!refreshed) {
        const movement =
          isDeposit && !fundingVerified
            ? " Exact deposit movement is unverified."
            : ""
        setMessage(
          `${pending.title} confirmed.${movement} Vault state could not be refreshed; reconnect your wallet and refresh. · ${hash}`
        )
      } else if (isDeposit && !fundingVerified) {
        setMessage(
          `Transaction confirmed and vault state refreshed, but exact deposit movement could not be verified · ${hash}`
        )
      } else {
        setMessage(
          `${pending.title} confirmed${isDeposit ? " with exact deposit evidence" : ""} and vault state refreshed · ${hash}`
        )
      }
      setPending(null)
    } catch (executeError) {
      setError(
        executeError instanceof Error
          ? executeError.message
          : "Owner transaction failed."
      )
    } finally {
      setBusy(false)
    }
  }

  if (!state)
    return (
      <section className="rounded-2xl border border-[#dce3da] bg-[#fbfcf8] p-6">
        <p className="font-semibold text-[#263e2d]">Vault funds and limits</p>
        <p className="mt-2 text-sm text-[#627064]">
          {error || "Reading live vault state…"}
        </p>
      </section>
    )

  return (
    <section className="space-y-6 rounded-2xl border border-[#dce3da] bg-[#fbfcf8] p-6 sm:p-8">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-start gap-4">
          <span className="inline-flex size-11 shrink-0 items-center justify-center rounded-xl bg-[#e7eee6] text-[#345d40]">
            <WalletCards className="size-5" aria-hidden="true" />
          </span>
          <div>
            <h2 className="text-2xl font-semibold tracking-tight text-[#1e3025]">
              Vault funds and limits
            </h2>
            <p className="mt-2 text-sm leading-6 text-[#627064]">
              Add funds, set spending limits, and control agent access.
            </p>
          </div>
        </div>
        <Badge
          variant="outline"
          className={`h-auto rounded-full px-3 py-1.5 ${state.frozen ? "border-[#ebc9c3] bg-[#fff2f0] text-[#8c302b]" : "border-[#c5d9c5] bg-[#edf5ea] text-[#315e3c]"}`}
        >
          <ShieldCheck aria-hidden="true" />
          {state.frozen ? "Frozen" : "Active"} · policy {state.policyVersion}
        </Badge>
      </header>

      <div className="grid overflow-hidden rounded-xl border border-[#dbe5da] bg-[#f0f5ee] sm:grid-cols-2 lg:grid-cols-4">
        {[
          [
            "Vault balance",
            `${shortAmount(state.balance, state.assetDecimals)} ${state.assetSymbol}`,
          ],
          [
            "Per-payment cap",
            `${shortAmount(state.perTxCap, state.assetDecimals)} ${state.assetSymbol}`,
          ],
          [
            "UTC-day cap",
            `${shortAmount(state.dailyCap, state.assetDecimals)} ${state.assetSymbol}`,
          ],
          [
            "Spent today",
            `${shortAmount(state.spentToday, state.assetDecimals)} ${state.assetSymbol}`,
          ],
        ].map(([label, value]) => (
          <div
            key={label}
            className="border-b border-[#dbe5da] p-4 last:border-b-0 sm:odd:border-r lg:border-r lg:border-b-0 lg:last:border-r-0"
          >
            <p className="text-xs font-medium text-[#687b6b]">{label}</p>
            <p className="mt-2 text-lg font-semibold tracking-tight break-words text-[#203a29] tabular-nums">
              {value}
            </p>
          </div>
        ))}
      </div>
      <p className="text-xs leading-5 text-[#6c7c6e]">
        The daily limit resets at midnight UTC. Next reset: {utcReset}. Pending
        and denied requests do not count as spend.
      </p>
      {state.heldPayments?.length > 0 && (
        <div className="rounded-xl border border-[#e2d6b8] bg-[#fffdf7] p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h3 className="text-base font-semibold text-[#463d29]">
                Payment review inbox
              </h3>
              <p className="mt-1 text-xs leading-5 text-[#746b56]">
                Check submitted payments and review requests held by the vault.
              </p>
            </div>
            <Badge variant="outline" className="border-[#dfd2b1] bg-white">
              {state.heldPayments.length} open
            </Badge>
          </div>
          <ul className="mt-4 space-y-3">
            {state.heldPayments.map((payment) => (
              <li
                key={payment.operationId}
                className="flex flex-col gap-3 rounded-lg border border-[#eee6d4] bg-white p-4 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <p className="font-semibold text-[#263e2d]">
                    {payment.invoiceReference || "Invoice payment"} ·{" "}
                    {payment.status.replaceAll("-", " ")}
                  </p>
                  <p className="mt-1 text-xs text-[#66737D]">
                    {payment.amount} {state.assetSymbol}
                    {payment.purpose ? ` · ${payment.purpose}` : ""}
                  </p>
                  {payment.transactionHash && (
                    <a
                      className="mt-1 inline-block text-xs text-[#315e3c] underline underline-offset-2"
                      href={`/verify/decisions/${payment.transactionHash}`}
                    >
                      View request record
                    </a>
                  )}
                </div>
                <Button
                  disabled={busy}
                  variant="outline"
                  className="shrink-0"
                  onClick={() => reviewHeldOperation(payment)}
                >
                  {payment.status === "submitted"
                    ? "Check and review"
                    : "Review payment"}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="rounded-xl border border-[#e0e7dd] bg-white p-5">
        <h3 className="text-base font-semibold text-[#263e2d]">
          Fund the vault
        </h3>
        <p className="mt-1 text-xs break-all text-[#66737D]">
          {state.assetSymbol} · {state.asset}
        </p>
        <div className="mt-3 flex flex-col gap-3 sm:flex-row">
          <Input
            value={depositAmount}
            onChange={(event) => setDepositAmount(event.target.value)}
            inputMode="decimal"
            placeholder={`Amount in ${state.assetSymbol}`}
            aria-label="Deposit amount"
            className="h-11 min-w-0 flex-1 rounded-lg border-[#d4ded3] bg-white px-3 text-sm"
          />
          <Button
            className="h-11 rounded-lg bg-[#234b36] px-4 text-white hover:bg-[#173c29]"
            disabled={busy || !depositAmount}
            onClick={() => prepare("deposit")}
          >
            Review deposit
          </Button>
        </div>
        {!assetIsNative && (
          <p className="mt-2 text-xs text-[#66737D]">
            Current allowance to this vault:{" "}
            {shortAmount(state.allowance || "0", state.assetDecimals)}{" "}
            {state.assetSymbol}. Approval and deposit are separate confirmed
            transactions.
          </p>
        )}
      </div>

      <div className="rounded-xl border border-[#e0e7dd] bg-white p-5">
        <h3 className="text-base font-semibold text-[#263e2d]">
          Spending limits
        </h3>
        <p className="mt-1 text-xs leading-5 text-[#66737D]">
          Set the most the agent can spend on one payment and across each UTC
          day. Your wallet must approve any changes.
        </p>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <label className="space-y-2 text-sm font-medium text-[#516254]">
            Per payment ({state.assetSymbol})
            <Input
              value={perTxInput}
              onChange={(event) => setPerTxInput(event.target.value)}
              inputMode="decimal"
              disabled={controlsFrozen}
              className="h-11 rounded-lg border-[#d4ded3] bg-white px-3 text-sm disabled:bg-[#f2f5f0]"
            />
          </label>
          <label className="space-y-2 text-sm font-medium text-[#516254]">
            UTC calendar day ({state.assetSymbol})
            <Input
              value={dailyInput}
              onChange={(event) => setDailyInput(event.target.value)}
              inputMode="decimal"
              disabled={controlsFrozen}
              className="h-11 rounded-lg border-[#d4ded3] bg-white px-3 text-sm disabled:bg-[#f2f5f0]"
            />
          </label>
        </div>
        <Button
          variant="outline"
          className="mt-4 h-10 rounded-lg border-[#cbdaca] px-4"
          disabled={busy || controlsFrozen}
          onClick={() => prepare("caps")}
        >
          Review spending limits
        </Button>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <div className="space-y-3 rounded-xl border border-[#e0e7dd] bg-white p-5">
          <h3 className="flex items-center gap-2 text-base font-semibold text-[#263e2d]">
            <LockKeyhole className="size-4 text-[#66816a]" aria-hidden="true" />{" "}
            Pause or remove agent access
          </h3>
          <p className="text-xs leading-5 text-[#66737D]">
            Freeze pauses vault payments until you unfreeze. Revoking the
            current agent removes its authority; a new agent enrollment is
            needed to restore access.
          </p>
          {state.mandate && (
            <p className="text-xs break-all text-[#66737D]">
              Agent {state.mandate.agentId} ·{" "}
              {state.mandate.revoked
                ? "revoked"
                : `expires ${new Date(Number(state.mandate.expiresAt) * 1000).toISOString()}`}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              className="h-10 rounded-lg px-4"
              variant={state.frozen ? "secondary" : "destructive"}
              disabled={busy}
              onClick={() => prepare("freeze")}
            >
              {state.frozen ? "Review unfreeze" : "Review freeze"}
            </Button>
            <Button
              className="h-10 rounded-lg border-[#cbdaca] px-4"
              variant="outline"
              disabled={busy || !state.mandate || state.mandate.revoked}
              onClick={() => prepare("revoke-mandate")}
            >
              Review agent revocation
            </Button>
          </div>
        </div>
        <div className="space-y-3 rounded-xl border border-[#e0e7dd] bg-white p-5">
          <h3 className="text-base font-semibold text-[#263e2d]">
            Revoke supplier approval
          </h3>
          <p className="text-xs leading-5 text-[#66737D]">
            Enter the supplier name to review and revoke its approved payout
            address.
          </p>
          <label className="block space-y-2 text-sm font-medium text-[#516254]">
            Supplier name
            <Input
              value={payeeId}
              onChange={(event) => setPayeeId(event.target.value)}
              placeholder="e.g. northwind_tools"
              spellCheck={false}
              className="h-11 rounded-lg border-[#b9c8bf] bg-white px-3 text-sm placeholder:text-[#5f736a]"
            />
          </label>
          {currentPayee && (
            <p className="text-xs break-all text-[#66737D]">
              {currentPayee.active ? "Active" : "Inactive"} · v
              {currentPayee.version} · {currentPayee.payoutAddress}
            </p>
          )}
          <Button
            className="h-10 rounded-lg border-[#cbdaca] px-4"
            variant="outline"
            disabled={busy || !currentPayee?.active}
            onClick={() => prepare("revoke-payee")}
          >
            Review payee revocation
          </Button>
        </div>
      </div>

      <div className="rounded-xl border border-[#e0e7dd] bg-white p-5">
        <h3 className="text-base font-semibold text-[#263e2d]">
          Withdraw vault funds
        </h3>
        <p className="mt-1 text-xs text-[#66737D]">
          Send funds from the vault to an address you choose. This remains
          available when the vault is frozen or identity services are
          unavailable.
        </p>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <Input
            value={recoveryRecipient}
            onChange={(event) => setRecoveryRecipient(event.target.value)}
            aria-label="Recovery address"
            placeholder="Recovery address"
            spellCheck={false}
            className="h-11 min-w-0 rounded-lg border-[#d4ded3] bg-white px-3 font-mono text-xs"
          />
          <Input
            value={recoveryAmount}
            onChange={(event) => setRecoveryAmount(event.target.value)}
            aria-label="Recovery amount"
            inputMode="decimal"
            placeholder={`Amount in ${state.assetSymbol}`}
            className="h-11 min-w-0 rounded-lg border-[#d4ded3] bg-white px-3 text-sm"
          />
        </div>
        <Button
          className="mt-4 h-10 rounded-lg border-[#cbdaca] px-4"
          variant="outline"
          disabled={busy || !recoveryRecipient || !recoveryAmount}
          onClick={() => prepare("recover")}
        >
          Review recovery
        </Button>
      </div>

      <details
        ref={heldDetailsRef}
        className="scroll-mt-6 rounded-xl border border-[#d5e0d7] bg-white p-5"
      >
        <summary className="cursor-pointer text-base font-semibold text-[#263e2d]">
          Advanced: owner review and held payments
        </summary>
        <div className="mt-4 space-y-4">
          <div className="rounded-xl border border-[#e0e7dd] bg-white p-5">
            <h3 className="text-base font-semibold text-[#263e2d]">
              Owner review threshold
            </h3>
            <p className="mt-1 text-xs leading-5 text-[#66737D]">
              Valid payments at or above this amount wait for your approval.
              They do not reserve daily spend. Set zero to disable holds.
              Changing the threshold advances the policy version and invalidates
              older intents.
            </p>
            <label className="mt-3 block max-w-sm space-y-2 text-sm font-medium text-[#516254]">
              Review from ({state.assetSymbol})
              <Input
                value={reviewThresholdInput}
                onChange={(event) =>
                  setReviewThresholdInput(event.target.value)
                }
                inputMode="decimal"
                disabled={controlsFrozen}
                className="h-11 rounded-lg border-[#d4ded3] bg-white px-3 text-sm disabled:bg-[#f2f5f0]"
              />
            </label>
            <Button
              variant="outline"
              className="mt-4 h-10 rounded-lg border-[#cbdaca] px-4"
              disabled={busy || controlsFrozen}
              onClick={() => prepare("review-threshold")}
            >
              Review threshold change
            </Button>
          </div>

          <div className="rounded-xl border border-[#e0e7dd] bg-white p-5">
            <h3 className="text-base font-semibold text-[#263e2d]">
              Held payments
            </h3>
            <p className="mt-1 text-xs leading-5 text-[#66737D]">
              Enter a request hash from its verifier link. Approval does not
              move funds; finalization rechecks the current mandate, payee,
              policy, balance, freeze state, deadline, and daily cap.
            </p>
            <div className="mt-3 flex flex-col gap-3 sm:flex-row">
              <Input
                value={heldHash}
                onChange={(event) => setHeldHash(event.target.value)}
                aria-label="Held payment request hash"
                placeholder="0x request hash"
                className="h-11 min-w-0 rounded-lg border-[#d4ded3] bg-white px-3 font-mono text-xs"
              />
              <Button
                variant="outline"
                className="h-11 shrink-0 rounded-lg border-[#cbdaca] px-4"
                onClick={() =>
                  loadState().catch((loadError) => setError(loadError.message))
                }
              >
                Load request
              </Button>
            </div>
            {state.heldPayment && (
              <div className="mt-4 space-y-3 rounded-lg bg-[#f6f8f4] p-4 text-sm">
                <p className="font-semibold capitalize">
                  {state.heldPayment.status}
                </p>
                <dl className="grid gap-2 sm:grid-cols-2">
                  <div>
                    <dt className="text-xs text-[#66737D]">Amount</dt>
                    <dd>
                      {shortAmount(
                        state.heldPayment.intent.amount,
                        state.assetDecimals
                      )}{" "}
                      {state.assetSymbol}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-[#66737D]">
                      Approved destination
                    </dt>
                    <dd className="font-mono text-xs break-all">
                      {state.heldPayment.intent.proposedRecipient}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-[#66737D]">Deadline</dt>
                    <dd>
                      {new Date(
                        Number(state.heldPayment.intent.deadline) * 1000
                      ).toISOString()}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-[#66737D]">Request hash</dt>
                    <dd className="font-mono text-xs break-all">
                      {state.heldPayment.requestHash}
                    </dd>
                  </div>
                </dl>
                <div className="flex flex-wrap gap-2">
                  {state.heldPayment.status === "pending" &&
                    !heldDeadlinePassed && (
                      <>
                        <Button
                          disabled={busy}
                          onClick={() => prepare("held-approve")}
                        >
                          Review approval
                        </Button>
                        <Button
                          variant="outline"
                          disabled={busy}
                          onClick={() => prepare("held-decline")}
                        >
                          Review decline
                        </Button>
                      </>
                    )}
                  {state.heldPayment.status === "approved" &&
                    !heldDeadlinePassed && (
                      <Button
                        disabled={busy}
                        onClick={() => prepare("held-finalize")}
                      >
                        Review finalization
                      </Button>
                    )}
                  {["pending", "approved"].includes(state.heldPayment.status) &&
                    BigInt(state.source.timestamp) >=
                      BigInt(state.heldPayment.intent.deadline) && (
                      <Button
                        variant="outline"
                        disabled={busy}
                        onClick={() => prepare("held-expire")}
                      >
                        Review expired hold closure
                      </Button>
                    )}
                </div>
              </div>
            )}
          </div>
        </div>
      </details>

      {error && (
        <p
          role="alert"
          className="rounded-md bg-[#FFF2F1] p-3 text-sm text-[#8C302B]"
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
        <AlertDialogContent className="max-h-[90dvh] overflow-y-auto rounded-2xl border-[#d6e0d4] bg-[#fbfcf8] sm:max-w-lg">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {pending?.title || "Review owner transaction"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              Check the exact network, vault, amount and destination before your
              wallet signs.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {pending && (
            <dl className="space-y-3 rounded-lg bg-[#F7F8F6] p-4 text-sm">
              <div className="flex justify-between gap-3">
                <dt className="text-[#66737D]">Chain</dt>
                <dd className="font-mono">{state.chainId}</dd>
              </div>
              <div className="space-y-1">
                <dt className="text-[#66737D]">Transaction target</dt>
                <dd className="font-mono text-xs break-all">{pending.to}</dd>
              </div>
              {pending.amount !== undefined && (
                <div className="flex justify-between gap-3">
                  <dt className="text-[#66737D]">Amount / cap</dt>
                  <dd className="font-mono">
                    {shortAmount(pending.amount, state.assetDecimals)}{" "}
                    {state.assetSymbol}
                  </dd>
                </div>
              )}
              {pending.recipient && (
                <div className="space-y-1">
                  <dt className="text-[#66737D]">Recipient / spender</dt>
                  <dd className="font-mono text-xs break-all">
                    {pending.recipient}
                  </dd>
                </div>
              )}
              <div className="space-y-1">
                <dt className="text-[#66737D]">Vault</dt>
                <dd className="font-mono text-xs break-all">{state.vault}</dd>
              </div>
              <div className="space-y-1">
                <dt>Asset</dt>
                <dd className="break-all">
                  {state.assetSymbol} · {state.asset}
                </dd>
              </div>
              {pending.functionName === "setSpendingCaps" && (
                <>
                  <div>
                    <dt>Per-payment cap</dt>
                    <dd>{shortAmount(pending.args[0], state.assetDecimals)}</dd>
                  </div>
                  <div>
                    <dt>Daily cap</dt>
                    <dd>{shortAmount(pending.args[1], state.assetDecimals)}</dd>
                  </div>
                </>
              )}
              {pending.functionName === "setReviewThreshold" && (
                <div>
                  <dt>Review threshold</dt>
                  <dd>
                    {BigInt(pending.args[0]) === 0n
                      ? "Disabled"
                      : `${shortAmount(pending.args[0], state.assetDecimals)} ${state.assetSymbol}`}
                  </dd>
                </div>
              )}
              {pending.functionName === "revokePayee" && (
                <div className="break-all">
                  <dt>Payee ID</dt>
                  <dd>{pending.args[0]}</dd>
                </div>
              )}
              {pending.functionName === "revoke" && (
                <div>
                  <dt>Mandate ID</dt>
                  <dd>{String(pending.args[0])}</dd>
                </div>
              )}
            </dl>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction disabled={busy || !pending} onClick={execute}>
              {busy ? "Waiting…" : "Confirm in wallet"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}
