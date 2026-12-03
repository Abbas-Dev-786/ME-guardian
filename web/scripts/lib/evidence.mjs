import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

export const GATE_IDS = [
  "ID-01",
  "ID-02",
  "ID-03",
  "ID-04",
  "ASSET-01",
  "ASSET-02",
  "ASSET-03",
  "ASSET-04",
]

const SENSITIVE_KEY =
  /private.?key|mnemonic|seed|secret|password|authorization|signature|session|email|(^|_)did($|_)/i

function sanitize(value, key = "") {
  if (SENSITIVE_KEY.test(key)) return "[REDACTED]"
  if (typeof value === "bigint") return value.toString()
  if (typeof value === "string") {
    if (/^https?:\/\//i.test(value)) {
      try {
        const url = new URL(value)
        url.username = ""
        url.password = ""
        url.search = ""
        url.hash = ""
        return url.toString()
      } catch {
        return "[REDACTED]"
      }
    }
    return value
      .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
      .replace(
        /--(?:private-key|api-key|secret|token|password)(?:=|\s+)\S+/gi,
        "[REDACTED]"
      )
      .replace(
        /\b(?:private.?key|mnemonic|secret|password|token)\s*[:=]\s*\S+/gi,
        "[REDACTED]"
      )
      .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[REDACTED]")
      .replace(/0x[0-9a-f]{130,}/gi, "[REDACTED]")
  }
  if (Array.isArray(value)) return value.map((item) => sanitize(item))
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [name, sanitize(item, name)])
    )
  }
  return value
}

export async function writeEvidenceArtifact(directory, filename, data) {
  if (!/^[a-z0-9][a-z0-9.-]*\.json$/.test(filename)) {
    throw new Error("Invalid artifact name")
  }
  const relative = `runs/${randomUUID()}/${filename}`
  const location = join(directory, relative)
  await mkdir(dirname(location), { recursive: true })
  await writeFile(location, JSON.stringify(sanitize(data), null, 2) + "\n", {
    flag: "wx",
  })
  return relative
}

// Callers must provide already verified results. One process writes at a time.
export async function writeGateRun(directory, run) {
  if (!GATE_IDS.includes(run.id)) throw new Error("Unknown gate ID")
  if (!["PASS", "FAIL", "NOT RUN"].includes(run.status))
    throw new Error("Invalid status")
  for (const field of [
    "profile",
    "owner",
    "operator",
    "revision",
    "startedAtUtc",
    "command",
    "expected",
    "observed",
    "environment",
  ]) {
    if (typeof run[field] !== "string" || !run[field])
      throw new Error(`Missing ${field}`)
  }
  if (!["fixture", "local", "live-me"].includes(run.environment))
    throw new Error("Invalid environment")
  if (!Number.isInteger(run.exitCode)) throw new Error("Missing exit code")
  const record = sanitize(run)
  await mkdir(join(directory, "runs"), { recursive: true })
  const filename = `${run.id}-${randomUUID()}.json`
  const artifact = `runs/${filename}`
  record.artifactRefs = [
    ...(Array.isArray(record.artifactRefs) ? record.artifactRefs : []),
    artifact,
  ]
  await writeFile(
    join(directory, artifact),
    JSON.stringify(record, null, 2) + "\n",
    { flag: "wx" }
  )
  const statusPath = join(directory, "status.json")
  let status = Object.fromEntries(
    GATE_IDS.map((id) => [id, { id, status: "NOT RUN" }])
  )
  try {
    status = JSON.parse(await readFile(statusPath, "utf8"))
  } catch (error) {
    if (error.code !== "ENOENT") throw error
  }
  status[run.id] = record
  const temporary = join(directory, `.status-${randomUUID()}.tmp`)
  await writeFile(temporary, JSON.stringify(status, null, 2) + "\n", {
    flag: "wx",
  })
  await rename(temporary, statusPath)
  return record
}
