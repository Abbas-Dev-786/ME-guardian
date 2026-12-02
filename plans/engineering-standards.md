# Guardian Engineering Standards

These conventions apply to the [master plan](00-master-plan.md) and every implementation phase. The [v3.3 brief](../docs/project-brief.md) is the authority for payment, identity and evidence behavior. Apply these conventions as the relevant code is introduced.

## Automated checks

Set up the root scripts in [Phase 01](01-gate-1.md). Pin compatible versions of ESLint, `eslint-config-next`, Prettier, and TypeScript in the root package and lockfile. Use an ESLint flat config with `eslint-config-next/core-web-vitals` and `eslint-config-next/typescript`. Set `settings.next.rootDir` to `web/`. Let Prettier handle JS and TS formatting with LF line endings. Exclude generated `web/.next/`, `web/next-env.d.ts`, vendored `contracts/lib/`, compiler output and local data. Keep source checks scoped to code. [Next.js ESLint](https://nextjs.org/docs/app/api-reference/config/eslint#specifying-a-root-directory-within-a-monorepo) · [Prettier CLI](https://prettier.io/docs/cli)

| Root script | Command | Expected result |
|---|---|---|
| `format:check` | `prettier --check "{web,tests}/**/*.{js,mjs,ts,tsx,mts,css}"` | Every matched source file follows the formatter. |
| `lint` | `eslint . --max-warnings 0` | Zero lint warnings and errors. |
| `typecheck` | `tsc --noEmit && npm run typecheck --workspace @guardian/web` | Repository-level tests, web and worker modules, and generated route types pass. |
| `test` | `node --test "tests/*.test.mjs"` | Deterministic unit/fixture tests pass with no external services. |
| `check` | `npm run format:check && npm run lint && npm run typecheck && npm test` | All source checks pass in order. |
| `dev` | `npm run dev --workspace @guardian/web --` | Starts the web app and forwards command-line options. |
| `build` | `npm run build --workspace @guardian/web` | One production build succeeds without a funded wallet, live ME RPC, or Groq credentials. |
| `start` | `npm run start --workspace @guardian/web --` | Starts the built web app and forwards command-line options. |

Run integration tests explicitly against their required local services. Repository-level tests import the implementation under `web/` and run CLI and worker entry points from the repository root. Initialize network clients and runtime secrets when starting a worker or handling a request that needs them. Use `next typegen && tsc --noEmit` in the web workspace and include generated route types there. Scope the root TypeScript project to repository-level tests. Enable `strict` in both configs. Include maintained `.mjs` modules with `allowJs` and `checkJs`, and annotate public boundaries with JSDoc. Narrow unknown inputs and exceptions. Use explicit validated conversions at network, database and chain boundaries. [Next.js type generation](https://nextjs.org/docs/app/api-reference/cli/next#next-typegen-options) · [TypeScript strict](https://www.typescriptlang.org/tsconfig/strict.html)

Use `.github/workflows/test.yml` at the repository root to run `npm ci`, `npm run check`, and `npm run build` on pull requests. Run the Solidity checks from the repository root with `--root contracts`.

```text
forge fmt --root contracts --check
forge lint --root contracts --deny warnings
forge build --root contracts
forge test --root contracts -vv
```

Set Foundry lint severity to `["high", "med"]` in `contracts/foundry.toml`. Review the diagnostics. A justified suppression applies to one rule and location and includes a reason. Pin the CI toolchain to the versions used for the tested release. Use sample config and fixture signers in ordinary CI. Run live ME/Groq checks in a controlled release environment with scoped credentials and explicit testnet selection. [Foundry linting](https://www.getfoundry.sh/forge/linting)

## Code organization and naming

| Area | Convention |
|---|---|
| Files | Use kebab-case for JS/TS filenames, with framework-required files such as `page.tsx`, `layout.tsx` and `route.ts`. Solidity contract filenames match the PascalCase contract name. |
| Symbols | Use PascalCase for React components and types, camelCase for functions and variables, and UPPER_SNAKE_CASE for environment variables and named constants. Name units when ambiguity matters, such as `amountBaseUnits`, `timeoutMs`, and `expiresAtUnixSeconds`. |
| Exports | Prefer named exports for reusable functions and components. Use default exports where Next.js expects them. Export reusable behavior from the module that owns the rule. |
| Next.js | Keep `web/app/` responsible for rendering and HTTP handling. Put wallet interactions in Client Components. Keep private code behind server-only app entry points. Call purpose-specific domain functions in `web/server/` or private workers in `web/services/`. |
| Shared code | Keep `web/shared/` browser-safe and independent of Next.js, SQLite, Groq and signing keys. Use one typed-data definition, one reason-code map, and one ABI export pipeline. |
| Comments | Explain invariants, authority boundaries and surprising behavior. Keep comments close to the rule they explain, and update them in the same change. |

Reuse shared rules across callers and give each external boundary an explicit contract. A Route Handler validates input, checks access, calls the domain operation and translates the result. Inject external adapters at test boundaries. Generate Solidity artifacts from the pinned compiler build.

## UI conventions

- Keep shadcn/ui primitive source in `web/components/ui/`. Compose wallet, payee, receipt and arena behavior in their feature folders. Review and commit component additions with the generated code and lockfile changes.
- Use semantic color and spacing tokens from `web/app/globals.css`. Keep colors, statuses and variants consistent across routes. Display explicit labels for allowed, denied, failed, pending and unavailable states.
- Use accessible names for inputs and actions, visible keyboard focus and dialog focus return. Mark async status changes appropriately. In payment and recovery confirmations, make the complete payout address and asset amount readable and copyable. Verify those details at a narrow viewport. [shadcn/ui theming](https://ui.shadcn.com/docs/theming)

## Auth, data and failure handling

- Authorize every privileged owner API against the wallet session and the current owner of the configured vault. Validate the request origin for browser writes. Authorize reads of private job IDs and proofs by owner or by an explicitly scoped vendor challenge. Public verifier routes use a fixed chain and vault allowlist and expose a scrubbed response shape. [OWASP authorization](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html)
- Validate API bodies, Groq output, worker messages, environment values and decoded chain data before use. Use bounded inputs and stable error codes. Return safe error details and a request ID to the UI. Keep stack traces and upstream request content in controlled diagnostics.
- Preserve one HTTPS app deployment. Give the model job worker, signer and relayer separate private endpoints, scoped service identities and storage. Keep Groq credentials in the job worker, agent credentials in the signer, gas credentials in the relayer, and owner keys in the owner wallet. Use server-rendered public reads and scoped SQLite access through the owning service.
- Use `bigint` for contract integers and token balances, decimal strings across JSON, and explicit units at API boundaries. Use Unix seconds for signed deadlines, chain time for vault daily limits, and UTC timestamps for evidence. Reject overflow and excessive precision before encoding. Check both chain ID and vault address before signing or broadcasting.
- Persist one-time challenge consumption, idempotency keys and job ownership atomically. Return the prior result for the same operation and payload. Reject reuse of an idempotency key for changed inputs. Store signed transaction identity before broadcasting and reconcile ambiguous submissions against canonical receipts before retrying.
- Apply RPC and Groq timeouts. Classify authenticated denial, mined revert, pending, replacement, unavailable state and rate limit separately. Respect Groq's reported retry window and use Phase 04's explicit invocation and retry rules. Track request IDs, chain/vault, stage, result and timing in structured logs. Exclude credentials, session IDs, private proofs, raw invoices, pending signatures and personal data from logs and published evidence. [Groq rate limits](https://console.groq.com/docs/rate-limits) · [OWASP logging](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html)

## Solidity and verification

- Follow Foundry formatting and Solidity naming. Add NatSpec for ABI-facing functions, inputs and outputs. Use explicit visibility, narrow contract roles and typed custom errors for reverts. Keep the committed payment denial separate from a reverted transaction as defined in [the payment outcomes](../docs/project-brief.md#payment-outcomes). [Solidity style guide](https://docs.soliditylang.org/en/stable/style-guide.html) · [Solidity security considerations](https://docs.soliditylang.org/en/stable/security-considerations.html)
- Test a valid payment and its nearest authorization failures. Assert the resulting vault and recipient balances, nonce, UTC-day spend and canonical logs. Include fixed JavaScript/Solidity EIP-712 parity vectors. Use `test_<behavior>`, `testFuzz_<property>` and `invariant_<property>` with descriptive names and link evidence to the existing check IDs. [Foundry invariant testing](https://www.getfoundry.sh/guides/invariant-testing/)
- Test failure at each implemented boundary. Cover wrong vault or signer, stale nonce/version, freeze, malformed Groq output, concurrent quota exhaustion, relayer restart, and canonical receipt replacement or same-block history as applicable to the phase. Assert what the user sees and what persisted.
- Treat unit fixtures, local Anvil tests and live ME/Groq observations as different evidence. Keep tests independent of layout internals, wall-clock coincidences and network availability. Inject clocks and provider adapters where needed. Use the exact signed request digest and contract state for decisions.

## Review and release

- Keep changes focused and reviewable. Include intent, expected behavior, test commands and results in the pull request. Flag changes to roles, payload schemas, ABI, policy, persisted state and the public evidence contract so the reviewer can check dependent code.
- Require peer review of changes to authorization, custody, signing, public writes and evidence redaction. Assign a second teammate to compare the implementation and receipts against the acceptance checks. Pin dependency updates and review the lockfile diff. Document security-relevant exceptions and their owner before release.
- Before a phase passes, run its automated checks and capture the required local or live evidence. Before release, run a clean checkout build, contract checks, a single-host route smoke test and a wallet-free reviewer walkthrough. Record the tested commit, commands, output, environment and evidence paths. Use the [release checklist](06-release.md) for the final handoff.
