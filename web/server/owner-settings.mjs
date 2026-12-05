import "server-only"

export function ensureOwnerSettings(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS guardian_owner_settings (
      owner_address TEXT NOT NULL,
      setting_key TEXT NOT NULL,
      setting_value TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (owner_address, setting_key)
    )
  `)
}

export function getActiveAgentId(db, owner, fallback) {
  ensureOwnerSettings(db)
  const row = db
    .prepare(
      "SELECT setting_value FROM guardian_owner_settings WHERE lower(owner_address)=lower(?) AND setting_key='active_agent_id'"
    )
    .get(owner)
  return row?.setting_value || fallback
}

export function setActiveAgentId(db, owner, agentId) {
  ensureOwnerSettings(db)
  db.prepare(
    `
    INSERT INTO guardian_owner_settings (owner_address,setting_key,setting_value,updated_at)
    VALUES (?,'active_agent_id',?,?)
    ON CONFLICT(owner_address,setting_key) DO UPDATE SET setting_value=excluded.setting_value,updated_at=excluded.updated_at
  `
  ).run(owner.toLowerCase(), String(agentId), Date.now())
}
