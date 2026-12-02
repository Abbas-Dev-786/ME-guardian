# ME Guardian Master Implementation Plan

> Work through the numbered files in dependency order. Start Task 04.1 immediately after Gate 1 alongside Phase 02. Tasks 04.2–04.4 follow the Phase 03 handoff. Each phase specifies what to build, how to test it, and what evidence permits the next phase. For agentic execution, use the appropriate Superpowers execution skill for the agreed workflow.

**Goal.** Ship a testnet demonstration of an agent paying an approved supplier through a vault on ME Network. Show that a real model can propose a different address while the vault denies the transfer. Make the result independently verifiable from the submitted release.

**Architecture.** One Next.js App Router app serves the owner console, the public verifier and the optional arena on one HTTPS hostname. The owner wallet signs owner transactions. A Guardian attester signs a short-lived claim after observing the ME ID association, and a passport registry links the vault to an agent signer. The vault controls the test funds. The verifier joins the intent, receipt and decision-time event. Private job, signer and relayer processes ship in the same release as the web app.

**Baseline.** [Project brief v3.3](../docs/project-brief.md) governs behavior and release scope. The [PRD](../docs/hackathon-build/prd.md) governs the product experience. The [delivery plan and acceptance ledger](../docs/hackathon-build/build-notes.md) governs dates and check ownership. This plan adds implementation choices and step-by-step execution. Record a change in the brief before implementing a change to scope or guarantees.

**Engineering standards.** Follow the [project conventions and quality gates](engineering-standards.md). Install the checks in Phase 01 and run them alongside the acceptance checks in each phase.

**Status.** On December 2 the checkout contains the project docs, plans, a Next.js app under `web/` with a pnpm lockfile and installed shadcn component sources, and a Foundry Counter starter under `contracts/`. Phase 01 migrates these into the planned workspace. All eight Gate 1 checks await evidence.

## Global constraints

- Require eight evidenced Gate 1 passes before Phase 02. Unresolved ME identity binding blocks this enrollment design. An alternative spend asset requires qualification and a repeat of the affected checks.
- Use testnet assets and synthetic supplier/invoice data. Keep the owner, issuer, registry admin, agent, vendor and gas relayer accounts distinct. The agent and relayer may not control owner functions or external funds.
- Present **ME ID association checked by Guardian (trusted attester)** only for an evidenced observation. A claim has a one-hour maximum TTL at enrollment. Existing mandates follow their own policy. Individual claim revocation and routine issuer rotation leave existing mandates governed by that policy. Epoch quarantine suspends affected mandates.
- Support one proven asset per vault. Track spend per UTC calendar day using chain time. Freeze and recovery must work independently of the identity and model providers.
- Keep the signer outside the model. Preserve the model's well-formed proposed recipient in the intent, and transfer only to the address resolved from the active vault payee record.
- Build one Next.js app and deploy one release. Use server-side wallet session, ownership and origin checks for `/owner` APIs. Restrict `/verify` APIs to public reads using sanitized evidence and read RPC. Give `/arena` a dedicated admission policy, quota and write switch.
- Run the job worker, restricted signer and gas relayer on private endpoints with distinct credentials and access to their own state. Expose only the Next.js web app through HTTPS. Keep the Groq key in the job worker and the agent/gas keys in their respective processes.
- Use the same canonical payment entry point for the normal workflow and optional arena. Keep public writes off until their phase passes. Ship the real-model P0 demo with a recorded real session if necessary. Keep P2 holds disabled unless their tests pass.

## Phases and evidence

| Phase | Dependency | Deliverable and exit evidence | Accountable role |
|---|---|---|---|
| [01 · Gate 1](01-gate-1.md) | Test owner, test gas, candidate ME identity/EVM routes | Eight check records, including live binding, deployed code, controlled custody and recovery, and an HTTPS verifier smoke check | Identity and chain leads, one named owner per check |
| [02 · Contracts](02-contracts.md) | Approved Gate 1 decision | Reproducible build, local unit/fuzz/invariant reports, signed-data parity test, versioned ABI, runtime code and live core smoke receipts | Chain lead |
| [03 · Console and verifier](03-console-verifier.md) | Phase 02 ABI and compatible runtime | End-to-end owner flow, verified payee proof, wallet-free historical verification, same-block regression and read-path outage evidence | Product lead |
| [04 · Real model and demo](04-model-demo.md) | Gate 1 for Task 04.1, Phase 03 core flows for the signed demo | `DEMO-01`: real model, accepted payment, changed-address denial, post-revocation denial and reproducible receipts | Agent/backend lead |
| [05 · Optional features](05-optional-features.md) | Phase 04 and sufficient time and resources | P1 arena, P1 adapter and P2 holds each have their own release decision and evidence | Arena operator, agent/backend lead, chain lead |
| [06 · Harden and release](06-release.md) | Phases 01–04, plus decision on each optional item | Clean-checkout rehearsal, approved final commit, judge access, English demo, core ME receipt bundle and submission confirmation | Captain |

On the existing calendar, use December 1–2 for Gate 1 and make the go/no-go decision December 3. The core contract target is December 3–7, with the console and demonstration by December 12. December 13–16 is the optional work window. Reserve December 17–18 for stabilization and December 19–20 for packaging. Submit before **December 21, 2026 at 15:59 UTC / 21:29 IST**. The detailed organizer schedule lists December 24 review and January 15, 2027 Demo Day. Skip releases of optional features if they put core evidence or submission access at risk. [HARBOR rules and schedule](https://www.mec.me/en-US/hackathon/harbor)

## Implementation choices

| Area | Default for this plan | Why and when to verify |
|---|---|---|
| Contracts | Foundry, Solidity with pinned compiler and EVM target, OpenZeppelin Contracts 5.x, Anvil for local tests | Foundry covers unit, fuzz and invariant testing. Select the exact compatible compiler, dependency tag and EVM target using the live probe in Phase 01. [Foundry installation](https://www.getfoundry.sh/introduction/installation) · [OpenZeppelin Contracts](https://docs.openzeppelin.com/contracts/5.x/) |
| Web and server | Next.js App Router, React, TypeScript, Node.js 24 LTS and one npm lockfile | The single Next.js app lives in `web/`, an npm workspace named `@guardian/web`. Root scripts delegate to that workspace. Use Server Components for verifier reads, Client Components for wallet interactions, and Route Handlers for HTTP APIs. One build serves the owner, verifier and arena routes. [Next.js installation](https://nextjs.org/docs/app/getting-started/installation) · [npm workspaces](https://docs.npmjs.com/cli/v11/using-npm/workspaces/) |
| UI | shadcn/ui with Tailwind CSS v4 | Reuse the checked-in configuration and components in Phase 03. Keep the installed component source in the repo, centralize theme tokens, and compose the same primitives across owner, verifier and arena pages. [shadcn/ui for Next.js](https://ui.shadcn.com/docs/installation/next) · [Tailwind CSS for Next.js](https://tailwindcss.com/docs/installation/framework-guides/nextjs) |
| Deployment and local data | One HTTPS Node host or release unit, private worker processes and SQLite through `node:sqlite` on persistent storage | Only the app accepts public traffic. Use a single writer for each SQLite database. Scope each process's credentials and disk access. Keep sessions and job state persistent across restart. [Node.js SQLite API](https://nodejs.org/api/sqlite.html) · [Next.js self-hosting](https://nextjs.org/docs/app/guides/self-hosting) |
| Identity and EVM | `meta-earth-js-sdk` for ME ID lookup, viem for EVM RPC and wallet actions | The official SDK documents the association path and a candidate HTTP EVM default. Browser wallet operations use the wallet provider. Phase 01 proves the live endpoints, signing and denomination. [Meta Earth SDK](https://github.com/openmetaearth/meta-earth-js-sdk) · [viem clients](https://viem.sh/docs/clients/intro) |
| Model | Vercel AI SDK with the direct Groq provider `@ai-sdk/groq` and Zod | The private job worker calls `groq(GUARDIAN_MODEL_ID)` using a scoped `GROQ_API_KEY`. Task 04.1 runs after Gate 1 and proves the selected model supports the exact structured output schema on the team's Groq account. [AI SDK Groq provider](https://ai-sdk.dev/providers/ai-sdk-providers/groq) · [Groq Structured Outputs](https://console.groq.com/docs/structured-outputs) |

### Repository layout after implementation

| Location | Responsibility |
|---|---|
| `contracts/` | Foundry project with its own `foundry.toml`, `remappings.txt`, Solidity `src/`, deployment `script/`, and `test/`. Dependencies and build artifacts live under that project root. |
| `web/` | Next.js workspace with app routes, server modules, private workers, shared code and Node scripts. Owns the Next.js, TypeScript, Tailwind and shadcn configuration. |
| `web/scripts/` | Gate 1 CLI, ABI export, deployment, demo and release checks. |
| `web/shared/`, `deployments/` | Shared ABI and typed-data source under `web/`, with chain and vault manifests in `deployments/`. |
| `web/app/owner/`, `web/app/api/owner/` | Owner console, wallet Client Components and session-guarded owner Route Handlers. Includes the minimal Gate 1 challenge screen. |
| `web/app/verify/`, `web/app/api/verify/` | Public read-only verifier pages and GET Route Handlers. The Gate 1 read path starts here. |
| `web/components/ui/`, `web/app/globals.css`, `web/components.json` | Installed shadcn primitives, shared theme tokens and CLI configuration. |
| `web/server/` | Server-side identity, authorization, storage and receipt verification modules used by Next.js and the Gate 1 CLI. |
| `web/services/` | Private job worker with the Groq adapter, restricted signer and gas relayer. Start each process from its own entry point. |
| `tests/`, `fixtures/` | Repository-level Node tests, HTTP smoke tests and synthetic scenarios. |
| `web/app/arena/`, `web/app/api/arena/` | Optional public arena UI and bounded submission API on the same app. Open writes after Phase 05 passes. |
| `evidence/` | Published, sanitized evidence and status records. Keys, private databases, unsanitized transcripts and reusable signatures stay in ignored local state or the deployment's secret store. |

Run repository commands from the root. For example, `node web/scripts/gate1.mjs ID-01` uses the web workspace's code and writes its evidence under root `evidence/gate1/`.

### Evidence format

Every phase maintains a short `evidence/phases/NN.json` summary with `phase`, `status`, `revision`, `completedAtUtc`, `reviewer`, `checkIds`, `artifactRefs` and any scope decisions. Phase 01 uses the individual evidence files and `evidence/gate1/status.json` specified in the delivery plan. Later checks use `evidence/acceptance/<ID>.json`. Reference more than one run when a check needs both a local result and a live result.

| Field | What to record |
|---|---|
| `id`, `tier`, `owner`, `status` | One accountable owner and `NOT RUN`, `PASS`, `FAIL`, or `DEFERRED`. Deferral points to the recorded scope decision. |
| `revision`, `startedAtUtc`, `command`, `exitCode` | Tested source commit, UTC time, exact invocation with sensitive values redacted, and verbatim exit status when available. A browser exercise records the route and steps. |
| `environment`, `expected`, `observed`, `artifactRefs` | `fixture`, `local`, or `live-me`, expected assertion, actual observation, and path to the supporting evidence. For Foundry, include compiler/target, tool version, fuzz seed, runs/depth/revert settings, and any failing sequence. |
| `chain` when applicable | EVM chain ID, endpoint identifier without credentials, block number and hash, transaction hash and index, emitting contract, receipt status, relevant log indices, runtime/build hashes, and exact before/after values in base units. Off-chain checks have no receipt field. |

Follow a test cycle for each implementation task. Add or extend the test first, observe the expected failure, implement, rerun and capture the pass. Review the evidence at phase exit. A fixture can verify a failure branch and a local chain can verify a Solidity invariant. A live ME record is required for a live integration claim. Keep failed or superseded runs identifiable.

### Review focus

| Failure mode | Phase that proves behavior |
|---|---|
| Correctly formatted 0x address maps to a missing or incomplete ME association | [01](01-gate-1.md) uses the exact proven signer, handles missing and incomplete results and runs a real lookup. |
| Older signatures regain authority after cap edits, re-enrollment, or unfreeze | [02](02-contracts.md) tests fresh mandate IDs, version advancement and atomic replay handling. |
| A later transaction in the same block changes the payout shown in history | [03](03-console-verifier.md) tests transaction-time context and a separate current-state read. |
| A relayer misses a receipt or sees a replacement | [03](03-console-verifier.md) and [04](04-model-demo.md) reconcile canonical block state and preserve the request reference. |
| A real model refuses, or an optional arena reaches its concurrent budget limit | [04](04-model-demo.md) records refusal accurately, and [05](05-optional-features.md) tests reservation and stop behavior before public writes. |

## Inputs to confirm during implementation

The identity and chain owners record the actual ME identity route, EVM endpoint and test funds in Phase 01. The product owner records the single HTTPS host, persistent storage and private process supervision. The agent/backend lead records the verified Groq model ID, supported schema and account limits in Task 04.1 immediately after Gate 1. The captain confirms team registration, roles and roster eligibility privately. Record known inputs in the appropriate sanitized environment record.

## Reference checks

Context7 covered Next.js, viem, Foundry, the AI SDK and Groq. The official Meta Earth repository supplies the SDK API and source. Confirm that the EVM account can pay gas and that the selected asset enters and leaves the vault. Confirm the Groq model and account limits in the post-gate Task 04.1 probe. [Next.js self-hosting](https://nextjs.org/docs/app/guides/self-hosting) · [ME SDK EVM operations](https://github.com/openmetaearth/meta-earth-js-sdk#evm-contract-operations-sdkcontract) · [ME identity implementation](https://github.com/openmetaearth/meta-earth-js-sdk/blob/master/src/api/identity.ts) · [ME faucet](https://www.mec.me/en-US/faucet) · [Groq rate limits](https://console.groq.com/docs/rate-limits)
