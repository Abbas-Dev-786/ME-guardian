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
import { readMandate } from "../../web/server/verification/mandate.mjs";
import { exerciseGateRunner } from "./gate-runner.mjs";
import { exerciseCloudflarePayments } from "./cloudflare-payments.mjs";

const account = (byte) => privateKeyToAccount(`0x${byte.repeat(64)}`);

test(
  "local enrollment, vault decisions and public verifier agree",
  { timeout: 120000 },
  async (t) => {
    const port = await new Promise((resolve, reject) => {
      const server = createServer();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const port = server.address().port;
        server.close((error) => (error ? reject(error) : resolve(port)));
      });
    });
    const address = `http://127.0.0.1:${port}`;
    const chain = defineChain({
      id: 31337,
      name: "Local Anvil",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [address] } },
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
        "--silent",
      ],
      {
        stdio: "ignore",
        windowsHide: true,
      },
    );
    let spawnError;
    node.on("error", (error) => {
      spawnError = error;
    });
    const client = createPublicClient({
      chain,
      transport: http(address, { retryCount: 0, timeout: 1000 }),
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
      const admin = account("1");
      const owner = account("2");
      const issuer = account("3");
      const agent = account("4");
      const vendor = account("5");
      for (const item of [admin, owner]) {
        await client.request({
          method: "anvil_setBalance",
          params: [item.address, toHex(10n ** 20n)],
        });
      }
      const wallet = (item) =>
        createWalletClient({ account: item, chain, transport: http(address) });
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
      async function deploy(name, args, signer = adminWallet) {
        const artifact = artifacts[name];
        const hash = await signer.deployContract({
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
      const payeeId = keccak256(stringToHex("supplier"));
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
        vendor.address,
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
      const observation = {
        status: "associated",
        address: owner.address,
        evidenceDigest: claim.evidenceDigest,
        checkedAt: new Date(Number(checkedAt) * 1000).toISOString(),
      };
      const deployment = {
        chainId: chain.id,
        identityRegistry: identity,
        passportRegistry: passport,
        vault,
      };
      const result = await readMandate(client, deployment, 1n, observation);
      assert.equal(result.authorization, "Active");
      assert.match(result.observation.label, /trusted attester/);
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
        proposedRecipient: vendor.address,
        amount: 100n,
        nonce: 1n,
        deadline: checkedAt + 600n,
        policyVersion,
        purposeHash: issuerId,
      };
      const domain = {
        name: "GuardianVault",
        version: "1",
        chainId: chain.id,
        verifyingContract: vault,
      };
      const sign = (message) =>
        agent.signTypedData({
          domain,
          types: paymentIntentTypes,
          primaryType: "PaymentIntent",
          message,
        });
      await write(adminWallet, vault, "GuardianVault", "requestPayment", [
        payment,
        await sign(payment),
      ]);
      assert.equal(await client.getBalance({ address: vendor.address }), 100n);
      const denied = {
        ...payment,
        nonce: 2n,
        proposedRecipient: admin.address,
        amount: 1n,
      };
      await write(adminWallet, vault, "GuardianVault", "requestPayment", [
        denied,
        await sign(denied),
      ]);
      assert.equal(await client.getBalance({ address: vendor.address }), 100n);
      const used = await client.readContract({
        address: vault,
        abi: artifacts.GuardianVault.abi,
        functionName: "usedNonces",
        args: [1n, 2n],
      });
      assert.equal(used, true);
      await exerciseCloudflarePayments(t, {
        client,
        address,
        chain,
        owner,
        agent,
        vendor,
        payeeId,
        deployment,
      });
      await exerciseGateRunner(t, client, artifacts, chain.id);
    } finally {
      node.kill();
    }
  },
);
