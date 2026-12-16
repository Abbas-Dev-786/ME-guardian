import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  keccak256,
  toHex,
  zeroAddress,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

export const account = (byte) => privateKeyToAccount(`0x${byte.repeat(64)}`);

// Starts a local Anvil node and returns a viem client for it.
export async function startAnvil(t, { chainId = 31337, args = [] } = {}) {
  const port = await new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
  const url = `http://127.0.0.1:${port}`;
  const node = spawn(
    "anvil",
    [
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--chain-id",
      String(chainId),
      "--silent",
      ...args,
    ],
    { stdio: "ignore", windowsHide: true },
  );
  t.after(() => node.kill());
  const chain = defineChain({
    id: chainId,
    name: "Local Anvil",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [url] } },
  });
  const client = createPublicClient({
    chain,
    transport: http(url, { retryCount: 0, timeout: 5000 }),
  });
  for (let attempt = 0; attempt < 50; attempt++) {
    if (node.exitCode !== null) throw new Error("Anvil exited");
    try {
      if ((await client.getChainId()) === chainId)
        return { client, chain, url, node };
    } catch {
      await delay(100);
    }
  }
  throw new Error("Anvil did not start");
}

export async function loadArtifact(name) {
  return JSON.parse(
    await readFile(`contracts/out/${name}.sol/${name}.json`, "utf8"),
  );
}

// A registry set with its factory, deployed by `admin`, and the manifest for it.
export async function deployRegistrySet({ client, chain, url }, admin) {
  const artifacts = {};
  for (const name of [
    "IdentityAttestationRegistry",
    "AgentPassportRegistry",
    "GuardianVault",
    "GuardianVaultFactory",
  ])
    artifacts[name] = await loadArtifact(name);
  const wallet = (signer) =>
    createWalletClient({ account: signer, chain, transport: http(url) });
  async function deploy(signer, name, args) {
    const hash = await wallet(signer).deployContract({
      abi: artifacts[name].abi,
      bytecode: artifacts[name].bytecode.object,
      args,
    });
    const receipt = await client.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`${name} deploy failed`);
    return receipt;
  }
  const identity = (
    await deploy(admin, "IdentityAttestationRegistry", [admin.address])
  ).contractAddress;
  const passport = (await deploy(admin, "AgentPassportRegistry", [identity]))
    .contractAddress;
  const vaultCreationCode = artifacts.GuardianVault.bytecode.object;
  const codeHash = keccak256(vaultCreationCode);
  const factoryReceipt = await deploy(admin, "GuardianVaultFactory", [
    passport,
    codeHash,
  ]);
  const factory = factoryReceipt.contractAddress;
  const link = await wallet(admin).writeContract({
    address: identity,
    abi: artifacts.IdentityAttestationRegistry.abi,
    functionName: "setPassportRegistry",
    args: [passport],
  });
  await client.waitForTransactionReceipt({ hash: link });
  const manifest = {
    chainId: await client.getChainId(),
    registrySets: [
      {
        id: "set-1",
        identityRegistry: identity,
        passportRegistry: passport,
        factory: {
          address: factory,
          runtimeHash: keccak256(await client.getCode({ address: factory })),
          vaultCreationCodeHash: codeHash,
          deployBlock: Number(factoryReceipt.blockNumber),
        },
      },
    ],
  };
  async function createVault(signer, salt, asset = zeroAddress) {
    const hash = await wallet(signer).writeContract({
      address: factory,
      abi: artifacts.GuardianVaultFactory.abi,
      functionName: "createVault",
      args: [vaultCreationCode, asset, toHex(salt, { size: 32 })],
    });
    const receipt = await client.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error("createVault failed");
    const topic = receipt.logs.find(
      (log) => log.address.toLowerCase() === factory.toLowerCase(),
    ).topics[2];
    return `0x${topic.slice(26)}`;
  }
  return {
    identity,
    passport,
    factory,
    manifest,
    artifacts,
    wallet,
    deploy,
    createVault,
  };
}

export async function fund(client, accounts) {
  for (const signer of accounts)
    await client.request({
      method: "anvil_setBalance",
      params: [signer.address, toHex(10n ** 20n)],
    });
}
