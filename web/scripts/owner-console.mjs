import { spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { loadConfig } from "./lib/config.mjs"

if (process.loadEnvFile && !process.env.GUARDIAN_PROFILE)
  process.loadEnvFile(".env")
const origin = new URL(loadConfig().origin)
if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1")
  throw new Error("Configure the local owner console on HTTP loopback")
const require = createRequire(import.meta.url)
const result = spawnSync(
  process.execPath,
  [
    require.resolve("next/dist/bin/next"),
    "dev",
    "web",
    "--hostname",
    origin.hostname,
    "--port",
    origin.port || "80",
  ],
  { stdio: "inherit", windowsHide: true }
)
if (result.error) throw result.error
process.exitCode = result.status ?? 1
