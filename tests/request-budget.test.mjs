import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  consumeBudget,
  consumeMeLookup,
} from "../web/server/identity/lookup-budget.mjs";
import { clientBudgetKey } from "../web/server/client-key.mjs";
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

test("ME ID lookups are capped per wallet per day and for the whole platform", async (t) => {
  const { db } = await openTestD1(t, { only: ["0016_tenant_limits.sql"] });
  const day = Date.UTC(2026, 11, 16);
  const wallet = (n) => `0x${String(n).padStart(40, "0")}`;
  const limits = { perWalletDay: 2, globalDay: 3 };
  // Spread over minutes so only the daily limits apply.
  assert.equal(await consumeMeLookup(db, wallet(1), day, limits), true);
  assert.equal(
    await consumeMeLookup(db, wallet(1), day + 60_000, limits),
    true,
  );
  assert.equal(
    await consumeMeLookup(db, wallet(1), day + 120_000, limits),
    false,
    "wallet daily cap",
  );
  assert.equal(
    await consumeMeLookup(db, wallet(2), day + 180_000, limits),
    true,
  );
  assert.equal(
    await consumeMeLookup(db, wallet(3), day + 240_000, limits),
    false,
    "global daily cap: fresh wallets do not multiply it",
  );
  assert.equal(
    await consumeMeLookup(db, wallet(3), day + 86_400_000, limits),
    true,
    "next day",
  );
});

test("client keys treat every spelling of one IPv6 /64 as one client", () => {
  const key = (ip) =>
    clientBudgetKey(
      new Request("https://x.example", {
        headers: { "cf-connecting-ip": ip },
      }),
      "p",
    );
  // Zero groups in the prefix must not let hosts of one /64 get separate budgets.
  assert.equal(key("2001:db8::1"), key("2001:db8::2"));
  assert.equal(key("2001:db8::a:1"), key("2001:db8::b:1"));
  assert.equal(key("2001:db8:0:0:5:6:7:8"), key("2001:db8::9"));
  assert.equal(key("2001:DB8:1:2::1"), key("2001:db8:1:2:0:0:0:1"));
  assert.equal(key("2001:db8:abcd::1"), key("2001:db8:abcd:0:ffff:ffff::2"));
  assert.notEqual(key("2001:db8::1"), key("2001:db8:0:1::1"));
  assert.notEqual(key("2001:db8::1"), key("2001:db9::1"));
  // An IPv4-mapped address is the IPv4 client.
  assert.equal(key("::ffff:1.2.3.4"), key("1.2.3.4"));
  assert.equal(key("::ffff:102:304"), key("1.2.3.4"));
  // Text that is not an address only shares a budget with itself.
  assert.notEqual(key("zz::1"), key("zz::2"));
  assert.notEqual(key("1:2:3:4:5:6:7:8:9"), key("1:2:3:4:5:6:7:8:a"));
  assert.notEqual(key("::1::2"), key("::1::3"));
});

test("client keys group an IPv6 /64 and keep IPv4 addresses apart", () => {
  const request = (ip) =>
    new Request("https://x.example", { headers: { "cf-connecting-ip": ip } });
  assert.equal(
    clientBudgetKey(request("2001:db8:1:2:aaaa::1"), "p"),
    clientBudgetKey(request("2001:db8:1:2:bbbb::9"), "p"),
  );
  assert.notEqual(
    clientBudgetKey(request("2001:db8:1:2::1"), "p"),
    clientBudgetKey(request("2001:db8:1:3::1"), "p"),
  );
  assert.notEqual(
    clientBudgetKey(request("1.1.1.1"), "p"),
    clientBudgetKey(request("1.1.1.2"), "p"),
  );
});
