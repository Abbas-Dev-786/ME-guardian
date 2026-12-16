import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { getAddress, keccak256, stringToHex } from "viem";
import { createIdentityWorker } from "../../web/cloudflare/identity-worker.mjs";
import { signOwnerClaim } from "../../web/server/identity/claim-signer.mjs";
import {
  account,
  deployRegistrySet,
  fund,
  startAnvil,
} from "../helpers/anvil.mjs";

const issuerKey = `0x${"09".repeat(32)}`;
const token = "i".repeat(48);

function lookupFor(client) {
  return async () => {
    const block = await client.getBlock({ blockTag: "latest" });
    const checkedAt = new Date(
      (Number(block.timestamp) - 1) * 1000,
    ).toISOString();
    const privateEvidence = { checkedAt, secret: "private ME ID record" };
    return {
      status: "associated",
      checkedAt,
      method: "test",
      network: "testnet",
      layer: "hub",
      evidenceDigest: createHash("sha256")
        .update(JSON.stringify(privateEvidence))
        .digest("hex"),
      privateEvidence,
    };
  };
}

test(
  "the identity Worker signs claims only for a wallet that owns an approved vault",
  { timeout: 120000 },
  async (t) => {
    const anvil = await startAnvil(t);
    const { client } = anvil;
    const [admin, alice, bob, mallory, agent] = ["1", "2", "3", "4", "5"].map(
      account,
    );
    await fund(client, [admin, alice, bob, mallory]);
    const set = await deployRegistrySet(anvil, admin);
    const issuerId = keccak256(
      stringToHex("Guardian Phase 1 testnet attester"),
    );
    const { privateKeyToAccount } = await import("viem/accounts");
    const issuer = privateKeyToAccount(issuerKey);
    const rotate = await set.wallet(admin).writeContract({
      address: set.identity,
      abi: set.artifacts.IdentityAttestationRegistry.abi,
      functionName: "rotateIssuer",
      args: [issuerId, issuer.address],
    });
    await client.waitForTransactionReceipt({ hash: rotate });

    const aliceVault = await set.createVault(alice, 1);
    const bobVault = await set.createVault(bob, 1);
    const env = {
      EXPECTED_EVM_CHAIN_ID: "31337",
      EVM_RPC_URL: anvil.url,
      GUARDIAN_PLATFORM_JSON: JSON.stringify(set.manifest),
      GUARDIAN_ISSUER_PRIVATE_KEY: issuerKey,
      GUARDIAN_IDENTITY_SERVICE_TOKEN: token,
    };
    const input = (owner, vault) => ({
      owner: owner.address,
      vault,
      network: "testnet",
      layer: "hub",
    });
    const sign = (owner, vault, lookup = lookupFor(client)) =>
      signOwnerClaim({ env, input: input(owner, vault), lookup, client });

    // Alice gets a claim, and the registry accepts it for her own vault.
    const signed = await sign(alice, aliceVault);
    assert.equal(signed.issuer, issuer.address);
    assert.equal(signed.claim.owner, alice.address);
    assert.equal(getAddress(signed.deployment.vault), getAddress(aliceVault));
    assert.equal(
      signed.observation.privateEvidence.secret,
      "private ME ID record",
    );
    const block = await client.getBlock({ blockTag: "latest" });
    const enroll = await set.wallet(alice).writeContract({
      address: set.passport,
      abi: set.artifacts.AgentPassportRegistry.abi,
      functionName: "enroll",
      args: [
        aliceVault,
        agent.address,
        block.timestamp + 86400n,
        0n,
        {
          ...signed.claim,
          epoch: BigInt(signed.claim.epoch),
          checkedAt: BigInt(signed.claim.checkedAt),
          issuedAt: BigInt(signed.claim.issuedAt),
          expiresAt: BigInt(signed.claim.expiresAt),
          nonce: BigInt(signed.claim.nonce),
        },
        signed.signature,
      ],
    });
    const receipt = await client.waitForTransactionReceipt({ hash: enroll });
    assert.equal(receipt.status, "success");

    // Another wallet cannot get a claim for a vault it does not own, and a
    // wallet with no vault gets nothing.
    await assert.rejects(sign(bob, aliceVault), /approved vault/);
    await assert.rejects(sign(alice, bobVault), /approved vault/);
    await assert.rejects(sign(mallory, aliceVault), /approved vault/);
    await assert.rejects(
      sign(mallory, "0x000000000000000000000000000000000000dEaD"),
      /approved vault/,
    );

    // A missing or tampered identity observation is refused.
    await assert.rejects(
      sign(alice, aliceVault, async () => ({ status: "missing" })),
      /observation is required/,
    );
    await assert.rejects(
      sign(alice, aliceVault, async () => {
        const result = await lookupFor(client)();
        result.privateEvidence.secret = "changed";
        return result;
      }),
      /integrity/,
    );

    // The Worker requires its own token, and an unconfigured Worker has no key to use.
    const worker = createIdentityWorker({
      lookup: async () => lookupFor(client)(),
    });
    const claimRequest = (authorization) =>
      new Request("https://identity.internal/claim", {
        method: "POST",
        headers: authorization ? { authorization } : {},
        body: JSON.stringify(input(alice, aliceVault)),
      });
    assert.equal((await worker.fetch(claimRequest(), env)).status, 401);
    const ok = await worker.fetch(claimRequest(`Bearer ${token}`), env);
    assert.equal(ok.status, 200);
    assert.ok(!JSON.stringify(await ok.json()).includes(issuerKey.slice(2)));
    const refused = await worker.fetch(
      new Request("https://identity.internal/claim", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify(input(bob, aliceVault)),
      }),
      env,
    );
    assert.equal(refused.status, 403);
    const noKey = { ...env };
    delete noKey.GUARDIAN_ISSUER_PRIVATE_KEY;
    assert.equal(
      (await worker.fetch(claimRequest(`Bearer ${token}`), noKey)).status,
      503,
    );
  },
);
