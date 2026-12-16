import assert from "node:assert/strict";
import test from "node:test";
import { backfillOperationScope } from "../web/server/vaults/backfill.mjs";
import { parsePlatformManifest } from "../web/server/vaults/platform.mjs";
import { openTestD1 } from "./helpers/d1.mjs";

const legacyOwner = "0x4110B283ff6B1be31c48FcaB84F47512Ed7ab554";
const legacyVault = "0x660d0E2046A8c76e05C742BB55405cf84b98453b";
const otherVault = "0x3333333333333333333333333333333333333333";

test("backfill gives only the legacy owner's unscoped operations the legacy vault", async (t) => {
  const { db } = await openTestD1(t, {
    only: ["0003_payment_operations.sql", "0015_operation_scope.sql"],
  });
  const insert = (id, owner, vault) =>
    db
      .prepare(
        "INSERT INTO payment_operations (operation_id,owner_address,payload_hash,status,created_at,updated_at,chain_id,vault_address) VALUES (?,?,'h','queued',0,0,?,?)",
      )
      .bind(id, owner.toLowerCase(), vault ? 400 : null, vault)
      .run();
  await insert("old-1", legacyOwner, null);
  await insert("old-2", legacyOwner, null);
  await insert("new", legacyOwner, otherVault.toLowerCase());
  await insert("stray", "0x1111111111111111111111111111111111111111", null);
  const platform = parsePlatformManifest(
    {
      chainId: 400,
      registrySets: [],
      legacy: {
        vault: legacyVault,
        owner: legacyOwner,
        runtimeHash: `0x${"aa".repeat(32)}`,
        createdBlock: 1,
        createdTx: `0x${"bb".repeat(32)}`,
      },
    },
    400,
  );
  assert.deepEqual(await backfillOperationScope(db, platform), {
    updated: 2,
    withoutVault: 1,
  });
  const rows = (
    await db
      .prepare(
        "SELECT operation_id, vault_address FROM payment_operations ORDER BY operation_id",
      )
      .all()
  ).results;
  assert.deepEqual(
    rows.map((r) => [r.operation_id, r.vault_address]),
    [
      ["new", otherVault.toLowerCase()],
      ["old-1", legacyVault.toLowerCase()],
      ["old-2", legacyVault.toLowerCase()],
      ["stray", null],
    ],
  );
  assert.deepEqual(await backfillOperationScope(db, platform), {
    updated: 0,
    withoutVault: 1,
  });
});
