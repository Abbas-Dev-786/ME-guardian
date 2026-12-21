import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { register } from "node:module";
import test from "node:test";
import { getAddress, keccak256, stringToHex, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { signOwnerClaim } from "../../web/server/identity/claim-signer.mjs";
import {
  AccessError,
  authorizeVaultAccess,
  listWalletVaults,
} from "../../web/server/vaults/access.mjs";
import {
  agentForVault,
  agentsOfVault,
  selectAgent,
  selectedAgent,
} from "../../web/server/vaults/agents.mjs";
import { RejectedVault } from "../../web/server/vaults/platform.mjs";
import { paymentOperationContext } from "../../web/server/payments/cloudflare-worker-context.mjs";
import { readMandate } from "../../web/server/verification/mandate.mjs";
import { consumeWalletBudget } from "../../web/server/identity/lookup-budget.mjs";
import {
  gasLimitsFromEnv,
  reserveTenantGas,
} from "../../web/server/payments/tenant-gas.mjs";
import { insertOperation } from "../../web/server/payments/cloudflare-owner-route.mjs";
import { d1OwnerDatabase } from "../../web/server/owner-state.mjs";
import {
  account,
  deployRegistrySet,
  fund,
  startAnvil,
} from "../helpers/anvil.mjs";
import { openTestD1 } from "../helpers/d1.mjs";

register("../helpers/alias-hooks.mjs", import.meta.url);
const { resolveDecisionDeployment } =
  await import("../../web/server/verification/receipt.mjs");
const { verifiedMandate } =
  await import("../../web/server/verification/runtime.mjs");

const origin = "https://guardian.example";
const issuerKey = `0x${"09".repeat(32)}`;

async function session(db, address) {
  const token = randomBytes(32).toString("base64url");
  await db
    .prepare(
      "INSERT INTO owner_sessions (token_hash, address, expires_at, challenge_id, verified_at) VALUES (?, ?, ?, 'c', 0)",
    )
    .bind(
      createHash("sha256").update(token).digest("hex"),
      address,
      Date.now() + 60_000,
    )
    .run();
  return token;
}

const request = (token, headers = {}) =>
  new Request(`${origin}/api/owner/vault`, {
    headers: {
      host: new URL(origin).host,
      cookie: `guardian_session=${token}`,
      ...headers,
    },
  });

test(
  "two tenants on one deployment stay apart: access, agents, operations, budgets, decisions",
  { timeout: 180000 },
  async (t) => {
    const anvil = await startAnvil(t);
    const { client } = anvil;
    const [admin, alice, bob, mallory, agentA, agentB] = [
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
    ].map(account);
    await fund(client, [admin, alice, bob, mallory]);
    const set = await deployRegistrySet(anvil, admin);
    const issuerId = keccak256(
      stringToHex("Guardian Phase 1 testnet attester"),
    );
    const issuer = privateKeyToAccount(issuerKey);
    await client.waitForTransactionReceipt({
      hash: await set.wallet(admin).writeContract({
        address: set.identity,
        abi: set.artifacts.IdentityAttestationRegistry.abi,
        functionName: "rotateIssuer",
        args: [issuerId, issuer.address],
      }),
    });
    const { db } = await openTestD1(t, {
      only: [
        "0001_identity.sql",
        "0003_payment_operations.sql",
        "0013_tenant_vaults.sql",
        "0014_vault_agents.sql",
        "0015_operation_scope.sql",
        "0016_tenant_limits.sql",
        "0017_gas_settlement.sql",
        "0018_relayer_cancellation.sql",
        "0019_request_hash_index.sql",
        "0020_platform_control.sql",
        "0027_invoice_reference.sql",
        "0028_vault_agent_final_state.sql",
        "0030_canonical_invoice_reference.sql",
      ],
    });
    const state = {
      env: {
        GUARDIAN_IDENTITY_DB: db,
        GUARDIAN_PLATFORM_JSON: JSON.stringify(set.manifest),
      },
    };
    const config = { chainId: 31337, origin };
    const access = (token, vault) =>
      authorizeVaultAccess({
        request: request(token),
        state,
        config,
        client,
        vault,
        discoverInterval: 0,
      });

    const aliceVault = getAddress(await set.createVault(alice, 1));
    const bobVault = getAddress(await set.createVault(bob, 1));
    const aliceToken = await session(db, alice.address);
    const bobToken = await session(db, bob.address);
    const malloryToken = await session(db, mallory.address);

    // Vault lists show only the wallet's own vaults.
    const aliceList = await listWalletVaults({
      request: request(aliceToken),
      state,
      config,
      client,
      discoverInterval: 0,
    });
    assert.deepEqual(
      aliceList.vaults.map((v) => v.vault),
      [aliceVault],
    );
    const malloryList = await listWalletVaults({
      request: request(malloryToken),
      state,
      config,
      client,
      discoverInterval: 0,
    });
    assert.deepEqual(malloryList.vaults, []);

    // Per-vault agents: the same agent ID can sit in two vaults without mixing.
    const a = await access(aliceToken);
    const b = await access(bobToken);
    await selectAgent(db, 31337, a.vault, {
      agentId: "1",
      signer: agentA.address,
      enrolledBlock: 1,
    });
    await selectAgent(db, 31337, b.vault, {
      agentId: "1",
      signer: agentB.address,
      enrolledBlock: 2,
    });
    assert.equal(
      (await selectedAgent(db, 31337, a.vault)).signer,
      agentA.address,
    );
    assert.equal(
      (await selectedAgent(db, 31337, b.vault)).signer,
      agentB.address,
    );
    await selectAgent(db, 31337, a.vault, {
      agentId: "2",
      signer: agentA.address,
      enrolledBlock: 3,
    });
    assert.equal((await selectedAgent(db, 31337, a.vault)).agentId, "2");
    assert.equal((await selectedAgent(db, 31337, b.vault)).agentId, "1");
    assert.equal(
      (await agentsOfVault(db, 31337, a.vault)).filter((x) => x.selected)
        .length,
      1,
    );
    // A factory vault never falls back to an owner-wide setting.
    assert.equal(
      await agentForVault(db, {
        chainId: 31337,
        vault: mallory.address,
        source: "factory",
        legacyAgentId: "7",
      }),
      null,
    );
    assert.equal(
      await agentForVault(db, {
        chainId: 31337,
        vault: mallory.address,
        source: "legacy",
        legacyAgentId: "7",
      }),
      "7",
    );
    await assert.rejects(
      db
        .prepare(
          "INSERT INTO vault_agents (chain_id, vault_address, agent_id, signer_address, enrolled_block, selected) VALUES (31337, ?, '9', ?, 1, 1)",
        )
        .bind(a.vault.toLowerCase(), agentA.address.toLowerCase())
        .run(),
      /UNIQUE/,
      "the database allows one selected agent per vault",
    );

    // Payment operations: the cap and the stored row are per vault.
    const opDb = d1OwnerDatabase(db);
    const ownerKey = alice.address.toLowerCase();
    const now = Date.now();
    await insertOperation(
      opDb,
      { operationId: "op-a" },
      ownerKey,
      "h",
      1,
      now,
      {
        chainId: 31337,
        vault: aliceVault,
        legacy: false,
      },
    );
    await insertOperation(
      opDb,
      { operationId: "op-b" },
      ownerKey,
      "h",
      1,
      now,
      {
        chainId: 31337,
        vault: aliceVault,
        legacy: false,
      },
    );
    assert.equal(
      (await db.prepare("SELECT count(*) AS n FROM payment_operations").first())
        .n,
      1,
      "the per-vault daily cap holds",
    );
    const stored = await db
      .prepare("SELECT vault_address, chain_id FROM payment_operations")
      .first();
    assert.equal(stored.vault_address, aliceVault.toLowerCase());

    // Gas budgets: one vault cannot spend another's, nor the shared total.
    const limits = { tenant: 100n, global: 150n };
    const op = (operationId, owner, vault) =>
      db
        .prepare(
          "INSERT INTO payment_operations (operation_id,owner_address,payload_hash,status,created_at,updated_at,chain_id,vault_address) VALUES (?,?,?,'queued',?,?,31337,?)",
        )
        .bind(operationId, owner, "h", now, now, vault.toLowerCase())
        .run();
    await op("g1", alice.address.toLowerCase(), aliceVault);
    await op("g2", alice.address.toLowerCase(), aliceVault);
    await op("g3", bob.address.toLowerCase(), bobVault);
    await op("g4", bob.address.toLowerCase(), bobVault);
    const reserve = (operationId, owner, vault, amount) =>
      reserveTenantGas(db, {
        chainId: 31337,
        vault,
        operationId,
        owner,
        amount,
        limits,
        now,
      });
    assert.equal(await reserve("g1", alice.address, aliceVault, 80n), true);
    assert.equal(
      await reserve("g1", alice.address, aliceVault, 80n),
      true,
      "same operation, no double charge",
    );
    assert.equal(
      await reserve("g2", alice.address, aliceVault, 30n),
      false,
      "Alice's budget is used up",
    );
    assert.equal(
      await reserve("g3", bob.address, bobVault, 60n),
      true,
      "Bob is unaffected by Alice",
    );
    assert.equal(
      await reserve("g4", bob.address, bobVault, 20n),
      false,
      "the shared total is also capped",
    );
    assert.deepEqual(
      Object.values(gasLimitsFromEnv({})).map((v) => v > 0n),
      [true, true],
    );

    // Identity lookups: one wallet's burst does not block another wallet.
    for (let i = 0; i < 6; i++)
      assert.equal(await consumeWalletBudget(db, alice.address, now), true);
    assert.equal(await consumeWalletBudget(db, alice.address, now), false);
    assert.equal(await consumeWalletBudget(db, bob.address, now), true);

    // Mandates and decisions resolve their vault from chain evidence.
    const env = {
      EXPECTED_EVM_CHAIN_ID: "31337",
      EVM_RPC_URL: anvil.url,
      GUARDIAN_PLATFORM_JSON: JSON.stringify(set.manifest),
      GUARDIAN_ISSUER_PRIVATE_KEY: issuerKey,
    };
    const lookup = async () => {
      const block = await client.getBlock({ blockTag: "latest" });
      const checkedAt = new Date(
        (Number(block.timestamp) - 1) * 1000,
      ).toISOString();
      const privateEvidence = { checkedAt, secret: "private" };
      return {
        status: "associated",
        checkedAt,
        evidenceDigest: createHash("sha256")
          .update(JSON.stringify(privateEvidence))
          .digest("hex"),
        privateEvidence,
      };
    };
    const signed = await signOwnerClaim({
      env,
      client,
      lookup,
      input: {
        owner: alice.address,
        vault: aliceVault,
        network: "testnet",
        layer: "hub",
      },
    });
    const latest = await client.getBlock({ blockTag: "latest" });
    const enrollHash = await set.wallet(alice).writeContract({
      address: set.passport,
      abi: set.artifacts.AgentPassportRegistry.abi,
      functionName: "enroll",
      args: [
        aliceVault,
        agentA.address,
        latest.timestamp + 86400n,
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
    await client.waitForTransactionReceipt({ hash: enrollHash });
    const mandate = await readMandate(client, signed.deployment, 1n, {
      status: "associated",
      address: alice.address,
      evidenceDigest: signed.claim.evidenceDigest,
      checkedAt: signed.observation.checkedAt,
    });
    assert.equal(mandate.owner, alice.address, "the mandate names its owner");
    assert.equal(mandate.vault, aliceVault, "and its vault");
    assert.equal(mandate.authorization, "Active");
    // The same agent ID read against Bob's vault is refused: IDs are global,
    // vaults are not.
    await assert.rejects(
      readMandate(client, { ...signed.deployment, vault: bobVault }, 1n, null),
      /binding is invalid/,
    );

    // A transaction to Alice's vault resolves to Alice's vault. A transaction
    // to an unrelated address, or to a look-alike vault, is not shown.
    const toVault = await set.wallet(alice).writeContract({
      address: aliceVault,
      abi: set.artifacts.GuardianVault.abi,
      functionName: "setFrozen",
      args: [false],
    });
    await client.waitForTransactionReceipt({ hash: toVault });
    const legacyDeployment = {
      chainId: 31337,
      identityRegistry: set.identity,
      passportRegistry: set.passport,
      vault: bobVault,
    };
    const resolved = await resolveDecisionDeployment(
      client,
      config,
      toVault,
      legacyDeployment,
      env,
    );
    assert.equal(resolved.vault, aliceVault);
    assert.equal(resolved.passportRegistry, getAddress(set.passport));
    const stray = await set.wallet(mallory).sendTransaction({
      to: getAddress("0x000000000000000000000000000000000000dEaD"),
      value: 1n,
    });
    await client.waitForTransactionReceipt({ hash: stray });
    await assert.rejects(
      resolveDecisionDeployment(client, config, stray, legacyDeployment, env),
      RejectedVault,
    );
    const direct = (
      await set.deploy(mallory, "GuardianVault", [
        mallory.address,
        set.passport,
        "0x0000000000000000000000000000000000000000",
      ])
    ).contractAddress;
    const toDirect = await set.wallet(mallory).writeContract({
      address: direct,
      abi: set.artifacts.GuardianVault.abi,
      functionName: "setFrozen",
      args: [false],
    });
    await client.waitForTransactionReceipt({ hash: toDirect });
    await assert.rejects(
      resolveDecisionDeployment(
        client,
        config,
        toDirect,
        legacyDeployment,
        env,
      ),
      RejectedVault,
    );
    // The public verifier endpoint path: ?vault= resolves the factory vault and
    // returns the mandate with its owner and vault.
    const saved = { ...process.env };
    Object.assign(process.env, {
      GUARDIAN_PROFILE: "local",
      EVM_RPC_URL: anvil.url,
      EXPECTED_EVM_CHAIN_ID: "31337",
      GUARDIAN_ORIGIN: origin,
      ME_ID_NETWORK: "testnet",
      ME_ID_LAYER: "hub",
      CONFIRMATIONS: "1",
      GUARDIAN_PLATFORM_JSON: JSON.stringify(set.manifest),
      GUARDIAN_DEPLOYMENT_JSON: JSON.stringify({
        chainId: 31337,
        identityRegistry: set.identity,
        passportRegistry: set.passport,
        vault: bobVault,
      }),
    });
    try {
      const verified = await verifiedMandate(1n, aliceVault);
      assert.equal(verified.vault, aliceVault);
      assert.equal(verified.owner, alice.address);
      await assert.rejects(verifiedMandate(1n, direct), RejectedVault);
    } finally {
      for (const key of Object.keys(process.env))
        if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
    }

    // A pending hash resolves to nothing yet.
    assert.equal(
      await resolveDecisionDeployment(
        client,
        config,
        toHex(1n, { size: 32 }),
        legacyDeployment,
        env,
      ),
      null,
    );

    // Workers re-verify the vault of every stored operation on chain, and the
    // hosted signer refuses any vault that is not the legacy one.
    const workerEnv = { ...env };
    const rowFor = (owner, vault) => ({
      owner_address: owner.toLowerCase(),
      vault_address: vault ? vault.toLowerCase() : null,
      chain_id: 31337,
    });
    const ctx = await paymentOperationContext(workerEnv, {
      row: rowFor(alice.address, aliceVault),
      owner: alice.address,
    });
    assert.equal(ctx.tenant.source, "factory");
    assert.equal(ctx.deployment.vault, aliceVault);
    assert.equal(ctx.expectedOwner, alice.address);
    await assert.rejects(
      paymentOperationContext(workerEnv, {
        row: rowFor(alice.address, bobVault),
        owner: alice.address,
      }),
      /does not own this vault/,
    );
    await assert.rejects(
      paymentOperationContext(workerEnv, {
        row: rowFor(mallory.address, direct),
        owner: mallory.address,
      }),
      /not recognised/,
    );
    await assert.rejects(
      paymentOperationContext(workerEnv, {
        row: { ...rowFor(alice.address, aliceVault), chain_id: 400 },
        owner: alice.address,
      }),
      /another chain/,
    );
    await assert.rejects(
      paymentOperationContext(workerEnv, {
        row: rowFor(alice.address, null),
        owner: alice.address,
      }),
      /no vault/,
      "a row without a vault is not assumed to belong to any factory vault",
    );
    // A pinned deployment (the arena) keeps its single owner.
    const pinned = await paymentOperationContext(
      {
        ...env,
        GUARDIAN_EXPECTED_OWNER: alice.address,
        GUARDIAN_DEPLOYMENT_JSON: JSON.stringify({
          chainId: 31337,
          vault: aliceVault,
          identityRegistry: set.identity,
          passportRegistry: set.passport,
        }),
        GUARDIAN_IDENTITY_DB: db,
      },
      { row: rowFor(alice.address, aliceVault), owner: alice.address },
    );
    assert.equal(pinned.tenant, null);

    // Cross-tenant access is refused in both directions.
    await assert.rejects(
      access(aliceToken, bobVault),
      (e) => e instanceof AccessError && e.status === 403,
    );
    await assert.rejects(
      access(bobToken, aliceVault),
      (e) => e instanceof AccessError && e.status === 403,
    );
    await assert.rejects(
      access(malloryToken),
      (e) => e instanceof AccessError && e.status === 403,
    );
  },
);
