# Phase 3 Cloudflare release plan

This plan is prepared for review. It does not authorize or perform deployment.

- Public application: `guardian-verifier` at `https://guardian-verifier.abbasbhp787.workers.dev`.
- D1 database: `guardian-identity` (`4d589fca-e905-49e0-8c6c-97adc318eccb`). Its remote migration history currently requires 0002, 0003 and 0004.
- New private services: `guardian-phase3-identity`, `guardian-payment-signer` and `guardian-payment-relayer`. Each is configured with `workers_dev` and preview URLs disabled. Check existing Cloudflare routes and deployment URLs before releasing.
- Chain: ME Hub testnet, chain 400; current owner, vault, deployment manifest, active agent and public observation are verified by `scripts/prepare-cloudflare-public-config.mjs`.
- Current request ceiling: 250000000000000 base units; relayer gas ceiling: 500000; daily request limit: four. The preparation command takes these existing settings from the local environment and writes only public settings into the isolated stage.

After explicit approval, the operator should back up D1 into protected storage, verify the backup, and apply only the pending migrations. Deploy the new private Workers with no secrets first; their handlers fail closed until configured. Generate three distinct service tokens and provision each as a Cloudflare secret in the application and its matching private service. Provision the current issuer key only to the application, the agent key only to the signer, and the relayer key only to the relayer. Never put a key or token in source, build files, Wrangler `vars`, command arguments, or logs. Then switch the public application to the staged build. Check private service routes, owner authentication, association, enrollment, payment and wallet-free verifier after the switch; use the prior Cloudflare deployment version for rollback if needed.

The relayer serializes payments until the previous signed transaction is confirmed. An uncertain or dropped operation must be retried with the same operation ID. A different-transaction replacement requires operator investigation before later payments can proceed.

Release validation remains incomplete until the public HTTPS site is exercised and an independent reviewer checks the owner flow and wallet-free verifier. The testnet RPC has not provided a usable native trace for the successful live payment, so that transfer's movement evidence remains explicitly unverified.
