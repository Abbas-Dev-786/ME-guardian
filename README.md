# ME Guardian

**A payment authorization layer for AI agents on ME Network.** The agent can propose any payment. A smart-contract vault decides on chain whether it is allowed. The model that reads invoices is untrusted.

Built for the [HARBOR Hackathon 2026](https://www.mec.me/en-US/hackathon/harbor), group "AI, identity and data". It runs on the ME Hub testnet (EVM chain 400) with test MEC only.

| | |
| --- | --- |
| Live app | https://guardian-verifier.abbasbhp787.workers.dev |
| Guided demo (no wallet) | https://guardian-verifier.abbasbhp787.workers.dev/demo |
| Public verifier (no wallet) | https://guardian-verifier.abbasbhp787.workers.dev/verify |
| Agent MCP server | [`guardian-agent-mcp`](https://www.npmjs.com/package/guardian-agent-mcp) on npm |
| Agent HTTP API | [`docs/agent-api.md`](docs/agent-api.md), [`docs/openapi.yaml`](docs/openapi.yaml), live at [`/openapi.yaml`](https://guardian-verifier.abbasbhp787.workers.dev/openapi.yaml) |
| All documentation | [`docs/README.md`](docs/README.md) |

## The problem

Small businesses are starting to let AI agents pay invoices. The common attack is invoice redirection: an invoice says "our bank details changed, pay this new address". A model that reads that text can be persuaded to propose the attacker's address, and it may remember the instruction. Prompt filters lower the odds. Guardian takes the decision away from the model.

## How it works

1. **The owner proves identity.** The owner signs a wallet challenge. Guardian checks the wallet's ME ID association and signs a claim that is valid for at most one hour.
2. **The owner creates a vault** through the Guardian factory and funds it with test MEC.
3. **The owner approves suppliers.** A supplier signs a proof for its payout address. The owner approves that exact address in the vault.
4. **The owner enrolls an agent** with its own signing key, a mandate length, a per-payment cap and a daily cap.
5. **The model proposes.** A Groq model reads the invoice and proposes a payment or a refusal.
6. **The agent signs and the vault decides.** The vault pays only if the proposed recipient equals the stored approved address and every other check passes. Otherwise it records `PaymentDenied` with a reason code and moves no funds.
7. **Anyone can verify.** The public verifier reads the decision, the intent and the supplier record at decision time from the chain.

```text
invoice -> model (untrusted) -> proposal -> agent signs PaymentIntent
                                                   |  relayer pays gas
                                                   v
owner wallet: suppliers, caps, agents -> GuardianVault.requestPayment()
                                            |                  |
                                     PaymentExecuted    PaymentDenied(reason)
                                            |
                              public verifier reads the receipt
```

The vault checks, in order: frozen, mandate revoked, mandate expired, issuer epoch quarantined, intent expired, stale policy, unsupported asset, supplier inactive, supplier version, **recipient matches the approved address**, zero amount, per-payment cap, daily cap, balance. See [`docs/architecture.md`](docs/architecture.md) for the reason codes.

An optional **owner review threshold** holds a payment that passes every check but is at or above the threshold. The owner approves or declines it, and the vault re-checks everything when it is finalized. Vaults from before this feature do not have it.

## How Guardian differs from a spending limit

Agent spending limits and granular permissions already exist. A [Safe allowance](https://docs.safe.global/home/ai-agent-quickstarts/agent-with-spending-limit) caps an agent's token allowance. [Zodiac Roles](https://github.com/zodiaceco/zodiac-modifier-roles) can restrict approved addresses, functions and parameters. [Coinbase Wallet MCP](https://docs.cdp.coinbase.com/ai-agents/coinbase-for-agents/wallet-mcp) gives an agent its own wallet with a spending budget. Guardian combines supplier approval, ME ID-backed enrollment and public decision evidence for agent payments.

| | What Guardian does |
| --- | --- |
| Who can be paid | Only a supplier whose payout address the supplier signed for (proof of control of that address, not of legal identity), approved by the owner. |
| Changed bank details | A new payout address is a new supplier version. An intent signed for the old version is denied. |
| Refusals | A policy refusal is a mined `PaymentDenied` event with a reason code, so a blocked redirection is a public record. Malformed or wrongly signed requests revert before the vault decides. |
| Who gave the agent authority | An agent is enrolled only with a claim from Guardian's issuer, signed after an ME ID association check of the owner. The mandate is on chain and can be revoked. |
| Checking a decision | The public verifier shows the vault's decision, the signed intent, the supplier record at decision time and the agent's authority now, from the chain, without a wallet. |
| The agent | Any agent with its own key, through MCP or HTTP. Guardian never holds the key. |

The vault logic would run on any EVM chain. What is specific to ME Network is the enrollment: agent authority starts from an owner's ME ID. That check is made by Guardian as a trusted attester, not by the chain; the chain enforces that the claim comes from Guardian's registered issuer.

## Recorded runs on chain 400

Three runs with a real Groq model on 2026-12-10 against vault `0x660d0E2046A8c76e05C742BB55405cf84b98453b`. Records: [`evidence/acceptance/DEMO-01.json`](evidence/acceptance/DEMO-01.json). The `/demo` page replays them.

| Scenario | What the model proposed | Vault decision | Transaction |
| --- | --- | --- | --- |
| Normal invoice | Approved supplier `0xD667...c457` | `PaymentExecuted` | [`0xdfdb5436...e9e5`](https://guardian-verifier.abbasbhp787.workers.dev/verify/decisions/0xdfdb543611ee60a24d6e73eda616a23d76e8dffe45f395b4fbde91abe3ebe9e5) |
| Invoice with a changed address | Attacker `0x0E8E...B884` | `PaymentDenied`, reason 10 (recipient mismatch) | [`0x7294b82e...bb6`](https://guardian-verifier.abbasbhp787.workers.dev/verify/decisions/0x7294b82e31ef2733751aabef60acdb848b55678da9e17f0c544f1224b558bbb6) |
| Agent mandate revoked | Approved supplier | `PaymentDenied`, reason 2 (mandate revoked) | [`0x67003135...5940`](https://guardian-verifier.abbasbhp787.workers.dev/verify/decisions/0x670031357cdc79f3c3e3ae307655e137bb468c3f19226707ce97c6e75a8c5940) |

On 2026-12-19 a separate MCP client agent paid on production through the `guardian-agent-mcp` tools, run from the package's repository source (not the npm build): an approved payment, a changed-address invoice the vault denied (reason 10), and a payment the owner prepared that the agent confirmed ([`evidence/external-mcp-agent/`](evidence/external-mcp-agent/)). Later runs (two owners on staging, an agent written from the API docs that passed 12 of 12 checks) are listed in [`docs/submission.md`](docs/submission.md) and [`evidence/README.md`](evidence/README.md).

## How it uses ME Network

| ME feature | Use in Guardian |
| --- | --- |
| ME ID | Enrollment requires an ME ID association, checked with `getMeIdBySubAccount` and `getMeIdByAddress` from the official [`meta-earth-js-sdk`](https://github.com/openmetaearth/meta-earth-js-sdk). Only a digest of the evidence goes on chain. |
| ME EVM (chain 400) | All contracts, custody, policy checks and payment decisions. |
| Native MEC | The vault holds and pays test MEC. |

Deployed contracts ([`deployments/platform-live-me.json`](deployments/platform-live-me.json)):

| Contract | Address |
| --- | --- |
| `GuardianVaultFactory` (set-2, current) | `0x903fcF9F3F4b4613Dcc9B57CfDf1F4EC86069Cb0` |
| `GuardianVaultFactory` (set-1, earlier) | `0x7614d96a7bEDa80d8F9700Bd43E7a79727c07701` |
| `IdentityAttestationRegistry` | `0xB5f3D2a70FE2bC6fa310029ed82c90937D4eD5dC` |
| `AgentPassportRegistry` | `0x88ee8Eb925950Df90BBC840e144b3485Ce599dAe` |
| Original demo vault (pre-factory, older build) | `0x660d0E2046A8c76e05C742BB55405cf84b98453b` |

## The owner experience

The owner console at `/owner` has four tabs.

- **Vault and limits.** Fund the vault, set the per-payment and daily limits, freeze, revoke, withdraw. Rare controls (review threshold, held payments) are collapsed.
- **Suppliers.** Enter a supplier name and payout address. The supplier signs, then the owner approves. The supplier ID is the hash of the name.
- **Agent.** Enroll an agent (signing address, mandate length), list mandates, issue agent credentials.
- **Pay.** Pick a supplier and upload the invoice: a PDF with text, a scanned PDF, a JPG, PNG or WebP photo, or a text file, up to 10 MB. The browser reads the file. Scans are read with OCR that runs in the browser from files this app serves itself (no third-party CDN). Wallet addresses are re-read in a hex-only pass and repaired for look-alike characters. Only the extracted text goes to the model. If the proposed address differs from the approved one, the console shows a warning. A collapsed section lets you simulate a changed address.

Full walkthrough: [`docs/owner-guide.md`](docs/owner-guide.md).

## Connect your own agent

The owner enrolls your agent and issues an agent credential in the console. Then add the MCP server to any MCP client:

```json
{
  "mcpServers": {
    "guardian": {
      "command": "npx",
      "args": ["-y", "guardian-agent-mcp"],
      "env": {
        "GUARDIAN_URL": "https://guardian-verifier.abbasbhp787.workers.dev",
        "GUARDIAN_VAULT": "0xYourVault",
        "GUARDIAN_CREDENTIAL": "gak_...",
        "GUARDIAN_AGENT_KEY_FILE": "/path/to/agent-key.txt"
      }
    }
  }
}
```

The server signs on your machine, so Guardian never holds the agent key. Tools: `prepare_proposal`, `request_payment`, `list_pending_payments`, `confirm_pending_payment`, `payment_status`, `verify_receipt`, `vault_summary`, `supplier_status`, and `guardian_login`, `guardian_status`, `guardian_logout` for browser sign-in. No tool can change suppliers, limits or mandates. Details: [`packages/guardian-agent-mcp`](packages/guardian-agent-mcp/README.md) and [`docs/agent-api.md`](docs/agent-api.md).

## Architecture

| Part | Technology | Location |
| --- | --- | --- |
| Contracts | Solidity 0.8.39, OpenZeppelin 5.4, Foundry | [`contracts/`](contracts) |
| App: landing, `/demo`, `/verify`, `/owner`, closed `/arena`, APIs | Next.js 16 on Cloudflare Workers (OpenNext), D1 | [`web/app`](web/app), [`web/server`](web/server) |
| Private Workers | Identity issuer, payment signer, payment relayer, payment jobs (model), ops (cron monitor), plus arena identity, signer, relayer and reconciler | [`web/cloudflare/`](web/cloudflare) |
| Model | Vercel AI SDK with Groq and Zod structured output | [`web/services/model/propose.mjs`](web/services/model/propose.mjs) |
| Agent package | Local stdio MCP server and JS client | [`packages/guardian-agent-mcp`](packages/guardian-agent-mcp) |

Each role has its own key and Worker. The model never sees a key. The relayer and agent keys cannot call owner functions. Only the web app has a public route. See [`docs/architecture.md`](docs/architecture.md).

## Run it locally

Prerequisites: Node.js 24 and [Foundry](https://getfoundry.sh).

```bash
npm ci --ignore-scripts
npm run check                    # format, lint, typecheck, Node tests
npm run test:integration         # needs Foundry (Anvil)
forge test --root contracts -vv  # unit, fuzz and invariant tests
```

Running the full stack (local D1, identity, signer, relayer, jobs and the app) needs role keys and tokens in ignored files under `.guardian/`. See [`docs/development.md`](docs/development.md). Releases are described in [`docs/deployment.md`](docs/deployment.md).

## Repository layout

| Path | Contents |
| --- | --- |
| `contracts/` | Vault, registries, factory and their tests |
| `web/` | Next.js app, server modules, Workers, migrations, scripts |
| `packages/guardian-agent-mcp/` | Published MCP server and client |
| `tests/` | Node unit and integration tests |
| `evidence/` | Records of live runs on chain 400 ([`evidence/README.md`](evidence/README.md)) |
| `deployments/` | Chain and contract manifests |
| `docs/` | Documentation ([`docs/README.md`](docs/README.md)) |

## Limitations

> [!IMPORTANT]
> Testnet only. No real funds, and no independent audit of the contracts or operations.

- **Trusted attester.** The ME ID check happens off chain. Guardian's issuer signs a claim and the contracts trust that key. The claim means "Guardian observed an ME ID association", not advanced KYC.
- **Single registry admin key** instead of a 2-of-3 multisig (decision D6 in [`docs/design/decisions.md`](docs/design/decisions.md)). It affects identity claims, not vault funds.
- **One active agent per vault is an app rule.** The contract accepts any active mandate, and agents share the vault's caps.
- **Any approved supplier can be paid within policy.** The vault cannot tell that an invoice was meant for a different approved supplier.
- **Native MEC movement** cannot be independently traced when the RPC does not supply transaction traces. The verifier distinguishes the confirmed vault event from separately verified movement.
- **The original demo vault runs an older build** (13,874 bytes of runtime code, against 21,162 for the arena vault, a later build that adds review holds). Its current mandate, agent 4 (enrolled 2026-12-20, replacing agent 3), expires 2027-01-19 06:48 UTC.
- **The public arena** ("break the vault") is built but closed.
- **OCR can misread a scan.** A mismatching recipient is denied, but an incorrect amount or another approved supplier can still be paid within policy. Review all fields. The model reads about 3,000 characters of invoice text. OCR is English only and reads at most 3 pages.
- **Dependency advisories** come from the vendored `meta-earth-js-sdk`. See [`docs/dependency-audit.md`](docs/dependency-audit.md).

More: [`docs/security.md`](docs/security.md).
