import { parseAbiItem } from "viem";
import examples from "../web/shared/demo-examples.json" with { type: "json" };
import platformJson from "../deployments/platform-live-me.json" with { type: "json" };
import deploymentJson from "../deployments/live-me.json" with { type: "json" };
import { deploymentFromEnvironment } from "../web/server/verification/deployment.mjs";
import { readPaymentReceipt } from "../web/server/verification/payment-receipt.mjs";
import { withVerificationRpc } from "../web/server/verification/rpc.mjs";
import {
  parsePlatformManifest,
  verifyTenantVault,
} from "../web/server/vaults/platform.mjs";

// Read-only qualification of the candidate. Pass its URL in the environment
// so credentials in the URL are not printed or placed in command arguments.
const url = process.env.GUARDIAN_VERIFICATION_BACKUP_RPC_URL;
if (!url) {
  console.error("Set GUARDIAN_VERIFICATION_BACKUP_RPC_URL to an HTTPS RPC.");
  process.exitCode = 1;
} else {
  const checkpoint = deploymentJson.contracts.GuardianVault.receipt;
  const env = {
    GUARDIAN_VERIFICATION_BACKUP_RPC_URL: url,
    GUARDIAN_VERIFICATION_CHECKPOINT_BLOCK: checkpoint.blockNumber,
    GUARDIAN_VERIFICATION_CHECKPOINT_HASH: checkpoint.blockHash,
  };
  const config = {
    profile: "live-me",
    chainId: 400,
    rpcUrl: "https://primary.invalid",
  };
  const deployment = deploymentFromEnvironment(
    JSON.stringify(deploymentJson),
    400,
  );
  const platform = parsePlatformManifest(platformJson, 400);
  const registered = parseAbiItem(
    "event AgentRegistered(uint256 indexed agentId, address indexed owner, address indexed vault, address signer)",
  );
  try {
    const checks = await withVerificationRpc({
      config,
      env,
      read: async (client, { backup }) => {
        if (!backup) throw new Error("Qualification requires backup");
        const tenant = await verifyTenantVault(
          client,
          platform,
          examples.vault,
        );
        const decisions = await Promise.all(
          examples.scenarios.map((s) =>
            readPaymentReceipt(client, deployment, s.txHash, 1),
          ),
        );
        if (
          tenant.vault !== deployment.vault ||
          decisions[0].status !== "confirmed-executed" ||
          decisions[1].status !== "confirmed-denied" ||
          decisions[1].reasonCode !== 10 ||
          decisions[2].status !== "confirmed-denied" ||
          decisions[2].reasonCode !== 2
        )
          throw new Error("Unexpected vault or receipt");
        const block = BigInt(examples.enrollment.enrolled.blockNumber);
        const logs = await client.getLogs({
          address: deployment.passportRegistry,
          event: registered,
          args: { vault: examples.vault },
          fromBlock: block,
          toBlock: block,
        });
        if (
          !logs.some(
            (log) =>
              log.args.agentId === BigInt(examples.enrollment.enrolled.agentId),
          )
        )
          throw new Error("Historical enrollment not found");
        return [
          "chain checkpoint and current head",
          "vault identity",
          "three historical decisions",
          "historical enrollment logs",
        ];
      },
    });
    for (const check of checks) console.log(`PASS ${check}`);
  } catch {
    console.error(
      "Qualification failed. Check RPC availability, TLS, chain, checkpoint, freshness and historical reads.",
    );
    process.exitCode = 1;
  }
}
