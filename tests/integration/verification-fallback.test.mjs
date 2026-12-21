import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { getAddress, keccak256, stringToHex, zeroAddress } from "viem";
import {
  claimTypes,
  ME_ID_PRESENT,
  paymentIntentTypes,
} from "../../web/shared/typed-data.mjs";
import { publicVaultMandates } from "../../web/server/verification/vault-mandates.mjs";
import {
  account,
  deployRegistrySet,
  fund,
  startAnvil,
} from "../helpers/anvil.mjs";
import { openTestD1 } from "../helpers/d1.mjs";

register("../helpers/alias-hooks.mjs", import.meta.url);
const { verifyPaymentReceipt } =
  await import("../../web/server/verification/receipt.mjs");
const { verifiedMandate } =
  await import("../../web/server/verification/runtime.mjs");

test(
  "backup verifies a real receipt and reports cached mandates as incomplete without changing the index",
  { timeout: 120000 },
  async (t) => {
    const anvil = await startAnvil(t);
    const { client } = anvil;
    const [admin, owner, issuer, agent, payout] = ["1", "2", "3", "4", "5"].map(
      account,
    );
    await fund(client, [admin, owner]);
    const set = await deployRegistrySet(anvil, admin);
    const vault = getAddress(await set.createVault(owner, 1));
    const write = async (signer, address, name, functionName, args, value) => {
      const hash = await set.wallet(signer).writeContract({
        address,
        abi: set.artifacts[name].abi,
        functionName,
        args,
        value,
      });
      const receipt = await client.waitForTransactionReceipt({ hash });
      assert.equal(receipt.status, "success");
      return receipt;
    };
    const issuerId = keccak256(stringToHex("test issuer"));
    const payeeId = keccak256(stringToHex("supplier"));
    await write(
      admin,
      set.identity,
      "IdentityAttestationRegistry",
      "rotateIssuer",
      [issuerId, issuer.address],
    );
    await write(owner, vault, "GuardianVault", "setSpendingCaps", [
      100n,
      1000n,
    ]);
    const checkedAt = (await client.getBlock()).timestamp;
    await write(owner, vault, "GuardianVault", "approvePayee", [
      payeeId,
      payout.address,
      issuerId,
      0n,
      checkedAt + 3600n,
    ]);
    await write(owner, vault, "GuardianVault", "depositNative", [], 1000n);
    const claim = {
      owner: owner.address,
      claimType: ME_ID_PRESENT,
      issuerId,
      epoch: 1n,
      checkedAt,
      issuedAt: checkedAt,
      expiresAt: checkedAt + 3600n,
      nonce: 1n,
      evidenceDigest: issuerId,
    };
    const claimSignature = await issuer.signTypedData({
      domain: {
        name: "GuardianIdentityAttestation",
        version: "1",
        chainId: 31337,
        verifyingContract: set.identity,
      },
      types: claimTypes,
      primaryType: "Claim",
      message: claim,
    });
    const enrollment = await write(
      owner,
      set.passport,
      "AgentPassportRegistry",
      "enroll",
      [vault, agent.address, checkedAt + 7200n, 0n, claim, claimSignature],
    );
    const policyVersion = await client.readContract({
      address: vault,
      abi: set.artifacts.GuardianVault.abi,
      functionName: "policyVersion",
    });
    const intent = {
      agentId: 1n,
      agentSigner: agent.address,
      asset: zeroAddress,
      payeeId,
      payeeVersion: 1n,
      proposedRecipient: payout.address,
      amount: 50n,
      nonce: 1n,
      deadline: checkedAt + 600n,
      policyVersion,
      purposeHash: issuerId,
    };
    const signature = await agent.signTypedData({
      domain: {
        name: "GuardianVault",
        version: "1",
        chainId: 31337,
        verifyingContract: vault,
      },
      types: paymentIntentTypes,
      primaryType: "PaymentIntent",
      message: intent,
    });
    const payment = await write(
      admin,
      vault,
      "GuardianVault",
      "requestPayment",
      [intent, signature],
    );
    const { db } = await openTestD1(t);
    await db
      .prepare(
        "INSERT INTO vault_agents (chain_id,vault_address,agent_id,signer_address,enrolled_block,selected) VALUES (?,?,?,?,?,1)",
      )
      .bind(
        31337,
        vault.toLowerCase(),
        "1",
        agent.address.toLowerCase(),
        Number(enrollment.blockNumber),
      )
      .run();
    // A backup behind an indexed enrollment must not delete the newer row.
    await db
      .prepare(
        "INSERT INTO vault_agents (chain_id,vault_address,agent_id,signer_address,enrolled_block,selected) VALUES (?,?,?,?,?,0)",
      )
      .bind(
        31337,
        vault.toLowerCase(),
        "2",
        agent.address.toLowerCase(),
        Number(enrollment.blockNumber) + 1000,
      )
      .run();
    const genesis = await client.getBlock({ blockNumber: 0n });
    const env = {
      GUARDIAN_IDENTITY_DB: db,
      GUARDIAN_PLATFORM_JSON: JSON.stringify(set.manifest),
      GUARDIAN_VERIFICATION_BACKUP_RPC_URL: anvil.url,
      GUARDIAN_VERIFICATION_CHECKPOINT_BLOCK: "0",
      GUARDIAN_VERIFICATION_CHECKPOINT_HASH: genesis.hash,
    };
    const config = {
      profile: "local",
      rpcUrl: "http://primary",
      chainId: 31337,
      confirmations: 1,
    };
    const primary = {
      getChainId: async () => {
        throw new Error("offline");
      },
      getTransaction: async () => {
        throw new Error("offline");
      },
    };
    const makeClient = ({ rpcUrl }) =>
      rpcUrl === config.rpcUrl ? primary : client;
    const manifest = JSON.stringify({
      chainId: 31337,
      vault,
      identityRegistry: set.identity,
      passportRegistry: set.passport,
    });
    const verified = await verifyPaymentReceipt(payment.transactionHash, {
      config,
      env,
      manifest,
      makeClient,
    });
    assert.equal(verified.status, "confirmed-executed");
    assert.equal(verified.readSource, "backup");
    assert.equal(verified.transaction.hash, payment.transactionHash);
    const response = await publicVaultMandates(vault, null, {
      config,
      env,
      makeClient,
    });
    assert.equal(response.complete, false);
    assert.equal(response.incompleteReason, "backup-cache");
    assert.equal(response.mandates[0].authorization, "Active");
    assert.equal(response.mandates[0].agentId, "1");
    const mandate = await verifiedMandate(1n, vault, {
      config,
      env,
      manifest,
      makeClient,
    });
    assert.equal(mandate.authorization, "Active");
    assert.equal(mandate.readSource, "backup");
    assert.equal(
      (await db.prepare("SELECT count(*) AS n FROM chain_cursors").first()).n,
      0,
    );
    assert.equal(
      (await db.prepare("SELECT count(*) AS n FROM vault_agents").first()).n,
      2,
    );
    await write(owner, vault, "GuardianVault", "setFrozen", [true]);
    const frozen = await publicVaultMandates(vault, null, {
      config,
      env,
      makeClient,
    });
    assert.equal(frozen.frozen, true);
    assert.equal(frozen.mandates[0].authorization, "Frozen");
    assert.equal(
      (await verifiedMandate(1n, vault, { config, env, manifest, makeClient }))
        .authorization,
      "Frozen",
    );
  },
);
