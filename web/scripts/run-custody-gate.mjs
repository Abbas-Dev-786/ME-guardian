import { spawnSync } from "node:child_process"

// Each stage verifies its recorded transactions again when the workflow resumes.
for (const id of ["ASSET-01", "ID-03", "ASSET-02", "ASSET-03", "ASSET-04"]) {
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
