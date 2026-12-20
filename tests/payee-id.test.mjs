import assert from "node:assert/strict";
import test from "node:test";
import { keccak256, stringToHex } from "viem";
import { toPayeeId } from "../web/app/owner/payee-id.mjs";

test("a supplier name maps to the same payee ID as registration, whatever its case", () => {
  // Registration hashes the trimmed, lowercased name.
  const registered = keccak256(stringToHex("northwind_tools"));
  assert.equal(toPayeeId("northwind_tools"), registered);
  assert.equal(toPayeeId("Northwind_Tools"), registered);
  assert.equal(toPayeeId("  NORTHWIND_TOOLS "), registered);
});

test("a 32-byte payee ID and an empty value are kept as they are", () => {
  const id = keccak256(stringToHex("northwind_tools"));
  assert.equal(toPayeeId(id), id);
  assert.equal(toPayeeId(""), "");
  assert.equal(toPayeeId(null), "");
});
