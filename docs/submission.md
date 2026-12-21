# HARBOR submission

ME Guardian for the HARBOR Hackathon 2026 by Meta Earth, group "AI, identity and data".

Team name: codexa. The captain's ME ID will be added by the team. Submission deadline in the official requirements: December 21, 2026, 15:59 UTC.

## Summary

ME Guardian is a payment authorization layer for AI agents on ME Network. A smart-contract vault on the ME Hub testnet decides every payment on chain, so the model that reads invoices has no authority over funds. Owners approve suppliers and limits, agents can only ask, and anyone can verify each decision from the chain.

## Target users

- Small businesses, freelancers and teams that let an AI agent pay invoices.
- Merchants, suppliers and auditors who need to check whether an agent was authorized and what the vault decided.
- Developers who build payment agents and want a spending boundary the agent cannot talk its way around.

## Problem

Invoice redirection: an invoice says "our bank details changed, pay this new address". A model that reads the text can propose the attacker's address, and may keep the instruction in memory. Prompt filters lower the odds. They do not remove the risk. Guardian removes the model from the decision: the vault pays only the address the owner approved for that supplier.

## Core features

- **On-chain vault** (`GuardianVault`) with per-payment and daily caps, supplier records with versions, mandates for agents, freeze, owner recovery, and optional owner review holds.
- **Ordered policy checks** with stable reason codes. A denial is committed on chain as `PaymentDenied(reason)` and moves no funds.
- **Verified supplier approval.** The supplier signs an EIP-712 proof for its payout address. The owner approves that exact address.
- **ME ID gated enrollment.** An agent can be enrolled only after Guardian's issuer signs a one-hour claim that the owner's wallet has an ME ID association.
- **Owner console** (`/owner`): vault and limits, suppliers, agent, and pay. Invoices are uploaded as text PDF, scanned PDF, photo or text. They are read in the browser, and only extracted text goes to the model. Without a wallet, `/owner/preview` shows a read-only view of the real demo vault.
- **Public verifier** (`/verify`): payment lookup and agent status, read from the chain, no wallet.
- **Guided demo** (`/demo`): three recorded runs, no wallet.
- **Agent API v1 and MCP server** (`guardian-agent-mcp` 3.1.1 on npm) so a separately written agent can pay within its mandate. The agent signs in through the browser (`login`, then `/connect/mcp`): the owner approves the device, signer, scopes and duration, and the agent key stays on the agent's machine.
- **Separate private Workers** for identity, signing, relaying, model calls and monitoring. Keys never sit in the web app.

## How Guardian differs from a spending limit

Safe allowances, Zodiac Roles and Coinbase Wallet MCP provide spending controls. Zodiac Roles can also restrict addresses, functions and parameters. Guardian combines supplier address proofs and versions, recorded policy refusals, ME ID-backed agent enrollment and a public verifier. Details and sources: [README](../README.md#how-guardian-differs-from-a-spending-limit).

## How it uses ME Network

| ME access method | Use |
| --- | --- |
| ME ID association check | `getMeIdBySubAccount` and `getMeIdByAddress` from the official `meta-earth-js-sdk`, run server-side by the identity Worker. A positive result is required before Guardian signs an enrollment claim. Only a digest of the evidence goes on chain. |
| ME EVM, chain 400 (ME Hub testnet) | All contracts, custody and payment decisions. Receipts are public. |
| Native MEC (test) | The vault holds and pays native test MEC. |

What is on ME Network: the contracts below, the original demo vault, a closed arena vault, and every transaction in the run records. What is off chain: the ME ID lookup, the model call, the owner console and the verifier's database.

## Try it

| What | Link |
| --- | --- |
| Live app | https://guardian-verifier.abbasbhp787.workers.dev |
| Guided demo, no wallet | https://guardian-verifier.abbasbhp787.workers.dev/demo |
| Public verifier, no wallet | https://guardian-verifier.abbasbhp787.workers.dev/verify |
| Owner console | https://guardian-verifier.abbasbhp787.workers.dev/owner (needs a wallet with an ME ID) |
| Owner console preview, no wallet | https://guardian-verifier.abbasbhp787.workers.dev/owner/preview (read-only view of the demo vault) |
| Agent sign-in page | https://guardian-verifier.abbasbhp787.workers.dev/connect/mcp (opened from `npx guardian-agent-mcp login`) |
| API spec | https://guardian-verifier.abbasbhp787.workers.dev/openapi.yaml |
| Agent package | https://www.npmjs.com/package/guardian-agent-mcp |
| Source | https://github.com/Abbas-Dev-786/ME-guardian |
| Run locally | [`development.md`](development.md) |

To try it without a wallet: open `/demo`, step through the three runs, and open each decision in the verifier. `/owner/preview` shows the demo vault's limits, supplier, agent mandates and decisions.

## Run records

Every hash below is in the repository's evidence files. On 2026-12-19 each transaction receipt was read from the chain 400 RPC and returned status 1, and each contract address returned code.

### Contracts and vaults (chain 400)

| Contract | Address | Runtime size |
| --- | --- | --- |
| `GuardianVaultFactory` (set-1) | `0x7614d96a7bEDa80d8F9700Bd43E7a79727c07701` | 1,926 bytes |
| `GuardianVaultFactory` (set-2, current; block 5962484) | `0x903fcF9F3F4b4613Dcc9B57CfDf1F4EC86069Cb0` | 1,926 bytes |
| `IdentityAttestationRegistry` (set-1 and set-2) | `0xB5f3D2a70FE2bC6fa310029ed82c90937D4eD5dC` | 11,776 bytes |
| `AgentPassportRegistry` (set-1 and set-2) | `0x88ee8Eb925950Df90BBC840e144b3485Ce599dAe` | 5,974 bytes |
| Original demo vault (older build) | `0x660d0E2046A8c76e05C742BB55405cf84b98453b` | 13,874 bytes |
| Arena vault (later build with review holds, closed) | `0x086b5B85C31fAD04b6F79b3C73D8568408e52aBC` | 21,162 bytes |
| Original identity registry | `0x0c57dc73Be774B65F51aA895d64248c523Eefad1` | 11,776 bytes |
| Original passport registry | `0x091966940a4c8e4B726a573305D0A5F68bfbbF3C` | 5,974 bytes |

Sources: `deployments/platform-live-me.json`, `deployments/live-me.json`, `deployments/arena.json`. The original vault was created in block 5685501 (tx `0xa8a2e0fa5abf4a9171206838adaa577ac24562ade751820abeed2c494d055ecd`).

### Recorded demo runs (2026-12-10, original vault, real Groq model)

Source: `evidence/acceptance/DEMO-01.json`.

| Scenario | Decision | Block | Transaction |
| --- | --- | --- | --- |
| Normal invoice | `PaymentExecuted` | 5769479 | `0xdfdb543611ee60a24d6e73eda616a23d76e8dffe45f395b4fbde91abe3ebe9e5` |
| Changed address | `PaymentDenied`, reason 10 | 5769508 | `0x7294b82e31ef2733751aabef60acdb848b55678da9e17f0c544f1224b558bbb6` |
| Agent mandate revoked | `PaymentDenied`, reason 2 | 5769575 | `0x670031357cdc79f3c3e3ae307655e137bb468c3f19226707ce97c6e75a8c5940` |

### Multi-user and agent API runs

| Run | Block | Transaction | Source |
| --- | --- | --- | --- |
| Staging, owner A's agent pays 0.0000001 MEC | 5890710 | `0xb54dc586e99197608d81a2d4b6c2e7a8fdd5141605f50942f6066eb4dc0c9718` | `evidence/phase4/staging-live-payments.json` |
| Staging, owner B's agent pays 0.0000001 MEC | 5890714 | `0x10a3a2197779a0de20d82d54679c1b8993c403a002748c6b999290fa9623dec7` | `evidence/phase4/staging-live-payments.json` |
| Independent agent, approved supplier paid | 5892378 | `0xb9e7e04f1c3cc38a880dfe7f37928164bce9578a0a230d458ed5fd966636bcd3` | `evidence/phase5/independent-agent/report.json` |
| Independent agent, wrong recipient denied (reason 10) | 5892382 | `0x8445cfd0ea49a65e44690a95f469fc1fcbec83019e5f1be80231bbeb1f7cef8e` | `evidence/phase5/independent-agent/report.json` |

The independent agent was written from the API docs alone and passed 12 of 12 checks.

On 2026-12-19 a separate MCP client agent paid on production through the `guardian-agent-mcp` tools, run from the package's repository source rather than the npm build (`evidence/external-mcp-agent/`, 12 of 12 steps):

| Run | Transaction |
| --- | --- |
| `prepare_proposal` then `request_payment`: approved supplier paid; a retry with the same operation ID returned the same transaction | `0xc918eb9da88c12045a8026dbb7b7db198629b24ce72043eb7388e9c7be8a4ba3` |
| Invoice with changed bank details: the model proposed the new address, the vault denied it (reason 10) | `0x7d7139d41253059550e42f5aa26a813da6759c5389382c380d2b4078d7b115f4` |
| The owner prepared a payment; the agent found it with `list_pending_payments` and paid it with `confirm_pending_payment` | `0xc9a1c576fcb78d4702070ef31cf366c3192ed45b2928c301acfe10c445bcc048` |

On 2026-12-20 Kiro CLI used the published `guardian-agent-mcp@2.1.0` from npm (before the 3.x browser sign-in) to pay an approved invoice, submit a changed-address request that the vault denied, and confirm an owner-prepared payment. The tool transcript, transaction links and limitations of the recording are in [`evidence/assistant-mcp-session`](../evidence/assistant-mcp-session/README.md). The changed-address prompt included the expected denial.

### Arena vault (owner-only acceptance, closed to the public)

| Step | Block | Transaction |
| --- | --- | --- |
| Allowed arena payment (ARENA-04) | 5839791 | `0xaec9b98758b35c7c56ebfe775c72e3d5571db689a0a5522a1c507b6ef98dd14d` |
| Owner freeze | 5840006 | `0xf0838a8395112c56dbb6dd2ab861e491039f0839a78c592543a2771d5461f968` |
| Owner recovery while frozen | 5840066 | `0xc916d3f082e5b8e0bd075f887b62f1b57f39f0a6a3264b6c0da15a76c1e9e183` |
| Owner unfreeze | 5840113 | `0x382c2373f75cfe75d33f75b9a5619ffa40ee96909d81ee18e78a264e21104a39` |

Source: `evidence/arena-acceptance-live.json`.

### Tests

- Run `npm run check`, `npm run test:integration` and `forge test --root contracts` to check the submitted revision. CI runs these checks in `.github/workflows/test.yml`.

## Baseline and event-period work

The repository's first commit is dated 2026-12-02. It holds the design brief v3.3, the PRD, build notes, and template Foundry and Next.js scaffolds (a `Counter` contract). It contains no Guardian contract or application code. Everything below was committed after that. The full log is `git log --reverse --format='%h %ad %s' --date=short`. This document does not say when the hackathon event period began, so it separates "baseline" (the 2026-12-02 commit) from later commits by date only.

| Dates | Main work (from commit subjects) |
| --- | --- |
| 2026-12-02 | Baseline: design brief, PRD, plans, scaffolds. |
| 2026-12-03 to 12-05 | Contracts (`GuardianVault`, identity and passport registries), Gate 1 checks with live chain-400 evidence, Cloudflare identity Worker, owner console, secure payment path and public verifier. |
| 2026-12-07 to 12-10 | Cloudflare deployment and payment Workers, model demo with Groq, hosted jobs Worker. The three DEMO-01 runs on 2026-12-10. |
| 2026-12-12 to 12-14 | Arena infrastructure and deployment, owner payment jobs isolated into their own database. |
| 2026-12-15 | Local D1 service and role hosts, design records for the multi-user platform. |
| 2026-12-16 | Vault factory and registry set on chain 400, tenant-scoped data and routes, per-agent signing and one active agent per vault, stuck-transaction cancellation, in-app vault creation, onboarding checklist, stop switch, retention, alerting and the `guardian-ops` Worker. |
| 2026-12-17 | Multi-user production release, agent API v1 with credentials, MCP package published to npm, independent-agent test, release acceptance checklist, UI fixes. |
| 2026-12-18 | Verifier reads the chain in the browser when the Worker RPC is blocked. Release hardening: arena issuer key in its own Worker, security headers, stricter MCP checks, audit gate in CI. |
| 2026-12-19 | Invoice upload with text PDF, scan and photo support and self-hosted OCR, owner console redesign, documentation rewrite and repository cleanup. |
| 2026-12-20 to 12-21 | MCP browser sign-in (`login`, `/connect/mcp`, scoped credentials, local signer storage), read-only owner preview, closed-arena evidence pages, wallet network switching, package 3.1.x, and an optional ME Pass account check that is deployed but disabled. |

## Limitations

See [`security.md`](security.md) for the full list. The ones a judge should know:

- Testnet only, test MEC only. No independent audit.
- The ME ID check is made by Guardian's trusted issuer, not by the contracts.
- The registry admin is a single key, not a multisig.
- The original demo vault runs an older build (13,874 bytes against 21,162 bytes for the arena vault) without owner review holds.
- The arena is built but closed to public writes (admission closed 2026-12-14). One acceptance case, stopping during an in-flight payment, is still open.
- The MCP browser sign-in was verified on staging with a real owner wallet (approval, live status, read tools, restart). The author ran this by hand on 2026-12-21; its terminal output is not stored in `evidence/`. That staging vault held no funds, so no payment was made through that login. Payments through the MCP, changed-recipient refusal, duplicate prevention, holds, receipts and revocation are covered by the local integration suite against a local chain.
- An owner approves or declines a held payment with a wallet transaction in the console. The tests send the same contract calls directly, but no browser test clicks those buttons.
- The optional ME Pass account check is switched off. Its code is part of the deployed app, but no ME Pass settings are configured, the option is hidden, and its routes answer `me_pass_unavailable`. Its database migration (`0032`) is not applied. ME Pass issued an authorization code for this application (120 second lifetime; the author's local check, not stored in `evidence/`), but the phone handoff is undocumented, so no ME Pass login has run. It would only be a hint and never proves vault ownership.
- OCR can misread an amount or supplier. The vault enforces its policy but cannot verify the intended invoice amount. Review every field.

## 4-minute demo video outline

A captioned walkthrough was recorded locally in `.guardian/review-video/`. It uses the current public deployment and existing testnet records. The directory is ignored by git, so the video must be reviewed and made accessible separately for submission. This outline can guide a narrated version.

| Time | Scene | Show |
| --- | --- | --- |
| 0:00 to 0:25 | The problem | Landing page `/`. Say what invoice redirection is. Show the real denied record. |
| 0:25 to 1:05 | The guided demo | `/demo`. Step through the three recorded runs: executed, changed address denied, mandate revoked denied. |
| 1:05 to 1:35 | Check it yourself | Open the denied decision in `/verify/decisions/...`. Point to the recorded supplier address, the proposed address and reason 10. Open the transaction on the explorer. |
| 1:35 to 2:50 | The owner console | `/owner`: connect wallet, **Check ME ID**, **Vault and limits** (fund, set limits), **Suppliers** (name, payout address, supplier signs, approve), **Agent** (enroll with a signing address and mandate length), **Pay** (upload an invoice, read it, show the changed-address warning, send, show the denial). |
| 2:50 to 3:20 | Connect your own agent | The MCP config from the README. Show `prepare_proposal` and `request_payment` in an MCP client, and the refusal of a wrong recipient. |
| 3:20 to 3:45 | Use of ME Network | ME ID lookup, chain 400 contracts and receipts, native MEC. Show the contract addresses above. |
| 3:45 to 4:00 | Honest limits | Testnet, trusted attester, no audit, closed arena. Repository and live links. |

Before recording, check that the vault used still has an active mandate. The original demo vault's current mandate is agent 4, which expires 2027-01-19 06:48 UTC.
