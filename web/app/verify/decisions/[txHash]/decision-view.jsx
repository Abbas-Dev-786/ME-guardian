import { describeReason } from "@/shared/reason-codes.mjs"
import demoExamples from "@/shared/demo-examples.json" with { type: "json" }
import { CircleCheck, CircleX, Clock3 } from "lucide-react"
import Link from "next/link"
import { Badge } from "@/components/ui/badge"
import { HexValue } from "@/app/verify/hex-value"

const stateLabels = {
  "confirmed-executed": "Payment executed",
  "confirmed-denied": "Payment denied",
  held: "Held for owner review",
  confirming: "Waiting for confirmations",
  pending: "Transaction not found yet",
  dropped: "Transaction no longer found in the RPC pool",
  replaced: "Transaction replaced",
  ambiguous: "Conflicting transaction evidence",
  reverted: "Transaction reverted",
  orphaned: "Receipt is no longer on the confirmed chain",
  "missing-context": "Decision context is missing",
  "ambiguous-context": "Decision context is ambiguous",
  unavailable: "Evidence unavailable",
  invalid: "Transaction not recognized",
}

function displayAmount(intent) {
  if (
    intent.asset?.toLowerCase() !== "0x0000000000000000000000000000000000000000"
  )
    return `${intent.amount} base units`
  const amount = BigInt(intent.amount)
  const whole = amount / 10n ** 18n
  const fraction = (amount % 10n ** 18n)
    .toString()
    .padStart(18, "0")
    .replace(/0+$/, "")
  return `${whole}${fraction ? `.${fraction}` : ""} native asset`
}

function formatCount(value) {
  try {
    return BigInt(value).toLocaleString("en-US")
  } catch {
    return String(value)
  }
}

function displayReason(code) {
  const { label, meaning } = describeReason(code)
  return (
    <>
      {label && (
        <span className="mr-2 font-mono text-xs font-semibold">{label}</span>
      )}
      {meaning}
    </>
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

// Renders a payment decision from either the server read or the browser
// fallback. Both produce the same `evidence` shape.
export function DecisionView({ txHash, evidence, notice }) {
  const success = evidence.status === "confirmed-executed"
  const denied = evidence.status === "confirmed-denied"
  const held = evidence.status === "held"
  const isDemoTransaction = demoExamples.scenarios.some(
    (scenario) => scenario.txHash.toLowerCase() === String(txHash).toLowerCase()
  )
  return (
    <>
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
        {(success || denied || held) && (
          <div className="mt-6 max-w-2xl space-y-2 text-sm leading-6 text-[#dceadd]">
            <p>
              {denied
                ? "The vault rejected this request. No funds were transferred by it."
                : held
                  ? "The vault stored this request for owner review. No funds moved in this transaction and daily spend was not reserved. If the owner approves it, the payment runs in a separate finalization transaction, which has its own record."
                  : "The vault recorded this payment as executed."}
            </p>
          </div>
        )}
        <p className="mt-7 text-xs text-[#adc2b1]">Transaction hash</p>
        <p className="mt-2 text-xs leading-6 text-[#eef6ea]">
          <HexValue value={txHash} />
        </p>
      </header>
      {notice}
      {held && evidence.settlement?.transactionHash && (
        <section className="rounded-xl border border-[#cfe0cb] bg-[#f3f8f0] p-5 text-sm leading-6 text-[#314b36]">
          <h2 className="font-semibold">Later payment settlement</h2>
          <p className="mt-1">
            A separate transaction later finalized this held request. Verify its
            receipt and transfer evidence independently.
          </p>
          <Link
            className="mt-3 inline-block font-mono text-xs break-all underline underline-offset-2"
            href={`/verify/decisions/${evidence.settlement.transactionHash}`}
          >
            View settlement {evidence.settlement.transactionHash}
          </Link>
        </section>
      )}
      {evidence.readSource === "backup" && (
        <p role="status" className="text-sm text-[#66737D]">
          Read from the backup network because the primary reader is
          unavailable.
        </p>
      )}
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
            What was requested
          </h2>
          <p className="mt-1 text-sm leading-6 text-[#758378]">
            These are the details signed by the agent before the vault made its
            decision.
          </p>
          <dl className="mt-2">
            <EvidenceRow label="Amount">
              {displayAmount(evidence.intent)}{" "}
              <span className="font-normal text-[#718077]">
                {evidence.intent.asset.toLowerCase() ===
                "0x0000000000000000000000000000000000000000"
                  ? `(${evidence.intent.amount} base units)`
                  : "(the smallest unit of the asset)"}
              </span>
            </EvidenceRow>
            <EvidenceRow label="Proposed recipient">
              <HexValue value={evidence.intent.proposedRecipient} />
            </EvidenceRow>
            <EvidenceRow label="Payee ID">
              <HexValue value={evidence.intent.payeeId} />
            </EvidenceRow>
            <EvidenceRow label="Payee version">
              {evidence.intent.payeeVersion}
            </EvidenceRow>
            <EvidenceRow label="Agent mandate">
              {evidence.intent.agentId}
            </EvidenceRow>
            <EvidenceRow label="Purpose commitment">
              <HexValue value={evidence.intent.purposeHash} />
            </EvidenceRow>
          </dl>
        </section>
      )}
      {evidence.decisionContext && (
        <section className="rounded-2xl border border-[#e2e9e0] bg-white p-5 shadow-[0_12px_40px_rgba(31,55,39,0.04)] sm:p-8">
          <h2 className="text-xl font-medium tracking-[-0.025em] text-[#213a2d]">
            What the vault checked
          </h2>
          <p className="mt-1 text-sm leading-6 text-[#758378]">
            These details were recorded when the vault processed this request.
          </p>
          <dl className="mt-2">
            <EvidenceRow label="Outcome">
              {success ? "Executed" : denied ? "Denied" : evidence.decision}
            </EvidenceRow>
            {denied && (
              <EvidenceRow label="Denial reason">
                {displayReason(evidence.reasonCode)}
              </EvidenceRow>
            )}
            <EvidenceRow label="Recorded payout">
              <HexValue value={evidence.decisionContext.recordedPayout} />
            </EvidenceRow>
            <EvidenceRow label="Payee version at decision">
              {evidence.decisionContext.payeeVersion}
            </EvidenceRow>
            <EvidenceRow label="Payee active at decision">
              {evidence.decisionContext.payeeActive ? "Yes" : "No"}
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
            Transaction details
          </h2>
          <dl className="mt-2">
            <EvidenceRow label="Block">
              {evidence.transaction.blockNumber} ·{" "}
              <HexValue value={evidence.transaction.blockHash} />
            </EvidenceRow>
            <EvidenceRow label="Transaction index">
              {evidence.transaction.transactionIndex}
            </EvidenceRow>
            <EvidenceRow label="Decision log index">
              {evidence.transaction.decisionLogIndex}
            </EvidenceRow>
            <EvidenceRow label="Confirmations">
              {formatCount(evidence.transaction.confirmations)} (
              {formatCount(evidence.transaction.requiredConfirmations)}{" "}
              required)
            </EvidenceRow>
            <EvidenceRow label="Transaction sender">
              <HexValue value={evidence.transaction.from} />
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
          {evidence.current.authorization !== "Active" && (
            <p className="mt-3 rounded-xl bg-[#f3f7f1] px-4 py-3 text-sm leading-6 text-[#496251]">
              Mandate {evidence.intent?.agentId ?? ""} is{" "}
              {String(evidence.current.authorization).toLowerCase()} now. That
              does not change the decision above. It only stops this mandate
              from authorizing new payments.{" "}
              {isDemoTransaction
                ? "In the recorded demo this mandate was revoked on purpose, and a replacement mandate is active. "
                : "If the owner replaced this mandate, the replacement has a new number. "}
              See{" "}
              <Link
                href="/verify"
                className="font-medium underline underline-offset-4"
              >
                the current agent status
              </Link>
              .
            </p>
          )}
          <dl className="mt-2">
            <EvidenceRow label="Mandate">
              {evidence.current.authorization}
            </EvidenceRow>
            <EvidenceRow label="Vault frozen">
              {evidence.current.frozen ? "Yes" : "No"}
            </EvidenceRow>
            <EvidenceRow label="Current policy version">
              {evidence.current.policyVersion}
            </EvidenceRow>
            <EvidenceRow label="Payee currently active">
              {evidence.current.payee.active ? "Yes" : "No"}
            </EvidenceRow>
            <EvidenceRow label="Current payout">
              <HexValue value={evidence.current.payee.payoutAddress} />
            </EvidenceRow>
            <EvidenceRow label="Current state block">
              {evidence.current.source.blockNumber} ·{" "}
              <HexValue value={evidence.current.source.blockHash} />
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
            Evidence of funds moving
          </h2>
          <p className="mt-2 text-sm text-[#66737D]">
            {evidence.movement.source === "confirmed-denial-no-transfer"
              ? "The vault recorded a denial for this request."
              : evidence.movement.source === "confirmed-held-no-transfer"
                ? "The vault held this request for owner review. This transaction transferred no funds."
                : evidence.movement.source === "native-transaction-trace"
                  ? "The transaction trace matches the payment."
                  : evidence.movement.source === "token-transfer-log"
                    ? "A token transfer recorded in this transaction matches the payment."
                    : evidence.intent?.asset?.toLowerCase() ===
                        "0x0000000000000000000000000000000000000000"
                      ? "The vault emitted a confirmed PaymentExecuted event for this payment. The ME RPC does not return transaction traces for native MEC, so this page cannot trace the transfer itself."
                      : "The vault emitted a confirmed PaymentExecuted event for this payment. The available transaction data did not independently trace the transfer."}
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
    </>
  )
}
