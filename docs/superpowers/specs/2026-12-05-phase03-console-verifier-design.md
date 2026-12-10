# Phase 03 Console and Verifier Design

## Intent

Build the owner console and public verifier in the existing Next.js application. Owners should be able to connect their wallet, enroll an agent, approve a supplier destination, fund and govern the vault, and inspect confirmed receipts. A public reviewer should be able to verify identity observations and decisions without connecting a wallet.

## Goals

- Keep all owner signing in the owner wallet and authenticate every privileged server action against the current vault owner and configured origin.
- Keep public verifier endpoints read-only, allowlisted, sanitized, and explicit about unavailable or unverified evidence.
- Separate decision-time event evidence from current chain state.
- Make amounts, recipients, status, and the next required action easy to identify at desktop and narrow widths.
- Reuse existing Tailwind v4, shadcn primitives, wallet challenge, identity modules, and Phase 02 manifest/ABI.

## Non-goals

- Real-model jobs, public arena writes, or optional holds. Phase 03 does include a deterministic synthetic-invoice payment path with a restricted agent signer and separate relayer.
- Claim proof of vendor identity from an owner-entered payee digest alone.
- Treat block-level balance deltas as transaction-specific movement evidence.
- Complete Gate 1 ID-04; it remains explicitly deferred.

## Approaches

1. **Control-room console (selected).** A single owner workspace presents vault status and common operations, with enrollment as a guided panel and focused payee and vault sections. A separate public verifier emphasizes the decision outcome and its evidence. This supports both first-time setup and repeated owner work without hiding controls behind a long wizard.
2. **Full setup wizard.** A sequential enrollment/funding/payee process is approachable for first use, but makes routine freeze, revoke, recovery, and receipt review harder to reach.
3. **Dense administration dashboard.** A data-heavy multi-column dashboard is efficient for operators but makes wallet actions and historical-versus-current evidence harder for an independent reviewer to interpret.

## Visual direction

- **Palette:** deep ink `#17212B`, warm white `#F7F8F6`, paper `#FFFFFF`, muted slate `#66737D`, copper `#A95F3B`, success `#18794E`, warning `#A66312`, and denial `#A33B36`.
- **Type:** existing Inter for interface copy, Geist Mono for amounts, addresses, hashes, and other exact evidence. Use tabular numerals and visible wrapping/copy controls for long values.
- **Layout:** responsive control room. Keep navigation and vault identity at the top; use a primary content column for the next owner action and a secondary summary for chain, vault, asset and limits. On narrow screens, stack sections and keep critical confirmations full-width.
- **Owner wireframe:**

  ```text
  ┌ Guardian / vault identity ───────── wallet ─────┐
  │ next required action: enroll / review / manage  │
  ├ enrollment and identity observation ────────────┤
  ├ payee book ─────────────────┬ vault funds/limit ┤
  └ recent confirmed activity and receipts ─────────┘
  ```

- **Verifier wireframe:**

  ```text
  ┌ allowed / denied / pending / unavailable ───────┐
  │ amount · approved recipient · reason            │
  ├ decision-time receipt/context ─┬ current state ─┤
  │ transaction, block, payee      │ mandate, limits│
  └ identity history / raw receipt / explorer ──────┘
  ```

- **Principles:** status labels always name the state; confirmations show chain, vault, asset, exact amount, and full recipient; historical evidence and live authority are separate sections; loading and unavailable states preserve the last known value with its source time; keyboard focus and narrow-screen readability are first-class.

## Architecture and behavior

- Use the existing Next.js App Router application and route groups. Add focused Server Components for request-time public reads and Client Components only for wallet interactions.
- Put SQLite, issuer signing, and owner authorization in server-only modules. Owner APIs validate origin, session, current vault owner, bounded input, and request size. Personal owner responses are non-cacheable.
- Public routes read only a fixed deployment manifest and read-only RPC. Responses contain only validated, sanitized fields. Every receipt is checked against its canonical block and confirmation policy; decision events are correlated with the signed transaction input and emitting vault.
- Enrollment uses a fresh ME association observation and one-hour claim, then an owner-wallet enrollment transaction and confirmed mandate readback.
- Payee proof is verified before owner approval. Decode and compare the exact chain, vault, selector, payee ID, address, proof digest, and value before requesting the wallet signature.
- Funding, caps, revoke, freeze, unfreeze, and recovery use explicit confirmation with readback and reconciled receipts. Do not advertise funding or success before confirmation.
- The verifier shows decision-time payee/policy context separately from current mandate, payee, freeze, and cap state. Pending, replaced, dropped, reverted, orphaned, ambiguous, and unavailable cases remain distinct.
- The owner can submit a synthetic invoice through the actual `GuardianVault.requestPayment()` path. A stable operation ID and payload hash make retries idempotent across concurrent requests and process restarts; changed input under an existing ID is rejected. The service reads mandate, payee, asset, and policy authority from the configured chain rather than trusting invoice or browser fields.
- A restricted agent signer signs the exact EIP-712 intent and a distinct gas-funded relayer submits it to the fixed allowlisted vault. Neither service has owner, vendor-approval, or attester authority. Persist operation status and request hash before responding so a lost response cannot trigger a second signature or transfer.
- Include three reproducible synthetic scenarios: approved recipient executes; same payee ID with an altered recipient produces a confirmed `PaymentDenied` and no transfer; and a fresh request after mandate revocation produces a confirmed revoked-mandate denial. Each uses a distinct operation ID and fresh nonce. The verifier reads canonical receipts and distinguishes transaction confirmation from payment execution.
- Keep synthetic invoice text private. Public evidence contains only bounded decision fields, verified chain context, and receipt references. No model output is required in Phase 03; any later model can propose data only and cannot select authority fields or authorize movement.
- Show the per-payment and per-asset UTC-day caps, successful spend so far, and the 00:00 UTC reset. Pending and denied requests do not count as spend; policy edits and freeze changes preserve prior daily spend.
- Show the exact trusted-attester headline, observation time, issuer/epoch/claim history, current mandate restrictions, and assurance level as separate fields. Never show a positive identity badge when matching evidence is missing, mismatched, stale, or unavailable.
- Preserve movement limitations: exact token transfer logs or native transaction traces are transaction-specific; a block-only balance delta is labeled unverified for that decision.
- Minimize public addresses to what a reviewer needs. Never expose raw ME IDs/DIDs, private proofs, personal invoice data, or private diagnostics.

## Constraints

- Use the existing project manifest, ABI and reason-code map. Do not change Phase 02 contract semantics in Phase 03.
- Keep ID-04 marked deferred until a reviewer performs the wallet-free hosted review required by Gate 1.
- Keep public verifier APIs GET-only; owner and vendor writes are authenticated and bounded.
- Do not add public arena writes or optional hold behavior.

## Remaining implementation choices

- Component/file organization and exact copy remain implementation details, following the existing app structure and installed UI primitives.
- Real-wallet and shared-host manual walkthrough evidence must be recorded only after a human performs those actions.
