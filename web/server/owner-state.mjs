import { mkdirSync } from "node:fs"
import { basename, dirname, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"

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
      }
    },
    close() {},
  }
}

export async function openOwnerState() {
  if (process.env.GUARDIAN_RUNTIME === "cloudflare") {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare")
    const { env } = await getCloudflareContext({ async: true })
    if (!env.GUARDIAN_IDENTITY_DB) throw new Error("Owner database unavailable")
    return {
      db: d1OwnerDatabase(env.GUARDIAN_IDENTITY_DB),
      env,
      cloudflare: true,
    }
  }
  const cwd = process.cwd()
  const root = basename(cwd).toLowerCase() === "web" ? dirname(cwd) : cwd
  const path =
    process.env.GUARDIAN_STATE_PATH ||
    resolve(root, ".guardian", "identity.sqlite")
  mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  db.exec("PRAGMA busy_timeout=5000")
  return { db, root, env: process.env, cloudflare: false }
}

export async function ownerAgentId(state, owner, fallback) {
  if (!state.cloudflare) {
    const { getActiveAgentId } = await import("./owner-settings.mjs")
    return getActiveAgentId(state.db, owner, fallback)
  }
  const row = await state.db
    .prepare(
      "SELECT setting_value FROM guardian_owner_settings WHERE lower(owner_address)=lower(?) AND setting_key='active_agent_id'"
    )
    .get(owner)
  return row?.setting_value || fallback
}

export async function saveOwnerAgentId(state, owner, agentId) {
  if (!state.cloudflare) {
    const { setActiveAgentId } = await import("./owner-settings.mjs")
    return setActiveAgentId(state.db, owner, agentId)
  }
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
