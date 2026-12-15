import { createGatewayD1 } from "../../server/d1/gateway-client.mjs"

// Operator scripts reach the local D1 service through the gateway: the identity
// database for owner sessions and the shared transaction queue, and the
// operator database for private gate state. Only operator scripts hold the
// operator token.
export function operatorDatabases(source = process.env) {
  const url = source.GUARDIAN_D1_URL || "http://127.0.0.1:4320"
  if (!source.GUARDIAN_D1_IDENTITY_TOKEN || !source.GUARDIAN_D1_OPERATOR_TOKEN)
    throw new Error(
      "Operator scripts need GUARDIAN_D1_IDENTITY_TOKEN and GUARDIAN_D1_OPERATOR_TOKEN; start the local D1 service with npm run guardian:d1"
    )
  return {
    identityDb: createGatewayD1({
      url,
      token: source.GUARDIAN_D1_IDENTITY_TOKEN,
      database: "identity",
    }),
    operatorDb: createGatewayD1({
      url,
      token: source.GUARDIAN_D1_OPERATOR_TOKEN,
      database: "operator",
    }),
  }
}
