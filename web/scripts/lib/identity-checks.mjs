import { execFileSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { getAddress } from "viem"
import { readVerifiedSession } from "./verified-session.mjs"
import { createMeSdk } from "../../server/identity/sdk.mjs"
import { lookupMeAssociation } from "../../server/identity/me-lookup.mjs"

function fixtureTests(paths) {
  execFileSync(process.execPath, ["--test", ...paths], {
    cwd: process.cwd(),
    stdio: "pipe",
    timeout: 30000,
  })
}

function currentSession(config, { allowExpiredSession = false } = {}) {
  const expected = getAddress(process.env.GUARDIAN_EXPECTED_OWNER || "")
  const statePath =
    process.env.GUARDIAN_STATE_PATH || resolve(".guardian", "identity.sqlite")
  if (!isAbsolute(statePath)) throw new Error("State path must be absolute")
  const db = new DatabaseSync(statePath, { readOnly: true })
  try {
    return readVerifiedSession(db, expected, config, Date.now(), {
      allowExpiredSession,
    })
  } finally {
    db.close()
  }
}

async function artifact(directory, name, data) {
  const relative = `runs/${randomUUID()}/${name}`
  const location = join(directory, relative)
  await mkdir(dirname(location), { recursive: true })
  await writeFile(location, JSON.stringify(data, null, 2) + "\n", {
    flag: "wx",
  })
  return relative
}

export async function runIdentityCheck(id, config, directory) {
  if (config.profile !== "live-me") throw new Error("Live ME profile required")
  // ID-02 is a public read. Reuse a previously signature-verified owner proof
  // after its browser session expires; never extend the API session itself.
  const session = currentSession(config, {
    allowExpiredSession: id === "ID-02",
  })
  if (id === "ID-01") {
    fixtureTests([
      "tests/identity.test.mjs",
      "tests/identity-http.test.mjs",
      "tests/wallet-providers.test.mjs",
    ])
    const proof = {
      address: session.address,
      verifiedAt: new Date(session.verifiedAt).toISOString(),
      messageHash: createHash("sha256").update(session.message).digest("hex"),
      domain: new URL(config.origin).host,
      chainId: config.chainId,
      fixtureCases: [
        "wrong signer",
        "wrong domain",
        "wrong chain",
        "expiry",
        "replay",
        "concurrent replay",
      ],
      fixtureCommand:
        "node --test tests/identity.test.mjs tests/identity-http.test.mjs tests/wallet-providers.test.mjs",
      fixtureExitCode: 0,
    }
    const ref = await artifact(
      directory,
      "wallet-challenge.redacted.json",
      proof
    )
    return {
      status: "PASS",
      owner: session.address,
      observed: "Wallet signature verified. Negative fixture tests passed.",
      artifactRefs: [ref],
      proof,
    }
  }
  if (id === "ID-02") {
    fixtureTests(["tests/me-lookup.test.mjs"])
    const sdk = await createMeSdk(config.identityNetwork)
    const result = await lookupMeAssociation({
      sdk,
      address: session.address,
      network: config.identityNetwork,
      layer: config.identityLayer,
    })
    const { privateEvidence, ...publicResult } = result
    if (privateEvidence) {
      const privateDirectory = resolve(".guardian", "identity-evidence")
      await mkdir(privateDirectory, { recursive: true })
      await writeFile(
        join(privateDirectory, `${randomUUID()}.json`),
        JSON.stringify(privateEvidence),
        { flag: "wx", mode: 0o600 }
      )
    }
    const evidence = {
      address: session.address,
      ...publicResult,
      negativeCases: "fixture",
      fixtureCommand: "node --test tests/me-lookup.test.mjs",
      fixtureExitCode: 0,
    }
    const ref = await artifact(
      directory,
      "me-id-lookup.redacted.json",
      evidence
    )
    return {
      status: result.status === "associated" ? "PASS" : "FAIL",
      owner: session.address,
      observed: `Live association result: ${result.status}.`,
      artifactRefs: [ref],
      proof: evidence,
    }
  }
  throw new Error("Unsupported identity check")
}
