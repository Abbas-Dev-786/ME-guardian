// Commands shown in the Agent tab's "Connect a coding agent (MCP)" guide.
// Pure functions, so the text is testable and cannot drift from the package.

// Keep in step with packages/guardian-agent-mcp/package.json (a test checks it).
export const PACKAGE_SPEC = "guardian-agent-mcp@3.1.1"
export const PRODUCTION_ORIGIN =
  "https://guardian-verifier.abbasbhp787.workers.dev"

// The package defaults to the production origin. On any other Guardian
// deployment (staging, local) the commands need --origin. Only a plain https
// origin, or http on loopback, is ever put into a command.
export function originFlag(origin) {
  if (typeof origin !== "string" || origin === PRODUCTION_ORIGIN) return ""
  let url
  try {
    url = new URL(origin)
  } catch {
    return ""
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  const allowed =
    url.protocol === "https:" || (url.protocol === "http:" && loopback)
  if (!allowed || url.username || url.password) return ""
  if (url.pathname !== "/" || url.search || url.hash) return ""
  return ` --origin ${url.origin}`
}

export function mcpGuideCommands(origin) {
  const flag = originFlag(origin)
  const run = (command) => `npx -y ${PACKAGE_SPEC} ${command}`
  const serveArgs = ["-y", PACKAGE_SPEC, "serve"]
  if (flag) serveArgs.push("--origin", flag.replace(" --origin ", ""))
  return {
    install: run("install"),
    installConfirm: run("install --yes"),
    login: run(`login${flag}`),
    loginPayments: run(`login${flag} --scopes status,proposals,payments`),
    status: run(`status${flag}`),
    logout: run(`logout${flag}`),
    claudeCode: `claude mcp add --scope user guardian -- npx ${serveArgs.join(" ")}`,
    config: JSON.stringify(
      { mcpServers: { guardian: { command: "npx", args: serveArgs } } },
      null,
      2
    ),
  }
}
