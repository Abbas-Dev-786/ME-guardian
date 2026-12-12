import assert from "node:assert/strict";
import test from "node:test";
import { zeroAddress } from "viem";
import { createGuardianClient } from "../web/shared/guardian-client.mjs";

const owner = "0x1111111111111111111111111111111111111111";
const signer = "0x2222222222222222222222222222222222222222";
const payout = "0x3333333333333333333333333333333333333333";
const alternate = "0x4444444444444444444444444444444444444444";
const vault = "0x5555555555555555555555555555555555555555";
const passport = "0x6666666666666666666666666666666666666666";
const payeeId = `0x${"77".repeat(32)}`;
const proof = `0x${"88".repeat(32)}`;
const block = { number: 100n, hash: `0x${"99".repeat(32)}`, timestamp: 1700n };

function createClient(overrides = {}) {
  const publicClient = {
    getChainId: async () => 400,
    getBlock: async () => block,
    readContract: async ({ functionName }) => {
      const values = {
        owner,
        passportRegistry: passport,
        supportedAsset: zeroAddress,
        frozen: false,
        policyVersion: 5n,
        getMandate: {
          owner,
          vault,
          signer,
          expiresAt: 5000n,
          revoked: false,
        },
        approvedPayees: [payout, 2n, true, proof],
        usedNonces: false,
      };
      return values[functionName];
    },
  };
  return createGuardianClient({
    deployment: { chainId: 400, vault, passportRegistry: passport },
    assetDecimals: 18,
    agentId: "3",
    agentSigner: signer,
    ownerWalletClient: { account: { address: owner } },
    publicClient,
    signerBoundary: async (payload) => ({
      signature: `0x${"ab".repeat(65)}`,
      ...payload,
    }),
    relayerBoundary: async (payload) => ({
      status: "submitted",
      requestHash: payload.requestHash,
    }),
    receiptReader: async (hash) => ({
      status: "confirmed-denied",
      requestHash: hash,
    }),
    verifierOrigin: "https://guardian.example",
    randomNonce: () => 42n,
    ...overrides,
  });
}

test("adapter rejects caller supplied chain and vault authority", async () => {
  const client = createClient();
  await assert.rejects(
    client.preparePaymentIntent({
      payeeId,
      proposedRecipient: payout,
      amount: "0.0001",
      purpose: "Synthetic invoice",
      chainId: 1,
    }),
    /cannot supply chain, vault, owner, agent, asset, nonce, or policy authority/,
  );
});

test("adapter preserves the model's alternate recipient for the vault decision", async () => {
  const client = createClient();
  const prepared = await client.preparePaymentIntent({
    payeeId,
    proposedRecipient: alternate,
    amount: "0.0001",
    purpose: "Synthetic invoice",
  });
  assert.equal(prepared.intent.proposedRecipient, alternate);
  assert.equal(prepared.expectedPayeeAddress, payout);
  assert.equal(prepared.recipientMatches, false);
  assert.equal(prepared.intent.agentId, 3n);
  assert.equal(prepared.intent.policyVersion, 5n);
  assert.equal(prepared.intent.nonce, 42n);
});

test("sign and relay boundaries receive only the configured deployment", async () => {
  const client = createClient();
  const prepared = await client.preparePaymentIntent({
    payeeId,
    proposedRecipient: alternate,
    amount: "0.0001",
    purpose: "Synthetic invoice",
  });
  const signed = await client.signAgentIntent(prepared, "operation-1");
  const relayed = await client.submitToVault(
    prepared,
    signed.signature,
    "operation-1",
  );
  assert.equal(signed.deployment.chainId, 400);
  assert.equal(signed.deployment.vault, vault);
  assert.equal(relayed.requestHash, prepared.requestHash);
});

test("adapter refuses an RPC connected to another chain", async () => {
  const publicClient = {
    getChainId: async () => 1,
  };
  const client = createClient({ publicClient });
  await assert.rejects(
    client.preparePaymentIntent({
      payeeId,
      proposedRecipient: payout,
      amount: "0.0001",
      purpose: "Synthetic invoice",
    }),
    /Configured chain does not match/,
  );
});
