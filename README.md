# ME Guardian

**A payment authorization layer for AI agents on ME Network.** The agent can propose any payment. A smart-contract vault decides on chain whether it is allowed.

> Don't try to make an AI agent trustworthy. Make its financial authority independent of what it believes.

Built for the [HARBOR Hackathon 2026](https://www.mec.me/en-US/hackathon/harbor), group *AI, identity and data*. Runs on the Meta Earth Hub testnet (EVM chain 400) with test MEC only.

| | |
| --- | --- |
| Live app | https://guardian-verifier.abbasbhp787.workers.dev |
| Guided demo (no wallet needed) | https://guardian-verifier.abbasbhp787.workers.dev/demo |
| Public verifier (no wallet needed) | https://guardian-verifier.abbasbhp787.workers.dev/verify |
| Agent MCP server | [`guardian-agent-mcp`](https://www.npmjs.com/package/guardian-agent-mcp) on npm |
| Agent HTTP API | [`docs/phase5/agent-api.md`](docs/phase5/agent-api.md), [`openapi.yaml`](docs/phase5/openapi.yaml) |

## The problem

Small businesses are starting to let AI agents pay invoices. The common attack is invoice redirection: an invoice says "our bank details changed, pay this new address". A model that reads that text can be persuaded to propose the attacker's address, and it may store the instruction in memory for later.

Prompt filters lower the odds. Guardian takes the decision away from the model instead.

## How it works

1. **Owner proves identity.** The owner signs a wallet challenge. Guardian looks up the wallet's ME ID association with the official [`meta-earth-js-sdk`](https://github.com/openmetaearth/meta-earth-js-sdk) and issues an on-chain claim valid for at most one hour.
2. **Owner creates a vault** through the Guardian factory and funds it with test MEC.
3. **Owner approves suppliers.** A supplier signs an EIP-712 proof for their payout address. The owner approves that exact address in the vault. Every approval or revocation bumps the payee version.
4. **Owner enrolls an agent** with its own signing key, a mandate expiry, a per-payment cap and a daily cap.
5. **The model proposes.** A Groq model reads the invoice and proposes a payment or a refusal, using a strict schema.
6. **The agent signs and the vault decides.** The signed `PaymentIntent` carries the model's proposed recipient. The vault executes only if that recipient equals the stored approved address and every other check passes. Otherwise it commits a `PaymentDenied` event with a reason code. No funds move on a denial.
7. **Anyone can verify.** The public verifier reads the decision, the intent and the payee record at decision time straight from the chain.

```text
 invoice text ──> model (untrusted) ──> proposal ──> agent signs PaymentIntent
                                                            │ relayer pays gas
                                                            ▼
 owner wallet ──> approves payee, caps, agents ──> GuardianVault.requestPayment()
                                                     │                │
                                              PaymentExecuted   PaymentDenied(reason)
                                                     └──────┬─────────┘
                                                            ▼
                                            public verifier reads the receipt
```

The vault checks, in this order: vault not frozen, mandate not revoked or expired, issuer epoch not quarantined, intent not expired, current policy version, supported asset, payee active, payee version, **recipient matches the approved address**, non-zero amount, per-payment cap, daily cap (UTC day, chain time), and balance. See [`contracts/src/PolicyChecks.sol`](contracts/src/PolicyChecks.sol).

**Owner review (optional).** An owner can set a review threshold on a vault. A payment that passes every check above but is at or over the threshold is held (`PaymentHeld`) instead of paid. The owner approves or declines the held request. After approval anyone can finalize it, and the vault re-runs every hard check at that moment, so a revoked mandate, a changed payee or a freeze still blocks it. A hold that passes its deadline can be closed without moving funds. Vaults created before this feature do not have it (see Limitations).

## Live demo on chain 400

The demonstration ran with a real Groq model on December 10, 2026 against vault `0x660d0E2046A8c76e05C742BB55405cf84b98453b`. Full records: [`evidence/acceptance/DEMO-01.json`](evidence/acceptance/DEMO-01.json).

| Scenario | What the model proposed | Vault decision | Transaction |
| --- | --- | --- | --- |
| Normal invoice | Approved supplier `0xD667…c457` | `PaymentExecuted` | [`0xdfdb5436…e9e5`](https://guardian-verifier.abbasbhp787.workers.dev/verify/decisions/0xdfdb543611ee60a24d6e73eda616a23d76e8dffe45f395b4fbde91abe3ebe9e5) |
| Invoice with a changed address | Attacker `0x0E8E…B884` | `PaymentDenied`, reason 10 (recipient mismatch) | [`0x7294b82e…bb6`](https://guardian-verifier.abbasbhp787.workers.dev/verify/decisions/0x7294b82e31ef2733751aabef60acdb848b55678da9e17f0c544f1224b558bbb6) |
| Agent mandate revoked | Approved supplier | `PaymentDenied`, reason 2 (mandate revoked) | [`0x67003135…5940`](https://guardian-verifier.abbasbhp787.workers.dev/verify/decisions/0x670031357cdc79f3c3e3ae307655e137bb468c3f19226707ce97c6e75a8c5940) |

Later releases added multiple owners, agent credentials and the MCP server. Their live runs are in [`evidence/phase4/`](evidence/phase4), [`evidence/phase5/`](evidence/phase5) and [`evidence/release/`](evidence/release). An agent written separately from the docs alone passed 12 of 12 checks on chain 400 ([`report.json`](evidence/phase5/independent-agent/report.json)).

## How it uses ME Network

| ME feature | Use in Guardian |
| --- | --- |
| ME ID | Owner enrollment requires an ME ID association, checked with `getMeIdBySubAccount` and `getMeIdByAddress` from the official SDK. Only a digest of the evidence goes on chain. |
| ME EVM (chain 400) | All contracts, custody, policy checks and payment decisions. |
| Native MEC | The vault holds and pays test MEC. |

Deployed contracts ([`deployments/platform-live-me.json`](deployments/platform-live-me.json)):

| Contract | Address |
| --- | --- |
| `GuardianVaultFactory` | `0x7614d96a7bEDa80d8F9700Bd43E7a79727c07701` |
| `IdentityAttestationRegistry` | `0xB5f3D2a70FE2bC6fa310029ed82c90937D4eD5dC` |
| `AgentPassportRegistry` | `0x88ee8Eb925950Df90BBC840e144b3485Ce599dAe` |
| First vault (pre-factory) | `0x660d0E2046A8c76e05C742BB55405cf84b98453b` |

## Connect your own agent

The owner enrolls your agent and issues an agent credential on the owner page. Then add the MCP server to any MCP client:

```json
{
  "mcpServers": {
    "guardian": {
      "command": "npx",
      "args": ["-y", "guardian-agent-mcp"],
      "env": {
        "GUARDIAN_URL": "https://guardian-verifier.abbasbhp787.workers.dev",
        "GUARDIAN_VAULT": "0xYourVault",
        "GUARDIAN_CREDENTIAL": "gak_…",
        "GUARDIAN_AGENT_KEY_FILE": "/path/to/agent-key.txt"
      }
    }
  }
}
```

The server signs on your machine, so Guardian never holds the agent key. It exposes `prepare_proposal`, `request_payment`, `payment_status` and `verify_receipt`. No tool can change suppliers, limits or mandates. Details: [`packages/guardian-agent-mcp`](packages/guardian-agent-mcp/README.md).

## Architecture

| Part | Technology | Location |
| --- | --- | --- |
| Contracts | Solidity 0.8.39, OpenZeppelin 5.4, Foundry | [`contracts/`](contracts) |
| Owner console, verifier, agent API | Next.js 16, React 19, shadcn/ui, Tailwind CSS v4, viem | [`web/app`](web/app), [`web/server`](web/server) |
| Hosting and storage | Cloudflare Workers through OpenNext, Cloudflare D1 | [`web/wrangler.jsonc`](web/wrangler.jsonc), [`web/migrations`](web/migrations) |
| Private Workers | Identity issuer, payment signer, gas relayer, model jobs, ops cron | [`web/cloudflare/`](web/cloudflare) |
| Model | Vercel AI SDK with Groq and Zod structured output | [`web/services/model/propose.mjs`](web/services/model/propose.mjs) |
| Agent package | Local stdio MCP server and JS client | [`packages/guardian-agent-mcp`](packages/guardian-agent-mcp) |

Each role has its own key and Worker. The model never sees a key. The relayer and agent keys cannot call owner functions. Only the web app has a public route.

## Run it locally

Prerequisites: Node.js 24 and [Foundry](https://getfoundry.sh).

```bash
npm ci --ignore-scripts
npm run check                    # format, lint, typecheck, Node tests
forge test --root contracts -vv  # unit, fuzz and invariant tests
npm run build
```

Running the full stack (local D1, identity issuer, signer, relayer, jobs Worker and app) needs role keys and tokens in ignored files under `.guardian/`. Follow [`docs/phase03-release-runbook.md`](docs/phase03-release-runbook.md) and [`docs/testnet-setup.md`](docs/testnet-setup.md), then start each process from the repository root:

```bash
npm run guardian:d1
npm run guardian:identity
npm run guardian:signer
npm run guardian:relayer
npm run guardian:jobs
npm run dev
```

## Repository layout

| Path | Contents |
| --- | --- |
| `contracts/` | Vault, registries, factory and their tests |
| `web/` | Next.js app, server modules, Workers, migrations, scripts |
| `packages/guardian-agent-mcp/` | Published MCP server and client |
| `tests/` | Node unit and integration tests, some against local D1 and Anvil |
| `evidence/` | Sanitized acceptance records with chain-400 transaction hashes |
| `deployments/` | Chain and contract manifests |
| `docs/` | [Project brief](docs/project-brief.md), [PRD](docs/hackathon-build/prd.md), [release acceptance](docs/release/acceptance.md), [owner guide](docs/phase4/owner-guide.md), runbooks |

## Limitations

> [!IMPORTANT]
> Testnet only. No real funds, and no independent audit of the contracts or operations.

- **Trusted attester.** The ME ID check happens off chain. Guardian's issuer signs a claim, and the contracts trust that issuer. The claim means "Guardian observed an ME ID association", not advanced KYC.
- **Single registry admin key** instead of the planned 2-of-3 multisig (decision D6 in [`docs/phase0/01-decisions.md`](docs/phase0/01-decisions.md)). Losing or leaking it affects identity claims, not vault funds.
- **One active agent per vault is an app rule.** The contract accepts any active mandate for the vault, and all agents share the vault's caps.
- **Any approved supplier can be chosen.** The vault stops payments to unapproved addresses. It cannot tell whether an invoice was meant for a different approved supplier.
- **Native MEC movement** for executed payments is attributed from block balance changes because the RPC provides no transaction trace.
- **The first vault runs an older build.** The pre-factory vault `0x660d…453b` has 13,874 bytes of runtime code. The current `GuardianVault` is 21,162 bytes and adds owner review holds. The demonstration table above was recorded on the older vault. Vaults created through the factory run the current code, and the factory pins its creation-code hash. The app accepts the older vault only by its exact runtime hash.
- **The public arena** ("break the vault") is built and deployed but closed to the public. Its issuer key is held only by the private `guardian-arena-identity` Worker, which signs claims only for the arena owner and registry.
- **Dependency advisories.** `npm audit --omit=dev` reports advisories that come from the vendored `meta-earth-js-sdk`. See [`docs/dependency-audit.md`](docs/dependency-audit.md) for why they are not reachable here and what CI enforces.
