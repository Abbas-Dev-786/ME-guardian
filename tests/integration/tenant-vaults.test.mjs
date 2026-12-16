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
  getAddress,
  http,
  keccak256,
  toHex,
  zeroAddress,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { openTestD1 } from "../helpers/d1.mjs";
import {
  parsePlatformManifest,
  RejectedVault,
  verifyTenantVault,
} from "../../web/server/vaults/platform.mjs";
import {
  indexFactory,
  registerLegacyVault,
  vaultsForOwner,
} from "../../web/server/vaults/indexer.mjs";

const account = (byte) => privateKeyToAccount(`0x${byte.repeat(64)}`);

async function startAnvil() {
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
      "31337",
      "--silent",
    ],
    { stdio: "ignore", windowsHide: true },
  );
  const chain = defineChain({
    id: 31337,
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
      if ((await client.getChainId()) === 31337)
        return { node, client, chain, url };
    } catch {
      await delay(100);
    }
  }
  node.kill();
  throw new Error("Anvil did not start");
}

async function load(name) {
  return JSON.parse(
    await readFile(`contracts/out/${name}.sol/${name}.json`, "utf8"),
  );
}

test(
  "factory vault discovery: two owners, look-alikes ignored, pagination, resume, reorg",
  { timeout: 180000 },
  async (t) => {
    const { node, client, chain, url } = await startAnvil();
    t.after(() => node.kill());
    const [admin, alice, bob, mallory] = ["1", "2", "3", "4"].map(account);
    for (const signer of [admin, alice, bob, mallory])
      await client.request({
        method: "anvil_setBalance",
        params: [signer.address, toHex(10n ** 20n)],
      });
    const wallet = (signer) =>
      createWalletClient({ account: signer, chain, transport: http(url) });
    const artifacts = {};
    for (const name of [
      "IdentityAttestationRegistry",
      "AgentPassportRegistry",
      "GuardianVault",
      "GuardianVaultFactory",
    ])
      artifacts[name] = await load(name);
    const vaultCreationCode = artifacts.GuardianVault.bytecode.object;
    const codeHash = keccak256(vaultCreationCode);

    async function deploy(signer, name, args) {
      const hash = await wallet(signer).deployContract({
        abi: artifacts[name].abi,
        bytecode: artifacts[name].bytecode.object,
        args,
      });
      const receipt = await client.waitForTransactionReceipt({ hash });
      assert.equal(receipt.status, "success");
      return receipt;
    }
    async function createVault(
      signer,
      factory,
      salt,
      code = vaultCreationCode,
    ) {
      const hash = await wallet(signer).writeContract({
        address: factory,
        abi: artifacts.GuardianVaultFactory.abi,
        functionName: "createVault",
        args: [code, zeroAddress, salt],
      });
      return client.waitForTransactionReceipt({ hash });
    }
    const salt = (n) => toHex(n, { size: 32 });

    const identity = (
      await deploy(admin, "IdentityAttestationRegistry", [admin.address])
    ).contractAddress;
    const passport = (await deploy(admin, "AgentPassportRegistry", [identity]))
      .contractAddress;
    const factoryReceipt = await deploy(admin, "GuardianVaultFactory", [
      passport,
      codeHash,
    ]);
    const factory = factoryReceipt.contractAddress;
    const factoryCode = await client.getCode({ address: factory });

    const platform = parsePlatformManifest(
      {
        chainId: 31337,
        registrySets: [
          {
            id: "set-1",
            identityRegistry: identity,
            passportRegistry: passport,
            factory: {
              address: factory,
              runtimeHash: keccak256(factoryCode),
              vaultCreationCodeHash: codeHash,
              deployBlock: Number(factoryReceipt.blockNumber),
            },
          },
        ],
      },
      31337,
    );
    const { db } = await openTestD1(t, { only: ["0013_tenant_vaults.sql"] });

    // Phase 1 exit: two independent wallets create separate vaults.
    const aliceReceipt = await createVault(alice, factory, salt(1));
    const bobReceipt = await createVault(bob, factory, salt(1));
    assert.equal(aliceReceipt.status, "success");
    assert.equal(bobReceipt.status, "success");

    // A look-alike factory: same bytecode, different address, not in the manifest.
    const rogueFactory = (
      await deploy(mallory, "GuardianVaultFactory", [passport, codeHash])
    ).contractAddress;
    const rogueReceipt = await createVault(mallory, rogueFactory, salt(1));
    // A vault deployed directly, outside any factory.
    const direct = (
      await deploy(mallory, "GuardianVault", [
        mallory.address,
        passport,
        zeroAddress,
      ])
    ).contractAddress;

    // Small windows prove pagination across many blocks.
    const first = await indexFactory({
      client,
      db,
      platform,
      setId: "set-1",
      window: 2,
      confirmations: 2,
    });
    assert.ok(first.windows > 1, "scan used several windows");
    const aliceVaults = await vaultsForOwner(db, 31337, alice.address);
    const bobVaults = await vaultsForOwner(db, 31337, bob.address);
    assert.equal(aliceVaults.length, 1);
    assert.equal(bobVaults.length, 1);
    assert.notEqual(aliceVaults[0].vault_address, bobVaults[0].vault_address);
    assert.deepEqual(await vaultsForOwner(db, 31337, mallory.address), []);
    const all = await db
      .prepare("SELECT vault_address FROM tenant_vaults")
      .all();
    assert.equal(all.results.length, 2);
    assert.ok(
      !all.results.some((row) => row.vault_address === direct.toLowerCase()),
    );

    // The verifier path accepts factory vaults and refuses the others.
    const aliceVault = getAddress(aliceVaults[0].vault_address);
    const verified = await verifyTenantVault(client, platform, aliceVault);
    assert.equal(verified.owner, alice.address);
    assert.equal(verified.source, "factory");
    const rogueVault = getAddress(
      rogueReceipt.logs[0].topics[2].replace(/^0x0{24}/, "0x"),
    );
    await assert.rejects(
      verifyTenantVault(client, platform, rogueVault),
      RejectedVault,
    );
    await assert.rejects(
      verifyTenantVault(client, platform, direct),
      RejectedVault,
    );

    // Wrong implementation: the factory refuses other creation code.
    await assert.rejects(
      createVault(alice, factory, salt(2), `${vaultCreationCode}00`),
    );

    // Wrong implementation: a factory pinned to another build is not trusted.
    const wrongFactory = (
      await deploy(admin, "GuardianVaultFactory", [
        passport,
        keccak256("0x1234"),
      ])
    ).contractAddress;
    const wrongCode = await client.getCode({ address: wrongFactory });
    const wrongPlatform = parsePlatformManifest(
      {
        chainId: 31337,
        registrySets: [
          {
            id: "wrong",
            identityRegistry: identity,
            passportRegistry: passport,
            factory: {
              address: wrongFactory,
              runtimeHash: keccak256(wrongCode),
              vaultCreationCodeHash: keccak256("0x1234"),
              deployBlock: 0,
            },
          },
        ],
      },
      31337,
    );
    await assert.rejects(
      indexFactory({ client, db, platform: wrongPlatform, setId: "wrong" }),
      /different vault build/,
    );
    // A manifest with the wrong factory hash is refused too.
    const forged = structuredClone(platform);
    forged.registrySets[0].factory.runtimeHash = keccak256("0x00");
    await assert.rejects(
      indexFactory({ client, db, platform: forged, setId: "set-1" }),
      /bytecode does not match/,
    );

    // Resume: a second run reads only the tail and adds nothing.
    const cursor = await db
      .prepare("SELECT next_block FROM chain_cursors")
      .first();
    assert.ok(cursor.next_block > factoryReceipt.blockNumber);
    const again = await indexFactory({
      client,
      db,
      platform,
      setId: "set-1",
      confirmations: 2,
    });
    assert.ok(again.scanned <= 3, "only the confirmation tail is re-read");
    assert.equal(
      (await db.prepare("SELECT count(*) AS n FROM tenant_vaults").first()).n,
      2,
    );

    // A new vault after resume is found.
    await createVault(alice, factory, salt(3));
    await indexFactory({
      client,
      db,
      platform,
      setId: "set-1",
      confirmations: 2,
    });
    assert.equal((await vaultsForOwner(db, 31337, alice.address)).length, 2);

    // Reorg: a vault whose block is replaced disappears from the index.
    const snapshot = await client.request({ method: "evm_snapshot" });
    await createVault(bob, factory, salt(9));
    await indexFactory({
      client,
      db,
      platform,
      setId: "set-1",
      confirmations: 5,
    });
    assert.equal((await vaultsForOwner(db, 31337, bob.address)).length, 2);
    assert.equal(
      await client.request({ method: "evm_revert", params: [snapshot] }),
      true,
    );
    await client.request({ method: "anvil_mine", params: ["0x3"] });
    await indexFactory({
      client,
      db,
      platform,
      setId: "set-1",
      confirmations: 5,
    });
    assert.equal((await vaultsForOwner(db, 31337, bob.address)).length, 1);

    // Legacy vault: exact runtime hash, no factory.
    const legacyPlatform = parsePlatformManifest(
      {
        ...platform,
        legacy: {
          vault: direct,
          owner: mallory.address,
          runtimeHash: keccak256(await client.getCode({ address: direct })),
          createdBlock: 1,
          createdTx: keccak256("0x01"),
        },
      },
      31337,
    );
    assert.equal(
      await registerLegacyVault({ client, db, platform: legacyPlatform }),
      true,
    );
    const legacyRow = (await vaultsForOwner(db, 31337, mallory.address))[0];
    assert.equal(legacyRow.source, "legacy");
    assert.equal(
      (await verifyTenantVault(client, legacyPlatform, direct)).source,
      "legacy",
    );
  },
);
