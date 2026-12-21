import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("web/public/openapi.yaml is a byte-for-byte copy of docs/openapi.yaml", () => {
  const source = readFileSync("docs/openapi.yaml");
  const served = readFileSync("web/public/openapi.yaml");
  assert.ok(
    source.equals(served),
    "copy docs/openapi.yaml to web/public/openapi.yaml",
  );
});
