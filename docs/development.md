# Development

## Prerequisites

- Node.js 24 (CI uses 24.21.0) and npm.
- [Foundry](https://getfoundry.sh) (`forge`, `anvil`). CI uses v1.10.1. The integration tests start Anvil.
- A browser wallet with an ME ID account, only for live owner flows.

## Install

```bash
npm ci --ignore-scripts
```

Dependencies are installed with lifecycle scripts off. `meta-earth-js-sdk` and `forge-std` come from tarballs in `vendor/`.

## Checks

| Command | What it runs |
| --- | --- |
| `npm run check` | Prettier check, ESLint with zero warnings, TypeScript, and the Node unit tests (`npm test`, 189 tests on the last run) |
| `npm run test:integration` | `tests/integration/*.test.mjs` against Anvil and local D1. CI builds the app first, because some tests start the Next production server. |
| `forge test --root contracts -vv` | Contract unit, fuzz and invariant tests |
| `forge build --root contracts`, `forge fmt --root contracts --check`, `forge lint --root contracts --deny warnings` | Also run in CI |
| `npm audit --omit=dev --audit-level=critical` | CI audit gate. See [`dependency-audit.md`](dependency-audit.md). |

CI is `.github/workflows/test.yml`.

## Run locally

The app runs on emulated Cloudflare bindings: D1 through a loopback gateway, and the private Workers as loopback processes that run the same Worker code as the hosted deployment. Start each process from the repository root, in its own terminal, D1 first.

| Command | Process | Default port | Env file |
| --- | --- | --- | --- |
| `npm run guardian:d1` | Local D1 service. The only process that opens the database (state in `.guardian/d1-state`). | 4320 | `.guardian/d1.env` |
| `npm run guardian:identity` | Identity issuer (holds the issuer key locally) | 4314 | `.guardian/identity.env` |
| `npm run guardian:signer` | Payment signer | 4311 | `.guardian/signer.env` |
| `npm run guardian:relayer` | Payment relayer | 4312 | `.guardian/relayer.env` |
| `npm run guardian:jobs` | Model jobs | 4313 | `.guardian/jobs.env` |
| `npm run dev` | The app | 3000 | `.env` |

Rules for the env files (all under `.guardian/`, all ignored by Git):

- Copy `.env.example` to `.env` for the app and read the comments in it.
- `d1.env` holds three distinct tokens of at least 32 characters: `GUARDIAN_D1_IDENTITY_TOKEN`, `GUARDIAN_D1_JOBS_TOKEN`, `GUARDIAN_D1_OPERATOR_TOKEN`. Give each process only the token for its own database. The app and the signer, relayer and identity hosts get the identity token. The jobs host gets the jobs token only. Set `GUARDIAN_D1_URL` if the service does not use `http://127.0.0.1:4320`.
- Each host binds to `127.0.0.1` and checks its own bearer token (32 to 256 characters of letters, digits, `-` or `_`). The app needs the matching `GUARDIAN_SIGNER_AUTH_TOKEN`, `GUARDIAN_RELAYER_AUTH_TOKEN`, `GUARDIAN_JOBS_AUTH_TOKEN` and `GUARDIAN_IDENTITY_AUTH_TOKEN`. Put the jobs token in `.guardian/jobs.env` and `.guardian/web-jobs.env`.
- Keys stay in role files only. The agent key goes in `signer.env`, the gas account key in `relayer.env`, the issuer key in `identity.env`, `GROQ_API_KEY` and `GUARDIAN_MODEL_ID` in `jobs.env`. Each host refuses to start if its key equals the owner address. The relayer host also needs `GUARDIAN_RELAYER_MAX_COST_WEI` and `GUARDIAN_RELAYER_MAX_FEE_PER_GAS_WEI`.
- The jobs host also needs the read-only chain settings: `GUARDIAN_PROFILE`, `EXPECTED_EVM_CHAIN_ID`, `EVM_RPC_URL`, `GUARDIAN_ORIGIN`, `ME_ID_NETWORK`, `ME_ID_LAYER`. Do not expose its port through a proxy.
- Set `GUARDIAN_AGENT_SIGNER_ADDRESS` in the app environment to the public address of the signer's agent key.
- Hosts print only their role and port. If one stops, restart it with the same env file. The web API fails closed. Inspect the operation record before creating a new operation ID.

Health checks without secrets:

```powershell
Invoke-RestMethod http://127.0.0.1:4311/health
Invoke-RestMethod http://127.0.0.1:4312/health
Invoke-RestMethod http://127.0.0.1:4313/health
```

## Test wallet and test MEC

The faucet gives 2 test MEC per address per day on the Meta Earth Hub testnet. The faucet needs an `me1...` address. Convert your wallet's `0x` address with:

```powershell
node web/scripts/convert-me-address.mjs 0xYourAddress
```

Then claim at the Meta Earth faucet (Faucet, then Hub). To check the identity lookup for a wallet, run `node --env-file-if-exists=.env web/scripts/gate1.mjs ID-02`. Never share a recovery phrase, private key or verification code.

## OCR assets

Scanned invoices are read in the browser with tesseract.js. The files it needs are committed in `web/public/ocr` so the app serves them from its own origin and never asks a CDN for code or language data. After upgrading `tesseract.js` or `@tesseract.js-data/eng`, refresh them:

```bash
npm run ocr:sync
```

`tests/ocr-assets.test.mjs` fails if the committed copies no longer match the installed packages. The files are binary in `.gitattributes`. `web/public/ocr/README.txt` lists versions.

## Regenerate generated files

- **Contract ABIs and build hashes** (`web/shared/abi/`): `forge build --root contracts`, then `node web/scripts/export-abi.mjs`.
- **Arena deployment artifacts:** `node web/scripts/export-arena-deployment-artifacts.mjs`.
- **Demo invoices:** `node scripts/generate-demo-invoices.mjs` reads `.guardian/demo-invoices.env` and writes PDF and text files under `fixtures/demo/`. The files are templates until every `[FILL ...]` field is replaced with synthetic, approved values. The changed-address version varies only the payout address.
- **Demo fixtures for `/demo`:** `web/shared/demo-examples.json` holds the three recorded runs from `evidence/acceptance/DEMO-01.json`. Edit it only to match a new recorded run.
- **Model qualification:** `node scripts/qualify-groq.mjs` records results under `evidence/model/`.
- **On-chain claims check:** `node scripts/verify-platform.mjs [rpc-url]` reads the chain, sends nothing, and writes `evidence/phase4/platform-claims.json`.

## Other scripts

| Script | Purpose |
| --- | --- |
| `web/scripts/gate1.mjs <ID>` | Gate 1 identity and custody checks (`evidence/gate1/`) |
| `web/scripts/demo.mjs` | Model demo runner behind DEMO-01 |
| `web/scripts/deploy-core.mjs` | Deploys registries and a native-asset vault, writes `deployments/live-me.json`. Needs the owner wallet in the owner console. |
| `web/scripts/deploy-registry-set.mjs` | Deploys a registry set (identity, passport, factory). On shared chains needs `--accept-single-admin-key`. |
| `web/scripts/register-issuer.mjs` | Registers the issuer on a registry set. Dry run by default. Needs the registry admin key. |
| `web/scripts/agent-pay.mjs` | Example agent that requests one payment through the v1 API |
| `web/scripts/second-agent.mjs` | Second-agent adapter (`npm run guardian:second-agent`), dry run by default |
| `scripts/next-with-root-env.mjs` | Starts Next with the repository `.env` loaded |

`web/scripts/lib/` holds shared helpers for these scripts. For production releases see [`deployment.md`](deployment.md).

## Repository layout

| Path | Contents |
| --- | --- |
| `contracts/` | Solidity sources (`src/`), Foundry tests (`test/`) |
| `web/app/` | Next.js pages and API routes |
| `web/components/` | Shared UI (site header, navigation, shadcn components) |
| `web/server/`, `web/services/`, `web/shared/` | Server modules, model service, code shared with the browser and Workers |
| `web/cloudflare/` | Private Worker entry points and their Wrangler configs |
| `web/migrations/`, `web/migrations-jobs/` | D1 migrations |
| `web/public/ocr/` | Self-hosted OCR files |
| `web/scripts/`, `scripts/` | Operator and build scripts |
| `packages/guardian-agent-mcp/` | MCP server and client, published to npm |
| `tests/` | Node tests, `tests/integration/` for Anvil and local D1 tests |
| `evidence/` | Records of live runs. See [`evidence/README.md`](../evidence/README.md). |
| `deployments/` | Chain and contract manifests |
| `docs/` | This documentation |
| `vendor/` | Vendored tarballs (`meta-earth-js-sdk`, `forge-std`) |

## Conventions

- Prettier for `web` and `tests` (`npm run format:check`), ESLint with zero warnings, `forge fmt` for Solidity.
- LF line endings everywhere (`.gitattributes`). Do not convert them on Windows.
- Secrets never go in source, `vars`, logs or evidence. Role keys live only in the role's env file or Worker secret.
- Public values, reason codes and ABIs come from one source (`web/shared/`). `tests/reason-codes.test.mjs` keeps the reason codes in sync with `PolicyChecks.sol`.
