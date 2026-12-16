import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
  createPublicClient,
  getAddress,
  http,
  keccak256,
  stringToHex,
} from "viem";

// Read-only check of every on-chain claim the platform makes about chain 400,
// against deployments/platform-live-me.json and the current build. Sends no
// transaction and uses no key. Writes evidence/phase4/platform-claims.json.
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
};
const check = (claim, pass, detail = {}) => {
  results.checks.push({ claim, pass, ...detail });
  console.log(`${pass ? "PASS" : "FAIL"} ${claim}`);
};
const read = (address, contractAbi, functionName, args = []) =>
  client.readContract({ address, abi: contractAbi, functionName, args });

results.chainId = await client.getChainId();
check("the RPC serves chain 400", results.chainId === 400, {
  chainId: results.chainId,
});
check(
  "the shipped vault creation code is the audited build",
  keccak256(creation.bytecode) ===
    build.contracts.GuardianVault.creationBytecodeHash,
);

for (const set of platform.registrySets) {
  const { factory } = set;
  const code = await client.getCode({ address: factory.address });
  check(
    `${set.id}: factory bytecode matches the manifest`,
    keccak256(code) === factory.runtimeHash,
    {
      factory: factory.address,
    },
  );
  const [registry, codeHash] = await Promise.all([
    read(factory.address, abi.factory, "passportRegistry"),
    read(factory.address, abi.factory, "vaultCreationCodeHash"),
  ]);
  check(
    `${set.id}: factory is bound to the set's passport registry`,
    getAddress(registry) === getAddress(set.passportRegistry),
  );
  check(
    `${set.id}: factory deploys only the current vault build`,
    codeHash === factory.vaultCreationCodeHash &&
      codeHash === build.contracts.GuardianVault.creationBytecodeHash,
    { vaultCreationCodeHash: codeHash },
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
    {
      issuer: issuer[0],
      epoch: issuer[1].toString(),
    },
  );
  check(
    `${set.id}: admin and issuer are different keys`,
    recorded.admin !== getAddress(issuer[0]),
  );
}

const legacy = platform.legacy;
if (legacy) {
  const code = await client.getCode({ address: legacy.vault });
  check(
    "original vault bytecode matches the manifest",
    keccak256(code) === legacy.runtimeHash,
    { vault: legacy.vault },
  );
  check(
    "original vault owner matches the manifest",
    getAddress(await read(legacy.vault, abi.vault, "owner")) ===
      getAddress(legacy.owner),
  );
}

results.passed = results.checks.every((c) => c.pass);
mkdirSync("evidence/phase4", { recursive: true });
writeFileSync(
  "evidence/phase4/platform-claims.json",
  JSON.stringify(results, null, 2) + "\n",
);
console.log(results.passed ? "All claims hold." : "Some claims failed.");
if (!results.passed) process.exitCode = 1;
