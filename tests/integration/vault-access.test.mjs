import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";
import { getAddress } from "viem";
import {
  AccessError,
  authorizeVaultAccess,
  requestedVault,
} from "../../web/server/vaults/access.mjs";
import {
  account,
  deployRegistrySet,
  fund,
  startAnvil,
} from "../helpers/anvil.mjs";
import { openTestD1 } from "../helpers/d1.mjs";

const origin = "https://guardian.example";
let counter = 0;

async function session(db, address, { expiresAt = Date.now() + 60_000 } = {}) {
  const token = randomBytes(32).toString("base64url");
  await db
    .prepare(
      "INSERT INTO owner_sessions (token_hash, address, expires_at, challenge_id, verified_at) VALUES (?, ?, ?, 'c', 0)",
    )
    .bind(createHash("sha256").update(token).digest("hex"), address, expiresAt)
    .run();
  return token;
}

const requestWith = (token, headers = {}) =>
  new Request(`${origin}/api/owner/vault`, {
    headers: {
      host: new URL(origin).host,
      ...(token ? { cookie: `guardian_session=${token}` } : {}),
      ...headers,
    },
  });

async function rejected(promise, status) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof AccessError, String(error));
    assert.equal(error.status, status);
    return true;
  });
}

test(
  "vault access: each wallet reaches only its own vaults",
  { timeout: 120000 },
  async (t) => {
    const anvil = await startAnvil(t);
    const { client } = anvil;
    const [admin, alice, bob, mallory] = ["1", "2", "3", "4"].map(account);
    await fund(client, [admin, alice, bob, mallory]);
    const set = await deployRegistrySet(anvil, admin);
    const { db } = await openTestD1(t, {
      only: [
        "0001_identity.sql",
        "0013_tenant_vaults.sql",
        "0016_tenant_limits.sql",
      ],
    });
    const state = {
      env: {
        GUARDIAN_IDENTITY_DB: db,
        GUARDIAN_PLATFORM_JSON: JSON.stringify(set.manifest),
      },
    };
    const config = { chainId: 31337, origin };
    const access = (token, extra = {}) =>
      authorizeVaultAccess({
        request: requestWith(token, extra.headers),
        state,
        config,
        client,
        vault: extra.vault ?? null,
        discoverInterval: 0,
      });

    const aliceVault = getAddress(await set.createVault(alice, 1));
    const bobVault = getAddress(await set.createVault(bob, 1));
    const aliceToken = await session(db, alice.address);
    const bobToken = await session(db, bob.address);
    const malloryToken = await session(db, mallory.address);

    // Each wallet resolves its own vault, found on demand from chain events.
    const a = await access(aliceToken);
    assert.equal(a.vault, aliceVault);
    assert.equal(a.owner, alice.address);
    assert.equal(a.deployment.passportRegistry, getAddress(set.passport));
    const b = await access(bobToken);
    assert.equal(b.vault, bobVault);
    assert.notEqual(a.vault, b.vault);

    // Naming another wallet's vault is refused, and so is a wallet with none.
    await rejected(access(aliceToken, { vault: bobVault }), 403);
    await rejected(access(bobToken, { vault: aliceVault }), 403);
    await rejected(access(malloryToken), 403);
    await rejected(access(malloryToken, { vault: aliceVault }), 403);

    // No session, a made-up session and an expired session are all 401.
    await rejected(access(null), 401);
    await rejected(access("A".repeat(43)), 401);
    const expired = await session(db, alice.address, {
      expiresAt: Date.now() - 1,
    });
    await rejected(access(expired), 401);

    // Several vaults need an explicit choice, and each one works when named.
    const aliceSecond = getAddress(await set.createVault(alice, 2));
    await rejected(access(aliceToken), 400);
    assert.equal(
      (await access(aliceToken, { vault: aliceVault })).vault,
      aliceVault,
    );
    assert.equal(
      (await access(aliceToken, { vault: aliceSecond })).vault,
      aliceSecond,
    );

    // A forged row for another wallet's vault does not grant access: the chain decides.
    await db
      .prepare(
        "UPDATE tenant_vaults SET owner_address = ? WHERE vault_address = ?",
      )
      .bind(mallory.address.toLowerCase(), bobVault.toLowerCase())
      .run();
    await rejected(access(malloryToken, { vault: bobVault }), 403);

    // Request parsing: only addresses are accepted.
    assert.throws(
      () =>
        requestedVault(requestWith(aliceToken, { "x-guardian-vault": "nope" })),
      /Invalid vault/,
    );
    assert.equal(requestedVault(requestWith(aliceToken)), null);
  },
);
