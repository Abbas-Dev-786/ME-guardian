import { getAddress, isAddress, parseUnits, zeroAddress } from "viem";
import { agentRequestMessage } from "./request-message.mjs";

// Client for the Guardian agent API v1. The agent key never leaves `account`
// (a viem account, a hardware wallet adapter, or any object with `address`,
// `signMessage` and `signTypedData`). The credential identifies the vault and
// agent to Guardian; the key's signatures authorise each payment.
//
//   const agent = createGuardianAgent({ baseUrl, vault, credential, account })
//   const paid = await agent.requestPayment({ payeeId, proposedRecipient, amount, purpose })
//   const status = await agent.waitForPayment(paid.operationId)

export const API_PATH = "/api/v1/agent";

export class GuardianApiError extends Error {
  constructor(message, status, code, details) {
    super(message);
    this.name = "GuardianApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const FINAL = new Set([
  "confirmed-executed",
  "confirmed-denied",
  "held",
  "reverted",
  "replaced",
  "dropped",
  "orphaned",
  "ambiguous",
  "failed",
  "cancelled",
]);
export const isFinalStatus = (status) => FINAL.has(status);

function checkBaseUrl(baseUrl) {
  const url = new URL(baseUrl);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(local && url.protocol === "http:"))
    throw new Error("Guardian URL must use https");
  return url.origin;
}

function intentFromTypedData(message) {
  const intent = { ...message };
  for (const key of [
    "agentId",
    "payeeVersion",
    "amount",
    "nonce",
    "deadline",
    "policyVersion",
  ])
    intent[key] = BigInt(intent[key]);
  return intent;
}

// Refuses to sign an intent that differs from what the agent asked for.
function checkIntent({
  typedData,
  vault,
  chainId,
  account,
  proposal,
  decimals,
}) {
  const { domain } = typedData;
  const intent = intentFromTypedData(typedData.message);
  const problems = [];
  if (domain.name !== "GuardianVault" || domain.version !== "1")
    problems.push("domain");
  if (Number(domain.chainId) !== Number(chainId)) problems.push("chain");
  if (getAddress(domain.verifyingContract) !== getAddress(vault))
    problems.push("vault");
  if (typedData.primaryType !== "PaymentIntent") problems.push("type");
  if (getAddress(intent.agentSigner) !== getAddress(account.address))
    problems.push("agent key");
  if (intent.payeeId.toLowerCase() !== proposal.payeeId.toLowerCase())
    problems.push("payee");
  if (
    getAddress(intent.proposedRecipient) !==
    getAddress(proposal.proposedRecipient)
  )
    problems.push("recipient");
  if (
    getAddress(intent.asset) === zeroAddress &&
    intent.amount !== parseUnits(proposal.amount, decimals)
  )
    problems.push("amount");
  if (problems.length)
    throw new Error(
      `Guardian returned an intent that differs from the request (${problems.join(", ")}); not signing it`,
    );
  return intent;
}

export function createGuardianAgent({
  baseUrl,
  vault,
  credential,
  account,
  chainId = 400,
  decimals = 18,
  fetcher = fetch,
  now = () => Math.floor(Date.now() / 1000),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const origin = checkBaseUrl(baseUrl);
  if (!isAddress(vault || "", { strict: false }))
    throw new Error("A vault address is required");
  if (!/^gak_[A-Za-z0-9_-]{43}$/.test(credential || ""))
    throw new Error("An agent credential (gak_...) is required");
  const vaultAddress = getAddress(vault);

  async function call(method, path, body) {
    const response = await fetcher(`${origin}${API_PATH}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${credential}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok)
      throw new GuardianApiError(
        result.error || `Guardian returned ${response.status}`,
        response.status,
        result.code || "error",
        result,
      );
    return result;
  }

  async function requestPayment(input) {
    if (!account) throw new Error("An agent account is required to pay");
    const proposal = {
      operationId: (input.operationId || crypto.randomUUID()).toLowerCase(),
      payeeId: input.payeeId,
      proposedRecipient: input.proposedRecipient,
      amount: String(input.amount),
      purpose: input.purpose,
    };
    const issuedAt = now();
    const signature = await account.signMessage({
      message: agentRequestMessage({
        ...proposal,
        chainId,
        vault: vaultAddress,
        issuedAt,
      }),
    });
    const prepared = await call("POST", "/payment-requests", {
      vault: vaultAddress,
      ...proposal,
      issuedAt,
      signature,
    });
    // A retried operationId that was already signed or paid returns its status.
    if (prepared.status !== "awaiting-agent-signature")
      return {
        ...prepared,
        operationId: prepared.operationId || proposal.operationId,
      };
    const intent = checkIntent({
      typedData: prepared.typedData,
      vault: vaultAddress,
      chainId,
      account,
      proposal,
      decimals,
    });
    const intentSignature = await account.signTypedData({
      ...prepared.typedData,
      message: intent,
    });
    return call("POST", "/payment-signatures", {
      requestHash: prepared.requestHash,
      signature: intentSignature,
    });
  }

  const paymentStatus = (operationId) =>
    call("GET", `/payments/${encodeURIComponent(operationId)}`);

  async function waitForPayment(
    operationId,
    { timeoutMs = 180_000, intervalMs = 5_000 } = {},
  ) {
    const deadline = Date.now() + timeoutMs;
    let status = await paymentStatus(operationId);
    while (!isFinalStatus(status.status) && Date.now() < deadline) {
      await sleep(intervalMs);
      status = await paymentStatus(operationId);
    }
    return status;
  }

  const receipt = (transactionHash) =>
    call("GET", `/receipts/${encodeURIComponent(transactionHash)}`);

  const prepareProposal = ({
    operationId = crypto.randomUUID(),
    documentText,
    supplierDisplayId,
    currencyLabel = "MEC",
    decimals: proposalDecimals = decimals,
  }) =>
    call("POST", "/proposals", {
      operationId: operationId.toLowerCase(),
      proposalInput: {
        documentText,
        supplierDisplayId,
        currencyLabel,
        decimals: proposalDecimals,
      },
    });

  const getProposal = (jobId) =>
    call("GET", `/proposals/${encodeURIComponent(jobId)}`);

  async function waitForProposal(
    jobId,
    { timeoutMs = 90_000, intervalMs = 3_000 } = {},
  ) {
    const deadline = Date.now() + timeoutMs;
    let job = await getProposal(jobId);
    while (
      ["queued", "processing"].includes(job.status) &&
      Date.now() < deadline
    ) {
      await sleep(intervalMs);
      job = await getProposal(jobId);
    }
    return job;
  }

  return {
    vault: vaultAddress,
    requestPayment,
    paymentStatus,
    waitForPayment,
    receipt,
    prepareProposal,
    getProposal,
    waitForProposal,
  };
}

// One-call form, kept for scripts written against the Phase 4 helper.
export function requestPayment({ proposal, ...options }) {
  return createGuardianAgent(options).requestPayment(proposal);
}
