import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  keccak256,
  stringToHex,
  toHex,
  zeroAddress,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  claimTypes,
  ME_ID_PRESENT,
  paymentIntentTypes,
} from "../../web/shared/typed-data.mjs";
import { readPaymentReceipt } from "../../web/server/verification/payment-receipt.mjs";

const account = (byte) => privateKeyToAccount(`0x${byte.repeat(64)}`);

test(
  "same-block payment evidence remains historical after payee revocation and unrelated credit",
  { timeout: 120000 },
  async () => {
    const port = await new Promise((resolve, reject) => {
      const server = createServer();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const port = server.address().port;
        server.close((error) => (error ? reject(error) : resolve(port)));
      });
    });
    const url = `http://127.0.0.1:${port}`;
    const chain = defineChain({
      id: 31337,
      name: "Local Anvil",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [url] } },
    });
    const node = spawn(
      "anvil",
      [
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--chain-id",
        "31337",
        "--order",
        "fifo",
        "--silent",
      ],
      { stdio: "ignore", windowsHide: true },
    );
    let spawnError;
    node.on("error", (error) => {
      spawnError = error;
    });
    const client = createPublicClient({
      chain,
      transport: http(url, { retryCount: 0, timeout: 1000 }),
    });
    try {
      let ready = false;
      for (let attempt = 0; attempt < 50 && !ready; attempt++) {
        if (spawnError || node.exitCode !== null)
          throw spawnError || new Error("Anvil exited");
        try {
          ready = (await client.getChainId()) === 31337;
        } catch {
          await delay(100);
        }
      }
      assert.equal(ready, true, "Anvil did not start");
      const [admin, owner, issuer, agent, recipient] = [
        "1",
        "2",
        "3",
        "4",
        "5",
      ].map(account);
      for (const signer of [admin, owner])
        await client.request({
          method: "anvil_setBalance",
          params: [signer.address, toHex(10n ** 20n)],
        });
      const wallet = (signer) =>
        createWalletClient({ account: signer, chain, transport: http(url) });
      const adminWallet = wallet(admin);
      const ownerWallet = wallet(owner);
      const artifacts = {};
      for (const name of [
        "IdentityAttestationRegistry",
        "AgentPassportRegistry",
        "GuardianVault",
      ]) {
        artifacts[name] = JSON.parse(
          await readFile(`contracts/out/${name}.sol/${name}.json`, "utf8"),
        );
      }
      async function deploy(name, args) {
        const artifact = artifacts[name];
        const hash = await adminWallet.deployContract({
          abi: artifact.abi,
          bytecode: artifact.bytecode.object,
          args,
        });
        const receipt = await client.waitForTransactionReceipt({ hash });
        assert.equal(receipt.status, "success");
        return receipt.contractAddress;
      }
      async function write(signer, target, name, functionName, args, value) {
        const hash = await signer.writeContract({
          address: target,
          abi: artifacts[name].abi,
          functionName,
          args,
          value,
        });
        const receipt = await client.waitForTransactionReceipt({ hash });
        assert.equal(receipt.status, "success");
        return receipt;
      }
      const identity = await deploy("IdentityAttestationRegistry", [
        admin.address,
      ]);
      const passport = await deploy("AgentPassportRegistry", [identity]);
      const vault = await deploy("GuardianVault", [
        owner.address,
        passport,
        zeroAddress,
      ]);
      const issuerId = keccak256(stringToHex("guardian"));
      const payeeId = keccak256(stringToHex("same-block-supplier"));
      await write(
        adminWallet,
        identity,
        "IdentityAttestationRegistry",
        "setPassportRegistry",
        [passport],
      );
      await write(
        adminWallet,
        identity,
        "IdentityAttestationRegistry",
        "rotateIssuer",
        [issuerId, issuer.address],
      );
      await write(ownerWallet, vault, "GuardianVault", "setSpendingCaps", [
        100n,
        150n,
      ]);
      await write(ownerWallet, vault, "GuardianVault", "approvePayee", [
        payeeId,
        recipient.address,
        issuerId,
        0n,
        (await client.getBlock()).timestamp + 3600n,
      ]);
      await write(
        ownerWallet,
        vault,
        "GuardianVault",
        "depositNative",
        [],
        1000n,
      );
      const checkedAt = (await client.getBlock()).timestamp;
      const claim = {
        owner: owner.address,
        claimType: ME_ID_PRESENT,
        issuerId,
        epoch: 1n,
        checkedAt,
        issuedAt: checkedAt,
        expiresAt: checkedAt + 3600n,
        nonce: 1n,
        evidenceDigest: keccak256(stringToHex("synthetic observation")),
      };
      const claimSignature = await issuer.signTypedData({
        domain: {
          name: "GuardianIdentityAttestation",
          version: "1",
          chainId: chain.id,
          verifyingContract: identity,
        },
        types: claimTypes,
        primaryType: "Claim",
        message: claim,
      });
      await write(ownerWallet, passport, "AgentPassportRegistry", "enroll", [
        vault,
        agent.address,
        checkedAt + 7200n,
        0n,
        claim,
        claimSignature,
      ]);
      const policyVersion = await client.readContract({
        address: vault,
        abi: artifacts.GuardianVault.abi,
        functionName: "policyVersion",
      });
      const payment = {
        agentId: 1n,
        agentSigner: agent.address,
        asset: zeroAddress,
        payeeId,
        payeeVersion: 1n,
        proposedRecipient: recipient.address,
        amount: 100n,
        nonce: 1n,
        deadline: checkedAt + 600n,
        policyVersion,
        purposeHash: issuerId,
      };
      const signature = await agent.signTypedData({
        domain: {
          name: "GuardianVault",
          version: "1",
          chainId: chain.id,
          verifyingContract: vault,
        },
        types: paymentIntentTypes,
        primaryType: "PaymentIntent",
        message: payment,
      });
      const before = await client.getBalance({ address: recipient.address });
      await client.request({ method: "evm_setAutomine", params: [false] });
      try {
        const adminNonce = await client.getTransactionCount({
          address: admin.address,
          blockTag: "pending",
        });
        const ownerNonce = await client.getTransactionCount({
          address: owner.address,
          blockTag: "pending",
        });
        const paymentHash = await adminWallet.writeContract({
          address: vault,
          abi: artifacts.GuardianVault.abi,
          functionName: "requestPayment",
          args: [payment, signature],
          gas: 1000000n,
          nonce: adminNonce,
        });
        const creditHash = await adminWallet.sendTransaction({
          to: recipient.address,
          value: 25n,
          gas: 21000n,
          nonce: adminNonce + 1,
        });
        const revokeHash = await ownerWallet.writeContract({
          address: vault,
          abi: artifacts.GuardianVault.abi,
          functionName: "revokePayee",
          args: [payeeId],
          gas: 200000n,
          nonce: ownerNonce,
        });
        await client.request({ method: "evm_mine", params: [] });
        const [paymentReceipt, creditReceipt, revokeReceipt] =
          await Promise.all(
            [paymentHash, creditHash, revokeHash].map((hash) =>
              client.waitForTransactionReceipt({ hash }),
            ),
          );
        assert.equal(paymentReceipt.status, "success");
        assert.equal(creditReceipt.status, "success");
        assert.equal(revokeReceipt.status, "success");
        assert.equal(paymentReceipt.blockNumber, revokeReceipt.blockNumber);
        assert.equal(paymentReceipt.blockNumber, creditReceipt.blockNumber);
        assert.ok(
          paymentReceipt.transactionIndex < revokeReceipt.transactionIndex,
        );
        const after = await client.getBalance({
          address: recipient.address,
          blockNumber: paymentReceipt.blockNumber,
        });
        assert.equal(after - before, 125n);
        const deployment = {
          chainId: chain.id,
          identityRegistry: identity,
          passportRegistry: passport,
          vault,
        };
        const evidence = await readPaymentReceipt(
          client,
          deployment,
          paymentHash,
          1,
        );
        assert.equal(evidence.status, "confirmed-executed");
        assert.equal(evidence.intent.amount, "100");
        assert.equal(evidence.decisionContext.payeeActive, true);
        assert.equal(evidence.decisionContext.payeeVersion, "1");
        assert.equal(evidence.current.payee.active, false);
        assert.equal(evidence.current.payee.version, "2");
        const withoutTrace = {
          ...client,
          request: async ({ method, ...args }) => {
            if (method === "debug_traceTransaction")
              throw new Error("Trace unavailable");
            return client.request({ method, ...args });
          },
        };
        const noTraceEvidence = await readPaymentReceipt(
          withoutTrace,
          deployment,
          paymentHash,
          1,
        );
        assert.equal(noTraceEvidence.status, "confirmed-executed");
        assert.equal(noTraceEvidence.movement.verified, false);
        assert.equal(
          noTraceEvidence.movement.source,
          "unverified-native-block-movement",
        );
      } finally {
        await client.request({ method: "evm_setAutomine", params: [true] });
      }
    } finally {
      node.kill();
    }
  },
);
