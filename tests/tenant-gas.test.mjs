import assert from "node:assert/strict";
import test from "node:test";
import {
  reserveTenantGas,
  settleTenantGas,
} from "../web/server/payments/tenant-gas.mjs";
import { openTestD1 } from "./helpers/d1.mjs";

const vault = "0x3333333333333333333333333333333333333333";
const owner = "0x1111111111111111111111111111111111111111";

test("a settled operation gives back the unused part of its gas reservation, once", async (t) => {
  const { db } = await openTestD1(t, {
    only: [
      "0003_payment_operations.sql",
      "0015_operation_scope.sql",
      "0016_tenant_limits.sql",
      "0017_gas_settlement.sql",
    ],
  });
  const now = Date.UTC(2026, 11, 16, 12);
  for (const id of ["a", "b", "c"])
    await db
      .prepare(
        "INSERT INTO payment_operations (operation_id,owner_address,payload_hash,status,created_at,updated_at,chain_id,vault_address,tx_hash) VALUES (?,?,'h','relaying',0,0,400,?,'0x01')",
      )
      .bind(id, owner, vault)
      .run();
  const limits = { tenant: 100n, global: 1000n };
  const reserve = (id, amount) =>
    reserveTenantGas(db, {
      chainId: 400,
      vault,
      operationId: id,
      owner,
      amount,
      limits,
      now,
    });
  assert.equal(await reserve("a", 60n), true);
  assert.equal(await reserve("b", 60n), false, "budget is reserved");
  const settle = () =>
    settleTenantGas(db, {
      chainId: 400,
      operationId: "a",
      owner,
      spentWei: 10n,
    });
  assert.equal(await settle(), true);
  assert.equal(await settle(), false, "settles only once");
  const ledger = await db.prepare("SELECT * FROM tenant_gas_ledger").first();
  assert.equal(ledger.reserved_wei, "0");
  assert.equal(ledger.spent_wei, "10");
  // 10 spent + 60 reserved fits under 100 now; another 60 does not.
  assert.equal(await reserve("b", 60n), true);
  assert.equal(await reserve("c", 60n), false);
  // An operation without a reservation has nothing to settle.
  await db
    .prepare(
      "INSERT INTO payment_operations (operation_id,owner_address,payload_hash,status,created_at,updated_at) VALUES ('d',?,'h','queued',0,0)",
    )
    .bind(owner)
    .run();
  assert.equal(
    await settleTenantGas(db, {
      chainId: 400,
      operationId: "d",
      owner,
      spentWei: 1n,
    }),
    false,
  );
});
