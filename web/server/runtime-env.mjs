import { readFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { loadConfig } from "../scripts/lib/config.mjs"
import { createLocalRuntimeEnv } from "./local-runtime.mjs"

let local

// Hosted means the real Cloudflare deployment. Both hosted and local runs use
// D1; this only decides where the bindings come from, and keeps the routes
// that exist only hosted (the arena) or only locally (the wallet gate) apart.
export const isHostedRuntime = () =>
  process.env.GUARDIAN_RUNTIME === "cloudflare"

async function localSettings(root) {
  const settings = { ...process.env }
  const config = loadConfig(settings)
  if (!settings.GUARDIAN_DEPLOYMENT_JSON)
    settings.GUARDIAN_DEPLOYMENT_JSON = await readFile(
      join(root, "deployments", `${config.profile}.json`),
      "utf8"
    )
  if (!settings.GUARDIAN_PLATFORM_JSON) {
    try {
      settings.GUARDIAN_PLATFORM_JSON = await readFile(
        join(root, "deployments", `platform-${config.profile}.json`),
        "utf8"
      )
    } catch (error) {
      if (error.code !== "ENOENT") throw error
    }
  }
  // The app has always read its jobs worker address and token from this file
  // when they are not in the environment.
  if (!settings.GUARDIAN_JOBS_AUTH_TOKEN) {
    try {
      const text = await readFile(join(root, ".guardian/web-jobs.env"), "utf8")
      for (const line of text.split(/\r?\n/)) {
        const token = line.match(/^\s*GUARDIAN_JOBS_AUTH_TOKEN\s*=\s*(.*?)\s*$/)
        const url = line.match(/^\s*GUARDIAN_JOBS_URL\s*=\s*(.*?)\s*$/)
        if (token) settings.GUARDIAN_JOBS_AUTH_TOKEN = token[1]
        if (url) settings.GUARDIAN_JOBS_URL = url[1]
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error
    }
  }
  return settings
}

// The single place that decides where `env` bindings come from. Hosted code
// reads real Cloudflare bindings; local runs get the emulated ones, so both
// execute the same application code.
export async function runtimeEnv() {
  if (isHostedRuntime()) {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare")
    return (await getCloudflareContext({ async: true })).env
  }
  if (!local) {
    const { lookupInWorker } = await import("./identity/worker-client.mjs")
    const cwd = process.cwd()
    const root = basename(cwd).toLowerCase() === "web" ? dirname(cwd) : cwd
    local = createLocalRuntimeEnv(await localSettings(root), {
      identityLookup: (input) => lookupInWorker(root, input),
    })
  }
  return local
}
