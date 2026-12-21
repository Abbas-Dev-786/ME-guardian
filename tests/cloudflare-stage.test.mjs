import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  allowedSource,
  cleanBuildEnvironment,
  assertEmptyCompiledEnvironment,
} from "../scripts/cloudflare-stage.mjs";

test("staging does not probe the production verification canaries", async (t) => {
  const stage = await mkdtemp(join(tmpdir(), "guardian-cloudflare-stage-"));
  t.after(() => rm(stage, { recursive: true, force: true }));
  await mkdir(join(stage, "web", "cloudflare"), { recursive: true });
  for (const file of [
    "web/wrangler.jsonc",
    "web/cloudflare/identity-wrangler.jsonc",
    "web/cloudflare/payment-signer-wrangler.jsonc",
    "web/cloudflare/payment-relayer-wrangler.jsonc",
    "web/cloudflare/payment-jobs-wrangler.jsonc",
    "web/cloudflare/ops-wrangler.jsonc",
  ])
    await copyFile(file, join(stage, file));
  await promisify(execFile)(process.execPath, [
    "scripts/prepare-cloudflare-staging.mjs",
    stage,
    "11111111-1111-4111-8111-111111111111",
    "22222222-2222-4222-8222-222222222222",
  ]);
  const config = JSON.parse(
    await readFile(join(stage, "web/cloudflare/ops-wrangler.jsonc"), "utf8"),
  );
  assert.equal(config.vars.GUARDIAN_ALERT_LABEL, "Guardian staging");
  assert.equal(config.vars.GUARDIAN_VERIFY_ORIGIN, undefined);
  assert.equal(config.vars.GUARDIAN_VERIFY_HEALTH_TX, undefined);
  assert.equal(config.vars.GUARDIAN_VERIFY_HEALTH_VAULT, undefined);
});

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
