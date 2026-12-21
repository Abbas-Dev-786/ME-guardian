# Security

> Testnet only. No real funds. The contracts and operations have not been independently audited.

## What Guardian protects

For funds held in a Guardian vault, an agent-initiated transfer happens only if the signed request passes the vault's current, owner-approved policy at execution time. The vault checks, in order: freeze state, mandate, issuer epoch, intent deadline, policy version, asset, supplier status and version, **recipient equals the approved address**, amount, per-payment cap, daily cap and balance. The list with reason codes is in [`architecture.md`](architecture.md).

So an invoice that says "our bank details changed" can persuade the model to propose a new address. The vault still pays only the stored address and records a denial otherwise.

## What it does not protect

- **A wrong choice among approved suppliers.** If an invoice is for supplier A and the agent submits approved supplier B's ID and address, B can receive the payment. A supplier can also receive a mistaken amount within the limits.
- **A stolen or careless owner wallet.** The owner can change every rule. The owner address is fixed at vault creation.
- **A malicious first approval.** The design trusts the owner's initial supplier approval.
- **Supplier proof verification.** Guardian verifies supplier signatures off chain. The contract accepts the owner's approval and proof digest, and does not independently verify those signatures or establish legal identity.
- **Invoice duplication.** A request nonce stops reuse of one signed request. It does not prove an invoice was paid once.
- **Funds outside the vault.** Only vault custody is protected.

## Trust assumptions

| Assumption | Detail |
| --- | --- |
| Guardian's attester | The ME ID check runs off chain with `getMeIdBySubAccount` and `getMeIdByAddress` from the official `meta-earth-js-sdk`. Guardian's issuer key signs the result and the contracts trust that key. The claim means "Guardian observed an ME ID association". It is not advanced KYC. |
| Registry admin | One dedicated key is the immutable `admin` of the identity registry. It can rotate the issuer and quarantine an epoch. It cannot touch vaults or funds. |
| The chain and RPC | Meta Earth Hub testnet, chain 400. The RPC gives no transaction traces. |
| Cloudflare | Workers, D1 and secrets hold all off-chain state and keys except the owner, agent, supplier and admin keys. |
| The model | Untrusted. It only fills a form. |

## Key custody

| Key | Held by | Where |
| --- | --- | --- |
| Owner wallet | The vault owner | Their wallet. Not recoverable. |
| Agent signing key | The agent's operator | The agent's machine. Guardian never holds it. |
| Supplier key | The supplier | Their wallet |
| Issuer key | Guardian | `guardian-phase3-identity` Worker secret only |
| Relayer key | Guardian | `guardian-payment-relayer` Worker secret only. It pays gas and has no owner power. |
| Hosted agent key | Guardian | `guardian-payment-signer` Worker secret only. Signs for the original demo vault only. |
| Groq API key | Guardian | `guardian-payment-jobs` Worker secret only |
| Registry admin key | Guardian operator | Offline. Not in Cloudflare, `.env` files or the repository. |
| Arena keys | Guardian | The arena Workers, separate from every key above |

The agent's HTTP credential (`gak_...`) is stored only as a hash. It identifies an agent and limits its scopes, but the agent's signature stays the authority for every payment.

## Known limitations

1. **Testnet only.** Test MEC has no value.
2. **No independent audit** of the contracts or operations. Unit, fuzz and invariant tests exist (`forge test --root contracts`).
3. **Trusted attester.** See above. A stolen issuer key could forge claims. The Worker signs only for wallets that own an approved vault.
4. **Single registry admin key** instead of the planned 2-of-3 multisig (D6 in [`design/decisions.md`](design/decisions.md)). Losing it ends issuer rotation on that registry set. Stealing it allows forged claims and a mass quarantine. It does not allow theft of vault funds.
5. **One active agent per vault is an app rule.** The contract accepts any active mandate for the vault, and all agents share the vault's caps. A direct contract call from a second active mandate can pass until it is revoked.
6. **Any approved supplier can be paid within policy.**
7. **Native MEC movement is not independently traced when the RPC provides no transaction trace.** The verifier distinguishes the confirmed vault event from separately verified movement.
8. **The original demo vault runs an older build.** `0x660d0E2046A8c76e05C742BB55405cf84b98453b` has 13,874 bytes of runtime code. The current `GuardianVault` is 21,162 bytes and adds owner review holds. The three recorded runs were made on the older vault. Vaults from the factory run the current code, and the factory pins its creation-code hash. The app accepts the older vault only by its exact runtime hash.
9. **The public arena is built but closed.** It is not linked from the navigation. Its issuer key is held only by `guardian-arena-identity`, which signs claims only for the arena owner and registry.
10. **Dependency advisories.** `npm audit --omit=dev` reports 20 advisories (5 low, 4 moderate, 11 high) from the vendored `meta-earth-js-sdk`. CI runs `npm audit --omit=dev --audit-level=critical`, which passes. See [`dependency-audit.md`](dependency-audit.md).
11. **The demo mandate on the original vault expires.** Agent 4 on `0x660d...` expires 2027-01-19 06:48 UTC unless the owner re-enrolls. Afterwards, payments under that mandate are denied with reason 3 (`MANDATE_EXPIRED`).
12. **Scanned invoices can be misread by OCR.** A mismatching recipient is denied, but an incorrect amount or another approved supplier can still be paid within policy. Review all fields.
13. **Model input is limited** to about 3,000 characters of invoice text. OCR is English only and reads at most 3 pages.
14. **Shared relayer.** One stuck transaction can block other vaults for up to about 12 minutes before it is cancelled. Budgets bound the gas each vault can use.
15. **RPC access from Cloudflare.** The ME testnet endpoints returned 403 to Workers from 2026-12-17. The verifier falls back to the visitor's browser. Whether Workers can read the chain now is not recorded here.

## ME Pass account check

The optional ME Pass check (off by default, `GUARDIAN_ME_PASS_ENABLED`) gives the owner's browser an **account hint**: one EVM address that the ME Pass app authorized for this browser attempt. It helps the owner pick the right wallet. It does **not** prove that the owner controls that address's wallet, that the address owns a vault, that a ME ID is associated with it, or that any coding agent may act. Those stay with the wallet signature, the vault ownership check and the explicit consent decision. A callback alone creates no owner session, pairing decision, agent credential or transaction.

Handling: the attempt cookie (`HttpOnly; Secure; SameSite=Lax`, path `/api/me-pass`, at most 10 minutes) and the provider's auth code are stored only as SHA-256 digests. The provider's access token, names, phone, email and ME ID are never stored or logged; only a validated lowercase address is kept, until the attempt is deleted one day after it expires. The secret key is a Worker secret. Provider requests carry the access token in a query string, so every error and log line omits URLs. Only the browser that holds the attempt cookie can read the result.

Known risks: the provider's callback is not signed in the documentation we have, so its authenticity rests on the auth code being unguessable, the single use claim, and the server-side `userAuthInfo` check of app code, scope and address shape. Response decryption uses AES-256-ECB, which the provider chose; ECB gives no integrity protection, so an on-path attacker who can alter the TLS connection is out of scope. `node:crypto` AES-ECB availability on Cloudflare Workers is **not yet verified** on staging and is a stated risk; the feature must stay off until it is.

Scope and status: the web scope is unconfirmed pending provider confirmation (the CLI issuance check requests `user_info`, the web adapter requests none), and the option stays hidden until a real launch handoff exists. The code is deployed to staging and production but disabled: no ME Pass settings are configured, `mePassAvailable` is false, the routes answer `me_pass_unavailable`, and migration `0032` is not applied.


## Reporting a problem

This is a hackathon project. Open an issue in the GitHub repository (`Abbas-Dev-786/ME-guardian`). Do not post private keys or session cookies.

## More

- [`threat-model.md`](threat-model.md): threats, controls and tests.
- [`dependency-audit.md`](dependency-audit.md): the npm advisories.
- [`operations/incident-runbook.md`](operations/incident-runbook.md) and [`operations/key-rotation-runbook.md`](operations/key-rotation-runbook.md).
