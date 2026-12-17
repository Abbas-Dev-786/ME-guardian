// The agent client lives in the guardian-agent-mcp package
// (packages/guardian-agent-mcp/src/client.mjs), so the published MCP server
// and the examples in this repository share one implementation of API v1.
export {
  API_PATH,
  GuardianApiError,
  createGuardianAgent,
  isFinalStatus,
  requestPayment,
} from "guardian-agent-mcp/client"
