// Pure helpers for the "Connected coding agents" list. Credentials made by MCP
// pairing carry the label "MCP <device label>" (web/server/mcp/pairing.mjs).
// The prefix is a display convention, not a security boundary: the owner can
// also type such a label by hand, and revoking works the same either way.

export const MCP_PREFIX = "MCP "

const STATE_ORDER = { active: 0, expired: 1, revoked: 2 }

const isMcp = (credential) =>
  typeof credential?.label === "string" &&
  credential.label.startsWith(MCP_PREFIX) &&
  credential.label.length > MCP_PREFIX.length

export function deviceLabel(credential) {
  return isMcp(credential)
    ? credential.label.slice(MCP_PREFIX.length).trim() || "Unnamed device"
    : ""
}

export function formatUtc(iso) {
  if (typeof iso !== "string" || Number.isNaN(Date.parse(iso))) return ""
  return `${new Date(iso).toISOString().slice(0, 16).replace("T", " ")} UTC`
}

// Active first, then expired, then revoked. Newest first within a state.
export function connectedAgents(credentials) {
  if (!Array.isArray(credentials)) return []
  return credentials
    .filter(isMcp)
    .map((c) => ({
      credentialId: c.credentialId,
      agentId: c.agentId,
      device: deviceLabel(c),
      scopes: Array.isArray(c.scopes) ? c.scopes : [],
      state: c.state,
      created: formatUtc(c.createdAt),
      expires: formatUtc(c.expiresAt),
      lastUsed: formatUtc(c.lastUsedAt) || "Not used yet",
      canRevoke: c.state === "active",
      createdAt: c.createdAt,
    }))
    .sort(
      (a, b) =>
        (STATE_ORDER[a.state] ?? 3) - (STATE_ORDER[b.state] ?? 3) ||
        Date.parse(b.createdAt) - Date.parse(a.createdAt)
    )
}
