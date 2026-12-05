import { connection } from "next/server"
import { verifyPaymentReceipt } from "@/server/verification/receipt.mjs"
import reasonCodes from "@/shared/reason-codes.json" with { type: "json" }
import Link from "next/link"
import { ArrowLeft, CircleCheck, CircleX, Clock3 } from "lucide-react"
import { Badge } from "@/components/ui/badge"

export const runtime = "nodejs"

function displayReason(code) {
  return (
    reasonCodes.codes.find((item) => item.code === code)?.meaning ||
    "No denial reason was recorded."
  )
}

function EvidenceRow({ label, children }) {
  return (
    <div className="grid gap-1 border-b border-[#e8ece7] py-4 last:border-0 sm:grid-cols-[12rem_minmax(0,1fr)] sm:gap-4">
      <dt className="text-sm text-[#718077]">{label}</dt>
      <dd className="text-sm leading-6 font-medium break-all text-[#233a2d]">
        {children}
      </dd>
    </div>
  )
}

export default async function DecisionPage({ params }) {
  await connection()
  const { txHash } = await params
  const evidence = await verifyPaymentReceipt(txHash)
  const stateLabels = {
    "confirmed-executed": "Payment executed",
    "confirmed-denied": "Payment denied · no transfer",
    confirming: "Receipt found · confirmations pending",
    pending: "Transaction not found yet",
    dropped: "Transaction dropped from the configured RPC pool",
    replaced: "Transaction replaced by the relayer nonce",
    ambiguous: "Transaction evidence is ambiguous",
    reverted: "Transaction reverted · no decision event",
    orphaned: "Receipt is no longer canonical",
    "missing-context": "Decision context is missing",
    "ambiguous-context": "Decision context is ambiguous",
    unavailable: "Evidence unavailable",
    invalid: "Transaction not recognized",
  }
  const success = evidence.status === "confirmed-executed"
  const denied = evidence.status === "confirmed-denied"
  return (
    <main className="mx-auto max-w-5xl space-y-7 px-5 pt-10 pb-20 sm:px-8 sm:pt-14">
      <Link
        href="/verify"
        className="inline-flex items-center gap-2 text-sm font-medium text-[#61796a] hover:text-[#1f4933] focus-visible:outline-2 focus-visible:outline-offset-4"
      >
        <ArrowLeft aria-hidden="true" className="size-4" /> Back to verification
      </Link>
      <header className="overflow-hidden rounded-[1.5rem] bg-[#203c2e] p-6 text-[#f7faf4] sm:p-10">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="text-sm font-medium text-[#afc5ad]">
              Guardian payment record
            </p>
            <h1 className="mt-3 text-3xl font-medium tracking-[-0.035em] sm:text-4xl">
              Payment decision
            </h1>
          </div>
          <Badge
            className={`h-auto max-w-full rounded-full border-0 px-4 py-2 text-sm whitespace-normal ${success ? "bg-[#d4ead2] text-[#255337]" : denied ? "bg-[#f8e5d7] text-[#80502e]" : "bg-[#e7ede5] text-[#40564a]"}`}
          >
            {success ? <CircleCheck /> : denied ? <CircleX /> : <Clock3 />}
            {stateLabels[evidence.status] || evidence.status}
          </Badge>
        </div>
        <p className="mt-7 text-xs text-[#adc2b1]">Transaction hash</p>
        <p className="mt-2 font-mono text-xs leading-6 break-all text-[#eef6ea]">
          {txHash}
        </p>
      </header>
      {evidence.error && (
        <p role="status" className="text-sm text-[#66737D]">
          {evidence.error}
        </p>
      )}
      {evidence.statusDetail && (
        <section className="rounded-xl border bg-[#F7F8F6] p-5 text-sm leading-6 text-[#44515B]">
          <p>{evidence.statusDetail}</p>
          <p className="mt-2 text-xs text-[#66737D]">
            Status source: {evidence.source || "configured chain RPC"}. A
            dropped status means this configured RPC no longer tracks the
            transaction; it does not prove every network peer discarded it.
          </p>
        </section>
      )}
      {evidence.replacementHash && (
        <p className="rounded-lg border p-4 text-sm break-all">
          Replacement transaction:{" "}
          <span className="font-mono">{evidence.replacementHash}</span>
        </p>
      )}
      {evidence.intent && (
        <section className="rounded-2xl border border-[#e2e9e0] bg-white p-5 shadow-[0_12px_40px_rgba(31,55,39,0.04)] sm:p-8">
          <h2 className="text-xl font-medium tracking-[-0.025em] text-[#213a2d]">
            Signed proposal
          </h2>
          <p className="mt-1 text-sm leading-6 text-[#758378]">
            The request submitted for this payment.
          </p>
          <dl className="mt-2">
            <EvidenceRow label="Amount (base units)">
              {evidence.intent.amount}
            </EvidenceRow>
            <EvidenceRow label="Proposed recipient">
              <span className="font-mono">
                {evidence.intent.proposedRecipient}
              </span>
            </EvidenceRow>
            <EvidenceRow label="Payee ID">
              <span className="font-mono">{evidence.intent.payeeId}</span>
            </EvidenceRow>
            <EvidenceRow label="Payee version">
              {evidence.intent.payeeVersion}
            </EvidenceRow>
            <EvidenceRow label="Agent mandate">
              {evidence.intent.agentId}
            </EvidenceRow>
            <EvidenceRow label="Purpose commitment">
              <span className="font-mono">{evidence.intent.purposeHash}</span>
            </EvidenceRow>
          </dl>
        </section>
      )}
      {evidence.decisionContext && (
        <section className="rounded-2xl border border-[#e2e9e0] bg-white p-5 shadow-[0_12px_40px_rgba(31,55,39,0.04)] sm:p-8">
          <h2 className="text-xl font-medium tracking-[-0.025em] text-[#213a2d]">
            Decision-time contract context
          </h2>
          <p className="mt-1 text-sm leading-6 text-[#758378]">
            The policy and payee state recorded with this decision.
          </p>
          <dl className="mt-2">
            <EvidenceRow label="Outcome">{evidence.decision}</EvidenceRow>
            <EvidenceRow label="Denial reason">
              {denied
                ? displayReason(evidence.reasonCode)
                : "No denial reason."}
            </EvidenceRow>
            <EvidenceRow label="Recorded payout">
              <span className="font-mono">
                {evidence.decisionContext.recordedPayout}
              </span>
            </EvidenceRow>
            <EvidenceRow label="Payee version at decision">
              {evidence.decisionContext.payeeVersion}
            </EvidenceRow>
            <EvidenceRow label="Payee active at decision">
              {String(evidence.decisionContext.payeeActive)}
            </EvidenceRow>
            <EvidenceRow label="Policy version">
              {evidence.decisionContext.policyVersion}
            </EvidenceRow>
          </dl>
        </section>
      )}
      {evidence.transaction && (
        <section className="rounded-2xl border border-[#e2e9e0] bg-white p-5 shadow-[0_12px_40px_rgba(31,55,39,0.04)] sm:p-8">
          <h2 className="text-xl font-medium tracking-[-0.025em] text-[#213a2d]">
            Canonical transaction
          </h2>
          <dl className="mt-2">
            <EvidenceRow label="Block">
              {evidence.transaction.blockNumber} ·{" "}
              {evidence.transaction.blockHash}
            </EvidenceRow>
            <EvidenceRow label="Transaction index">
              {evidence.transaction.transactionIndex}
            </EvidenceRow>
            <EvidenceRow label="Decision log index">
              {evidence.transaction.decisionLogIndex}
            </EvidenceRow>
            <EvidenceRow label="Confirmations">
              {evidence.transaction.confirmations} /{" "}
              {evidence.transaction.requiredConfirmations}
            </EvidenceRow>
            <EvidenceRow label="Transaction sender">
              <span className="font-mono">{evidence.transaction.from}</span>
            </EvidenceRow>
          </dl>
        </section>
      )}
      {evidence.current && (
        <section className="rounded-2xl border border-[#e2e9e0] bg-white p-5 shadow-[0_12px_40px_rgba(31,55,39,0.04)] sm:p-8">
          <h2 className="text-xl font-medium tracking-[-0.025em] text-[#213a2d]">
            Current authorization
          </h2>
          <p className="mt-1 text-sm leading-6 text-[#758378]">
            The latest available chain state may differ from the decision above.
          </p>
          <dl className="mt-2">
            <EvidenceRow label="Mandate">
              {evidence.current.authorization}
            </EvidenceRow>
            <EvidenceRow label="Vault frozen">
              {String(evidence.current.frozen)}
            </EvidenceRow>
            <EvidenceRow label="Current policy version">
              {evidence.current.policyVersion}
            </EvidenceRow>
            <EvidenceRow label="Payee currently active">
              {String(evidence.current.payee.active)}
            </EvidenceRow>
            <EvidenceRow label="Current payout">
              <span className="font-mono">
                {evidence.current.payee.payoutAddress}
              </span>
            </EvidenceRow>
            <EvidenceRow label="Current state block">
              {evidence.current.source.blockNumber} ·{" "}
              {evidence.current.source.blockHash}
            </EvidenceRow>
          </dl>
        </section>
      )}
      {evidence.currentUnavailable && (
        <section className="rounded-2xl border border-[#e2e9e0] bg-white p-5 sm:p-8">
          <h2 className="text-xl font-medium text-[#213a2d]">
            Current authorization unavailable
          </h2>
          <p className="mt-2 text-sm text-[#66737D]">
            The latest mandate and payee state could not be read. The decision
            above reflects its recorded transaction.
          </p>
        </section>
      )}
      {evidence.movement && (
        <section className="rounded-2xl border border-[#e2e9e0] bg-[#eef4ec] p-5 sm:p-8">
          <h2 className="text-xl font-medium tracking-[-0.025em] text-[#213a2d]">
            Asset movement evidence
          </h2>
          <p className="mt-2 text-sm text-[#66737D]">
            Source: {evidence.movement.source}
          </p>
          <p className="mt-1 text-sm">
            {evidence.movement.verified
              ? "Transaction-specific evidence verified."
              : "The decision is confirmed; exact movement is not verified by available evidence."}
          </p>
        </section>
      )}
      <p className="text-xs leading-5 text-[#66737D]">
        Purpose text and personal invoice contents are not published. This
        verifier shows the signed purpose commitment and chain evidence only.
      </p>
    </main>
  )
}
