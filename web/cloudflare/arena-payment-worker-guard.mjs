export async function arenaServiceReleaseState(env) {
  try {
    if (
      Number(env.EXPECTED_EVM_CHAIN_ID) !== 400 ||
      env.GUARDIAN_ARENA_LIVE_RELEASE_ENABLED !== "true" ||
      !env.GUARDIAN_ARENA_OWNER ||
      !env.GUARDIAN_EXPECTED_OWNER ||
      env.GUARDIAN_ARENA_OWNER.toLowerCase() !==
        env.GUARDIAN_EXPECTED_OWNER.toLowerCase()
    )
      return { enabled: false, reason: "arena-scope-mismatch" }
    const arena = JSON.parse(env.GUARDIAN_DEPLOYMENT_JSON || "null")
    const releasedArena = JSON.parse(
      env.GUARDIAN_ARENA_DEPLOYMENT_JSON || "null"
    )
    const production = JSON.parse(
      env.GUARDIAN_PRODUCTION_DEPLOYMENT_JSON || "null"
    )
    if (
      !arena ||
      !releasedArena ||
      !production ||
      arena.chainId !== 400 ||
      releasedArena.chainId !== 400 ||
      arena.vault?.toLowerCase() !== releasedArena.vault?.toLowerCase() ||
      arena.vault?.toLowerCase() === production.vault?.toLowerCase() ||
      !env.GUARDIAN_ARENA_AGENT_ID ||
      !env.GUARDIAN_ARENA_AGENT_SIGNER ||
      !env.GUARDIAN_ARENA_RELAYER_ADDRESS ||
      !env.GUARDIAN_ARENA_PAYEE_ID ||
      !env.GUARDIAN_ARENA_MAX_PAYMENT_BASE_UNITS ||
      !env.GUARDIAN_ARENA_MAX_OUTFLOW_BASE_UNITS ||
      !env.GUARDIAN_ARENA_MAX_GAS_WEI_PER_SUBMISSION ||
      !env.GUARDIAN_ARENA_MAX_GAS_WEI_PER_UTC_DAY ||
      !env.GUARDIAN_ARENA_MAX_FEE_PER_GAS_WEI ||
      !env.GUARDIAN_ARENA_GAS_LIMIT ||
      env.GUARDIAN_AGENT_ID !== env.GUARDIAN_ARENA_AGENT_ID ||
      env.GUARDIAN_PAYMENT_MAX_BASE_UNITS !==
        env.GUARDIAN_ARENA_MAX_PAYMENT_BASE_UNITS ||
      env.GUARDIAN_RELAYER_GAS_LIMIT !== env.GUARDIAN_ARENA_GAS_LIMIT ||
      env.GUARDIAN_RELAYER_MAX_FEE_PER_GAS_WEI !==
        env.GUARDIAN_ARENA_MAX_FEE_PER_GAS_WEI ||
      env.GUARDIAN_RELAYER_MAX_COST_WEI !==
        env.GUARDIAN_ARENA_MAX_GAS_WEI_PER_SUBMISSION ||
      env.GUARDIAN_EXPECTED_RELAYER_ADDRESS?.toLowerCase() !==
        env.GUARDIAN_ARENA_RELAYER_ADDRESS.toLowerCase()
    )
      return { enabled: false, reason: "arena-deployment-mismatch" }
    const row = await env.GUARDIAN_IDENTITY_DB.prepare(
      "SELECT enabled,mode FROM guardian_arena_control WHERE singleton=1"
    ).first()
    return {
      enabled: Number(row?.enabled) === 1 && row?.mode === "live",
      reason: row?.reason || "arena-closed",
    }
  } catch {
    return { enabled: false, reason: "arena-stop-state-unavailable" }
  }
}
