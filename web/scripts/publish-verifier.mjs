// OpenNext can embed workspace .env files in generated output. The former
// direct publisher did not build in isolation or configure Phase 3 services.
console.error(
  "Direct publication is disabled. Follow docs/cloudflare-staging.md to build an isolated artifact and review the Cloudflare release configuration."
)
process.exitCode = 1
