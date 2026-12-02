# Phase 03 · Build the owner console and public verifier

**Goal.** Allow an owner to complete enrollment, configure and fund the vault, approve an exact payout destination, and revoke, freeze or recover funds. Enable an independent reviewer to verify the ME identity observation and chain decisions without a wallet.

**Architecture.** The single Next.js app extends the Gate 1 owner and verifier routes. Owner APIs use authenticated wallet sessions, SQLite and a restricted attester interface. Wallet Client Components submit owner transactions. Public verification is a read-only route group on the same HTTPS host.

**Entry.** Use the Phase 02 ABI, verified deployment manifest and evidence of wallet signing. Read [PRD R1–R6](../docs/hackathon-build/prd.md#user-journeys-and-acceptance-criteria) and the [master plan](00-master-plan.md).

## Task 03.1 · Establish the app boundary

**Files.** `web/app/layout.tsx`, `web/app/owner/layout.tsx`, `web/app/verify/layout.tsx`, `web/app/globals.css`, `web/postcss.config.mjs`, `web/components.json`, `web/components/ui/`, `web/lib/utils.ts`, `web/server/owner/access.ts`, `web/server/verification/public.ts`, `web/server/storage.mjs`, `tests/http.test.mjs`, `tests/integration/app-boundaries.smoke.mjs`.

- [ ] Make the owner challenge and session endpoints rate-limited entry points. At every privileged owner Route Handler, validate the wallet session and check the account against the current owner of the configured vault. Check exact `GUARDIAN_ORIGIN` on browser writes. Each protected owner page checks access before rendering and redirects unauthenticated viewers to the sign-in page at `/owner`. Mark personalized owner responses noncacheable. Test invalid origin, missing or expired session, non-owner account, unauthorized job lookup, oversized/malformed JSON and unavailable RPC. Use thin Route Handlers and centralized request checks.
- [ ] Use the Node.js runtime for Route Handlers that call SQLite, the ME SDK or private services. Put authorization, private database and attester access behind `server-only` owner code. Expose public reads through `web/server/verification/public.ts`, which imports public verification logic and returns sanitized fields. Public routes receive a fixed manifest and read RPC config. Keep browser ABI and typed data separate from private code. [Next.js Route Handlers](https://nextjs.org/docs/app/getting-started/route-handlers) · [Server and Client Components](https://nextjs.org/docs/app/getting-started/server-and-client-components)
- [ ] Migrate the private database for owner challenges, sessions, vendor challenges and verified proofs before exposing the app. Use prepared statements and transactions. Run one Next.js instance on the Node host with persistent storage. Load live config per request, keep deployed addresses allowlisted and expose only Next.js through HTTPS. [Node.js SQLite](https://nodejs.org/api/sqlite.html) · [Next.js self-hosting](https://nextjs.org/docs/app/guides/self-hosting)
- [ ] Inspect the checked-in `web/components.json`, `web/postcss.config.mjs`, `web/app/globals.css` and `web/app/layout.tsx`. Reuse the existing Tailwind v4 integration, shadcn style, aliases, theme and installed primitives. Verify the Gate 1 workspace migration builds the existing page.
- [ ] Compose the checked-in button, input, label, alert, alert-dialog and table primitives. Add a missing component only after checking `web/components/ui/`. Review generated changes and lockfile updates. Use an alert dialog for high-impact confirmations and show the full chain, vault, asset, recipient and amount where relevant.
- [ ] Run `node --test tests/http.test.mjs`. Check, build and start the app with the commands below. Run `node --test tests/integration/app-boundaries.smoke.mjs` against one base URL. Expect public GETs to succeed, public verification writes to be rejected, and privileged owner APIs to reject invalid sessions, non-owners and cross-origin writes. Keep the same smoke checks for the hosted release.

  ```powershell
  npm.cmd run check
  npm.cmd run build
  npm.cmd start -- --hostname 127.0.0.1 --port 3000
  ```

## Task 03.2 · Connect and enroll the owner

**Files.** `web/app/owner/enrollment/page.tsx`, `web/app/owner/wallet-challenge.tsx`, `web/app/owner/wallet.ts`, `web/app/api/owner/challenges/route.ts`, `web/app/api/owner/sessions/route.ts`, `web/app/api/owner/claims/route.ts`, `web/server/identity/`, `tests/owner.test.mjs`.

| Route | Request | Success |
|---|---|---|
| `POST /api/owner/challenges` | Wallet `address` and expected `chainId` | Persist and return the canonical challenge ID, expiry and message |
| `POST /api/owner/sessions` | `challengeId`, `signature` | Consume the challenge once and issue an expiring opaque session cookie. Use `HttpOnly`, `SameSite=Strict` and `Secure` on HTTPS. |
| `POST /api/owner/claims` | Configured vault, valid session | Return signed current enrollment claim and a scrubbed observation. Require the session account to match the vault owner. |

- [ ] Reuse the Gate 1 Route Handlers and domain modules. Access the injected wallet only from Client Component events or browser lifecycle code. Require its chain before signing. If it changes account or chain, clear the active confirmation and restart session verification. Keep the user's key in the wallet. Show missing association, account mismatch, outage, and successful association as different results. [Next.js Client Components](https://nextjs.org/docs/app/getting-started/server-and-client-components)
- [ ] Keep issuer key access off the browser. Before issuing, perform the live lookup, construct the canonical claim with current epoch and one-hour maximum, and label any unavailable state. Send the owner the claim only in the authenticated local flow. Sign the `enroll` transaction in the owner wallet. Wait for confirmation and read back the stored mandate, issuer epoch and claim hash. Show claim freshness separately from active mandate state. Test a cached historical positive response while the SDK is unavailable. [viem wallet client](https://viem.sh/docs/clients/wallet)
- [ ] Run `node --test tests/identity.test.mjs tests/owner.test.mjs`. Log the new read-path checks for `ID-09`, `ID-10` and `ID-12`. Rerun the original Gate 1 identity checks if the proof path changes.

## Task 03.3 · Verify payees before requesting approval

**Files.** `web/app/owner/payees/page.tsx`, `web/app/owner/payees/payee-approval.tsx`, `web/app/api/owner/vendor-challenges/route.ts`, `web/app/api/vendor/proofs/route.ts`, `web/server/vendor/proofs.mjs`, `web/shared/typed-data.mjs`, `tests/payees.test.mjs`.

**Interfaces.** `POST /api/owner/vendor-challenges` creates the challenge from the authenticated owner's supplier ID, selected vendor key and payout address. `POST /api/vendor/proofs` accepts a challenge reference and typed signatures. `validateApprovalTx(expected, candidate)` accepts only the exact chain, target, function and arguments prepared from the verified proof.

- [ ] Normalize buyer-selected supplier IDs to a documented format such as lowercase ASCII letters, digits, underscores and hyphens, then derive the ID using Keccak-256 of the normalized UTF-8 string. Store the display ID and hash together. Treat the invoice's supplier ID as a lookup hint for an existing approved record. It cannot create a payee.
- [ ] Define EIP-712 domain `GuardianVendorRegistration`, version `1`, chain ID and verifying vault. Type fields are `vendorKey:address`, `payeeId:bytes32`, `payoutAddress:address`, `vault:address`, `chainId:uint256`, `nonce:uint256`, `deadline:uint256`, `proofVersion:uint64`. Bind each challenge to the expected buyer, vault and payee. Use a short challenge lifetime. If vendor signature and payout-key control are different roles, require both signers over the same typed digest. Validate the expected addresses and deadline, consume the challenge once, and retain the statement and signatures privately. Bind the proof digest to the typed record.
- [ ] Show the full payout address, payee ID, source proof, expiry and target vault before owner confirmation. Generate the exact `approvePayee` calldata. Immediately before asking the wallet to sign, decode the actual transaction and independently compare selector, chain, vault, payee ID, payout address, proof digest and zero `value` to the reviewed data. Stop on any mismatch. Send exactly these checked fields. Confirm the receipt and read back record and version. An absent proof gives the verifier an owner approval and digest only. [viem ABI decoding](https://viem.sh/docs/contract/decodeFunctionData)
- [ ] Run `node --test tests/payees.test.mjs`. Cover `PAY-01`, `PAY-02`, `PAY-03`, `PAY-09`, `PAY-10`, `PAY-11` and `PAY-12`. Mutate each approval field one at a time. Verify duplicate vendor challenge submissions cannot create a second approval proof. Replace a supplier only via confirmed revocation and freshly verified proof.

## Task 03.4 · Wire funding, caps, freeze and recovery

**Files.** `web/app/owner/vault/page.tsx`, `web/app/owner/vault/vault-controls.tsx`, `web/app/owner/format.ts`, `web/shared/asset.mjs`, `tests/vault-console.test.mjs`.

- [ ] Render owner, vault, chain, supported asset, decimals, mandate expiry, installed payees, policy version, and current UTC-day budget. Use integer decimal-string conversion to base units. Read UTC-day index from an observed chain timestamp. Test values at the cap and maximum supported precision. Show empty, pending and confirmed funding states.
- [ ] For native value, submit `depositNative` with the checked amount. For ERC-20, preview and confirm the selected token/spender, authorize the exact amount, and then call `depositToken`. If the qualified token requires a zero allowance before a new one, separate each confirmed action. Never label a transaction funded until its receipt and expected asset movement are reconciled.
- [ ] Add separate owner confirmations for cap updates, payee and mandate revocation, freeze, unfreeze and recovery. Read current policy after confirmation. Preserve access to recovery when identity or model services are down. Recovery shows exact recipient, amount, current chain and receipt. Show why frozen authority-expanding operations are unavailable.
- [ ] Run `node --test tests/vault-console.test.mjs` and manually execute the owner workflow against the local deployment or a disposable ME deployment. Record wallet rejects, chain changes, pending confirmations and successful readback.

## Task 03.5 · Verify historical decisions and current authority

**Files.** `web/app/verify/mandates/[agentId]/page.tsx`, `web/app/verify/decisions/[txHash]/page.tsx`, `web/app/api/verify/config/route.ts`, `web/app/api/verify/mandates/[agentId]/route.ts`, `web/app/api/verify/decisions/[txHash]/route.ts`, `web/server/verification/receipt.mjs`, `web/server/verification/mandate.mjs`, `tests/verifier.test.mjs`, `tests/integration/same-block.test.mjs`.

| Public route | Response |
|---|---|
| `GET /api/verify/config` | Allowlisted chain, vault, asset, ABI revision and confirmation rule |
| `GET /api/verify/mandates/:agentId` | Historical claim observation and current contract restrictions, with source block, observed time and unavailable state |
| `GET /api/verify/decisions/:txHash` | Canonical receipt state, emitting vault, decoded decision/context, signed intent where verified, movement evidence and independently read current state |

- [ ] Given an allowlisted chain/vault and a transaction hash, fetch receipt and transaction and check the receipt's block hash against the canonical block for its height. Apply the tested confirmation rule. Validate the configured vault address, ABI signatures, request type and typed digest from the transaction input on the direct P0 path. Require one matching decision and context for that digest and vault. Retain block hash, transaction and log indices and reason code. Handle pending, replaced, dropped, reverted, orphaned and missing or ambiguous context explicitly. A success receipt alone is insufficient to call a payment accepted. [viem receipt waiting](https://viem.sh/docs/actions/public/waitForTransactionReceipt) · [JSON-RPC receipts](https://ethereum.org/developers/docs/apis/json-rpc/#eth_gettransactionreceipt)
- [ ] Have the verifier Server Components and GET Route Handlers call the same receipt and mandate reader modules. Use `await connection()` for pages that need live RPC and `Cache-Control: no-store` for live API responses. Show the payout address, version, active flag and policy version from the decision event's context. Read current mandate, payee status and limits separately. Show issuer, epoch and claim history, observed time, restrictions, and assurance copy. Render archived evidence with its block/time and source revision. Provide raw receipts or explorer links. Render external strings as text. [Next.js request-time rendering](https://nextjs.org/docs/app/api-reference/functions/connection)
- [ ] Write the `V-25` regression. Start a dedicated `anvil --host 127.0.0.1 --port 8546 --order fifo` and deploy with automining on. Turn automining off using viem's Anvil test client. Enqueue a valid payment using the old payee state, then an owner revoke. Mine one block, assert both receipts have the same block number and the payment index precedes revocation, then verify the historical view and separate current payee status. Re-enable automining on test cleanup. Include a fixture for a wrong emitter and for an orphaned receipt. [Anvil reference](https://www.getfoundry.sh/reference/anvil/anvil) · [viem test client mining](https://viem.sh/docs/actions/test/mine)
- [ ] For `V-27`, mine a payment and an unrelated credit to its recipient in one block. Assert that the verifier shows the receipt-specific payment amount separately from the larger net block increase. Test the configured token’s exact transfer log, a native trace when available, and a native read without trace or isolation. In the last case display the decision and label the movement evidence unverified. Preserve these labels in archived views.
- [ ] Run `node --test tests/verifier.test.mjs` and, against the local integration deployment, `node --test tests/integration/same-block.test.mjs`. Open `/verify` on the shared HTTPS site from a browser without a wallet. Compare one actual ME decision with the manifest and RPC receipt. Rerun the same-block, outage and shared-host access checks before release.

**First usable flow.** Have one payment operator complete supplier approval and inspect a synthetic payment. Have an independent reviewer open the allowed and denied proofs without a wallet. Use the Phase 02 smoke receipts until the real-model demo is ready. Give both participants the invoice context and ask who the intended supplier was, who actually received funds, whether funds moved, and what the ME ID observation establishes. Record unaided answers, completion, time and first confusion in `evidence/phases/03.json`. Correct unclear screens and retest the affected tasks before recording.

**Exit.** A second teammate completes the owner and wallet-free verifier walkthrough, including a keyboard-only confirmation and a narrow-screen address/amount check. Record the approved destination, successful funding/deposit readback, role/freeze/recovery controls, historical decision stability and separate stale/unavailable display in `evidence/phases/03.json`. The operator and verifier can proceed without the model.
