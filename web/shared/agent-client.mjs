import { agentRequestMessage } from "./agent-request.mjs"

// For a user-managed agent: ask Guardian for a payment from its vault, sign
// the exact intent Guardian returns, and submit the signature. The agent's key
// never leaves `account` (a viem account, a hardware wallet adapter or any
// object with signMessage and signTypedData).
//
//   const result = await requestPayment({
//     baseUrl: "https://guardian.example",
//     vault, account,
//     proposal: { operationId, payeeId, proposedRecipient, amount, purpose },
//   })
//
// `operationId` is a UUID the agent chooses; retrying with the same ID never
// creates a second payment.

function intentFromTypedData(message) {
  const intent = { ...message }
  for (const key of [
    "agentId",
    "payeeVersion",
    "amount",
    "nonce",
    "deadline",
    "policyVersion",
  ])
    intent[key] = BigInt(intent[key])
  return intent
}

async function post(fetcher, url, body) {
  const response = await fetcher(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
  const result = await response.json().catch(() => ({}))
  if (!response.ok) {
    const error = new Error(
      result.error || `Guardian returned ${response.status}`
    )
    error.status = response.status
    error.details = result
    throw error
  }
  return { status: response.status, body: result }
}

export async function requestPayment({
  baseUrl,
  vault,
  account,
  proposal,
  chainId = 400,
  fetcher = fetch,
  now = () => Math.floor(Date.now() / 1000),
}) {
  const issuedAt = now()
  const signature = await account.signMessage({
    message: agentRequestMessage({ ...proposal, chainId, vault, issuedAt }),
  })
  const prepared = await post(
    fetcher,
    `${baseUrl}/api/agent/payment-requests`,
    {
      vault,
      ...proposal,
      issuedAt,
      signature,
    }
  )
  // A retried request that was already signed or paid returns its status.
  if (prepared.body.status !== "awaiting-agent-signature") return prepared.body
  const { typedData } = prepared.body
  if (typedData.domain.verifyingContract.toLowerCase() !== vault.toLowerCase())
    throw new Error("Guardian returned an intent for another vault")
  const intent = intentFromTypedData(typedData.message)
  if (
    intent.payeeId.toLowerCase() !== proposal.payeeId.toLowerCase() ||
    intent.proposedRecipient.toLowerCase() !==
      proposal.proposedRecipient.toLowerCase()
  )
    throw new Error("Guardian returned an intent for another payee")
  const intentSignature = await account.signTypedData({
    ...typedData,
    message: intent,
  })
  const submitted = await post(
    fetcher,
    `${baseUrl}/api/agent/payment-signatures`,
    { requestHash: prepared.body.requestHash, signature: intentSignature }
  )
  return submitted.body
}
