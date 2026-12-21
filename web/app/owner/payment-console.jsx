"use client"

import { ownerFetch } from "./selected-vault.mjs"
import { useEffect, useId, useMemo, useRef, useState } from "react"
import { toPayeeId } from "./payee-id.mjs"
import { InvoiceDropzone } from "./invoice-dropzone"
import { readInvoice } from "./invoice-file.mjs"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { exactBaseUnits } from "@/shared/asset-amount.mjs"
import {
  MAX_INVOICE_DOCUMENT_CHARACTERS,
  MAX_INVOICE_DOCUMENT_JSON_BYTES,
  fitsInvoiceDocumentBudget,
} from "@/shared/proposal.mjs"
import {
  INVOICE_REFERENCE_MAX_LENGTH,
  invoiceReferenceProblem,
} from "@/shared/agent-request.mjs"
import {
  ArrowUpRight,
  Check,
  CircleAlert,
  FileText,
  LockKeyhole,
  ShieldCheck,
} from "lucide-react"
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

const finalStates = new Set([
  "confirmed-executed",
  "confirmed-denied",
  "held-declined",
  "held-expired",
  "expired-unsigned",
  "expired-signed",
  "reverted",
  "replaced",
  "ambiguous",
  "failed",
  "cancelled",
])
const reasonMeanings = {
  1: "The vault is frozen.",
  2: "The agent mandate was revoked.",
  3: "The agent mandate has expired.",
  4: "The mandate's issuer epoch is quarantined.",
  5: "The signed payment intent expired.",
  6: "The signed policy version is no longer current.",
  7: "The intent asset is not configured for this vault.",
  8: "The payee is unknown or inactive.",
  9: "The signed payee version is no longer current.",
  10: "The proposed recipient differs from the owner-approved payout address.",
  11: "The payment amount is zero.",
  12: "The amount exceeds the per-payment cap.",
  13: "The amount exceeds the remaining UTC-day budget.",
  14: "The vault does not have enough of its configured asset.",
}

function payloadKey(payload) {
  return JSON.stringify({
    payeeId: payload.payeeId.toLowerCase(),
    proposedRecipient: payload.proposedRecipient.toLowerCase(),
    amount: payload.amount,
    purpose: payload.purpose,
    invoiceReference: payload.invoiceReference ?? "",
  })
}

// The saved model job keeps the full invoice text, so it lives in
// sessionStorage (this tab only, gone when the browser closes) and is dropped
// after a day. An entry without a savedAt (written before it existed) counts
// as expired.
const MODEL_JOB_MAX_AGE_MS = 24 * 60 * 60 * 1000
// Job statuses a new attempt under the same operation ID cannot change once
// the server says the job is not retryable.
const unretryableJobStatuses = new Set([
  "provider-rate-limited",
  "provider-unavailable",
  "failed",
])

function readSavedModelJob(key) {
  let saved = null
  try {
    saved = JSON.parse(sessionStorage.getItem(key) || "null")
  } catch {
    saved = null
  }
  if (!saved) {
    sessionStorage.removeItem(key)
    return null
  }
  if (
    !Number.isFinite(saved.savedAt) ||
    Date.now() - saved.savedAt > MODEL_JOB_MAX_AGE_MS
  ) {
    sessionStorage.removeItem(key)
    return null
  }
  return saved
}

// The vault asset's symbol from /api/owner/payment-config, or "" when the
// configuration has no usable one. The invoice model is told this label and
// the invoice must name it, so a placeholder such as "Native asset" counts as
// none and no label is made up.
const PLACEHOLDER_SYMBOLS = new Set(["native asset", "configured test asset"])
function assetSymbolOf(config) {
  const symbol = config?.symbol || config?.assetSymbol
  if (typeof symbol !== "string") return ""
  const trimmed = symbol.trim()
  return PLACEHOLDER_SYMBOLS.has(trimmed.toLowerCase()) ? "" : trimmed
}

const INVOICE_REFERENCE_MISSING =
  "Enter the invoice reference (the supplier's invoice number) before reviewing. Guardian uses it to refuse paying the same invoice twice."

export function PaymentConsole({ address }) {
  const [payeeId, setPayeeId] = useState("")
  const resolvedPayeeId = useMemo(() => toPayeeId(payeeId), [payeeId])
  const [approvedRecipient, setApprovedRecipient] = useState("")
  const [proposedRecipient, setProposedRecipient] = useState("")
  const [amount, setAmount] = useState("")
  const [purpose, setPurpose] = useState("Synthetic invoice payment")
  const [invoiceReference, setInvoiceReference] = useState("")
  const [referenceError, setReferenceError] = useState("")
  const referenceInputId = useId()
  const [operation, setOperation] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [chainConfig, setChainConfig] = useState(null)
  const [payeeRecord, setPayeeRecord] = useState(null)
  const [draftLoaded, setDraftLoaded] = useState(false)
  const [invoiceText, setInvoiceText] = useState("")
  const [modelBusy, setModelBusy] = useState(false)
  const [invoiceFile, setInvoiceFile] = useState(null)
  const [fileError, setFileError] = useState("")
  const [readStatus, setReadStatus] = useState("")
  const [readingFile, setReadingFile] = useState(false)
  const [invoiceScanned, setInvoiceScanned] = useState(false)
  const [modelMessage, setModelMessage] = useState("")
  const [modelJob, setModelJob] = useState(null)
  const invoiceRevision = useRef(0)
  // True while amount, purpose and recipient hold a model proposal. Only a
  // proposal goes stale when the invoice or supplier changes; values the owner
  // typed are kept.
  const proposalApplied = useRef(false)
  const storageKey = chainConfig
    ? `guardian.payment-operation.v2.${chainConfig.chainId}.${chainConfig.vault.toLowerCase()}.${address.toLowerCase()}`
    : null

  const recipientChanged = useMemo(
    () =>
      Boolean(approvedRecipient && proposedRecipient) &&
      approvedRecipient.toLowerCase() !== proposedRecipient.toLowerCase(),
    [approvedRecipient, proposedRecipient]
  )
  const lockedForRecovery = Boolean(operation)
  const operationFinal = operation && finalStates.has(operation.status)

  function invalidateInvoiceProposal() {
    invoiceRevision.current += 1
    if (storageKey) sessionStorage.removeItem(`${storageKey}.model-job`)
    setModelJob(null)
    if (proposalApplied.current) {
      proposalApplied.current = false
      setAmount("")
      setPurpose("")
      setProposedRecipient(approvedRecipient)
    }
    setModelMessage("")
  }

  // The reference belongs to one invoice: a removed or replaced invoice takes
  // its reference with it.
  function resetInvoiceReference() {
    setInvoiceReference("")
    setReferenceError("")
  }

  async function attachInvoice(file) {
    invalidateInvoiceProposal()
    resetInvoiceReference()
    const revision = invoiceRevision.current
    setInvoiceText("")
    setInvoiceFile(null)
    setFileError("")
    setModelMessage("")
    setReadingFile(true)
    setReadStatus("Reading the fileâ€¦")
    try {
      const { text, method } = await readInvoice(file, {
        onStatus: setReadStatus,
      })
      if (revision !== invoiceRevision.current) return
      setReadStatus("")
      setInvoiceText(text)
      setInvoiceFile({ name: file.name, size: file.size })
      setInvoiceScanned(method === "scan")
      if (resolvedPayeeId && chainConfig && draftLoaded)
        await extractInvoiceProposal(text)
      else
        setModelMessage(
          "Invoice read. Enter the supplier, then select Read invoice."
        )
    } catch (cause) {
      setInvoiceFile(null)
      setInvoiceScanned(false)
      setFileError(
        cause instanceof Error ? cause.message : "This file could not be read."
      )
    } finally {
      setReadStatus("")
      setReadingFile(false)
    }
  }

  function clearInvoice() {
    invalidateInvoiceProposal()
    resetInvoiceReference()
    setInvoiceFile(null)
    setInvoiceScanned(false)
    setInvoiceText("")
    setFileError("")
    setModelMessage("")
  }

  async function extractInvoiceProposal(text = invoiceText) {
    const revision = invoiceRevision.current
    setModelBusy(true)
    setModelJob(null)
    proposalApplied.current = false
    setAmount("")
    setPurpose("")
    setProposedRecipient(approvedRecipient)
    setModelMessage("")
    setError("")
    try {
      if (!storageKey || !chainConfig || !draftLoaded)
        throw new Error("Payment configuration is unavailable.")
      if (!resolvedPayeeId) throw new Error("Enter the supplier first.")
      if (!text.trim()) throw new Error("Upload an invoice first.")
      if (!fitsInvoiceDocumentBudget(text))
        throw new Error(
          `Shorten invoice text to fit the ${MAX_INVOICE_DOCUMENT_JSON_BYTES.toLocaleString()}-byte model request budget.`
        )
      const savedKey = `${storageKey}.model-job`
      const prior = readSavedModelJob(savedKey)
      const currencyLabel = assetSymbolOf(chainConfig)
      if (!currencyLabel)
        throw new Error(
          "The vault asset's symbol is unavailable, so the invoice amount cannot be checked against it. Refresh the page and try again."
        )
      const proposalInput = {
        documentText: text,
        supplierDisplayId: resolvedPayeeId,
        currencyLabel,
        decimals: Number(chainConfig.decimals),
      }
      const sameInput =
        JSON.stringify(prior?.proposalInput) === JSON.stringify(proposalInput)
      // A job that ended without a proposal and that the server will not
      // retry would come back unchanged under its old ID, so ask again with a
      // new one.
      const priorFinal =
        prior?.retryable === false && unretryableJobStatuses.has(prior.status)
      const jobOperationId =
        sameInput && !priorFinal ? prior.operationId : crypto.randomUUID()
      const jobDraft = {
        operationId: jobOperationId,
        documentText: text,
        proposalInput,
        savedAt: Date.now(),
      }
      sessionStorage.setItem(savedKey, JSON.stringify(jobDraft))
      const response = await ownerFetch("/api/owner/payment-jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operationId: jobOperationId,
          proposalInput,
        }),
      })
      const result = await response.json()
      if (revision !== invoiceRevision.current) return
      if (!response.ok) throw new Error(result.error || "Model job failed.")
      sessionStorage.setItem(
        savedKey,
        JSON.stringify({
          ...jobDraft,
          jobId: result.jobId,
          status: result.status,
          retryable: result.retryable,
        })
      )
      setModelJob(result)
      if (result.status === "proposal-ready" && result.proposal) {
        if (
          result.proposal.payeeId.toLowerCase() !==
          resolvedPayeeId.toLowerCase()
        ) {
          setModelJob(null)
          sessionStorage.removeItem(savedKey)
          throw new Error(
            "The proposal names a different supplier. Check the invoice and try again."
          )
        }
        setProposedRecipient(result.proposal.proposedRecipient)
        setAmount(result.proposal.amount)
        setPurpose(result.proposal.purpose)
        proposalApplied.current = true
        setModelMessage(
          "Proposal extracted. Review every field before submitting."
        )
      } else if (result.model?.kind === "request_too_large") {
        setModelMessage(
          "Invoice text exceeds the safe model request budget. Shorten the text and retry."
        )
      } else if (result.model?.kind === "provider_rate_limited") {
        setModelMessage(
          result.model.retryAfterSeconds === undefined
            ? "Provider rate limited the request. Retry manually later."
            : `Provider rate limited the request. Retry after ${result.model.retryAfterSeconds} seconds.`
        )
      } else if (result.model?.kind === "provider_request_too_large") {
        setModelMessage(
          "Groq rejected the request as too large. Shorten the invoice text and retry."
        )
      } else {
        setModelMessage(`No payment proposal was produced (${result.status}).`)
      }
    } catch (cause) {
      if (revision === invoiceRevision.current)
        setError(cause instanceof Error ? cause.message : "Model job failed.")
    } finally {
      setModelBusy(false)
    }
  }

  useEffect(() => {
    if (!storageKey) return
    const timer = setTimeout(() => {
      try {
        const saved = JSON.parse(localStorage.getItem(storageKey) || "null")
        if (saved?.operationId && saved?.payload) {
          setPayeeId(saved.payload.payeeId || "")
          setProposedRecipient(saved.payload.proposedRecipient || "")
          setAmount(saved.payload.amount || "")
          setPurpose(saved.payload.purpose || "Synthetic invoice payment")
          setInvoiceReference(saved.payload.invoiceReference || "")
          setOperation({
            ...saved,
            operationId: saved.operationId,
            payload: saved.payload,
            status: saved.status || "queued",
            transactionHash: saved.transactionHash || null,
            requestHash: saved.requestHash || null,
            decision: saved.decision || null,
            reasonCode: saved.reasonCode ?? null,
            movementSource: saved.movementSource || null,
          })
        }
      } catch {
        localStorage.removeItem(storageKey)
      }
      setDraftLoaded(true)
    }, 0)
    return () => clearTimeout(timer)
  }, [storageKey])

  useEffect(() => {
    if (!storageKey) return
    const timer = setTimeout(() => {
      // Invoice drafts were once kept in localStorage, shared by every tab
      // and kept after the browser closed. Remove any left from then.
      localStorage.removeItem(`${storageKey}.model-job`)
      const saved = readSavedModelJob(`${storageKey}.model-job`)
      if (saved?.documentText) setInvoiceText(saved.documentText)
      if (saved?.jobId) setModelJob({ jobId: saved.jobId, status: "queued" })
    }, 0)
    return () => clearTimeout(timer)
  }, [storageKey])

  useEffect(() => {
    if (!modelJob?.jobId || !storageKey) return
    let cancelled = false
    const refresh = async () => {
      try {
        const response = await ownerFetch(
          `/api/owner/payment-jobs/${modelJob.jobId}`,
          { cache: "no-store" }
        )
        if (!response.ok) return
        const next = await response.json()
        if (cancelled) return
        // Keep the saved job's last status, so a later read can tell whether
        // its operation ID may be reused.
        const savedKey = `${storageKey}.model-job`
        const saved = readSavedModelJob(savedKey)
        if (saved?.jobId === modelJob.jobId)
          sessionStorage.setItem(
            savedKey,
            JSON.stringify({
              ...saved,
              status: next.status,
              retryable: next.retryable,
            })
          )
        setModelJob((current) =>
          current?.status === next.status &&
          current?.paymentOperationId === next.paymentOperationId
            ? current
            : next
        )
      } catch {
        if (!cancelled)
          setModelMessage("Job status is temporarily unavailable.")
      }
    }
    void refresh()
    const active = ["queued", "processing", "submitted"].includes(
      modelJob.status
    )
    const timer = active ? setInterval(refresh, 2000) : null
    return () => {
      cancelled = true
      if (timer) clearInterval(timer)
    }
  }, [modelJob?.jobId, modelJob?.status, storageKey])

  useEffect(() => {
    if (!/^0x[0-9a-f]{64}$/i.test(resolvedPayeeId)) {
      const timer = setTimeout(() => {
        setPayeeRecord(null)
        setApprovedRecipient("")
      }, 0)
      return () => clearTimeout(timer)
    }
    let cancelled = false
    const timer = setTimeout(() => {
      ownerFetch(
        `/api/owner/payment-config?payeeId=${encodeURIComponent(resolvedPayeeId)}`,
        {
          cache: "no-store",
        }
      )
        .then(async (response) => {
          if (!response.ok) throw new Error("Payee read unavailable")
          return response.json()
        })
        .then((result) => {
          if (cancelled) return
          setPayeeRecord(result.payee)
          setApprovedRecipient(
            result.payee?.active ? result.payee.payoutAddress : ""
          )
          if (!lockedForRecovery) {
            setProposedRecipient((current) =>
              !current ||
              current.toLowerCase() === approvedRecipient.toLowerCase()
                ? result.payee?.active
                  ? result.payee.payoutAddress
                  : ""
                : current
            )
          }
        })
        .catch(() => {
          if (!cancelled) {
            setPayeeRecord(null)
            setApprovedRecipient("")
          }
        })
    }, 250)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [resolvedPayeeId, approvedRecipient, lockedForRecovery])

  useEffect(() => {
    let cancelled = false
    ownerFetch("/api/owner/payment-config", { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error("Payment configuration unavailable")
        return response.json()
      })
      .then((result) => {
        if (result.owner.toLowerCase() !== address.toLowerCase())
          throw new Error(
            "The connected wallet is not the current vault owner."
          )
        if (!cancelled) setChainConfig(result)
      })
      .catch(() => {
        if (!cancelled)
          setError(
            "Payment configuration is unavailable. Reconnect the owner wallet and refresh."
          )
      })
    return () => {
      cancelled = true
    }
  }, [address])

  useEffect(() => {
    if (
      !storageKey ||
      !operation?.operationId ||
      finalStates.has(operation.status)
    )
      return
    let cancelled = false
    let timer
    async function refresh() {
      try {
        const response = await ownerFetch(
          `/api/owner/payment-operations?operationId=${encodeURIComponent(operation.operationId)}`,
          { cache: "no-store" }
        )
        if (!response.ok) {
          if (!cancelled && response.status !== 401 && response.status !== 403)
            timer = setTimeout(refresh, 5000)
          return
        }
        const result = await response.json()
        if (cancelled) return
        const next = { ...operation, ...result }
        setOperation(next)
        localStorage.setItem(
          storageKey,
          JSON.stringify({
            operationId: next.operationId,
            payload: operation.payload,
            ...next,
          })
        )
        if (!finalStates.has(next.status)) timer = setTimeout(refresh, 2500)
      } catch {
        if (!cancelled) timer = setTimeout(refresh, 5000)
      }
    }
    timer = setTimeout(refresh, 1200)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [operation, storageKey])

  async function submit() {
    setBusy(true)
    setError("")
    const payload = {
      payeeId: resolvedPayeeId,
      proposedRecipient: proposedRecipient.trim(),
      amount: amount.trim(),
      purpose: purpose.trim(),
      ...(invoiceReference.trim()
        ? { invoiceReference: invoiceReference.trim() }
        : {}),
    }
    try {
      if (!storageKey || !chainConfig || !draftLoaded)
        throw new Error("Payment configuration is unavailable.")
      if (operationFinal)
        throw new Error(
          "Start a new payment before submitting another request."
        )
      if (exactBaseUnits(payload.amount, Number(chainConfig.decimals)) <= 0n)
        throw new Error("Enter an amount greater than zero.")
      // A new payment names its invoice. An operation saved before references
      // were required resumes without one.
      if (!operation && invoiceReferenceProblem(invoiceReference)) {
        setReferenceError(INVOICE_REFERENCE_MISSING)
        throw new Error(INVOICE_REFERENCE_MISSING)
      }
      const saved = JSON.parse(localStorage.getItem(storageKey) || "null")
      if (
        operation &&
        (!saved?.operationId ||
          saved.operationId !== operation.operationId ||
          !saved.payload ||
          payloadKey(saved.payload) !== payloadKey(payload))
      ) {
        throw new Error(
          "The saved operation changed. Refresh and reconcile it before continuing."
        )
      }
      if (!operation && saved?.operationId && !finalStates.has(saved.status)) {
        throw new Error(
          "A pending operation already exists. Refresh to resume it."
        )
      }
      const reuse =
        saved?.operationId &&
        saved?.payload &&
        payloadKey(saved.payload) === payloadKey(payload) &&
        !finalStates.has(saved.status)
      if (operation && !reuse)
        throw new Error(
          "The saved operation has changed. Refresh its status before continuing."
        )
      const operationId = reuse ? saved.operationId : crypto.randomUUID()
      const initial = reuse
        ? saved
        : {
            operationId,
            payload,
            status: "queued",
            transactionHash: null,
            requestHash: null,
            decision: null,
            reasonCode: null,
            movementSource: null,
          }
      if (!reuse) {
        setOperation(initial)
        localStorage.setItem(storageKey, JSON.stringify(initial))
      }
      let response
      try {
        response = await ownerFetch("/api/owner/payment-operations", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ operationId, ...payload }),
        })
      } catch (error) {
        // A disconnected request may still reach the server. Keep the original ID.
        const uncertain = { ...initial, rejectedWithoutRecordCheck: false }
        setOperation(uncertain)
        localStorage.setItem(storageKey, JSON.stringify(uncertain))
        throw error
      }
      let result
      try {
        result = await response.json()
      } catch (error) {
        const uncertain = { ...initial, rejectedWithoutRecordCheck: false }
        setOperation(uncertain)
        localStorage.setItem(storageKey, JSON.stringify(uncertain))
        throw error
      }
      if (!response.ok) {
        // A prior timed-out attempt could still be processing, even if a later
        // status lookup says 404. Only release an ID after a definite rejection.
        if (
          [400, 401, 403, 409, 429].includes(response.status) &&
          (!reuse || initial.rejectedWithoutRecordCheck === true)
        ) {
          const rejected = { ...initial, rejectedWithoutRecordCheck: true }
          setOperation(rejected)
          localStorage.setItem(storageKey, JSON.stringify(rejected))
          try {
            const statusResponse = await ownerFetch(
              `/api/owner/payment-operations?operationId=${encodeURIComponent(operationId)}`,
              { cache: "no-store" }
            )
            if (statusResponse.status === 404) {
              const failed = {
                ...rejected,
                status: "failed",
                statusDetail: result.error
                  ? `${result.error} No operation was recorded.`
                  : "The request was rejected and no operation was recorded.",
              }
              setOperation(failed)
              localStorage.setItem(storageKey, JSON.stringify(failed))
            }
          } catch {
            // Retry with the same ID if the record check is unavailable.
          }
        } else {
          const uncertain = { ...initial, rejectedWithoutRecordCheck: false }
          setOperation(uncertain)
          localStorage.setItem(storageKey, JSON.stringify(uncertain))
        }
        if (result.code === "DUPLICATE_INVOICE")
          throw new Error(
            `This invoice was already submitted to this supplier as operation ${result.existingOperationId} (status: ${result.existingStatus}). Nothing new was sent. Check that payment before paying this invoice again.`
          )
        throw new Error(result.error || "Payment request failed.")
      }
      const next = { ...initial, ...result, payload }
      setOperation(next)
      localStorage.setItem(storageKey, JSON.stringify(next))
      const savedJobKey = `${storageKey}.model-job`
      try {
        const savedJob = JSON.parse(
          sessionStorage.getItem(savedJobKey) || "null"
        )
        if (
          savedJob?.jobId &&
          savedJob.jobId === modelJob?.jobId &&
          modelJob.status === "proposal-ready"
        ) {
          const linkResponse = await ownerFetch(
            `/api/owner/payment-jobs/${savedJob.jobId}`,
            {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ paymentOperationId: operationId }),
            }
          )
          if (linkResponse.ok)
            setModelJob((current) => ({ ...current, status: "submitted" }))
        }
      } catch {
        setModelMessage(
          "Payment submitted; job status will reconcile on refresh."
        )
      } finally {
        // The payment is recorded: the invoice text is not needed again.
        sessionStorage.removeItem(savedJobKey)
      }
    } catch (submitError) {
      setError(
        submitError instanceof Error
          ? submitError.message
          : "Payment request failed."
      )
    } finally {
      setBusy(false)
    }
  }

  function setChangedRecipient() {
    setProposedRecipient("0x000000000000000000000000000000000000dEaD")
  }

  function startNewPayment() {
    if (!operationFinal || !storageKey) return
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) || "null")
      if (
        !saved ||
        saved.operationId !== operation.operationId ||
        !finalStates.has(saved.status)
      )
        throw new Error(
          "The saved operation has changed. Refresh its status before continuing."
        )
      localStorage.removeItem(storageKey)
      setOperation(null)
      invalidateInvoiceProposal()
      // A new payment starts empty, including values restored from the saved
      // operation, which are not a model proposal.
      setAmount("")
      setPurpose("")
      setInvoiceReference("")
      setPayeeId("")
      setApprovedRecipient("")
      setPayeeRecord(null)
      setProposedRecipient("")
      setInvoiceText("")
      setInvoiceFile(null)
      setInvoiceScanned(false)
      setError("")
    } catch (error) {
      setError(
        error instanceof Error
          ? error.message
          : "Could not start a new payment."
      )
    }
  }

  const statusCopy = {
    queued: "Request queued",
    processing: "Checking live vault policy",
    signed: "Intent signed; awaiting relayer",
    "awaiting-agent-signature": "Prepared; waiting for your agent to sign",
    "signing-requested": "Prepared; waiting for the agent signature",
    cancelling:
      "Deadline passed before the transaction was mined; Guardian is cancelling it",
    cancelled: "Cancelled after its deadline; the payment did not run",
    submitted: "Submitted; awaiting chain confirmation",
    confirming: "Receipt found; waiting for confirmations",
    "confirmed-executed": "Payment executed",
    "confirmed-denied": "Transaction confirmed; payment denied; no transfer",
    held: "Held for your review; no money has moved. Approve and finalize it, or decline it, under Vault and limits > Advanced: owner review and held payments, before the request expires (10 minutes after it was prepared)",
    "held-declined": "You declined the held payment; no money moved",
    "held-expired": "The hold expired before approval; no money moved",
    "held-expired-unclosed":
      "Expired: the hold reached its deadline before it was paid, so it can no longer pay and no money moved. The vault still lists it as open. Close it under Vault and limits > Advanced: owner review and held payments > Close expired hold, with the signed request hash below",
    "expired-unsigned":
      "Expired: the agent did not sign within 10 minutes. Nothing was sent and no money moved. Start a new payment to try again",
    "expired-signed":
      "The signed request expired before a transaction was reserved. Start a new payment to try again.",
    reverted: "Transaction reverted; no decision event",
    orphaned: "Receipt was reorganized out of the canonical chain",
    replaced: "Relayer nonce was used by a different transaction",
    dropped:
      "Transaction is absent from the configured RPC pool; resume this same operation",
    ambiguous: "Conflicting transaction evidence needs operator review",
    unavailable: "Decision evidence unavailable",
    failed: "Payment operation failed",
    "submission-unknown":
      "Submission status is uncertain; do not retry this operation with a new ID yet",
  }
  const movementCopy = {
    "payment-denied-no-transfer":
      "Movement evidence: confirmed denial; no transfer.",
    "token-transfer-log":
      "Movement evidence: exact token Transfer log matched this transaction.",
    "unverified-token-movement":
      "Movement evidence: unverified. The receipt does not contain one matching token transfer.",
    "native-call-trace":
      "Movement evidence: native payout matched a transaction call trace.",
    "unverified-native-block-movement":
      "Movement evidence: unverified. The RPC did not provide a usable native transaction trace.",
    "confirmed-held-no-transfer":
      "Movement evidence: held for review; no transfer.",
    "held-finalized-unlocated":
      "Movement evidence: the vault records this held payment as paid, but Guardian could not find the paying transaction to check the transfer.",
  }

  return (
    <section className="overflow-hidden rounded-[1.4rem] border border-[#dce5de] bg-[#fffefa] shadow-[0_12px_40px_-32px_rgba(23,57,45,0.25)]">
      <div className="flex flex-wrap items-start justify-between gap-5 border-b border-[#e7ede6] px-5 py-6 sm:px-8 sm:py-7">
        <div className="flex items-start gap-4">
          <span className="flex size-11 shrink-0 items-center justify-center rounded-2xl bg-[#e8f1e8] text-[#235440]">
            <FileText className="size-5" aria-hidden="true" />
          </span>
          <div>
            <h2 className="text-xl font-semibold tracking-[-0.025em] text-[#1c3026] sm:text-2xl">
              Create a payment request
            </h2>
            <p className="mt-1.5 max-w-lg text-sm leading-6 text-[#67786c]">
              Choose an approved supplier and an amount. The vault checks the
              request against your rules and decides.
            </p>
          </div>
        </div>
        <div className="inline-flex items-center gap-2 rounded-full border border-[#dce8df] bg-[#f4f8f2] px-3 py-1.5 text-xs font-medium text-[#386449]">
          <ShieldCheck className="size-3.5" aria-hidden="true" />
          Vault protected
        </div>
      </div>

      <div className="px-5 py-6 sm:px-8 sm:py-7">
        <form
          onSubmit={(event) => {
            event.preventDefault()
            try {
              if (modelBusy || readingFile)
                throw new Error("Wait for the invoice to finish processing.")
              if (!chainConfig)
                throw new Error("Payment configuration is unavailable.")
              if (!/^0x[0-9a-f]{64}$/i.test(resolvedPayeeId))
                throw new Error(
                  "Enter the supplier name you approved, for example northwind_tools."
                )
              if (
                exactBaseUnits(amount.trim(), Number(chainConfig.decimals)) <=
                0n
              )
                throw new Error("Enter an amount greater than zero.")
              if (!approvedRecipient)
                throw new Error(
                  "This supplier is not approved in your vault yet. Approve it on the Suppliers tab first."
                )
              if (!proposedRecipient.trim())
                throw new Error("Choose a supplier before reviewing.")
              // A resumed operation keeps the reference it was saved with,
              // including none for one saved before references were required.
              if (
                !lockedForRecovery &&
                invoiceReferenceProblem(invoiceReference)
              ) {
                setReferenceError(INVOICE_REFERENCE_MISSING)
                setError("")
                document.getElementById(referenceInputId)?.focus()
                return
              }
              setError("")
              setConfirmOpen(true)
            } catch (error) {
              setError(error.message)
            }
          }}
          className="space-y-5"
        >
          <label className="block space-y-2 text-sm font-medium text-[#2a4234]">
            Supplier
            <Input
              value={payeeId}
              onChange={(event) => {
                invalidateInvoiceProposal()
                setPayeeId(event.target.value)
              }}
              disabled={lockedForRecovery}
              placeholder="e.g. northwind_tools"
              autoComplete="off"
              spellCheck={false}
              className="h-11 rounded-lg border-[#b9c8bf] bg-white px-3 text-sm text-[#1d382b] placeholder:text-[#5f736a] focus-visible:border-[#58896b] focus-visible:ring-[#88ad91]/40"
              required={!lockedForRecovery}
            />
            <span className="block text-xs leading-5 font-normal text-[#46605a]">
              The name you gave when you approved this supplier.
            </span>
          </label>
          <div className="rounded-lg bg-[#f1f6ef] px-4 py-3 text-sm">
            <p className="font-medium text-[#2a4234]">Pays to</p>
            {approvedRecipient ? (
              <p className="mt-1 font-mono text-xs break-all text-[#1d382b]">
                {approvedRecipient}
              </p>
            ) : (
              <p className="mt-1 text-[#46605a]">
                {resolvedPayeeId
                  ? "This supplier is not approved in your vault yet. Approve it on the Suppliers tab."
                  : "The approved payout address appears here once you enter a supplier."}
              </p>
            )}
          </div>{" "}
          {payeeRecord && (
            <p
              className={
                payeeRecord.active
                  ? "flex items-center gap-1.5 text-xs font-medium text-[#386449]"
                  : "flex items-center gap-1.5 text-xs font-medium text-[#9a5d28]"
              }
            >
              {payeeRecord.active ? (
                <Check className="size-3.5" aria-hidden="true" />
              ) : (
                <CircleAlert className="size-3.5" aria-hidden="true" />
              )}
              {payeeRecord.active
                ? `Active on-chain payee Â· version ${payeeRecord.version}`
                : `This payee is inactive on-chain Â· recorded version ${payeeRecord.version}`}
            </p>
          )}
          {recipientChanged && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg bg-[#f8e5d7] px-4 py-3 text-sm text-[#6f4223]"
            >
              <CircleAlert
                className="mt-0.5 size-4 shrink-0"
                aria-hidden="true"
              />
              <p>
                <strong className="font-semibold">
                  The agent proposes a different address.
                </strong>{" "}
                <span className="font-mono text-xs break-all">
                  {proposedRecipient}
                </span>{" "}
                is not the approved address. The vault is expected to deny this
                payment.
              </p>
            </div>
          )}
          <InvoiceDropzone
            file={invoiceFile}
            characters={invoiceText.trim().length}
            disabled={lockedForRecovery || readingFile}
            busy={modelBusy}
            status={readStatus}
            scanned={invoiceScanned}
            proposalReady={modelJob?.status === "proposal-ready"}
            error={fileError}
            message={modelMessage}
            onFile={(file) => void attachInvoice(file)}
            onClear={clearInvoice}
            onRead={() => void extractInvoiceProposal()}
            pasteArea={
              <details className="rounded-lg border border-[#d5e0d7] px-4 py-3 text-sm">
                <summary className="cursor-pointer font-medium text-[#2a4234]">
                  {invoiceText.trim()
                    ? "View or edit the text we read"
                    : "Paste invoice text instead"}
                </summary>
                <label className="mt-3 block space-y-2 font-medium text-[#2a4234]">
                  Invoice text
                  <textarea
                    value={invoiceText}
                    onChange={(event) => {
                      invalidateInvoiceProposal()
                      // Emptying the text removes the invoice, and its
                      // reference with it.
                      if (!event.target.value.trim()) resetInvoiceReference()
                      setInvoiceText(event.target.value)
                      setInvoiceFile(null)
                      setInvoiceScanned(false)
                    }}
                    disabled={lockedForRecovery || modelBusy}
                    maxLength={MAX_INVOICE_DOCUMENT_CHARACTERS}
                    rows={5}
                    className="w-full rounded-lg border border-[#b9c8bf] bg-white p-3 text-sm leading-6 font-normal text-[#1d382b] focus-visible:border-[#58896b] focus-visible:ring-2 focus-visible:ring-[#88ad91]/40 focus-visible:outline-none"
                  />
                </label>
              </details>
            }
          />
          <label className="block max-w-xs space-y-2 text-sm font-medium text-[#2a4234]">
            {assetSymbolOf(chainConfig)
              ? `Amount (${assetSymbolOf(chainConfig)})`
              : "Amount"}
            <Input
              value={amount}
              onChange={(event) => setAmount(event.target.value)}
              disabled={lockedForRecovery}
              inputMode="decimal"
              placeholder="0.001"
              className="h-11 rounded-lg border-[#b9c8bf] bg-white px-3 font-mono text-sm text-[#1d382b] placeholder:text-[#5f736a] focus-visible:border-[#58896b] focus-visible:ring-[#88ad91]/40"
              required
            />
          </label>{" "}
          <label className="block space-y-2 text-sm font-medium text-[#2a4234]">
            What is this payment for?
            <Input
              value={purpose}
              onChange={(event) => setPurpose(event.target.value)}
              disabled={lockedForRecovery}
              maxLength={240}
              className="h-11 rounded-lg border-[#b9c8bf] bg-white px-3 text-sm text-[#1d382b] focus-visible:border-[#58896b] focus-visible:ring-[#88ad91]/40"
              required
            />
          </label>
          <div className="block max-w-sm space-y-2 text-sm font-medium text-[#2a4234]">
            <label htmlFor={referenceInputId} className="block">
              Invoice reference
            </label>
            <Input
              id={referenceInputId}
              value={invoiceReference}
              onChange={(event) => {
                setInvoiceReference(event.target.value)
                setReferenceError("")
              }}
              disabled={lockedForRecovery}
              maxLength={INVOICE_REFERENCE_MAX_LENGTH}
              placeholder="e.g. INV-0042"
              autoComplete="off"
              spellCheck={false}
              aria-required={!lockedForRecovery}
              aria-invalid={Boolean(referenceError)}
              aria-describedby={`${referenceInputId}-hint${referenceError ? ` ${referenceInputId}-error` : ""}`}
              className="h-11 rounded-lg border-[#b9c8bf] bg-white px-3 text-sm text-[#1d382b] placeholder:text-[#5f736a] focus-visible:border-[#58896b] focus-visible:ring-[#88ad91]/40"
            />
            {referenceError && (
              <span
                id={`${referenceInputId}-error`}
                role="alert"
                className="flex items-start gap-1.5 text-xs leading-5 font-medium text-[#9c4937]"
              >
                <CircleAlert
                  className="mt-0.5 size-3.5 shrink-0"
                  aria-hidden="true"
                />
                {referenceError}
              </span>
            )}
            <span
              id={`${referenceInputId}-hint`}
              className="block text-xs leading-5 font-normal text-[#46605a]"
            >
              The supplier&apos;s invoice number. Guardian refuses to pay the
              same invoice to this supplier twice.
            </span>
          </div>
          <details className="rounded-lg border border-[#d5e0d7] px-4 py-3 text-sm">
            <summary className="cursor-pointer font-medium text-[#2a4234]">
              Test a changed address (simulate an attack)
            </summary>
            <div className="mt-3 space-y-3">
              <p className="text-[#46605a]">
                By default the request goes to the approved address. Change it
                here to see the vault deny a payment to any other address.
              </p>
              <label className="block space-y-2 font-medium text-[#2a4234]">
                Address the agent proposes
                <Input
                  value={proposedRecipient}
                  onChange={(event) => setProposedRecipient(event.target.value)}
                  disabled={lockedForRecovery}
                  autoComplete="off"
                  spellCheck={false}
                  className="h-11 rounded-lg border-[#b9c8bf] bg-white px-3 font-mono text-xs text-[#1d382b] focus-visible:border-[#58896b] focus-visible:ring-[#88ad91]/40"
                />
              </label>
              <div className="flex flex-wrap items-center gap-2.5">
                <Button
                  type="button"
                  variant="outline"
                  className="h-10 rounded-lg border-[#b9c8bf] bg-white px-4 text-sm text-[#294b38] hover:bg-[#f1f7ef]"
                  onClick={() => setProposedRecipient(approvedRecipient)}
                  disabled={busy || !approvedRecipient || lockedForRecovery}
                >
                  Use the approved address
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  className="h-10 rounded-lg border-[#b9c8bf] bg-white px-4 text-sm text-[#294b38] hover:bg-[#f1f7ef]"
                  onClick={setChangedRecipient}
                  disabled={busy || !approvedRecipient || lockedForRecovery}
                >
                  Use a different address
                </Button>
              </div>
              {recipientChanged && (
                <p className="flex items-center gap-1.5 text-xs font-medium text-[#9c4937]">
                  <CircleAlert className="size-3.5" aria-hidden="true" />
                  This address differs from the approved one. The vault should
                  deny it.
                </p>
              )}
            </div>
          </details>{" "}
          <div className="flex flex-wrap items-center gap-2.5 border-t border-[#e7ede6] pt-5">
            <Button
              type="submit"
              disabled={busy || !draftLoaded || Boolean(operationFinal)}
              className="h-11 rounded-lg bg-[#1e4936] px-5 text-sm text-white hover:bg-[#153a2a]"
            >
              {busy
                ? "Submittingâ€¦"
                : lockedForRecovery
                  ? "Resume same operation"
                  : "Review payment"}
            </Button>
            {operationFinal && (
              <Button
                type="button"
                variant="outline"
                className="h-11 rounded-lg border-[#d7e2d7] px-4 text-sm"
                onClick={startNewPayment}
                disabled={busy}
              >
                Start a new payment
              </Button>
            )}
          </div>
        </form>

        <p className="mt-5 flex items-start gap-2.5 text-xs leading-5 text-[#718176]">
          <LockKeyhole
            className="mt-0.5 size-3.5 shrink-0 text-[#7d9987]"
            aria-hidden="true"
          />
          The vault checks its current policy before funds move. A confirmed
          transaction does not always mean a payment was made.
        </p>

        {error && (
          <p
            role="alert"
            className="mt-4 rounded-lg border border-[#f0d8d0] bg-[#fff5f1] p-4 text-sm text-[#8c4939]"
          >
            {error}
          </p>
        )}
        {operation && (
          <div className="mt-6 space-y-3 rounded-xl border border-[#dce8dc] bg-[#f4f8f1] p-5">
            <p className="text-xs font-medium text-[#6d8473]">
              Payment activity
            </p>
            <p
              className="text-base font-semibold text-[#254632]"
              aria-live="polite"
            >
              {statusCopy[operation.status] || operation.status}
            </p>
            <p className="font-mono text-xs break-all text-[#66737D]">
              Operation {operation.operationId}
            </p>
            {operation.reasonCode !== null &&
              operation.reasonCode !== undefined && (
                <p className="text-sm">
                  {reasonMeanings[operation.reasonCode] ||
                    `Decision reason code ${operation.reasonCode}`}
                </p>
              )}
            {operation.decisionPayeeVersion !== undefined && (
              <p className="text-sm">
                Signed payee version {operation.signedPayeeVersion} Â· version
                at decision {operation.decisionPayeeVersion}
              </p>
            )}
            {operation.settlementTransactionHash && (
              <p className="font-mono text-xs break-all">
                Payment transaction: {operation.settlementTransactionHash}{" "}
                <a
                  className="inline-flex items-center gap-1 font-sans font-medium text-[#35674b] underline underline-offset-2"
                  href={`/verify/decisions/${operation.settlementTransactionHash}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  Open public evidence
                  <ArrowUpRight className="size-3" aria-hidden="true" />
                </a>
              </p>
            )}
            {operation.transactionHash && (
              <p className="font-mono text-xs break-all">
                {operation.settlementTransactionHash
                  ? "Held request transaction: "
                  : "Transaction: "}
                {operation.transactionHash}{" "}
                <a
                  className="inline-flex items-center gap-1 font-sans font-medium text-[#35674b] underline underline-offset-2"
                  href={`/verify/decisions/${operation.transactionHash}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  Open public evidence
                  <ArrowUpRight className="size-3" aria-hidden="true" />
                </a>
              </p>
            )}
            {operation.replacementHash && (
              <p className="font-mono text-xs break-all text-[#8C302B]">
                Replacement transaction: {operation.replacementHash}
                {operation.status === "replaced" &&
                  " (different call; this payment was not confirmed)"}
              </p>
            )}
            {operation.typedData &&
              ["awaiting-agent-signature", "signing-requested"].includes(
                operation.status
              ) && (
                <div className="space-y-2 rounded-xl border border-[#dce5de] bg-[#f7faf6] p-3 text-sm leading-6">
                  <p className="font-medium text-[#36513f]">
                    Waiting for your agent to confirm this payment.
                  </p>
                  <p className="text-[#46605a]">
                    Nothing else is needed from you, and there is nothing to
                    copy. Your agent sees this payment in its list of waiting
                    payments and confirms it with its own key. It has 10
                    minutes; if it does not confirm, the request expires and no
                    money moves.
                  </p>
                  <details className="text-xs leading-5 text-[#46605a]">
                    <summary className="cursor-pointer font-medium text-[#36513f]">
                      For your agent&apos;s developer
                    </summary>
                    <p className="mt-2">
                      With <code>guardian-agent-mcp</code> 2.1 or later the
                      agent calls <code>list_pending_payments</code>, then{" "}
                      <code>confirm_pending_payment</code> with operation{" "}
                      <code>{operation.operationId}</code>. Without it, the
                      agent reads{" "}
                      <code>GET /api/v1/agent/pending-signatures</code>, signs
                      this EIP-712 intent with its own key (agent{" "}
                      {operation.agentId}) and sends{" "}
                      <code>{`{ "requestHash", "signature" }`}</code> to{" "}
                      <code>POST /api/v1/agent/payment-signatures</code>.
                      Guardian checks the signature against the vault&apos;s
                      only active mandate and relays it.
                    </p>
                    <pre className="mt-2 max-h-64 overflow-auto rounded-lg bg-white p-2 font-mono text-[11px] break-all whitespace-pre-wrap">
                      {JSON.stringify(operation.typedData, null, 2)}
                    </pre>
                  </details>
                </div>
              )}
            {operation.statusDetail && (
              <p className="text-xs leading-5 text-[#66737D]">
                {operation.statusDetail}
              </p>
            )}
            {operation.requestHash && (
              <p className="font-mono text-xs break-all">
                Signed request: {operation.requestHash}
              </p>
            )}
            {operation.movementSource && (
              <p className="text-sm">
                {movementCopy[operation.movementSource] ||
                  operation.movementSource}
              </p>
            )}
            {operation.status === "confirmed-denied" && (
              <p className="text-sm text-[#8C302B]">
                The chain confirmed the denial. This request did not transfer
                funds.
              </p>
            )}
            {operation.status === "submission-unknown" && (
              <p className="text-sm font-medium text-[#8C302B]">
                Stop here and reconcile this operation with the transaction
                sender before attempting another payment.
              </p>
            )}
          </div>
        )}
      </div>
      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent className="max-h-[90vh] overflow-y-auto rounded-2xl border-[#dce5de] bg-[#fffefa] p-6 shadow-[0_24px_80px_-24px_rgba(18,50,34,0.3)] sm:max-w-lg sm:p-7">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-xl font-semibold tracking-[-0.025em] text-[#1c3026]">
              Review this payment request
            </AlertDialogTitle>
            <AlertDialogDescription className="text-sm leading-6 text-[#67786c]">
              If allowed, the vault can transfer this exact amount to the
              proposed address. The contract evaluates its current policy when
              the request is mined.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <dl className="grid gap-4 rounded-xl border border-[#e3ebe0] bg-[#f5f8f2] p-4 text-sm">
            <div className="flex justify-between gap-4">
              <dt className="text-[#66737D]">Chain</dt>
              <dd className="font-mono">
                {chainConfig?.chainId ?? "Loadingâ€¦"}
              </dd>
            </div>
            <div className="space-y-1">
              <dt className="text-[#66737D]">Payee ID</dt>
              <dd className="font-mono text-xs break-all">{resolvedPayeeId}</dd>
            </div>
            <div className="space-y-1">
              <dt className="text-[#66737D]">Vault</dt>
              <dd className="font-mono text-xs break-all">
                {chainConfig?.vault || "Loadingâ€¦"}
              </dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-[#66737D]">Asset</dt>
              <dd className="min-w-0 text-right font-mono text-xs break-all">
                {chainConfig
                  ? `${chainConfig.symbol} Â· ${chainConfig.asset}`
                  : "Loadingâ€¦"}
              </dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-[#66737D]">Amount</dt>
              <dd className="font-mono">
                {amount} {chainConfig?.symbol || ""}
              </dd>
            </div>
            <div className="space-y-1">
              <dt className="text-[#66737D]">Proposed recipient</dt>
              <dd className="font-mono text-xs break-all">
                {proposedRecipient}
              </dd>
            </div>
            <div className="space-y-1">
              <dt className="text-[#66737D]">Purpose</dt>
              <dd className="break-words">{purpose}</dd>
            </div>
            <div className="space-y-1">
              <dt className="text-[#66737D]">Invoice reference</dt>
              <dd className="break-words">
                {invoiceReference.trim() ||
                  "None (saved before references were required)"}
              </dd>
            </div>
            {recipientChanged && (
              <div className="rounded-lg border border-[#f0d8d0] bg-[#fff5f1] p-3 text-xs leading-5 text-[#8c4939]">
                This address does not match the owner-approved destination. The
                vault should deny this request; it will still be submitted as a
                real transaction and use relayer gas.
              </div>
            )}
          </dl>
          <AlertDialogFooter>
            <AlertDialogCancel
              disabled={busy}
              className="h-10 rounded-lg border-[#d7e2d7] px-4 text-[#294b38]"
            >
              Back to payment
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={busy || !chainConfig}
              onClick={() => {
                setConfirmOpen(false)
                void submit()
              }}
              className={
                recipientChanged
                  ? "h-10 rounded-lg bg-[#a34d38] px-4 text-white hover:bg-[#873d2c]"
                  : "h-10 rounded-lg bg-[#1e4936] px-4 text-white hover:bg-[#153a2a]"
              }
            >
              {busy
                ? "Submittingâ€¦"
                : lockedForRecovery
                  ? "Resume same operation"
                  : "Confirm payment request"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}
