import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { getAddress, keccak256, toHex, zeroAddress } from "viem";
import {
  parsePlatformManifest,
  verifyFactory,
  verifyTenantVault,
} from "../../web/server/vaults/platform.mjs";
import {
  acceptedVaultCreationHashes,
  currentBuildSet,
  currentVaultCreationHash,
} from "../../web/shared/vault-builds.mjs";
import vaultAbi from "../../web/shared/abi/GuardianVault.json" with { type: "json" };
import previousBuilds from "../../web/shared/abi/previous-vault-builds.json" with { type: "json" };
import {
  account,
  deployRegistrySet,
  fund,
  startAnvil,
} from "../helpers/anvil.mjs";

// The previous build's creation code, as shipped before commit 7d73edc. Live
// factory set-1 on ME testnet is pinned to its hash.
const previousCreation = JSON.parse(
  await readFile("fixtures/vault-builds/0x6c5a4656-creation.json", "utf8"),
).bytecode;
const previousHash = keccak256(previousCreation);

test("the previous-build fixture is the build that previous-vault-builds.json lists", () => {
  assert.equal(
    previousHash,
    previousBuilds.builds[0].creationBytecodeHash.toLowerCase(),
  );
  assert.notEqual(previousHash, currentVaultCreationHash);
  assert.ok(acceptedVaultCreationHashes.has(previousHash));
  assert.ok(acceptedVaultCreationHashes.has(currentVaultCreationHash));
});

test("a factory for each build: both serve their vaults, new vaults go to the current build", async (t) => {
  const anvil = await startAnvil(t);
  const { client } = anvil;
  const admin = account("1");
  const alice = account("2");
  const bob = account("3");
  await fund(client, [admin, alice, bob]);
  // set-new: the current build, deployed the usual way.
  const current = await deployRegistrySet(anvil, admin);
  assert.equal(
    current.manifest.registrySets[0].factory.vaultCreationCodeHash,
    currentVaultCreationHash,
  );
  // set-old: a second factory on the same passport registry, pinned to the
  // previous build, as the live set-1 factory is.
  const oldReceipt = await current.deploy(admin, "GuardianVaultFactory", [
    current.passport,
    previousHash,
  ]);
  const oldFactory = oldReceipt.contractAddress;
  const create = async (factory, code, signer) => {
    const hash = await current.wallet(signer).writeContract({
      address: factory,
      abi: current.artifacts.GuardianVaultFactory.abi,
      functionName: "createVault",
      args: [code, zeroAddress, toHex(1n, { size: 32 })],
    });
    const receipt = await client.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, "success");
    const log = receipt.logs.find(
      (entry) => entry.address.toLowerCase() === factory.toLowerCase(),
    );
    return getAddress(`0x${log.topics[2].slice(26)}`);
  };
  const oldVault = await create(oldFactory, previousCreation, alice);
  const newVault = await current.createVault(bob, 1n);

  const platform = parsePlatformManifest(
    {
      chainId: 31337,
      registrySets: [
        {
          id: "set-old",
          identityRegistry: current.identity,
          passportRegistry: current.passport,
          factory: {
            address: oldFactory,
            runtimeHash: keccak256(
              await client.getCode({ address: oldFactory }),
            ),
            vaultCreationCodeHash: previousHash,
            deployBlock: Number(oldReceipt.blockNumber),
          },
        },
        { ...current.manifest.registrySets[0], id: "set-new" },
      ],
    },
    31337,
  );

  for (const set of platform.registrySets) await verifyFactory(client, set);
  const oldTenant = await verifyTenantVault(client, platform, oldVault);
  const newTenant = await verifyTenantVault(client, platform, newVault);
  assert.equal(oldTenant.registrySet, "set-old");
  assert.equal(oldTenant.owner, alice.address);
  assert.equal(newTenant.registrySet, "set-new");
  assert.equal(newTenant.owner, bob.address);

  // The app reads every vault with one ABI. The old-build vault answers it.
  for (const vault of [oldVault, newVault]) {
    const [policyVersion, frozen, payee] = await Promise.all([
      client.readContract({
        address: vault,
        abi: vaultAbi,
        functionName: "policyVersion",
      }),
      client.readContract({
        address: vault,
        abi: vaultAbi,
        functionName: "frozen",
      }),
      client.readContract({
        address: vault,
        abi: vaultAbi,
        functionName: "approvedPayees",
        args: [keccak256("0x01")],
      }),
    ]);
    assert.equal(typeof policyVersion, "bigint");
    assert.equal(frozen, false);
    assert.equal(payee[2], false);
  }

  // New vaults are created only through the current build's factory.
  assert.equal(currentBuildSet(platform).id, "set-new");
  assert.equal(
    currentBuildSet({ registrySets: [platform.registrySets[0]] }),
    null,
  );
});

test("a factory pinned to a build that is not listed is rejected", async (t) => {
  const anvil = await startAnvil(t);
  const { client } = anvil;
  const admin = account("4");
  await fund(client, [admin]);
  const current = await deployRegistrySet(anvil, admin);
  const unknownHash = keccak256("0x1234");
  const receipt = await current.deploy(admin, "GuardianVaultFactory", [
    current.passport,
    unknownHash,
  ]);
  const factory = receipt.contractAddress;
  const set = parsePlatformManifest(
    {
      chainId: 31337,
      registrySets: [
        {
          id: "set-x",
          identityRegistry: current.identity,
          passportRegistry: current.passport,
          factory: {
            address: factory,
            runtimeHash: keccak256(await client.getCode({ address: factory })),
            vaultCreationCodeHash: unknownHash,
            deployBlock: Number(receipt.blockNumber),
          },
        },
      ],
    },
    31337,
  ).registrySets[0];
  await assert.rejects(verifyFactory(client, set), /different vault build/);
});
