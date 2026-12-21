# Architecture

Guardian has three layers: contracts that decide, a web app and private Workers that prepare and relay, and a public verifier that reads the chain. Only the contracts decide whether money moves. Everything else can be wrong without moving funds.

## Components

### Contracts (`contracts/src`)

| Contract | Role |
| --- | --- |
| `GuardianVault` | Holds native test MEC. Owner is fixed at creation. Runs `requestPayment` and decides. Supports freeze, caps, owner recovery and optional owner review holds. |
| `PolicyChecks` | Library with the ordered hard checks and their reason codes. |
| `GuardianVaultFactory` | `createVault` makes a vault owned by the caller. It accepts only the pinned vault creation code hash. No admin, no upgrade path. |
| `IdentityAttestationRegistry` | Records which issuer key may sign ME ID claims, its epoch, and used claims. `admin` is immutable. |
| `AgentPassportRegistry` | Enrolls agent mandates (agent signer, vault, expiry) from a valid claim. Replacing a mandate revokes the old one in the same transaction. |

### Web app (`web/`)

Next.js 16 on Cloudflare Workers through OpenNext, with D1. Pages:

| Path | Purpose |
| --- | --- |
| `/` | Landing page with a real denied record. |
| `/demo` | Guided demo of three recorded runs (`web/shared/demo-examples.json`). No wallet. |
| `/verify`, `/verify/decisions/[txHash]` | Public verifier: payment lookup and agent status. |
| `/owner` | Owner console, in four tabs: Vault and limits, Suppliers, Agent, Pay. |
| `/arena`, `/arena/deploy` | Closed "break the vault" arena. Not linked from the navigation. |

The app also serves the owner API (`/api/owner/*`), the public verifier API (`/api/verify/*`), and the agent API (`/api/v1/agent/*`, see [`agent-api.md`](agent-api.md)).

### Private Workers (`web/cloudflare/`)

None has a public route. The app reaches them through service bindings and bearer tokens.

| Worker (production name) | What it does | Holds |
| --- | --- | --- |
| `guardian-phase3-identity` | Checks ME ID and signs enrollment claims for wallets that own an approved vault. | Issuer key |
| `guardian-payment-signer` | Signs payment intents for the original demo vault only. | Hosted agent key |
| `guardian-payment-relayer` | Broadcasts signed intents, pays gas, keeps one nonce lane, cancels stuck transactions. | Relayer key |
| `guardian-payment-jobs` | Calls the Groq model for invoice proposals. Stores jobs in its own D1 database. | Groq key |
| `guardian-ops` | Cron every 5 minutes: health monitor, stuck-transaction cancellation. Daily: data retention. | No key |
| `guardian-arena-identity`, `guardian-arena-payment-signer`, `guardian-arena-payment-relayer`, `guardian-arena-reconciler` | The arena's own copies. Separate keys, separate vault. | Arena keys |

### Agent package (`packages/guardian-agent-mcp`)

A local MCP server and JS client, published on npm as `guardian-agent-mcp`. It signs on the agent's machine. Tools: `prepare_proposal`, `request_payment`, `list_pending_payments`, `confirm_pending_payment`, `payment_status`, `verify_receipt`.

## Trust boundaries

| Key | Where it lives | What it can do | What it cannot do |
| --- | --- | --- | --- |
| Owner wallet | The owner's wallet | Everything owner-only on the vault: caps, suppliers, mandates, freeze, recover, review holds. | Nothing is recoverable if lost. |
| Agent key | The agent's machine. Guardian never holds it. | Sign payment intents within its mandate. | Change policy, approve suppliers, recover funds. |
| Supplier key | The supplier | Sign a proof for its payout address. | Pay or approve anything. |
| Relayer key | Relayer Worker | Pay gas, order transactions. | Any owner call. It cannot forge an agent signature. |
| Issuer key | Identity Worker | Sign claims "this wallet has an ME ID association". | Move funds. |
| Registry admin key | Offline, one dedicated key | `rotateIssuer`, `quarantineEpoch`, `setPassportRegistry`. | Touch vaults or funds. |
| Hosted agent key | Signer Worker | Sign for the original demo vault. | Sign for any other vault (the Worker refuses). |
| Groq key | Jobs Worker | Call the model. | Anything on chain. |

The model never sees a key. The web app holds none of the keys above. It holds service tokens and public configuration only.

## How a request finds its vault

A wallet session proves only that a browser controls one wallet. Every owner route then resolves the vault in `web/server/vaults/access.mjs` (`authorizeVaultAccess`):

1. Read the session wallet from `owner_sessions`.
2. Look up the wallet's vaults in `tenant_vaults`. If it has none, or names one not yet stored, scan the factory's events (a bounded scan, at most once every 20 seconds). The original vault is registered after an exact runtime-hash check.
3. A request may name one of its own vaults with the `x-guardian-vault` header or a `vault` query parameter. One vault needs no name. Several need one. A request never names an owner.
4. Verify the vault on chain: pinned factory, factory code hash, owner, registry set, asset. The vault owner must equal the session wallet.

A wallet with no vault, and a wallet naming someone else's vault, get the same `403`, so a vault's existence is not revealed. The Workers take owner, vault and agent from the stored operation, never from the request.

## Vault discovery and trust

The app trusts a vault only if the creation event came from the factory in the platform manifest (`deployments/platform-live-me.json`), the factory runtime hash and vault creation-code hash match, `factory.vaultOwner(vault)`, `vault.owner()` and the event owner agree, the vault's passport registry belongs to the approved set, the asset is native MEC, and the vault has code. Log scans use windows of at most 10,000 blocks (the RPC limit) and trail the head by the configured confirmations. Rows whose block hash no longer matches the chain are deleted and rescanned. The original vault keeps an exact runtime-hash check.

Each registry set's factory is pinned to one vault build. The manifest can list several sets that share registries but deploy different builds: `set-1` (factory `0x7614…7701`) deploys the previous build and `set-2` (factory `0x903f…9Cb0`, from commit `7d73edc`) the current one. A factory is accepted only if its pinned hash is the current build (`web/shared/abi/build.json`) or an ABI-compatible earlier build listed in `web/shared/abi/previous-vault-builds.json`. Existing vaults keep the build they were created with. New vaults are created only through the set whose factory deploys the current build (`/api/vault-factory`). When the vault contract changes again: deploy a factory for the existing registries with `web/scripts/deploy-registry-set.mjs --passport-registry`, move the replaced build into `previous-vault-builds.json` (only if the ABI is unchanged), add the set to the manifest and run `scripts/verify-platform.mjs`.

The app lists every mandate of a vault from `AgentRegistered` logs (`web/server/vaults/mandates.mjs`) and reads revoked and expiry state from the chain on each check. It accepts one active mandate per vault. With more than one active, payment preparation and agent signature submission return `409`. Public list: `GET /api/verify/vaults/{vault}/mandates`.

## What a payment looks like

1. **Invoice to proposal.** In the owner console the browser reads the invoice file (see [`owner-guide.md`](owner-guide.md)). Only the extracted text is sent to `POST /api/owner/payment-jobs`. The app checks vault access, then asks the jobs Worker. The model returns a strict-schema proposal (payee, recipient, amount, purpose) or a refusal. The proposal only fills the form.
2. **Owner reviews and submits.** The owner confirms. `POST /api/owner/payment-operations` creates an operation with a client-chosen ID and the supplier's invoice reference (required, as for agent requests; a second operation for the same vault, supplier and reference is refused with `409 DUPLICATE_INVOICE`). Retrying the same ID returns the same operation. The app checks vault, policy version, payee and the one-active-agent rule, and reserves the vault's daily operation allowance. An agent can start the same flow through `POST /api/v1/agent/payment-requests`.
3. **Agent signs the intent.** For a vault from the factory, the app returns the exact EIP-712 `PaymentIntent` and waits (`awaiting-agent-signature`). The agent signs it with its own key and submits the signature. For the original demo vault the signer Worker signs instead, after re-checking vault, mandate and request ceiling against chain state.
4. **Relayer broadcasts.** The relayer verifies the stored signature, reserves the gas budget, signs one raw transaction with the next nonce, stores its hash and bytes, and broadcasts. Retries rebroadcast the same bytes.
5. **Vault decides.** `GuardianVault.requestPayment` runs the checks below. It emits `PaymentExecuted`, `PaymentDenied(reason)` or, above an owner review threshold, `PaymentHeld`.
6. **Receipt and verifier.** The app reads the canonical receipt and settles the operation and gas. `/verify/decisions/[txHash]` shows the decision, the intent, and the payee record as it was at decision time. A verifier route accepts only vaults created by an approved factory (or the original vault by exact runtime hash).

If the chain RPC is unavailable from the Worker, the verifier pages fall back to reading the chain from the visitor's browser (`web/shared/browser-verify.mjs`).

## The vault's ordered checks

`PolicyChecks.firstFailure` returns the first failing check. The codes are the same in `web/shared/reason-codes.json`.

| # | Code | Name | Fails when |
| --- | --- | --- | --- |
| 1 | 1 | `VAULT_FROZEN` | The vault is frozen. |
| 2 | 2 | `MANDATE_REVOKED` | The agent mandate was revoked. |
| 3 | 3 | `MANDATE_EXPIRED` | The mandate has expired. |
| 4 | 4 | `ISSUER_EPOCH_QUARANTINED` | The mandate's issuer epoch is quarantined. |
| 5 | 5 | `INTENT_EXPIRED` | The intent deadline has passed. |
| 6 | 6 | `STALE_POLICY_VERSION` | The signed policy version is not current. |
| 7 | 7 | `UNSUPPORTED_ASSET` | The intent asset differs from the vault's asset. |
| 8 | 8 | `PAYEE_INACTIVE` | The payee is unknown or inactive. |
| 9 | 9 | `PAYEE_VERSION_MISMATCH` | The signed payee version is not current. |
| 10 | 10 | `RECIPIENT_MISMATCH` | The proposed recipient differs from the stored payout address. |
| 11 | 11 | `ZERO_AMOUNT` | The amount is zero. |
| 12 | 12 | `PER_TRANSACTION_CAP` | The amount exceeds the per-payment cap. |
| 13 | 13 | `DAILY_CAP` | The amount exceeds the remaining UTC-day budget. |
| 14 | 14 | `INSUFFICIENT_BALANCE` | The vault holds less than the amount. |

Code 0 is `ALLOWED`. Signature, nonce and mandate-ownership failures revert before any decision is recorded, so they produce no `PaymentDenied` event.

A held payment (`PaymentHeld`) passes every check above but is at or over the owner's review threshold. The owner approves or declines it. After approval anyone can finalize it, and the vault re-runs every hard check at that moment. Only the current vault build has holds. The original demo vault does not.

## Data stores

| Store | Cloudflare D1 database | Holds |
| --- | --- | --- |
| Identity database | `guardian-identity` | Wallet sessions and challenges, ME ID observations (private evidence is deleted after retention), supplier proofs, payment operations and transactions, relayer state and gas ledger, vault list and agents, agent credentials (hash only), platform stop switch, alert state, arena state. |
| Jobs database | `guardian-jobs` | Model jobs, scoped to owner, chain and vault. Invoice text is not stored, only its hash and the proposal. |

The jobs Worker has no binding to the identity database. The app overlays payment status when it returns a job. Table definitions are in [`data-model.md`](data-model.md) and `web/migrations/`. Staging uses its own pair of databases.

## On chain and off chain

| On chain | Off chain |
| --- | --- |
| Vault funds, owner, caps, policy version, freeze state | ME ID lookup (the claim carries only a digest of the evidence) |
| Approved supplier records (payee ID, payout address, version, proof digest) | Supplier signature (kept in D1, shown only as a digest) |
| Agent mandates and issuer epochs | Model output, invoice text, owner review of it |
| Every payment decision with its reason | Operation queue, gas budgets, rate limits, retention |

## Limits worth knowing

- The vault checks the recipient for the supplier ID in the intent. It cannot tell that an invoice was meant for a different approved supplier.
- Native MEC movement is not independently verified when the RPC does not provide a transaction trace. The vault event remains available.
- The relayer allows one unconfirmed transaction at a time. A transaction stuck past its deadline plus 120 seconds is cancelled with a zero-value self-transfer on the same nonce.

## Budgets and rate limits

| Control | Value |
| --- | --- |
| Payment operations | 10 per vault per UTC day (owner and agent share it) |
| Relayer gas | 3e10 wei per vault and 1e12 wei for the platform per UTC day |
| Model jobs | 20 per owner and 500 for the platform per UTC day |
| ME ID lookups | 6 per wallet per minute, 20 per wallet per day, 2,000 per day for the platform |
| Agent requests | 30 per minute per client network (IPv6 grouped by /64), 60 per minute per credential |
| Verifier routes | 30 per minute per client network (mandate list 20) |
| Sign-in routes | 20 per minute per client network |

The platform stop switch (`platform_control`) pauses payments. While paused, no payment is prepared, no agent signature is accepted and nothing is relayed. Owner wallet actions and stuck-transaction cancellation still work.
