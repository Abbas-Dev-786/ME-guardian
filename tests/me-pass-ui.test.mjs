import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_POLL_FAILURES,
  canStart,
  compareHint,
  hintExpired,
  initialState,
  intervalMs,
  liveMessage,
  parseLaunch,
  parseStartResponse,
  parseStatusResponse,
  reduce,
  resumePath,
  shouldPoll,
  signatureRequiredMessage,
  statuses,
} from "../web/app/owner/me-pass-logic.mjs";
import { evmToMeAddress } from "../web/shared/me-address.mjs";

const ADDR = "0x52908400098527886E0F7030069857D2E4169EE7";
const OTHER = "0xde709f2102306220921060314715629080e2fb77";
const future = new Date(Date.now() + 600000).toISOString();
const startBody = {
  state: "pending",
  launch: { kind: "fixture", value: null, instructions: "Use the fixture." },
  expiresAt: future,
  intervalSeconds: 2,
};
const authBody = {
  state: "authorized",
  address: ADDR,
  meAddress: evmToMeAddress(ADDR),
  expiresAt: future,
};

function waiting() {
  let s = reduce(initialState, { type: "start" });
  s = reduce(s, { type: "started", status: 200, body: startBody });
  return s;
}
const poll = (s, status, body, now) =>
  reduce(s, { type: "polled", status, body, now });

test("resume path allowlist", () => {
  assert.equal(resumePath("/owner"), "/owner");
  assert.equal(resumePath("/connect/mcp"), "/connect/mcp");
  assert.equal(resumePath("/connect/mcp/"), "/connect/mcp");
  assert.equal(resumePath("/connect/mcp?code=ABCD"), "/connect/mcp");
  for (const bad of ["/", "/owner/x", "//evil.com", "https://x/owner", null, 5])
    assert.equal(resumePath(bad), null);
});

test("interval is clamped and defaults on bad input", () => {
  assert.equal(intervalMs(2), 2000);
  assert.equal(intervalMs(0), 3000);
  assert.equal(intervalMs("x"), 3000);
  assert.equal(intervalMs(0.1), 1000);
  assert.equal(intervalMs(9999), 30000);
});

test("launch: https link only, code and fixture show text, nothing invented", () => {
  const ins = "Do this";
  assert.equal(
    parseLaunch({
      kind: "link",
      value: "https://a.example/x",
      instructions: ins,
    }).kind,
    "link",
  );
  for (const value of [
    "http://a.example",
    "javascript:alert(1)",
    "me://x",
    "",
    null,
    "https://u:p@a.example",
  ])
    assert.equal(parseLaunch({ kind: "link", value, instructions: ins }), null);
  assert.equal(
    parseLaunch({ kind: "code", value: "123", instructions: ins }).value,
    "123",
  );
  assert.equal(
    parseLaunch({ kind: "code", value: null, instructions: ins }),
    null,
  );
  // fixture never carries a value to render as a link
  assert.equal(
    parseLaunch({ kind: "fixture", value: "https://x", instructions: ins })
      .value,
    null,
  );
  assert.equal(
    parseLaunch({ kind: "qr", value: "x", instructions: ins }),
    null,
  );
  assert.equal(parseLaunch({ kind: "code", value: "1" }), null);
  assert.equal(parseLaunch(null), null);
});

test("unavailable: 404 me_pass_unavailable", () => {
  let s = reduce(initialState, { type: "start" });
  s = reduce(s, {
    type: "started",
    status: 404,
    body: { code: "me_pass_unavailable" },
  });
  assert.equal(s.phase, "unavailable");
  assert.equal(shouldPoll(s), false);
  assert.equal(parseStartResponse(404, {}).reason, "failed");
});

test("malformed start responses fail", () => {
  for (const [status, body] of [
    [500, startBody],
    [200, null],
    [200, "x"],
    [200, { ...startBody, state: "authorized" }],
    [
      200,
      {
        ...startBody,
        launch: { kind: "link", value: "http://x", instructions: "i" },
      },
    ],
    [200, { ...startBody, expiresAt: "nope" }],
    [200, { ...startBody, launch: undefined }],
  ]) {
    let s = reduce(initialState, { type: "start" });
    s = reduce(s, { type: "started", status, body });
    assert.equal(s.phase, "failed");
  }
  let s = reduce(initialState, { type: "start" });
  assert.equal(reduce(s, { type: "startFailed" }).phase, "failed");
});

test("success: authorized stores validated hint and stops polling", () => {
  const w = waiting();
  assert.equal(w.phase, "waiting");
  assert.equal(w.intervalMs, 2000);
  assert.equal(shouldPoll(w), true);
  const pending = poll(w, 200, { state: "pending", expiresAt: future });
  assert.equal(pending.phase, "waiting");
  const done = poll(pending, 200, authBody);
  assert.equal(done.phase, "authorized");
  assert.equal(done.hint.address, ADDR.toLowerCase());
  assert.equal(done.hint.meAddress, evmToMeAddress(ADDR));
  assert.equal(shouldPoll(done), false);
});

test("hint accepts only an me1 address too, rejects inconsistent or bad ones", () => {
  const me = evmToMeAddress(ADDR);
  assert.equal(
    parseStatusResponse(200, {
      state: "authorized",
      meAddress: me,
      expiresAt: future,
    }).ok,
    true,
  );
  for (const extra of [
    { address: OTHER, meAddress: me },
    { address: "0x123" },
    { meAddress: "me1bad" },
    {},
    { address: 5 },
  ])
    assert.equal(
      parseStatusResponse(200, {
        state: "authorized",
        expiresAt: future,
        ...extra,
      }).ok,
      false,
    );
});

test("terminal server states stop polling", () => {
  for (const state of ["cancelled", "expired", "failed"]) {
    const s = poll(waiting(), 200, { state, expiresAt: future });
    assert.equal(s.phase, state);
    assert.equal(shouldPoll(s), false);
    assert.equal(canStart(s), true);
  }
});

test("malformed status responses count as failures and eventually stop", () => {
  let s = waiting();
  for (let i = 0; i < MAX_POLL_FAILURES - 1; i++) {
    s = poll(s, 200, { state: "weird" });
    assert.equal(s.phase, "waiting");
  }
  assert.equal(poll(s, 200, "garbage").phase, "failed");
  // a good response resets the failure count
  const mid = poll(poll(waiting(), 500, null), 200, {
    state: "pending",
    expiresAt: future,
  });
  assert.equal(mid.failures, 0);
  // network errors
  let n = waiting();
  for (let i = 0; i < MAX_POLL_FAILURES; i++)
    n = reduce(n, { type: "pollError" });
  assert.equal(n.phase, "failed");
  // authorized with no valid account is a failure, not a hint
  assert.equal(
    poll(waiting(), 200, { state: "authorized", expiresAt: future }).failures,
    1,
  );
});

test("polling stops when the local attempt expiry has passed", () => {
  const s = poll(
    waiting(),
    200,
    { state: "pending", expiresAt: future },
    Date.now() + 10 * 60000 + 5000,
  );
  assert.equal(s.phase, "expired");
});

test("duplicate start is prevented while starting, waiting or authorized", () => {
  const starting = reduce(initialState, { type: "start" });
  assert.equal(canStart(starting), false);
  assert.equal(reduce(starting, { type: "start" }), starting);
  const w = waiting();
  assert.equal(reduce(w, { type: "start" }), w);
  const a = poll(w, 200, authBody);
  assert.equal(reduce(a, { type: "start" }), a);
});

test("late responses after cancel, unmount or terminal state are ignored", () => {
  const w = waiting();
  const cancelled = reduce(w, { type: "cancel" });
  assert.equal(cancelled.phase, "cancelled");
  assert.equal(poll(cancelled, 200, authBody), cancelled);
  assert.equal(
    reduce(cancelled, { type: "started", status: 200, body: startBody }),
    cancelled,
  );
  const gone = reduce(w, { type: "unmount" });
  assert.deepEqual(gone, initialState);
  assert.equal(poll(gone, 200, authBody), gone);
  assert.equal(reduce(w, { type: "bogus" }), w);
});

test("cancel from starting and authorized; restart is allowed afterwards", () => {
  assert.equal(
    reduce(reduce(initialState, { type: "start" }), { type: "cancel" }).phase,
    "cancelled",
  );
  const a = poll(waiting(), 200, authBody);
  const c = reduce(a, { type: "cancel" });
  assert.equal(c.hint, null);
  assert.equal(canStart(c), true);
  assert.equal(reduce(initialState, { type: "cancel" }), initialState);
});

test("skip keeps the wallet path open and does not touch an active attempt", () => {
  const skipped = reduce(initialState, { type: "skip" });
  assert.equal(skipped.phase, "skipped");
  assert.equal(canStart(skipped), true);
  const w = waiting();
  assert.equal(reduce(w, { type: "skip" }), w);
});

test("hint expiry drops only the hint", () => {
  const a = poll(waiting(), 200, {
    ...authBody,
    expiresAt: new Date(1000).toISOString(),
  });
  assert.equal(hintExpired(a, 500), false);
  assert.equal(hintExpired(a, 2000), true);
  const e = reduce(a, { type: "hintExpired" });
  assert.equal(e.phase, "expired");
  assert.equal(e.hint, null);
  assert.equal(
    statuses({ state: e, walletAddress: ADDR }).comparison,
    "no-hint",
  );
  assert.equal(reduce(waiting(), { type: "hintExpired" }).phase, "waiting");
});

test("hint vs wallet: match is case-insensitive, mismatch detected", () => {
  const hint = poll(waiting(), 200, authBody).hint;
  assert.equal(compareHint(hint, ADDR), "match");
  assert.equal(compareHint(hint, ADDR.toLowerCase()), "match");
  assert.equal(compareHint(hint, OTHER), "mismatch");
  assert.equal(compareHint(hint, ""), "no-wallet");
  assert.equal(compareHint(hint, "0x12"), "invalid");
  assert.equal(compareHint(null, ADDR), "no-hint");
  // me1-only hint
  const meOnly = parseStatusResponse(200, {
    state: "authorized",
    meAddress: evmToMeAddress(ADDR).toUpperCase(),
    expiresAt: future,
  }).hint;
  assert.equal(compareHint(meOnly, ADDR), "match");
  assert.equal(compareHint(meOnly, OTHER), "mismatch");
});

test("three statuses stay separate; a match never claims ownership", () => {
  const a = poll(waiting(), 200, authBody);
  const before = statuses({ state: a, walletAddress: "", association: null });
  assert.match(before.account, /hint only/);
  assert.equal(before.wallet, "Not connected");
  assert.equal(before.association, "Not checked");
  const after = statuses({
    state: a,
    walletAddress: ADDR,
    association: { status: "missing" },
  });
  assert.equal(after.comparison, "match");
  assert.equal(after.association, "Not confirmed");
  assert.equal(
    statuses({ state: a, walletAddress: OTHER }).comparison,
    "mismatch",
  );
  assert.equal(
    statuses({
      state: a,
      walletAddress: ADDR,
      association: { status: "associated" },
    }).association,
    "Checked by Guardian",
  );
});

test("messages for waiting, cancel, timeout, found, mismatch, signature", () => {
  assert.match(liveMessage(waiting()), /Waiting/);
  assert.match(liveMessage({ phase: "cancelled" }), /cancelled/);
  assert.match(liveMessage({ phase: "expired" }), /timed out/);
  assert.match(
    liveMessage({ phase: "authorized" }, "no-wallet"),
    /account found/i,
  );
  assert.match(
    liveMessage({ phase: "authorized" }, "mismatch"),
    /does not match/,
  );
  assert.match(
    liveMessage({ phase: "authorized" }, "match"),
    /still needs your wallet signature/,
  );
  assert.equal(liveMessage(initialState), "");
  const a = poll(waiting(), 200, authBody);
  assert.match(signatureRequiredMessage(a, false), /Signature required/);
  assert.equal(signatureRequiredMessage(a, true), "");
  assert.equal(signatureRequiredMessage(initialState, false), "");
});
