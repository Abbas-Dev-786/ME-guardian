import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { keccak256, stringToHex } from "viem";
import { deployContracts } from "../../web/scripts/lib/deploy.mjs";
import { walletQueue } from "../../web/scripts/lib/wallet-queue.mjs";
import {
  gateState,
  enroll,
  issuerId,
} from "../../web/scripts/lib/enrollment.mjs";
import { custody } from "../../web/scripts/lib/custody.mjs";
import { ME_ID_PRESENT } from "../../web/shared/typed-data.mjs";

export async function exerciseGateRunner(client, artifacts, chainId) {
  const [owner] = await client.request({ method: "eth_accounts" });
  const { getAddress } = await import("viem");
  const db = new DatabaseSync(":memory:");
  const queue = walletQueue(db, chainId, owner);
  const ctx = {
    config: { chainId, confirmations: 1, origin: "http://127.0.0.1" },
    client,
    owner: getAddress(owner),
    db,
    queue,
    artifacts: {
      identityRegistry: artifacts.IdentityAttestationRegistry,
      passportRegistry: artifacts.AgentPassportRegistry,
      vault: artifacts.GuardianVault,
    },
  };
  // Anvil signs only against its own isolated account and local journal.
  let sending = false;
  let signingError;
  const timer = setInterval(async () => {
    if (sending || signingError) return;
    sending = true;
    try {
      const row = queue.pending();
      if (row && queue.reserve(row.id)) {
        const hash = await client.request({
          method: "eth_sendTransaction",
          params: [row.transaction],
        });
        queue.submitted(row.id, hash);
      }
    } catch (error) {
      signingError = error;
    } finally {
      sending = false;
    }
  }, 20);
  try {
    const deployment = await deployContracts(ctx);
    const state = gateState(ctx, deployment.vault);
    const checkedAt = (await client.getBlock()).timestamp;
    const evidenceDigest = keccak256(stringToHex("local fixture association"));
    state.put("issuance", {
      claim: {
        owner: ctx.owner,
        claimType: ME_ID_PRESENT,
        issuerId,
        epoch: 1n,
        checkedAt,
        issuedAt: checkedAt,
        expiresAt: checkedAt + 3600n,
        nonce: 10n,
        evidenceDigest,
      },
      observation: {
        status: "associated",
        checkedAt: new Date(Number(checkedAt) * 1000).toISOString(),
        address: ctx.owner,
        evidenceDigest,
      },
      mandateExpiry: checkedAt + 86400n,
    });
    const enrollment = await enroll(ctx, deployment, state);
    assert.equal(enrollment.agentId, 1n);
    assert.equal(Object.keys(enrollment.negativeProbes).length, 4);
    const deposit = await custody("ASSET-02", ctx, deployment, state);
    const payment = await custody("ASSET-03", ctx, deployment, state);
    const freeze = await custody("ASSET-04", ctx, deployment, state);
    assert.equal(
      deposit.movement.baseUnits,
      payment.movement.baseUnits + freeze.recovery.baseUnits,
    );
    assert.equal(freeze.recovery.balances[0].post, 0n);
    assert.equal(freeze.unauthorizedRecovery.revert, "Unauthorized");
    assert.equal(freeze.denial.baseUnits, 0n);
    const rerun = await custody("ASSET-04", ctx, deployment, state);
    assert.equal(rerun.recovery.receipt.hash, freeze.recovery.receipt.hash);
  } finally {
    clearInterval(timer);
    db.close();
    if (signingError) throw signingError;
  }
}
