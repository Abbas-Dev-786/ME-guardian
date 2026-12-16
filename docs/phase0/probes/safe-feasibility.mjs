// Phase 0 feasibility probe (Anvil only): non-canonical Safe v1.4.1 deployment,
// codehash verification against Safe's published hashes, a 2-of-3 Safe as the
// immutable admin of IdentityAttestationRegistry, and a 2-of-3 admin action
// signed with plain EIP-712 signatures.
import { readFileSync } from "node:fs";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  encodeFunctionData,
  getAddress,
  http,
  keccak256,
  parseEventLogs,
  stringToHex,
  zeroAddress,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

const [rpcUrl, registryArtifactPath] = process.argv.slice(2);
const art = (p) =>
  JSON.parse(
    readFileSync(
      new URL(
        `./node_modules/@safe-global/safe-contracts/build/artifacts/contracts/${p}`,
        import.meta.url,
      ),
    ),
  );
const SafeArt = art("Safe.sol/Safe.json");
const FactoryArt = art("proxies/SafeProxyFactory.sol/SafeProxyFactory.json");
const Registry = JSON.parse(readFileSync(registryArtifactPath, "utf8"));
const PUBLISHED = {
  Safe: "0x1fe2df852ba3299d6534ef416eefa406e56ced995bca886ab7a553e6d0c5e1c4",
  SafeProxyFactory:
    "0x50c3cdc4074750a7a974204a716c999edd37482f907608d960b2b025ee0b3317",
};

const chain = defineChain({
  id: 400,
  name: "anvil-as-400",
  nativeCurrency: { name: "MEC", symbol: "MEC", decimals: 18 },
  rpcUrls: { default: { http: [rpcUrl] } },
});
const client = createPublicClient({ chain, transport: http(rpcUrl) });
const key = (b) => `0x${b.repeat(64)}`;
const deployer = privateKeyToAccount(key("1"));
const operators = ["2", "3", "4"].map((b) => privateKeyToAccount(key(b)));
const issuerSigner = privateKeyToAccount(key("5")).address;
const wallet = (account) =>
  createWalletClient({ account, chain, transport: http(rpcUrl) });
for (const a of [deployer, ...operators])
  await client.request({
    method: "anvil_setBalance",
    params: [a.address, "0x56BC75E2D63100000"],
  });

async function deploy(artifact, args = []) {
  const hash = await wallet(deployer).deployContract({
    abi: artifact.abi,
    bytecode: artifact.bytecode?.object ?? artifact.bytecode,
    args,
  });
  const r = await client.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error("deploy failed");
  return { address: getAddress(r.contractAddress), gas: r.gasUsed };
}
const result = {};

// 1. Deploy and verify the Safe contracts against Safe's published codehashes.
const singleton = await deploy(SafeArt);
const factory = await deploy(FactoryArt);
for (const [name, c] of [
  ["Safe", singleton],
  ["SafeProxyFactory", factory],
]) {
  const code = await client.getCode({ address: c.address });
  result[`${name}CodehashMatchesPublished`] =
    keccak256(code) === PUBLISHED[name];
  result[`${name}DeployGas`] = c.gas.toString();
}

// 2. Create the 2-of-3 Safe through the proxy factory.
const owners = operators.map((o) => o.address);
const initializer = encodeFunctionData({
  abi: SafeArt.abi,
  functionName: "setup",
  args: [
    owners,
    2n,
    zeroAddress,
    "0x",
    zeroAddress,
    zeroAddress,
    0n,
    zeroAddress,
  ],
});
const createHash = await wallet(deployer).writeContract({
  address: factory.address,
  abi: FactoryArt.abi,
  functionName: "createProxyWithNonce",
  args: [singleton.address, initializer, 1n],
});
const createReceipt = await client.waitForTransactionReceipt({
  hash: createHash,
});
const [creation] = parseEventLogs({
  abi: FactoryArt.abi,
  logs: createReceipt.logs,
  eventName: "ProxyCreation",
});
const safe = getAddress(creation.args.proxy);
const read = (functionName, args = []) =>
  client.readContract({ address: safe, abi: SafeArt.abi, functionName, args });
result.safeThreshold = (await read("getThreshold")).toString();
const onChainOwners = (await read("getOwners")).map((a) => getAddress(a));
result.safeOwnersOnChain = onChainOwners;
result.safeOwnersConfigured = owners;
result.safeOwnersMatch =
  onChainOwners.length === owners.length &&
  owners.every((o) => onChainOwners.includes(o));
result.safeCreateGas = createReceipt.gasUsed.toString();

// 3. Deploy the identity registry with the Safe as its immutable admin.
const registry = await deploy(Registry, [safe]);
result.registryAdminIsSafe =
  getAddress(
    await client.readContract({
      address: registry.address,
      abi: Registry.abi,
      functionName: "admin",
    }),
  ) === safe;

// A single operator calling the registry directly is refused.
const issuerId = keccak256(stringToHex("Guardian multi-user issuer"));
try {
  await client.simulateContract({
    account: operators[0],
    address: registry.address,
    abi: Registry.abi,
    functionName: "rotateIssuer",
    args: [issuerId, issuerSigner],
  });
  result.singleOperatorDirectCallRefused = false;
} catch {
  result.singleOperatorDirectCallRefused = true;
}

// 4. Register the issuer through a 2-of-3 Safe transaction signed as EIP-712.
const data = encodeFunctionData({
  abi: Registry.abi,
  functionName: "rotateIssuer",
  args: [issuerId, issuerSigner],
});
const nonce = await read("nonce");
const message = {
  to: registry.address,
  value: 0n,
  data,
  operation: 0,
  safeTxGas: 0n,
  baseGas: 0n,
  gasPrice: 0n,
  gasToken: zeroAddress,
  refundReceiver: zeroAddress,
  nonce,
};
const typedData = {
  domain: { chainId: 400, verifyingContract: safe },
  types: {
    SafeTx: [
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "data", type: "bytes" },
      { name: "operation", type: "uint8" },
      { name: "safeTxGas", type: "uint256" },
      { name: "baseGas", type: "uint256" },
      { name: "gasPrice", type: "uint256" },
      { name: "gasToken", type: "address" },
      { name: "refundReceiver", type: "address" },
      { name: "nonce", type: "uint256" },
    ],
  },
  primaryType: "SafeTx",
  message,
};
// Signatures must be sorted by signer address.
const sign = async (signers) =>
  (
    await Promise.all(
      [...signers]
        .sort((a, b) => (BigInt(a.address) < BigInt(b.address) ? -1 : 1))
        .map((s) => s.signTypedData(typedData)),
    )
  )
    .map((s) => s.slice(2))
    .join("");
const exec = (signatures) =>
  wallet(deployer).writeContract({
    address: safe,
    abi: SafeArt.abi,
    functionName: "execTransaction",
    args: [
      message.to,
      0n,
      message.data,
      0,
      0n,
      0n,
      0n,
      zeroAddress,
      zeroAddress,
      `0x${signatures}`,
    ],
  });

// One signature is not enough.
try {
  await client.simulateContract({
    account: deployer,
    address: safe,
    abi: SafeArt.abi,
    functionName: "execTransaction",
    args: [
      message.to,
      0n,
      message.data,
      0,
      0n,
      0n,
      0n,
      zeroAddress,
      zeroAddress,
      `0x${await sign([operators[0]])}`,
    ],
  });
  result.oneOfThreeRefused = false;
} catch {
  result.oneOfThreeRefused = true;
}
const execHash = await exec(await sign([operators[0], operators[2]]));
const execReceipt = await client.waitForTransactionReceipt({ hash: execHash });
const [issuerAfter, epochAfter] = await client.readContract({
  address: registry.address,
  abi: Registry.abi,
  functionName: "issuers",
  args: [issuerId],
});
result.twoOfThreeRotatedIssuer =
  execReceipt.status === "success" &&
  getAddress(issuerAfter) === issuerSigner &&
  epochAfter === 1n;
result.safeAdminActionGas = execReceipt.gasUsed.toString();
console.log(JSON.stringify(result, null, 2));
