import { createPublicClient, getAddress, http } from "viem"
import vaultAbi from "../shared/abi/GuardianVault.json" with { type: "json" }

// Approved retention rules (docs/data-model.md). Each step is
// one guarded, time-bounded statement, so a run can be repeated or cut short
// safely. `payment_operations` and their transactions are kept: they are the
// audit trail of public on-chain actions.

const DAY = 86_400_000
const DELETED = '{"deleted":true}'

// Identity database. `client` reads chain state for the supplier-proof rule.
export async function runIdentityRetention({
  db,
  client,
  now = Date.now(),
  proofBatch = 25,
}) {
  const changes = async (sql, ...args) =>
    (
      await db
        .prepare(sql)
        .bind(...args)
        .run()
    ).meta.changes
  const result = {
    challenges: await changes(
      "DELETE FROM owner_challenges WHERE expires_at < ?",
      now - DAY
    ),
    sessions: await changes(
      "DELETE FROM owner_sessions WHERE expires_at < ?",
      now - 7 * DAY
    ),
    requestWindows: await changes(
      "DELETE FROM identity_requests WHERE requested_at < ?",
      now - 3_600_000
    ),
    // Minute windows after one hour; daily windows (keys with "-day:") after
    // two days, so a daily cap is never reset early.
    budgetWindows: await changes(
      "DELETE FROM identity_lookup_budget WHERE (window_start < ? AND wallet_address NOT LIKE '%-day:%') OR window_start < ?",
      now - 3_600_000,
      now - 2 * DAY
    ),
    // Rule: keep private ME ID evidence while a mandate enrolled with it is
    // unexpired, plus 30 days. A claim is valid for 1 hour after the check and
    // the app enrolls mandates of at most 30 days, so no app-enrolled mandate
    // can use this evidence after checked_at + 30 days + 1 hour. The private
    // part is cleared 61 days after the check; the digest is kept.
    privateEvidence: await changes(
      `UPDATE identity_observations SET private_evidence = ?
       WHERE private_evidence <> ? AND julianday(checked_at) < julianday(?)`,
      DELETED,
      DELETED,
      new Date(now - 61 * DAY).toISOString()
    ),
    proofSignatures: 0,
    // Rule: agent credentials are deleted 90 days after they were revoked or
    // expired; only the token hash was ever stored.
    agentCredentials: await changes(
      "DELETE FROM agent_credentials WHERE COALESCE(revoked_at, expires_at) < ?",
      now - 90 * DAY
    ),
    // Rule: the link from a proposal job to the agent that created it is kept
    // as long as the job's proposal data (90 days, then cleared by the jobs
    // retention rule), plus 30 days for late status reads.
    agentProposals: await changes(
      "DELETE FROM agent_proposals WHERE created_at < ?",
      now - 120 * DAY
    ),
    // Rule: MCP pairing attempts are deleted 1 day after they expired. An attempt
    // lives 10 minutes and can only be approved or consumed before it expires,
    // so this removes finished and abandoned attempts alike. Only digests of
    // the codes were stored; the credential it minted has its own rule above.
    mcpPairingAttempts: await changes(
      "DELETE FROM mcp_pairing_attempts WHERE expires_at < ?",
      now - DAY
    ),
    // Rule: ME Pass attempts are deleted 1 day after they expired. An attempt
    // lives at most 10 minutes; only digests and one validated address were
    // stored, so this removes finished and abandoned attempts alike.
    mePassAttempts: await changes(
      "DELETE FROM me_pass_attempts WHERE expires_at < ?",
      now - DAY
    ),
  }
  // Rule: keep supplier signatures while the payee version is active, plus
  // 90 days. A proof older than 90 days is cleared once the chain shows its
  // payee version is no longer the active one. Each examined proof gets
  // `retention_checked_at = now` before its chain read, so proofs that are
  // still active (or whose read failed) go to the back of the queue and are
  // not examined again for 12 hours; the next run reaches the proofs behind
  // them.
  if (client) {
    const { results } = await db
      .prepare(
        `SELECT p.proof_digest, c.vault_address, c.payee_id, c.payee_version
         FROM vendor_registration_proofs p
         JOIN vendor_proof_challenges c ON c.challenge_id = p.challenge_id
         WHERE p.vendor_signature <> '0x' AND p.verified_at < ?
           AND COALESCE(p.retention_checked_at, 0) < ?
         ORDER BY COALESCE(p.retention_checked_at, 0), p.verified_at LIMIT ?`
      )
      .bind(now - 90 * DAY, now - DAY / 2, proofBatch)
      .all()
    if (results.length)
      await changes(
        "UPDATE vendor_registration_proofs SET retention_checked_at = ? WHERE proof_digest IN (SELECT value FROM json_each(?))",
        now,
        JSON.stringify(results.map((row) => row.proof_digest))
      )
    for (const row of results) {
      try {
        const payee = await client.readContract({
          address: getAddress(row.vault_address),
          abi: vaultAbi,
          functionName: "approvedPayees",
          args: [row.payee_id],
        })
        // This proof approved version payee_version + 1.
        const current =
          payee[2] && BigInt(payee[1]) === BigInt(row.payee_version) + 1n
        if (current) continue
        result.proofSignatures += await changes(
          "UPDATE vendor_registration_proofs SET vendor_signature = '0x', payout_signature = NULL WHERE proof_digest = ? AND vendor_signature <> '0x'",
          row.proof_digest
        )
      } catch {
        // Chain read failed; the proof was marked checked, so it is tried
        // again after the proofs behind it.
      }
    }
  }
  return result
}

// Jobs database. Rule: delete proposal data 90 days after the job reached a
// final state. A job not updated for 90 days is past any retry window, so its
// proposal and model result are cleared; the row and its input hash stay.
export async function runJobsRetention({ db, now = Date.now() }) {
  const result = await db
    .prepare(
      "UPDATE payment_jobs SET proposal_json = NULL, result_json = NULL WHERE updated_at < ? AND (proposal_json IS NOT NULL OR result_json IS NOT NULL)"
    )
    .bind(now - 90 * DAY)
    .run()
  return { proposals: result.meta.changes }
}

export function retentionClient(env) {
  if (!env.EVM_RPC_URL) return null
  return createPublicClient({
    transport: http(env.EVM_RPC_URL, {
      fetchOptions: {
        headers: {
          accept: "application/json",
          "user-agent": "Mozilla/5.0 GuardianVerifier/1.0",
        },
      },
      timeout: 15000,
      retryCount: 1,
    }),
  })
}
