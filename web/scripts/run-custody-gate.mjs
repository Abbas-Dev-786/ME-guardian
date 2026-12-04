import { spawnSync } from "node:child_process"

// Each stage verifies its recorded transactions again when the workflow resumes.
const stages = ["ASSET-01", "ID-03", "ASSET-02", "ASSET-03", "ASSET-04"]
const start = process.argv[2] || stages[0]
if (process.argv.length > 3 || !stages.includes(start))
  throw new Error("Choose a custody gate stage to resume")
for (const id of stages.slice(stages.indexOf(start))) {
  const result = spawnSync(
    process.execPath,
    ["--env-file-if-exists=.env", "web/scripts/gate1.mjs", id],
    {
      stdio: "inherit",
      windowsHide: true,
    }
  )
  if (result.error) throw result.error
  if (result.status !== 0) {
    process.exitCode = result.status ?? 1
    break
  }
}
