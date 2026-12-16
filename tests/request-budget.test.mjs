import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { consumeBudget } from "../web/server/identity/lookup-budget.mjs";
import { openTestD1 } from "./helpers/d1.mjs";

const key = (prefix, ip) =>
  `${prefix}:${createHash("sha256").update(ip).digest("hex")}`;

test("public endpoints limit each client per minute without affecting others", async (t) => {
  const { db } = await openTestD1(t, { only: ["0016_tenant_limits.sql"] });
  const now = Date.UTC(2026, 11, 16, 12, 0, 30);
  for (let i = 0; i < 3; i++)
    assert.equal(
      await consumeBudget(db, key("agent-ip", "1.1.1.1"), now, 3),
      true,
    );
  assert.equal(
    await consumeBudget(db, key("agent-ip", "1.1.1.1"), now, 3),
    false,
  );
  assert.equal(
    await consumeBudget(db, key("agent-ip", "2.2.2.2"), now, 3),
    true,
  );
  assert.equal(
    await consumeBudget(db, key("verify-ip", "1.1.1.1"), now, 3),
    true,
  );
  assert.equal(
    await consumeBudget(db, key("agent-ip", "1.1.1.1"), now + 60_000, 3),
    true,
    "next minute",
  );
  await assert.rejects(
    consumeBudget(db, "0x1111111111111111111111111111111111111111", now),
    /Invalid budget key/,
  );
});
