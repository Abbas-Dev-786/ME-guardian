import { createLocalRuntimeEnv } from "./local-runtime.mjs"

let local

// The single place that decides where `env` bindings come from. Hosted code
// reads real Cloudflare bindings; local runs get the emulated ones, so both
// execute the same application code.
export async function runtimeEnv() {
  if (process.env.GUARDIAN_LOCAL_BINDINGS !== "1") {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare")
    return (await getCloudflareContext({ async: true })).env
  }
  if (!local) {
    const { basename, dirname } = await import("node:path")
    const { lookupInWorker } = await import("./identity/worker-client.mjs")
    const cwd = process.cwd()
    const root = basename(cwd).toLowerCase() === "web" ? dirname(cwd) : cwd
    local = createLocalRuntimeEnv(process.env, {
      identityLookup: (input) => lookupInWorker(root, input),
    })
  }
  return local
}
