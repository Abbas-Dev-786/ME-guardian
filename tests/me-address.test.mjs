import assert from "node:assert/strict";
import test from "node:test";
import { evmToMeAddress } from "../web/shared/me-address.mjs";

test("converts an EVM address to the same me1 address the ME SDK returns", () => {
  assert.equal(
    evmToMeAddress("0x52908400098527886E0F7030069857D2E4169EE7"),
    "me122gggqqfs5ncsms0wqcqdxzh6tjpd8h8m9tn5v",
  );
});

test("rejects input that is not an EVM address", () => {
  assert.throws(() => evmToMeAddress("0x1234"), /EVM address/);
  assert.throws(() => evmToMeAddress("me1abc"), /EVM address/);
});
