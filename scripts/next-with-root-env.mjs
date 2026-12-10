import { spawn } from "node:child_process"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import nextEnv from "@next/env"

const { loadEnvConfig } = nextEnv
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")

loadEnvConfig(repositoryRoot)

const [command, ...args] = process.argv.slice(2)
if (!new Set(["dev", "build", "start"]).has(command))
  throw new Error("Expected a Next.js command: dev, build, or start")

const child = spawn(
  process.execPath,
  ["node_modules/next/dist/bin/next", command, "web", ...args],
  { cwd: repositoryRoot, stdio: "inherit", env: process.env }
)

child.on("error", (error) => {
  process.stderr.write(`Next.js could not start: ${error.message}\n`)
  process.exitCode = 1
})
child.on("exit", (code, signal) => {
  process.exitCode = code ?? (signal ? 1 : 0)
})
