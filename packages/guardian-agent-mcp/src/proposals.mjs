import { createHash } from "node:crypto";
import { mkdir, readFile, rename } from "node:fs/promises";
import path from "node:path";
import { parseUnits } from "viem";
import { writeFileAtomic } from "./secret-store.mjs";

// Saved payment proposals, per Guardian origin and vault.
//
// A proposal is what `prepare_proposal` returned: a suggestion that moves no
// funds. It is kept so that "pay that invoice" later resolves to exactly the
// reviewed fields, and so the payment's operation ID is written to disk BEFORE
// the payment is submitted. After a timeout, a crash or a restart, the same
// operation is checked instead of a new payment being created.
//
// The file is non-secret (no agent key, no credential, no token) and is
// written atomically with mode 0600. Reading it never starts a payment.

export const PROPOSAL_STATES = ["proposed", "reviewed", "submitted", "final"];
const FILE_VERSION = 1;
const MAX_ENTRIES = 50;
const MAX_FILE_BYTES = 512 * 1024;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HASH32 = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const AMOUNT = /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/;
const CREDENTIAL = /gak_[A-Za-z0-9_-]{8,}/;

const text = (value, max) =>
  typeof value === "string" && value.length <= max ? value : null;

function freeText(value, max) {
  const out = text(value, max);
  if (out !== null && CREDENTIAL.test(out))
    throw new Error("A proposal must not contain a credential");
  return out;
}

// Keeps only known, well-formed fields. Anything else (including any key or
// token a caller might pass by mistake) is dropped.
export function cleanEntry(raw) {
  if (!raw || typeof raw !== "object") throw new Error("Invalid proposal");
  const proposalId = String(raw.proposalId ?? "").toLowerCase();
  if (!UUID.test(proposalId)) throw new Error("Invalid proposal ID");
  const issues = Array.isArray(raw.issues)
    ? raw.issues
        .slice(0, 20)
        .map((issue) => freeText(String(issue), 300))
        .filter(Boolean)
    : [];
  const operationId =
    typeof raw.operationId === "string" &&
    UUID.test(raw.operationId.toLowerCase())
      ? raw.operationId.toLowerCase()
      : null;
  const paymentOperationId =
    typeof raw.paymentOperationId === "string" &&
    UUID.test(raw.paymentOperationId.toLowerCase())
      ? raw.paymentOperationId.toLowerCase()
      : null;
  return {
    proposalId,
    operationId,
    supplierDisplayId:
      typeof raw.supplierDisplayId === "string" &&
      HASH32.test(raw.supplierDisplayId)
        ? raw.supplierDisplayId.toLowerCase()
        : null,
    recipient:
      typeof raw.recipient === "string" && ADDRESS.test(raw.recipient)
        ? raw.recipient
        : null,
    amount: freeText(raw.amount === undefined ? null : String(raw.amount), 80),
    asset: freeText(raw.asset ?? null, 32),
    purpose: freeText(raw.purpose ?? null, 240),
    invoiceReference: freeText(raw.invoiceReference ?? null, 128),
    issues,
    createdAt: text(raw.createdAt, 40) ?? new Date().toISOString(),
    state: PROPOSAL_STATES.includes(raw.state) ? raw.state : "proposed",
    paymentOperationId,
  };
}

export function createProposalStore({
  dir,
  origin,
  vault,
  now = Date.now,
} = {}) {
  const key = createHash("sha256")
    .update(`${origin ?? ""}\n${String(vault ?? "").toLowerCase()}`)
    .digest("hex")
    .slice(0, 32);
  const file = dir ? path.join(dir, `proposals-${key}.json`) : null;
  let memory = [];
  let queue = Promise.resolve();

  async function load() {
    if (!file) return memory.map((entry) => ({ ...entry }));
    let raw;
    try {
      raw = await readFile(file, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return [];
      throw error;
    }
    try {
      if (raw.length > MAX_FILE_BYTES) throw new Error("too large");
      const data = JSON.parse(raw);
      if (data?.version !== FILE_VERSION || !Array.isArray(data.proposals))
        throw new Error("bad shape");
      // A file for another origin or vault is never used.
      if (
        data.origin !== origin ||
        String(data.vault).toLowerCase() !== String(vault).toLowerCase()
      )
        throw new Error("wrong scope");
      return data.proposals.map(cleanEntry);
    } catch {
      // Keep the unreadable file for inspection; start empty.
      await rename(file, `${file}.corrupt-${now()}`).catch(() => {});
      return [];
    }
  }

  async function persist(entries) {
    const kept = entries.slice(-MAX_ENTRIES);
    if (!file) {
      memory = kept;
      return;
    }
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFileAtomic(
      file,
      `${JSON.stringify({ version: FILE_VERSION, origin, vault, proposals: kept }, null, 2)}\n`,
    );
  }

  // Operations are serialized in this process; the write itself is atomic.
  const run = (task) => {
    const next = queue.then(task, task);
    queue = next.catch(() => {});
    return next;
  };

  return {
    persistent: Boolean(file),
    list: () => run(load),
    get: (proposalId) =>
      run(async () => {
        const id = String(proposalId).toLowerCase();
        return (await load()).find((entry) => entry.proposalId === id) ?? null;
      }),
    // Adds a proposal. An existing proposal keeps its state and operation.
    save: (raw) =>
      run(async () => {
        const entry = cleanEntry(raw);
        const entries = await load();
        const at = entries.findIndex(
          (item) => item.proposalId === entry.proposalId,
        );
        if (at >= 0) return entries[at];
        entries.push(entry);
        await persist(entries);
        return entry;
      }),
    update: (proposalId, patch) =>
      run(async () => {
        const id = String(proposalId).toLowerCase();
        const entries = await load();
        const at = entries.findIndex((item) => item.proposalId === id);
        if (at < 0) return null;
        entries[at] = cleanEntry({ ...entries[at], ...patch, proposalId: id });
        await persist(entries);
        return entries[at];
      }),
  };
}

// ---- proposal from a prepare_proposal result ---------------------------------

const asIssues = (value) =>
  Array.isArray(value)
    ? value.map((item) =>
        typeof item === "string"
          ? item
          : (item?.message ?? item?.code ?? "issue"),
      )
    : [];

export function entryFromJob(
  job,
  { supplierDisplayId, currencyLabel, now = Date.now } = {},
) {
  const proposal = job?.proposal;
  if (!job?.jobId || job.status !== "proposal-ready" || !proposal) return null;
  const issues = [...asIssues(proposal.issues), ...asIssues(proposal.warnings)];
  const supplier = supplierDisplayId ?? proposal.payeeId ?? null;
  if (
    supplierDisplayId &&
    proposal.payeeId &&
    String(proposal.payeeId).toLowerCase() !==
      String(supplierDisplayId).toLowerCase()
  )
    issues.push(
      "The proposal names a different supplier ID than the one expected",
    );
  if (proposal.kind === "refusal")
    issues.push(
      "The model refused this invoice. It will not be paid; ask the owner to review it",
    );
  else if (!proposal.proposedRecipient || proposal.amount == null)
    issues.push("The proposal is missing a recipient or an amount");
  return {
    proposalId: job.jobId,
    operationId: job.operationId ?? null,
    supplierDisplayId: supplier,
    recipient: proposal.proposedRecipient ?? null,
    amount: proposal.amount == null ? null : String(proposal.amount),
    asset: currencyLabel ?? proposal.currencyLabel ?? "MEC",
    purpose: proposal.purpose ?? null,
    invoiceReference: proposal.invoiceReference ?? null,
    issues,
    createdAt: new Date(now()).toISOString(),
    state: "proposed",
    paymentOperationId: null,
  };
}

// ---- review before paying ------------------------------------------------------

const reason = (code, message) => ({ code, message });

// Checks a saved proposal against what the vault and supplier say now. Returns
// reasons the proposal must go to a person; an empty list means it may be
// submitted (the vault still decides on chain).
export function reviewProposal({ entry, summary, supplier }) {
  const reasons = [];
  if (entry.issues?.length)
    reasons.push(
      reason(
        "issues_present",
        `The proposal has unresolved issues: ${entry.issues.join("; ")}`,
      ),
    );
  if (!entry.invoiceReference || !entry.invoiceReference.trim())
    reasons.push(
      reason(
        "invoice_reference_missing",
        "The proposal has no invoice reference.",
      ),
    );
  if (!entry.purpose)
    reasons.push(reason("purpose_missing", "The proposal has no purpose."));
  if (!entry.supplierDisplayId)
    reasons.push(
      reason("supplier_missing", "The proposal has no supplier ID."),
    );
  if (!entry.recipient)
    reasons.push(
      reason("recipient_missing", "The proposal has no recipient address."),
    );

  const decimals = Number(summary?.asset?.decimals);
  let wei = null;
  if (typeof entry.amount !== "string" || !AMOUNT.test(entry.amount)) {
    reasons.push(
      reason(
        "amount_invalid",
        "The amount is missing, negative or not a plain decimal number.",
      ),
    );
  } else if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    reasons.push(
      reason("asset_unknown", "The vault's asset could not be read."),
    );
  } else {
    try {
      if ((entry.amount.split(".")[1] ?? "").length > decimals)
        throw new Error("too many decimals");
      wei = parseUnits(entry.amount, decimals);
      if (wei <= 0n)
        reasons.push(
          reason(
            "amount_not_positive",
            "The amount must be greater than zero.",
          ),
        );
    } catch {
      reasons.push(reason("amount_invalid", "The amount is not valid."));
    }
  }
  if (
    summary?.asset?.symbol &&
    entry.asset &&
    String(entry.asset).toLowerCase() !==
      String(summary.asset.symbol).toLowerCase()
  )
    reasons.push(
      reason(
        "asset_mismatch",
        `The proposal is in ${entry.asset} but the vault pays ${summary.asset.symbol}.`,
      ),
    );

  if (!supplier || supplier.known !== true || supplier.status !== "active")
    reasons.push(
      reason(
        "supplier_not_approved",
        "The supplier is not an active approved supplier.",
      ),
    );
  else if (
    !supplier.approvedAddress ||
    !entry.recipient ||
    supplier.approvedAddress.toLowerCase() !== entry.recipient.toLowerCase()
  )
    reasons.push(
      reason(
        "recipient_mismatch",
        `The recipient is not the supplier's approved address${supplier.approvedAddress ? ` (${supplier.approvedAddress})` : ""}.`,
      ),
    );

  if (summary?.frozen === true)
    reasons.push(reason("vault_frozen", "The vault is frozen."));
  if (
    summary?.mandate &&
    summary.mandate.status &&
    summary.mandate.status !== "active"
  )
    reasons.push(
      reason("mandate_inactive", "The agent's mandate is not active."),
    );

  if (wei !== null && wei > 0n) {
    const big = (value) => {
      try {
        return typeof value === "string" && /^[0-9]+$/.test(value)
          ? BigInt(value)
          : null;
      } catch {
        return null;
      }
    };
    const perPayment = big(summary?.perPaymentCap);
    const daily = big(summary?.dailyCap);
    const spent = big(summary?.spentToday) ?? 0n;
    const balance = big(summary?.balance);
    if (perPayment === null)
      reasons.push(
        reason("caps_unavailable", "The per-payment cap could not be read."),
      );
    else if (wei > perPayment)
      reasons.push(
        reason(
          "over_per_payment_cap",
          "The amount is over the per-payment cap.",
        ),
      );
    if (daily !== null && spent + wei > daily)
      reasons.push(
        reason("over_daily_cap", "The amount would go over today's cap."),
      );
    if (balance !== null && wei > balance)
      reasons.push(
        reason("insufficient_balance", "The vault balance is too low."),
      );
  }
  return reasons;
}

// ---- outcome of a payment ------------------------------------------------------

const DECLINED = new Set(["held-declined"]);
const EXPIRED = new Set([
  "held-expired",
  "held-expired-unclosed",
  "expired-unsigned",
  "expired-signed",
]);
const UNKNOWN = new Set([
  "reverted",
  "replaced",
  "dropped",
  "orphaned",
  "ambiguous",
  "failed",
  "cancelled",
  "submission-unknown",
]);

// Names what happened to a payment and what to do next. `origin` builds the
// owner and verifier links.
export function classifyPayment(payment, { origin } = {}) {
  const status = payment?.status;
  const base = origin ? origin.replace(/\/+$/, "") : null;
  const hash = payment?.settlementTransactionHash ?? payment?.transactionHash;
  if (status === "confirmed-executed")
    return {
      outcome: "confirmed",
      final: true,
      fundsMoved: true,
      ...(base && hash
        ? { verifierUrl: `${base}/verify/decisions/${hash}` }
        : {}),
      message: "The vault paid the supplier.",
    };
  if (status === "held")
    return {
      outcome: "held",
      final: false,
      fundsMoved: false,
      ...(base ? { ownerReviewUrl: `${base}/owner` } : {}),
      message:
        "The amount needs the owner's review. No funds moved yet. Ask the owner to open the review link and approve or decline, then check payment_status.",
    };
  if (status === "confirmed-denied")
    return {
      outcome: "denied",
      final: true,
      fundsMoved: false,
      message: `The vault refused the payment${payment.reasonCode !== undefined ? ` (reason code ${payment.reasonCode})` : ""}. No funds moved.`,
    };
  if (DECLINED.has(status))
    return {
      outcome: "declined",
      final: true,
      fundsMoved: false,
      message: "The owner declined the held payment. No funds moved.",
    };
  if (EXPIRED.has(status))
    return {
      outcome: "expired",
      final: true,
      fundsMoved: false,
      message: "The payment expired before it could pay. No funds moved.",
    };
  if (UNKNOWN.has(status))
    return {
      outcome: "unknown",
      final: false,
      message:
        "The outcome needs reconciliation. Do not assume the payment did or did not happen, and do not start a new payment. Check payment_status again later.",
    };
  return {
    outcome: "pending",
    final: false,
    message:
      "The payment is still in progress. Check payment_status with this operation ID.",
  };
}
