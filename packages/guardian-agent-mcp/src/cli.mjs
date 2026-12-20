#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { privateKeyToAccount } from "viem/accounts";
import { createGuardianAgent } from "./client.mjs";
import { createGuardianMcpServer } from "./mcp.mjs";

// Starts the Guardian agent MCP server on stdio. Configuration comes from the
// environment the MCP client passes:
//   GUARDIAN_URL          Guardian deployment, for example https://guardian-verifier.abbasbhp787.workers.dev
//   GUARDIAN_VAULT        the agent's vault address
//   GUARDIAN_CREDENTIAL   the agent credential (gak_...) from the owner page
//   GUARDIAN_AGENT_KEY    the agent's private key, or
//   GUARDIAN_AGENT_KEY_FILE  a file that contains only the key
//   GUARDIAN_CHAIN_ID     optional, default 400 (ME testnet)
// Nothing is written to stdout except MCP messages; the key is never logged.

const env = process.env;
function agentKey() {
  const value = env.GUARDIAN_AGENT_KEY_FILE
    ? readFileSync(env.GUARDIAN_AGENT_KEY_FILE, "utf8").trim()
    : (env.GUARDIAN_AGENT_KEY || "").trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(value))
    throw new Error(
      "Set GUARDIAN_AGENT_KEY or GUARDIAN_AGENT_KEY_FILE to the agent's private key",
    );
  return value;
}

try {
  for (const name of ["GUARDIAN_URL", "GUARDIAN_VAULT", "GUARDIAN_CREDENTIAL"])
    if (!env[name]) throw new Error(`Set ${name}`);
  const agent = createGuardianAgent({
    baseUrl: env.GUARDIAN_URL,
    vault: env.GUARDIAN_VAULT,
    credential: env.GUARDIAN_CREDENTIAL,
    account: privateKeyToAccount(agentKey()),
    chainId: Number(env.GUARDIAN_CHAIN_ID || 400),
  });
  const { version } = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  const server = createGuardianMcpServer({ agent, version });
  await server.connect(new StdioServerTransport());
  console.error(
    `Guardian agent MCP server ${version} ready for vault ${agent.vault}`,
  );
} catch (error) {
  console.error(`Guardian agent MCP server could not start: ${error.message}`);
  process.exit(1);
}
