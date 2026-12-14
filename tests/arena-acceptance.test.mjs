import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { getPlatformProxy } from "wrangler";
import { createCloudflareArenaHandlers } from "../web/server/arena/cloudflare.mjs";
import {
  createArenaStore,
  hashArenaToken,
} from "../web/server/arena/d1-store.mjs";

const owner = "0x1111111111111111111111111111111111111111";
const migrationNames = [
  "0001_identity.sql",
  "0002_vendor_proofs.sql",
  "0003_payment_operations.sql",
  "0004_owner_settings.sql",
  "0005_payment_jobs.sql",
  "0006_arena.sql",
  "0007_arena_payment_lifecycle.sql",
  "0008_arena_deployment.sql",
  "0009_arena_enrollment_challenges.sql",
  "0010_arena_model_reservations.sql",
];

test("pre-release live admission requires the configured arena owner session", async () => {
  const proxy = await getPlatformProxy({
    configPath: "web/wrangler.jsonc",
    persist: false,
    remoteBindings: false,
    envFiles: [],
  });
  const db = proxy.env.GUARDIAN_IDENTITY_DB;
  const now = 1_800_000_000_000;
  const origin = "https://guardian.test";
  const ip = "203.0.113.7";
  const salt = "s".repeat(32);
  try {
    for (const name of migrationNames) {
      const sql = await readFile(
        new URL(`../web/migrations/${name}`, import.meta.url),
        "utf8",
      );
      for (const statement of sql.split(/;\s*(?:\r?\n|$)/).filter(Boolean))
        await db.prepare(statement).run();
    }
    const store = createArenaStore(db);
    await store.setControl({
      enabled: true,
      mode: "live",
      reason: "test",
      now,
    });
    const arenaSession = await store.createSession({
      ipHash: createHash("sha256").update(`${salt}:${ip}`).digest("hex"),
      now,
    });
    const ownerToken = "o".repeat(43);
    await db
      .prepare(
        "INSERT INTO owner_sessions (token_hash,address,expires_at,challenge_id,verified_at) VALUES (?,?,?,?,?)",
      )
      .bind(hashArenaToken(ownerToken), owner, now + 60_000, "challenge", now)
      .run();
    const handlers = createCloudflareArenaHandlers({
      env: {
        GUARDIAN_IDENTITY_DB: db,
        GUARDIAN_ARENA_IP_HASH_SALT: salt,
        GUARDIAN_ARENA_OWNER: owner,
        GUARDIAN_ARENA_PUBLIC_RELEASE_ENABLED: "false",
      },
      origin,
      now: () => now,
    });
    const request = (cookie) =>
      new Request(`${origin}/api/arena/session`, {
        method: "POST",
        headers: {
          origin,
          host: new URL(origin).host,
          "cf-connecting-ip": ip,
          cookie,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      });

    assert.equal(
      (await handlers.POST(request(`guardian_arena=${arenaSession.token}`)))
        .status,
      401,
    );
    const ownerResponse = await handlers.POST(
      request(
        `guardian_arena=${arenaSession.token}; guardian_session=${ownerToken}`,
      ),
    );
    assert.equal(ownerResponse.status, 200);
    assert.equal((await ownerResponse.json()).mode, "live");
  } finally {
    await proxy.dispose();
  }
});

test("owner-only acceptance control opens live mode without releasing public writes", async () => {
  const proxy = await getPlatformProxy({
    configPath: "web/wrangler.jsonc",
    persist: false,
    remoteBindings: false,
    envFiles: [],
  });
  const db = proxy.env.GUARDIAN_IDENTITY_DB;
  const now = 1_800_000_000_000;
  const origin = "https://guardian.test";
  const ownerToken = "a".repeat(43);
  const arenaVault = "0x2222222222222222222222222222222222222222";
  try {
    for (const name of migrationNames) {
      const sql = await readFile(
        new URL(`../web/migrations/${name}`, import.meta.url),
        "utf8",
      );
      for (const statement of sql.split(/;\s*(?:\r?\n|$)/).filter(Boolean))
        await db.prepare(statement).run();
    }
    await db
      .prepare(
        "INSERT INTO owner_sessions (token_hash,address,expires_at,challenge_id,verified_at) VALUES (?,?,?,?,?)",
      )
      .bind(hashArenaToken(ownerToken), owner, now + 60_000, "challenge", now)
      .run();
    const deployment = JSON.stringify({
      chainId: 400,
      owner,
      identityRegistry: "0x3333333333333333333333333333333333333333",
      passportRegistry: "0x4444444444444444444444444444444444444444",
      vault: arenaVault,
      confirmations: 1,
    });
    const handlers = createCloudflareArenaHandlers({
      env: {
        GUARDIAN_IDENTITY_DB: db,
        GUARDIAN_ARENA_IP_HASH_SALT: "s".repeat(32),
        GUARDIAN_ARENA_OWNER: owner,
        GUARDIAN_ARENA_CHAIN_ID: "400",
        GUARDIAN_ARENA_RPC_URL: "https://rpc.example",
        GUARDIAN_ARENA_DEPLOYMENT_JSON: deployment,
        GUARDIAN_ARENA_AGENT_ID: "1",
        GUARDIAN_ARENA_AGENT_SIGNER:
          "0x5555555555555555555555555555555555555555",
        GUARDIAN_ARENA_RELAYER_ADDRESS:
          "0x6666666666666666666666666666666666666666",
        GUARDIAN_ARENA_PAYEE_ID: `0x${"7".repeat(64)}`,
        GUARDIAN_ARENA_ACCEPTANCE_ENABLED: "true",
        GUARDIAN_ARENA_LIVE_RELEASE_ENABLED: "true",
        GUARDIAN_ARENA_PUBLIC_RELEASE_ENABLED: "false",
        EXPECTED_EVM_CHAIN_ID: "400",
        GUARDIAN_DEPLOYMENT_JSON: JSON.stringify({
          chainId: 400,
          identityRegistry: "0x7777777777777777777777777777777777777777",
          passportRegistry: "0x8888888888888888888888888888888888888888",
          vault: "0x9999999999999999999999999999999999999999",
        }),
        GUARDIAN_ARENA_SIGNER: { fetch: async () => new Response() },
        GUARDIAN_ARENA_RELAYER: { fetch: async () => new Response() },
      },
      origin,
      now: () => now,
    });
    const request = (cookie) =>
      new Request(`${origin}/api/arena/acceptance/control`, {
        method: "POST",
        headers: {
          origin,
          host: new URL(origin).host,
          "content-type": "application/json",
          ...(cookie ? { cookie } : {}),
        },
        body: JSON.stringify({ action: "open" }),
      });

    assert.equal((await handlers.POST(request(null))).status, 401);
    const opened = await handlers.POST(
      request(`guardian_session=${ownerToken}`),
    );
    assert.equal(opened.status, 200);
    assert.equal((await opened.json()).control.mode, "live");
    assert.equal((await createArenaStore(db).status()).enabled, true);
  } finally {
    await proxy.dispose();
  }
});
