import { execFile } from "node:child_process"
import { join } from "node:path"

// The SDK replaces the Node global Buffer. Keep it in a short-lived process.
export function lookupInWorker(root, { address, network, layer }) {
  const script = join(root, "web", "server", "identity", "lookup-worker.mjs")
  const env = Object.fromEntries(
    ["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP"]
      .filter((key) => process.env[key])
      .map((key) => [key, process.env[key]])
  )
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [script, address, network, layer],
      { cwd: root, env, timeout: 15000, maxBuffer: 65536 },
      (error, stdout) => {
        if (error) return reject(new Error("ME identity worker failed"))
        try {
          const result = JSON.parse(stdout)
          if (
            ![
              "associated",
              "missing",
              "incomplete",
              "mismatch",
              "unavailable",
            ].includes(result.status)
          ) {
            throw new Error("Invalid identity result")
          }
          resolve(result)
        } catch {
          reject(new Error("Invalid identity worker response"))
        }
      }
    )
  })
}
