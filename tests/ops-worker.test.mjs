import assert from "node:assert/strict";
import test from "node:test";
import { runOps } from "../web/cloudflare/ops-worker.mjs";
import { openTestD1 } from "./helpers/d1.mjs";

const token = "t".repeat(48);
const binding = (calls, name) => ({
  fetch: async (url, init) => {
    calls.push([name, new URL(url).pathname, init.headers.authorization]);
    return Response.json({ ok: true });
  },
});

test("the ops Worker runs checks and cancellation every time, retention once a day", async (t) => {
  const { db } = await openTestD1(t);
  const calls = [];
  const env = {
    GUARDIAN_IDENTITY_DB: db,
    GUARDIAN_RELAYER: binding(calls, "relayer"),
    GUARDIAN_JOBS: binding(calls, "jobs"),
    GUARDIAN_RELAYER_SERVICE_TOKEN: token,
    GUARDIAN_JOBS_SERVICE_TOKEN: token,
  };
  const regular = await runOps(env, { now: Date.UTC(2026, 11, 16, 12, 10) });
  assert.deepEqual(Object.keys(regular), ["monitor", "cancelStuck"]);
  assert.deepEqual(calls, [["relayer", "/cancel-stuck", `Bearer ${token}`]]);
  calls.length = 0;
  const daily = await runOps(env, { now: Date.UTC(2026, 11, 16, 3, 2) });
  assert.deepEqual(Object.keys(daily), [
    "monitor",
    "cancelStuck",
    "identityRetention",
    "jobsRetention",
  ]);
  assert.deepEqual(
    calls.map((c) => c[1]),
    ["/cancel-stuck", "/retention"],
  );
  assert.equal(daily.identityRetention.sessions, 0);
  // A failing task does not stop the others.
  const broken = await runOps(
    { ...env, GUARDIAN_RELAYER_SERVICE_TOKEN: undefined },
    { now: Date.UTC(2026, 11, 16, 3, 2) },
  );
  assert.ok(broken.cancelStuck.error);
  assert.ok(broken.jobsRetention.ok);
});
