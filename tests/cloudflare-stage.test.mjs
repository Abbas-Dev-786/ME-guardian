import test from "node:test";
import assert from "node:assert/strict";
import {
  allowedSource,
  cleanBuildEnvironment,
  assertEmptyCompiledEnvironment,
} from "../scripts/cloudflare-stage.mjs";

test("staging includes application code and excludes private files and generated data", () => {
  for (const path of [
    "web/app/page.tsx",
    "web/server/new-module.mjs",
    "web/wrangler.jsonc",
    "package-lock.json",
    "scripts/next-with-root-env.mjs",
    "packages/guardian-agent-mcp/package.json",
    "packages/guardian-agent-mcp/src/client.mjs",
  ])
    assert.equal(allowedSource(path), true, path);
  for (const path of [
    "packages/other/index.mjs",
    "packages/guardian-agent-mcp/.env",
    ".env",
    "web/.env.example",
    "web/foo/.env.production",
    "web/.dev.vars",
    "web/.guardian/a",
    "web/db.sqlite",
    "web/db.sqlite-wal",
    "web/.open-next/worker.js",
    "web/.next/a",
    "web/node_modules/a",
    "web/private.pem",
    "web/secret.key",
    "web/../../.env",
  ])
    assert.equal(allowedSource(path), false, path);
});

test("build environment never inherits application or cloud credentials", () => {
  const env = cleanBuildEnvironment({
    PATH: "path",
    SystemRoot: "windows",
    GUARDIAN_PRIVATE_KEY: "secret",
    CLOUDFLARE_API_TOKEN: "secret",
    NEXT_PUBLIC_SECRET: "secret",
    NODE_OPTIONS: "secret",
  });
  assert.equal(env.PATH, "path");
  assert.equal(env.GUARDIAN_PRIVATE_KEY, undefined);
  assert.equal(env.CLOUDFLARE_API_TOKEN, undefined);
  assert.equal(env.NEXT_PUBLIC_SECRET, undefined);
  assert.equal(env.NODE_OPTIONS, undefined);
});

test("generated environment module must contain only the three empty exports", () => {
  assert.doesNotThrow(() =>
    assertEmptyCompiledEnvironment(
      "export const production = {};\nexport const development = {};\nexport const test = {};\n",
    ),
  );
  for (const text of [
    'export const production = {"TOKEN":"secret"};\nexport const development = {};\nexport const test = {};',
    "export const production = {};\nexport const development = {};\nexport const test = {};\nmalicious()",
    "",
  ])
    assert.throws(() => assertEmptyCompiledEnvironment(text));
});
