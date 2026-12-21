import { runtimeEnv } from "./runtime-env.mjs"

export function d1OwnerDatabase(binding) {
  return {
    prepare(sql) {
      return {
        get: (...args) =>
          binding
            .prepare(sql)
            .bind(...args)
            .first(),
        run: (...args) =>
          binding
            .prepare(sql)
            .bind(...args)
            .run(),
        all: (...args) =>
          binding
            .prepare(sql)
            .bind(...args)
            .all(),
      }
    },
    close() {},
  }
}

// Owner state lives in the identity D1 database, hosted and local alike.
export async function openOwnerState() {
  const env = await runtimeEnv()
  if (!env.GUARDIAN_IDENTITY_DB) throw new Error("Owner database unavailable")
  return { db: d1OwnerDatabase(env.GUARDIAN_IDENTITY_DB), env }
}

export async function ownerAgentId(state, owner, fallback) {
  const row = await state.db
    .prepare(
      "SELECT setting_value FROM guardian_owner_settings WHERE lower(owner_address)=lower(?) AND setting_key='active_agent_id'"
    )
    .get(owner)
  return row?.setting_value || fallback
}

export async function saveOwnerAgentId(state, owner, agentId) {
  await state.db
    .prepare(
      `
    INSERT INTO guardian_owner_settings (owner_address,setting_key,setting_value,updated_at)
    VALUES (?,'active_agent_id',?,?)
    ON CONFLICT(owner_address,setting_key) DO UPDATE SET setting_value=excluded.setting_value,updated_at=excluded.updated_at
  `
    )
    .run(owner.toLowerCase(), String(agentId), Date.now())
}
