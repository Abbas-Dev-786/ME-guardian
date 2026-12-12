# ME Guardian integration

`shared/guardian-client.mjs` is the P1 JavaScript adapter. It binds a client to
one chain, vault, passport registry, asset precision, and agent ID. Owner writes
require the supplied owner wallet. Agent signatures and relays go through
injected restricted service boundaries; the adapter never accepts private keys.

The adapter rejects caller supplied chain, vault, owner, agent, asset, nonce,
and policy fields. It preserves a model's well-formed proposed recipient so the
vault can commit the recipient-mismatch denial. Review the deployment manifest
and connect the owner wallet before using enrollment or payee approval methods.

## Adapter methods

```js
import { createGuardianClient } from "./shared/guardian-client.mjs"

const guardian = createGuardianClient({
  deployment, assetDecimals, agentId, agentSigner,
  ownerWalletClient, publicClient,
  verifyAssociation, verifyVendorRegistration,
  signerBoundary, relayerBoundary, receiptReader,
})
const association = await guardian.verifyMeAssociation(ownerAddress)
const prepared = await guardian.preparePaymentIntent(proposal)
const signed = await guardian.signAgentIntent(prepared, operationId)
const submitted = await guardian.submitToVault(prepared, signed.signature, operationId)
const decision = await guardian.readVaultDecision(submitted.transactionHash)
```

`verifyAssociation`, `verifyVendorRegistration`, `signerBoundary`,
`relayerBoundary`, and `receiptReader` are application-owned adapters. Keep them
bound to the configured deployment and route signatures through the restricted
signer. Never pass an LLM result directly to an owner write.

## Second-agent example

Configure `GUARDIAN_SECOND_AGENT_*` for a separately enrolled test agent and an
approved synthetic payee. Dry-run first:

```powershell
npm run guardian:second-agent -- --dry-run
```

For an authorized ME testnet payment, set an owner session cookie in the local
ignored environment, set
`GUARDIAN_SECOND_AGENT_LIVE_CONFIRM=I_UNDERSTAND_TESTNET_TRANSFER`, then run:

```powershell
npm run guardian:second-agent -- --live
```

The script displays the complete proposed and approved destinations, requires
typing `SUBMIT`, uses the owner payment route and isolated signer/relayer, then
checks the wallet-free verifier against the submitted proposal. It accepts only
ME testnet chain 400 and never prints the session cookie.
