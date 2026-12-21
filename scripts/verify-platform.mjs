import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
  createPublicClient,
  getAddress,
  http,
  keccak256,
  stringToHex,
} from "viem";

// Read-only check of the on-chain claims the platform makes, against
// deployments/platform-live-me.json and the current build. Sends no
// transaction and uses no key. Writes evidence/phase4/platform-claims.json.
// Each claim says exactly what is compared; `notChecked` lists what is not.
//
//   node scripts/verify-platform.mjs [rpc-url]
const rpc = process.argv[2] || "https://beta-hub-8545.explorer-testnet.me";
const client = createPublicClient({
  transport: http(rpc, {
    fetchOptions: {
      headers: { "user-agent": "Mozilla/5.0 GuardianVerifier/1.0" },
    },
    timeout: 30000,
  }),
});
const load = (path) => JSON.parse(readFileSync(path, "utf8"));
const platform = load("deployments/platform-live-me.json");
const build = load("web/shared/abi/build.json");
const previousBuilds = load("web/shared/abi/previous-vault-builds.json");
const acceptedBuilds = new Set([
  build.contracts.GuardianVault.creationBytecodeHash.toLowerCase(),
  ...previousBuilds.builds.map((b) => b.creationBytecodeHash.toLowerCase()),
]);
const creation = load("web/shared/abi/GuardianVault.creation.json");
const abi = {
  identity: load("web/shared/abi/IdentityAttestationRegistry.json"),
  passport: load("web/shared/abi/AgentPassportRegistry.json"),
  factory: load("web/shared/abi/GuardianVaultFactory.json"),
  vault: load("web/shared/abi/GuardianVault.json"),
};
// Recorded decisions this script holds the chain to.
const recorded = {
  admin: getAddress("0x413f530F6f5b4c0cB10f460F2Cb2D71dea5CEac8"), // D6
  issuer: getAddress("0xD37183Af82A1F6b216e49bA9d325a638ec4AE5e0"),
  issuerId: keccak256(stringToHex("Guardian Phase 1 testnet attester")),
};

const results = {
  checkedAt: new Date().toISOString(),
  rpc,
  chainId: null,
  checks: [],
  observed: {},
};
const check = (claim, pass, detail = {}) => {
  results.checks.push({ claim, pass: Boolean(pass), ...detail });
  console.log(`${pass ? "PASS" : "FAIL"} ${claim}`);
};
const read = (address, contractAbi, functionName, args = []) =>
  client.readContract({ address, abi: contractAbi, functionName, args });
const codeHash = async (address, blockNumber) => {
  const code = await client.getCode({ address, blockNumber });
  return code && code !== "0x" ? keccak256(code) : null;
};

results.chainId = await client.getChainId();
check(
  "the RPC serves the manifest's chain",
  results.chainId === platform.chainId,
  {
    chainId: results.chainId,
  },
);
// Shows the shipped code equals the repository build; the audit reference is
// the commit this runs from, not something this script can prove.
check(
  "the shipped vault creation code matches the repository build",
  keccak256(creation.bytecode) ===
    build.contracts.GuardianVault.creationBytecodeHash,
);

for (const set of platform.registrySets) {
  const { factory } = set;
  check(
    `${set.id}: factory bytecode matches the manifest`,
    (await codeHash(factory.address)) === factory.runtimeHash,
    { factory: factory.address },
  );
  // A deploy block set too late would hide earlier vaults from discovery.
  const before = await codeHash(
    factory.address,
    BigInt(factory.deployBlock - 1),
  );
  const at = await codeHash(factory.address, BigInt(factory.deployBlock));
  check(
    `${set.id}: the factory was deployed at the manifest's deploy block`,
    before === null && at !== null,
    { deployBlock: factory.deployBlock },
  );
  const [registry, vaultCode] = await Promise.all([
    read(factory.address, abi.factory, "passportRegistry"),
    read(factory.address, abi.factory, "vaultCreationCodeHash"),
  ]);
  check(
    `${set.id}: factory is bound to the set's passport registry`,
    getAddress(registry) === getAddress(set.passportRegistry),
  );
  check(
    `${set.id}: factory deploys only the manifest's vault build, which is a known build`,
    vaultCode === factory.vaultCreationCodeHash &&
      acceptedBuilds.has(vaultCode.toLowerCase()),
    {
      vaultCreationCodeHash: vaultCode,
      current:
        vaultCode.toLowerCase() ===
        build.contracts.GuardianVault.creationBytecodeHash.toLowerCase(),
    },
  );
  const [passportIdentity, identityPassport, admin, issuer] = await Promise.all(
    [
      read(set.passportRegistry, abi.passport, "identityRegistry"),
      read(set.identityRegistry, abi.identity, "passportRegistry"),
      read(set.identityRegistry, abi.identity, "admin"),
      read(set.identityRegistry, abi.identity, "issuers", [recorded.issuerId]),
    ],
  );
  check(
    `${set.id}: passport and identity registries point at each other`,
    getAddress(passportIdentity) === getAddress(set.identityRegistry) &&
      getAddress(identityPassport) === getAddress(set.passportRegistry),
  );
  check(
    `${set.id}: registry admin is the recorded single admin key (D6)`,
    getAddress(admin) === recorded.admin,
    { admin },
  );
  check(
    `${set.id}: the claim issuer is registered`,
    getAddress(issuer[0]) === recorded.issuer,
    { issuer: issuer[0], epoch: issuer[1].toString() },
  );
  check(
    `${set.id}: admin and issuer are different keys`,
    recorded.admin !== getAddress(issuer[0]),
  );
  check(
    `${set.id}: the issuer's current epoch is not quarantined`,
    !(await read(set.identityRegistry, abi.identity, "isEpochQuarantined", [
      recorded.issuerId,
      issuer[1],
    ])),
  );
  // The manifest does not pin the registries' code; record what is deployed.
  results.observed[set.id] = {
    identityRegistryRuntimeHash: await codeHash(set.identityRegistry),
    passportRegistryRuntimeHash: await codeHash(set.passportRegistry),
  };
}

const legacy = platform.legacy;
if (legacy) {
  check(
    "original vault bytecode matches the manifest",
    (await codeHash(legacy.vault)) === legacy.runtimeHash,
    { vault: legacy.vault },
  );
  check(
    "original vault owner matches the manifest",
    getAddress(await read(legacy.vault, abi.vault, "owner")) ===
      getAddress(legacy.owner),
  );
  const deployment = load("deployments/live-me.json");
  check(
    "original vault uses the registries its deployment manifest names",
    getAddress(await read(legacy.vault, abi.vault, "passportRegistry")) ===
      getAddress(deployment.passportRegistry) &&
      getAddress(
        await read(
          deployment.passportRegistry,
          abi.passport,
          "identityRegistry",
        ),
      ) === getAddress(deployment.identityRegistry),
  );
  const created = await client.getTransactionReceipt({
    hash: legacy.createdTx,
  });
  check(
    "original vault was created in the recorded transaction and block",
    created.contractAddress &&
      getAddress(created.contractAddress) === getAddress(legacy.vault) &&
      Number(created.blockNumber) === legacy.createdBlock,
  );
}

results.notChecked = [
  "The registries' runtime code is recorded under `observed`, not compared with a pinned value: the manifest does not pin it.",
  "This reads deployments/platform-live-me.json, not the GUARDIAN_PLATFORM_JSON configured on a Worker; compare them before relying on this.",
  "The issuer ID is the code's default; a deployment that sets GUARDIAN_ISSUER_ID differently is not covered.",
];
results.passed = results.checks.every((c) => c.pass);
mkdirSync("evidence/phase4", { recursive: true });
writeFileSync(
  "evidence/phase4/platform-claims.json",
  JSON.stringify(results, null, 2) + "\n",
);
console.log(results.passed ? "All claims hold." : "Some claims failed.");
if (!results.passed) process.exitCode = 1;
