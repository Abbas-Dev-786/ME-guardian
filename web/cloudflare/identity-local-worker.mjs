import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { lookupInWorker } from "../server/identity/worker-client.mjs"
import { createIdentityWorker } from "./identity-worker.mjs"

// The local identity role: the hosted identity Worker, with the ME ID lookup
// run in a short-lived child process because the SDK replaces Node's Buffer.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")

export default createIdentityWorker({
  lookup: (_env, input) => lookupInWorker(root, input),
})
