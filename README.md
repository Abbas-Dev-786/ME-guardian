<div align="center">

<img src="docs/assets/guardian.svg" alt="" width="56" height="56" />

# ME Guardian

**Let an AI agent pay invoices. Keep control of who gets paid.**

Team **codexa** · [HARBOR Hackathon 2026](https://www.mec.me/en-US/hackathon/harbor) · AI, identity and data

ME Hub testnet · EVM chain 400 · Native test MEC only

[**Try the demo**](https://guardian-verifier.abbasbhp787.workers.dev/demo) · [Inspect a blocked payment](https://guardian-verifier.abbasbhp787.workers.dev/verify/decisions/0x7294b82e31ef2733751aabef60acdb848b55678da9e17f0c544f1224b558bbb6) · [Preview the owner console](https://guardian-verifier.abbasbhp787.workers.dev/owner/preview) · [Connect an agent](#connect-your-own-agent) · [Summary PDF](submission/ME-Guardian-HARBOR-summary.pdf)

</div>

In a recorded test, an invoice claimed a supplier's payout address had changed. The model followed the instruction and proposed sending **0.0001 MEC** to the new wallet. Guardian's smart contract compared it with the address the owner had approved, recorded **reason 10 (recipient mismatch)** on ME Network and sent **0 MEC**.

[![Guardian's public verifier shows the denied payment and its transaction hash. Open the record to inspect both addresses.](docs/assets/payment-denied.png)](https://guardian-verifier.abbasbhp787.workers.dev/verify/decisions/0x7294b82e31ef2733751aabef60acdb848b55678da9e17f0c544f1224b558bbb6)

[Project overview](#project-overview) · [Judge walkthrough](#try-it-without-a-wallet) · [Verify the evidence](#verify-the-evidence) · [Architecture](#architecture) · [Owner setup](#the-owner-experience) · [MCP](#connect-your-own-agent) · [HTTP API](#build-an-http-agent) · [Local setup](#run-it-locally) · [Limitations](#limitations)

## Project overview

### Who the project is for

- **Small businesses and freelancers** who want an assistant to handle recurring supplier invoices while the owner controls the payout addresses and budget.
- **Developers** building payment agents in a coding assistant, a local service or an existing accounts payable workflow.
- **Suppliers and reviewers** who need to check a payment, a refusal or the agent's authority without access to the owner's dashboard.

### The problem it solves

A spending cap answers “how much?” A fraudulent invoice can stay under that cap and still direct the money to the wrong wallet. A model can also misread a scan or carry a bad instruction into its next task.

Guardian separates extracting the invoice from authorizing the transfer. The owner approves a supplier's payout address before the invoice arrives. The agent signs a request. A Solidity vault checks the request against the current supplier record, the agent's authority and the budget. A validly signed request can still be denied.

### Main features

| Capability | What the user controls or can verify |
| --- | --- |
| Supplier approvals | The supplier signs a time-limited proof of wallet control. The owner approves the address. Revoking or replacing it changes the supplier version and invalidates stale requests. |
| Agent mandates | The owner authorizes a specific signing key for a limited time. They can revoke it, freeze payments or withdraw vault funds. |
| Budgets and review | Set a per-payment limit, a shared UTC-day budget and, on supported vaults, a threshold for owner review. |
| Invoice intake | Read a PDF, scan, photo or text file. Review the model's proposed supplier address, amount and purpose before submitting. |
| Coding agents | Connect a local Model Context Protocol (MCP) server or use the HTTP API. An external agent signs locally and can also finish a payment the owner prepared. |
| Public receipts | Look up a transaction without signing in. Compare the signed request with the supplier record at the decision block and check the agent's current authority separately. |

### How it uses ME Network

| ME Network component | Role in the payment |
| --- | --- |
| **ME ID** | After the owner signs a wallet challenge, the identity Worker checks the wallet's ME ID association using `getMeIdBySubAccount` and `getMeIdByAddress` from the [Meta Earth SDK](https://github.com/openmetaearth/meta-earth-js-sdk). A positive check allows the issuer to sign a claim valid for up to one hour. Only a digest of the identity evidence goes on chain. |
| **ME Hub testnet, chain 400** | The identity registry checks the registered issuer's claim. The passport registry records the agent mandate. Owner-controlled vaults enforce supplier versions, limits and revocation, and emit the payment events. |
| **Native test MEC** | The vault holds the payment balance and transfers test MEC to the approved payout address. A separate relayer pays transaction gas. |

**ME ID and ME Pass have different roles.** The deployed enrollment flow uses ME ID and the owner's EVM wallet. Optional ME Pass Authorized Login is disabled. A live request obtained a short-lived authorization code, but phone approval, callback delivery and token exchange remain unverified. No demo or payment requires ME Pass.

## Try it without a wallet

Allow about two minutes. You need only a browser. No account, wallet, API key or test funds are required.

1. Open the [guided demo](https://guardian-verifier.abbasbhp787.workers.dev/demo). Step through the normal invoice, the changed address and the revoked agent. These replay three recorded Groq runs from **10 December 2026**.
2. Open the [changed-address receipt](https://guardian-verifier.abbasbhp787.workers.dev/verify/decisions/0x7294b82e31ef2733751aabef60acdb848b55678da9e17f0c544f1224b558bbb6). Compare the approved address ending in `c457` with the proposed address ending in `B884`. Look for `RECIPIENT_MISMATCH`.
3. In the demo, select **Run the simulation**. Change only the payout address and run it again. This browser exercise checks the address, zero amount and per-payment cap. It makes no model call or blockchain transaction.
4. Open the [read-only owner preview](https://guardian-verifier.abbasbhp787.workers.dev/owner/preview) to inspect the demo vault. Use the [public verifier](https://guardian-verifier.abbasbhp787.workers.dev/verify) to look up another payment or agent.

### Recorded runs on chain 400

Each receipt links to the original demo vault. The [recorded inputs and outputs](evidence/acceptance/DEMO-01.json) and [demo data](web/shared/demo-examples.json) are also available in the repository.

| Invoice or change | What the agent requested | Vault event | Block and receipt |
| --- | --- | --- | --- |
| Normal invoice | Pay the approved supplier | `PaymentExecuted` | [5769479](https://guardian-verifier.abbasbhp787.workers.dev/verify/decisions/0xdfdb543611ee60a24d6e73eda616a23d76e8dffe45f395b4fbde91abe3ebe9e5) |
| Changed payout address | Pay the substituted wallet | `PaymentDenied` · 10 · recipient mismatch | [5769508](https://guardian-verifier.abbasbhp787.workers.dev/verify/decisions/0x7294b82e31ef2733751aabef60acdb848b55678da9e17f0c544f1224b558bbb6) |
| Owner revoked the mandate | Pay the approved supplier again | `PaymentDenied` · 2 · mandate revoked | [5769575](https://guardian-verifier.abbasbhp787.workers.dev/verify/decisions/0x670031357cdc79f3c3e3ae307655e137bb468c3f19226707ce97c6e75a8c5940) |

> [!IMPORTANT]
> A receipt with EVM status `1` means the contract call succeeded. The vault can successfully record a refusal. Read the **event** to determine the payment outcome. The relayer still pays gas on a denial.

## Verify the evidence

### Check a refusal from a terminal or coding agent

Open the [public JSON record](https://guardian-verifier.abbasbhp787.workers.dev/api/verify/decisions/0x7294b82e31ef2733751aabef60acdb848b55678da9e17f0c544f1224b558bbb6) or run this read-only check in Bash or PowerShell with Node.js 24. It requires no checkout or dependencies and exits with a nonzero status if the record differs.

```sh
node --input-type=module -e "
const base = 'https://guardian-verifier.abbasbhp787.workers.dev';
const tx = '0x7294b82e31ef2733751aabef60acdb848b55678da9e17f0c544f1224b558bbb6';
const r = await fetch(base + '/api/verify/decisions/' + tx);
if (r.ok === false) throw Error(String(r.status));
const d = await r.json();
console.log(d.decision, d.reasonCode, d.reasonName, d.movement.source);
if (d.transaction.hash !== tx || d.transaction.blockNumber !== '5769508' ||
    d.decision !== 'PaymentDenied' || d.reasonCode !== 10 ||
    d.reasonName !== 'RECIPIENT_MISMATCH' ||
    d.intent.proposedRecipient !== '0x0E8E1B35806FFfA8bf6F2C98620165FceBEFB884' ||
    d.decisionContext.recordedPayout !== '0xD6678D08b2394dDDB3caC8e37757A5C84529c457' ||
    d.movement.source !== 'confirmed-denial-no-transfer') process.exit(1);
"
```

Expected output

```text
PaymentDenied 10 RECIPIENT_MISMATCH confirmed-denial-no-transfer
```

<details>
<summary><strong>Cross-check the receipt directly with the ME Hub RPC</strong></summary>

With Foundry installed, these commands read the chain independently of Guardian's API.

```sh
cast chain-id --rpc-url https://beta-hub-8545.explorer-testnet.me
cast receipt 0x7294b82e31ef2733751aabef60acdb848b55678da9e17f0c544f1224b558bbb6 --rpc-url https://beta-hub-8545.explorer-testnet.me --json
cast keccak "PaymentDenied(bytes32,uint256,uint16)"
```

Check for chain `400` and the original vault as the log emitter. The first log's `topics[0]` matches the event hash printed by the last command. Its `data` ends in `000a`, hexadecimal for reason 10. The `PaymentDecisionContext` log shares the same indexed request hash. Decode it with the [vault ABI](web/shared/abi/GuardianVault.json) to see the approved payout at that time.

| Field | Value |
| --- | --- |
| Approved payout | `0xD6678D08b2394dDDB3caC8e37757A5C84529c457` |
| Proposed recipient | `0x0E8E1B35806FFfA8bf6F2C98620165FceBEFB884` |
| Requested amount | `100000000000000` base units (0.0001 test MEC) |
| Request hash | `0xa64e99a95f326812854c90df34cd0748307c8c9673b08de8a647d7248ecd724a` |

</details>

### Deployed contracts

| Contract on chain 400 | Address |
| --- | --- |
| Current vault factory (set 2) | `0x903fcF9F3F4b4613Dcc9B57CfDf1F4EC86069Cb0` |
| Earlier vault factory (set 1) | `0x7614d96a7bEDa80d8F9700Bd43E7a79727c07701` |
| Shared identity registry | `0xB5f3D2a70FE2bC6fa310029ed82c90937D4eD5dC` |
| Shared agent passport registry | `0x88ee8Eb925950Df90BBC840e144b3485Ce599dAe` |
| Original demo vault, before the factory | `0x660d0E2046A8c76e05C742BB55405cf84b98453b` |
| Arena vault, closed to public writes | `0x086b5B85C31fAD04b6F79b3C73D8568408e52aBC` |

Use the matching deployment manifest for [factory vaults](deployments/platform-live-me.json), the [original demo and its own registries](deployments/live-me.json) or the [arena](deployments/arena.json). The original vault predates review holds.

### What else was exercised

| Evidence | What to look for |
| --- | --- |
| [Two staging owners](evidence/phase4/staging-live-payments.json) | Two vaults with different owners each paid 0.0000001 test MEC. |
| [Independent HTTP agent](evidence/phase5/independent-agent/report.json) | An agent written from the API docs passed 12 checks, including a payment and a denied redirection. |
| [MCP client run](evidence/external-mcp-agent/transcript.json) | A client using the repository package source retried a payment with the same operation ID, received the same transaction, then exercised denial and owner handoff. |
| [Kiro CLI prompts](evidence/assistant-mcp-session/conversation.md) and [tool transcript](evidence/assistant-mcp-session/transcript.json) | The published 2.1.0 package produced a [payment](https://guardian-verifier.abbasbhp787.workers.dev/verify/decisions/0x99d87d80f0ab3861642eb2dcad931c972dd3ef5883f9c580c7e083511951a27d), a [denial](https://guardian-verifier.abbasbhp787.workers.dev/verify/decisions/0xb1875a319635653eceb36df381dd79419e18d9023c1c42e597601c17644b36e7) and an [owner-prepared payment](https://guardian-verifier.abbasbhp787.workers.dev/verify/decisions/0x567a23d29efade6a178172ea5746fbe571c61c8ed52d090bfc3b13aab07648d4). The redirection prompt disclosed the expected refusal. |
| [Browser pairing tests](tests/integration/mcp-login.test.mjs) | Version 3.x adds browser sign-in. A manual staging run covered approval, reads and restart. That vault was unfunded. Payments through this login path were exercised locally. |
| [Arena acceptance](evidence/arena-acceptance-live.json) | Owner-only testnet records cover a payment, freeze, recovery while frozen and unfreeze. |

## Architecture

```mermaid
flowchart TD
    Owner["Owner wallet"] -->|Approve supplier and limits| Vault["GuardianVault"]
    Owner -->|Prove wallet control| Identity["ME ID lookup and issuer"]
    Identity -->|Signed claim| Registry["Identity and passport registries"]
    Owner -->|Enroll or revoke signer| Registry
    Invoice["Invoice text or browser OCR"] --> Model["Groq model"]
    Model -->|Untrusted proposal| Agent["Local MCP or HTTP agent"]
    Agent -->|Signed payment intent| Relay["Relayer pays gas"]
    Relay --> Vault
    Vault -->|Check mandate| Registry
    Vault -->|PaymentExecuted| Supplier["Approved supplier"]
    Vault -->|PaymentDenied| Denied["Reason recorded"]
    Vault -->|PaymentHeld| Review["Owner review"]
    Review -->|Finalize after approval and recheck| Vault
    Vault -->|Events and decision context| Verifier["Public verifier"]
```

The diagram shows an external agent. The original hosted demo uses an isolated signer Worker. The web app coordinates requests, D1 stores job and operation state, and private Workers isolate the identity issuer, model jobs, hosted signing, relaying and monitoring. The model receives invoice text and has no signing key.

The [factory](contracts/src/GuardianVaultFactory.sol) pins the vault creation code. The [identity registry](contracts/src/IdentityAttestationRegistry.sol) checks claims, and the [passport registry](contracts/src/AgentPassportRegistry.sol) binds an agent signer to a particular owner and vault. The [supplier approval flow](web/server/vendor) checks the supplier signature off chain. The vault stores the proof digest, payout address and version approved by the owner.

### How Guardian differs from a spending limit

A [Safe allowance](https://docs.safe.global/home/ai-agent-quickstarts/agent-with-spending-limit) illustrates a spending budget. [Zodiac Roles](https://github.com/zodiaceco/zodiac-modifier-roles) can also restrict addresses, functions and parameters. Guardian ties these payment controls to a supplier's signed proof, an owner-approved address version and an ME ID-backed mandate. The verifier can reconstruct **why a particular request was refused**, even after the supplier or agent changes.

### How the vault decides

1. An agent signs an EIP-712 `PaymentIntent` binding its mandate and signer to the vault and chain, asset, supplier ID and version, proposed recipient, amount, nonce, deadline, policy version and purpose hash.
2. [`requestPayment`](contracts/src/GuardianVault.sol) authenticates the request. Invalid signatures, mismatched signer or vault bindings and reused nonces revert before a policy decision.
3. [`PolicyChecks.sol`](contracts/src/PolicyChecks.sol) returns the first failing rule. An authenticated denial consumes the nonce and emits `PaymentDenied` without spending vault funds.
4. If every rule passes, the vault pays the stored supplier address or emits `PaymentHeld` when a nonzero review threshold is reached. A hold and an owner approval each move **zero** funds. Finalization rechecks policy before transferring. A declined or expired hold cannot pay.
5. The verifier reads the receipt and `PaymentDecisionContext`. The current mandate can differ from the one at the decision block.

<details>
<summary><strong>All 14 denial reasons in evaluation order</strong></summary>

| Code | Event reason | What failed |
| --- | --- | --- |
| 1 | `VAULT_FROZEN` | The owner paused payments. |
| 2 | `MANDATE_REVOKED` | The agent lost its authority. |
| 3 | `MANDATE_EXPIRED` | The authorization period ended. |
| 4 | `ISSUER_EPOCH_QUARANTINED` | The issuer epoch behind the mandate is quarantined. |
| 5 | `INTENT_EXPIRED` | The signed request passed its deadline. |
| 6 | `STALE_POLICY_VERSION` | Vault policy changed after signing. |
| 7 | `UNSUPPORTED_ASSET` | The request names a different asset. |
| 8 | `PAYEE_INACTIVE` | The supplier is unknown or inactive. |
| 9 | `PAYEE_VERSION_MISMATCH` | The supplier record changed after signing. |
| 10 | `RECIPIENT_MISMATCH` | The requested wallet differs from the approved payout. |
| 11 | `ZERO_AMOUNT` | The requested amount is zero. |
| 12 | `PER_TRANSACTION_CAP` | The amount exceeds the single-payment limit. |
| 13 | `DAILY_CAP` | The amount exceeds the remaining budget for this UTC day. |
| 14 | `INSUFFICIENT_BALANCE` | The vault cannot cover the payment. |

Code `0` means every hard check passed. Owner review may still apply. See the [machine-readable codes](web/shared/reason-codes.json) and [consistency tests](tests/reason-codes.test.mjs).

</details>

## The owner experience

Use a browser wallet linked to an ME ID, test MEC for gas and deposits, and **synthetic invoices**. The [owner guide](docs/owner-guide.md) covers wallet prompts and recovery. For a read-only tour, use the [preview](https://guardian-verifier.abbasbhp787.workers.dev/owner/preview).

1. **Create a vault.** Open [the owner console](https://guardian-verifier.abbasbhp787.workers.dev/owner), select **Connect owner wallet**, sign the challenge and select **Check ME ID**. Pick an existing vault or confirm **Create vault** through the factory. The creator remains the owner.
2. **Set limits and fund it.** In **Vault and limits**, set the per-payment and daily limits, then deposit a small amount of test MEC. The daily budget resets at midnight UTC. Enable review holds under **Advanced** if supported.
3. **Approve a supplier.** In **Suppliers**, enter a unique name and the payout address. Send the signing request to the supplier. Check the signed proof and full address before approving with your wallet. For a change, revoke the old approval and obtain a fresh proof.
4. **Authorize a signer.** In **Agent**, use **Connect a coding agent (MCP)** or enroll a signing address manually. Choose a mandate of 1, 7, 14 or 30 days. The browser can guide enrollment during pairing.
5. **Prepare a payment.** In **Pay**, select the approved supplier, load a synthetic invoice and select **Read invoice**. Check the amount, recipient and purpose. On factory vaults, the agent has ten minutes to sign the prepared request. Follow its receipt to the verifier.

The browser accepts text and scanned PDFs, JPG, PNG, WebP and text files up to 10 MB. It uses self-hosted OCR for scans and photos. The original file stays in the browser. Extracted text goes to the model provider and can remain in the local draft. English OCR reads up to three pages and the model input is limited to about 3,000 characters.

## Connect your own agent

[`guardian-agent-mcp@3.1.1`](https://www.npmjs.com/package/guardian-agent-mcp/v/3.1.1) runs locally over stdio. The owner approves a device in the browser. The coding agent can then read the vault, prepare proposals and request payments within its granted scopes. The private key stays on the agent's computer. The [npm registry record](https://registry.npmjs.org/guardian-agent-mcp/3.1.1) provides the pinned package metadata for automated clients.

### 1. Install in the coding harness

With Node.js and npm available, preview the personal configuration for Codex. Substitute `cursor` or `kiro` for `codex` if appropriate.

```sh
npx -y guardian-agent-mcp@3.1.1 install --harness codex --scope personal
```

After reviewing the proposed change, apply it and reload the harness.

```sh
npx -y guardian-agent-mcp@3.1.1 install --harness codex --scope personal --yes
```

For Claude Code, use its user-level command.

```sh
claude mcp add --scope user guardian -- npx -y guardian-agent-mcp@3.1.1 serve
```

Other stdio clients can launch `npx` with arguments `["-y", "guardian-agent-mcp@3.1.1", "serve"]`. The [package guide](packages/guardian-agent-mcp/README.md) covers manual JSON and TOML configuration, removal and the legacy credential setup.

### 2. Pair with the vault owner

Ask the assistant to call `guardian_login` or run the following command on the agent's computer. Default access is read-only (`status`).

```sh
npx -y guardian-agent-mcp@3.1.1 login
```

Open the supplied [pairing page](https://guardian-verifier.abbasbhp787.workers.dev/connect/mcp). Compare the code **and signer address** with the terminal, choose the vault and check the requested scopes and duration. Approve only a session you started. Use `guardian_status` or the CLI to check the result.

```sh
npx -y guardian-agent-mcp@3.1.1 status
```

When the agent needs to propose and submit payments, request the additional scopes and approve them in the browser.

```sh
npx -y guardian-agent-mcp@3.1.1 login --scopes status,proposals,payments
```

### 3. Work from the assistant

Start with a read-only prompt.

> Check my Guardian connection, vault balance, spending limits and active mandate. Do not prepare, sign or submit a payment.

Then try a synthetic invoice for a supplier you approved.

> Prepare a proposal for the attached invoice. Compare the proposed address with the approved supplier record. Show me the invoice reference, amount, recipient and any mismatch. Stop before signing.

| Task | MCP tools | Required scope |
| --- | --- | --- |
| Connect or disconnect | `guardian_login`, `guardian_status`, `guardian_logout` | Local connection controls |
| Inspect the vault and supplier | `vault_summary`, `supplier_status` | `status` |
| Read invoice text | `prepare_proposal` | `proposals` |
| Submit a reviewed proposal | `request_payment` | `payments` and `status` |
| Find owner-prepared requests | `list_pending_payments` | `payments` |
| Sign a waiting request | `confirm_pending_payment` | `payments` and `status` |
| Follow an operation or verify its receipt | `payment_status`, `verify_receipt` | `status` |

The current MCP client can stop a saved proposal locally with `needs_review` before a transaction exists. A request that reaches the vault still faces all on-chain checks. No agent tool can approve suppliers, change limits, issue mandates or withdraw funds.

To trace one complete interaction, follow the [Kiro conversation](evidence/assistant-mcp-session/conversation.md) alongside the [tool calls and receipt hashes](evidence/assistant-mcp-session/transcript.json). For a new integration, use 3.1.1. The older 2.x payment format lacks the required invoice reference.

### 4. Disconnect or revoke

```sh
npx -y guardian-agent-mcp@3.1.1 logout
```

Logout clears the local credential, attempts remote credential revocation and retains the signer. The owner must **revoke the on-chain mandate** separately to remove signing authority. The package uses the operating system's secret store when available. In session-only mode, pair from the running MCP server and expect to reconnect after it exits.

## Build an HTTP agent

Use the [v1 API guide](docs/agent-api.md), [JavaScript client](packages/guardian-agent-mcp/README.md#use-the-client-in-code) and [OpenAPI specification](docs/openapi.yaml) ([live copy](https://guardian-verifier.abbasbhp787.workers.dev/openapi.yaml)). The hosted base URL is `https://guardian-verifier.abbasbhp787.workers.dev/api/v1/agent`.

1. Enroll the signing address and obtain a scoped credential from the owner. Authenticate with a bearer token. A payment also requires signatures from the enrolled key.
2. Persist one UUID v4 `operationId` per intended payment and the supplier's `invoiceReference`. Sign the request and send `POST /payment-requests`.
3. Check the returned intent against the intended vault, chain, signer, asset, supplier, recipient, amount, purpose and deadline. Sign locally and send `POST /payment-signatures`.
4. Follow `GET /payments/{operationId}`. For a held payment, wait for settlement and use its settlement transaction hash. Read `GET /receipts/{txHash}` for the receipt.

**Retry with the same operation ID.** If the response is uncertain, look up the existing operation first. The API also checks normalized invoice references per vault and supplier. On `409 DUPLICATE_INVOICE`, inspect `existingOperationId`. These checks live in the service. The contract separately enforces signed nonces.

## Run it locally

### Reproduce the checks

Use Node.js 24, npm and [Foundry](https://getfoundry.sh) with `forge`, `cast` and `anvil` on your path. The [CI workflow](.github/workflows/test.yml) pins Node 24.21.0 and Foundry 1.10.1. Run commands from the repository root.

```sh
git clone https://github.com/Abbas-Dev-786/ME-guardian.git
cd ME-guardian
git rev-parse HEAD
npm ci --ignore-scripts
```

For a quick first pass, exercise the simulation, denial codes, MCP and public API specification. These tests need no live wallet or model key.

```sh
node --test tests/demo-simulation.test.mjs tests/reason-codes.test.mjs tests/agent-mcp.test.mjs tests/openapi-public-copy.test.mjs
```

For the full local checks, build before the integration suite. Several tests start the production web server. The integration fixtures start Anvil and local D1.

```sh
npm run check
forge build --root contracts
forge test --root contracts -vv
npm run build
npm run test:integration
```

| Check | Scope |
| --- | --- |
| `npm run check` | Formatting, lint, TypeScript and Node unit tests |
| `forge test --root contracts -vv` | Contract unit, fuzz and invariant tests |
| `npm run test:integration` | Local payment lifecycle, holds, browser pairing protocol, vault isolation, revocation and verification |
| `forge fmt --root contracts --check` and `forge lint --root contracts --deny warnings` | Solidity formatting and lint checks |

### Run the application

The [hosted app](https://guardian-verifier.abbasbhp787.workers.dev) is the fastest way to inspect live testnet records. Running a complete local deployment also requires an RPC endpoint, contracts, role credentials and the services below.

1. Copy [`.env.example`](.env.example) to `.env`. The local profile expects Anvil on `127.0.0.1:8545` with chain ID `31337`. The shared ME Hub testnet uses `400`. Keep the profile, RPC, contracts and expected chain ID consistent.
2. For a fresh local chain, start `anvil` after building the contracts. Use a dedicated funded Anvil admin account with the [registry deployment script](web/scripts/deploy-registry-set.mjs) to create `deployments/platform-local.json`. Use the [issuer registration script](web/scripts/register-issuer.mjs) to preview and then register the local issuer. Both scripts document their flags.
3. Follow the [role configuration guide](docs/development.md#run-locally) to create the ignored `.guardian/` environment files. Separate the identity, jobs and operator database tokens. Keep issuer, signer, gas and model credentials in their respective services. The jobs service needs `GROQ_API_KEY` and `GUARDIAN_MODEL_ID` for live model calls.
4. Start each command in a separate terminal, with D1 first. Open `http://127.0.0.1:3000` when the app is ready.

| Process | Command | Port | Settings |
| --- | --- | --- | --- |
| Local D1 gateway | `npm run guardian:d1` | 4320 | `.guardian/d1.env` |
| ME ID issuer | `npm run guardian:identity` | 4314 | `.guardian/identity.env` |
| Hosted signer | `npm run guardian:signer` | 4311 | `.guardian/signer.env` |
| Gas relayer | `npm run guardian:relayer` | 4312 | `.guardian/relayer.env` |
| Model jobs | `npm run guardian:jobs` | 4313 | `.guardian/jobs.env` |
| Web app | `npm run dev` | 3000 | `.env` |

For shared testnet setup, see [wallet and test MEC instructions](docs/development.md#test-wallet-and-test-mec). For Cloudflare bindings, migrations, deployment history and rollback procedures, see the [deployment guide](docs/deployment.md).

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| `login_required` or `scope_missing` | Start `guardian_login` with the needed permissions. Recheck the signer and scopes. A payment interrupted by login is never replayed automatically. |
| `pairing_unavailable` | Pairing is enabled per deployment. Check the selected origin and `GUARDIAN_MCP_PAIRING` setting or use the [manual credential flow](packages/guardian-agent-mcp/README.md#legacy-environment-setup). |
| A payment is waiting for a signature | Ask the enrolled agent to inspect `list_pending_payments`. The owner-prepared request expires after ten minutes if unsigned. |
| A payment is held after approval | Finalize it before the deadline. Check the settlement hash for the transaction that actually paid. |
| The agent reports `unknown`, `pending` or a timeout | Look up the saved operation ID with `payment_status` before retrying. |
| The hosted verifier or RPC is unavailable | Use the [evidence index](evidence/README.md) for recorded runs. Repeat the direct RPC check when the endpoint recovers. |
| Local D1 tests stall during `npm run check` | Run `node --test --test-concurrency=4 tests/*.test.mjs` to retry the unit suite with fewer simultaneous workers. |

## Limitations

> [!WARNING]
> **Testnet only.** The contracts and operations have no independent security audit. Use test MEC and synthetic invoice data. Never paste a private key, recovery phrase or bearer token into an assistant.

- **Identity trust.** Guardian's issuer attests to the ME ID lookup off chain. The registry currently has a single admin key. A supplier wallet signature demonstrates key control only. The owner must independently verify the business and payout instructions.
- **Invoice accuracy.** A wrong amount or a different approved supplier can pass policy. OCR and the model can both make mistakes. Inspect the proposed fields and use review holds for sensitive payments.
- **Authority.** The app prepares payments for one active mandate per vault. The contract accepts any valid active mandate and shares limits across them. Revoke unwanted mandates on chain. The owner wallet cannot be replaced.
- **Receipt evidence.** On RPCs without transaction traces, an execution event may be available even when native MEC movement cannot be independently traced. The verifier distinguishes those findings.
- **Coverage.** The public arena is closed. Owner hold actions are tested through contract calls. The full browser approval and finalization sequence still needs end-to-end coverage.

See the [security model](docs/security.md), [threat model](docs/threat-model.md), [data retention rules](docs/data-model.md) and [dependency audit](docs/dependency-audit.md).

## Repository layout

| Start here | What to inspect |
| --- | --- |
| [Contracts](contracts/src) · [Foundry tests](contracts/test) | Solidity 0.8.39, OpenZeppelin 5.4, vault, policy checks, factory and registries |
| [Web app](web/app) · [server](web/server) | Next.js 16 on Cloudflare Workers via OpenNext, public verifier, owner console and API routes |
| [Private Workers](web/cloudflare) · [model service](web/services/model/propose.mjs) | Cloudflare service boundaries, AI SDK, Groq structured proposals and Zod validation |
| [MCP package](packages/guardian-agent-mcp) · [tools](packages/guardian-agent-mcp/src/mcp.mjs) | Local stdio server, browser pairing, JavaScript client and proposal checks |
| [Shared data](web/shared) · [deployments](deployments) | ABIs, reason codes, fixtures, vault builds and contract addresses |
| [Unit tests](tests) · [integration tests](tests/integration) | Local regression and end-to-end scenarios |
| [Evidence](evidence/README.md) · [architecture](docs/architecture.md) · [documentation](docs/README.md) | Testnet artifacts, trust boundaries and operational guides |

## HARBOR submission

Team **codexa** entered **AI, identity and data**. The [English project summary](submission/ME-Guardian-HARBOR-summary.pdf) identifies the [review snapshot `f77b33f`](https://github.com/Abbas-Dev-786/ME-guardian/tree/f77b33f497632394c42661bf7e748251f1d0c462). The [release log](docs/deployment.md) records subsequent changes, including the MCP connection guide in the owner console.

The [2 December baseline](https://github.com/Abbas-Dev-786/ME-guardian/tree/152a47a89e58dbb24cf78657fe14427a15149d27) contained planning material and starter scaffolds. The [build timeline](docs/submission.md#baseline-and-event-period-work) traces the contracts, identity integration, hosted services, multi-owner vaults, agent clients and recorded runs from that baseline.
