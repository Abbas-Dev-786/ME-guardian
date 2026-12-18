import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  getAddress,
  keccak256,
  recoverTypedDataAddress,
  stringToHex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createArenaIdentityWorker } from "../web/cloudflare/arena-identity-worker.mjs";
import { ARENA_ISSUER_ID } from "../web/server/arena/claim-issuer.mjs";
import {
  arenaClaimFromService,
  arenaIssuerFromService,
} from "../web/server/arena/identity-service.mjs";
import { claimTypes, ME_ID_PRESENT } from "../web/shared/typed-data.mjs";

const owner = "0x4110B283ff6B1be31c48FcaB84F47512Ed7ab554";
const registry = "0x9A15d65B9d0c0C067022c18aD4766eAa20Bb6e04";
const token = "t".repeat(40);
const issuerKey = generatePrivateKey();
const issuer = privateKeyToAccount(issuerKey);
const chainNow = 1_800_000_000n;

function workerEnv(overrides = {}) {
  return {
    EXPECTED_EVM_CHAIN_ID: "400",
    EVM_RPC_URL: "https://rpc.invalid",
    GUARDIAN_EXPECTED_OWNER: owner,
    GUARDIAN_ARENA_ISSUER_ADDRESS: issuer.address,
    GUARDIAN_ARENA_ISSUER_PRIVATE_KEY: issuerKey,
    GUARDIAN_ARENA_IDENTITY_SERVICE_TOKEN: token,
    GUARDIAN_ARENA_DEPLOYMENT_JSON: JSON.stringify({
      chainId: 400,
      owner,
      identityRegistry: registry,
    }),
    ...overrides,
  };
}

// A chain that reports chain 400, a fixed latest block time and a registered
// arena issuer. `seen` records every registry read.
function fakeChain({
  chainId = 400,
  registered = issuer.address,
  epoch = 1n,
} = {}) {
  const seen = [];
  return {
    seen,
    client: {
      getChainId: async () => chainId,
      getBlock: async () => ({ timestamp: chainNow }),
      readContract: async (call) => {
        seen.push(call);
        assert.equal(call.functionName, "issuers");
        assert.equal(call.args[0], ARENA_ISSUER_ID);
        return [registered, epoch];
      },
    },
  };
}

function setup({ env = workerEnv(), chain = fakeChain() } = {}) {
  const worker = createArenaIdentityWorker({ clientFor: () => chain.client });
  const service = { fetch: (request) => worker.fetch(request, env) };
  const appEnv = {
    GUARDIAN_ARENA_IDENTITY: service,
    GUARDIAN_ARENA_IDENTITY_SERVICE_TOKEN: token,
    GUARDIAN_ARENA_ISSUER_ADDRESS: issuer.address,
  };
  return { worker, env, chain, appEnv };
}

const goodInput = (overrides = {}) => ({
  owner,
  identityRegistry: registry,
  evidenceDigest: keccak256(stringToHex("evidence")),
  checkedAt: String(chainNow - 30n),
  ...overrides,
});

test("the arena identity Worker signs a claim the registry will accept", async () => {
  const { appEnv, chain } = setup();
  assert.equal(await arenaIssuerFromService(appEnv), issuer.address);
  const { claim, signature, issuerAddress } = await arenaClaimFromService(
    appEnv,
    goodInput(),
  );
  assert.equal(issuerAddress, issuer.address);
  assert.equal(claim.owner, owner);
  assert.equal(claim.claimType, ME_ID_PRESENT);
  assert.equal(claim.issuerId, ARENA_ISSUER_ID);
  assert.equal(claim.epoch, "1");
  assert.equal(claim.issuedAt, String(chainNow));
  assert.equal(BigInt(claim.expiresAt) - BigInt(claim.checkedAt), 3600n);
  assert.equal(getAddress(chain.seen[0].address), registry);
  const message = Object.fromEntries(
    Object.entries(claim).map(([key, value]) => [
      key,
      ["epoch", "checkedAt", "issuedAt", "expiresAt", "nonce"].includes(key)
        ? BigInt(value)
        : value,
    ]),
  );
  const signer = await recoverTypedDataAddress({
    domain: {
      name: "GuardianIdentityAttestation",
      version: "1",
      chainId: 400,
      verifyingContract: registry,
    },
    types: claimTypes,
    primaryType: "Claim",
    message,
    signature,
  });
  assert.equal(signer, issuer.address);
  // Every claim has its own nonce.
  const again = await arenaClaimFromService(appEnv, goodInput());
  assert.notEqual(again.claim.nonce, claim.nonce);
});

test("the arena identity Worker refuses what it can check itself", async () => {
  const { appEnv } = setup();
  for (const [input, message] of [
    [goodInput({ owner: issuer.address }), /arena owner/],
    [
      goodInput({
        identityRegistry: "0x0000000000000000000000000000000000000001",
      }),
      /arena identity registry/,
    ],
    [goodInput({ evidenceDigest: "0x1234" }), /incomplete/],
    [goodInput({ checkedAt: "abc" }), /incomplete/],
    [goodInput({ checkedAt: String(chainNow - 301n) }), /too old/],
    [goodInput({ checkedAt: String(chainNow + 61n) }), /too old/],
  ])
    await assert.rejects(arenaClaimFromService(appEnv, input), (error) => {
      assert.equal(error.status, 409);
      assert.match(error.message, message);
      return true;
    });

  const stranger = privateKeyToAccount(generatePrivateKey()).address;
  const unregistered = setup({ chain: fakeChain({ registered: stranger }) });
  await assert.rejects(
    arenaClaimFromService(unregistered.appEnv, goodInput()),
    /does not match the chain/,
  );
  const wrongChain = setup({ chain: fakeChain({ chainId: 1 }) });
  await assert.rejects(
    arenaClaimFromService(wrongChain.appEnv, goodInput()),
    (error) => error.status === 503,
  );
});

test("the arena identity Worker fails closed on bad configuration or credentials", async () => {
  const otherKey = generatePrivateKey();
  const mismatched = setup({
    env: workerEnv({ GUARDIAN_ARENA_ISSUER_PRIVATE_KEY: otherKey }),
  });
  await assert.rejects(
    arenaIssuerFromService(mismatched.appEnv),
    (error) => error.status === 503,
  );
  const missing = setup({
    env: workerEnv({ GUARDIAN_ARENA_ISSUER_PRIVATE_KEY: undefined }),
  });
  await assert.rejects(
    arenaClaimFromService(missing.appEnv, goodInput()),
    (error) => error.status === 503,
  );

  const { worker, env } = setup();
  const call = (headers, path = "/issuer", method = "GET") =>
    worker.fetch(
      new Request(`https://arena-identity.internal${path}`, {
        method,
        headers,
      }),
      env,
    );
  assert.equal((await call({})).status, 401);
  assert.equal(
    (await call({ authorization: `Bearer ${"x".repeat(40)}` })).status,
    401,
  );
  assert.equal(
    (await call({ authorization: `Bearer ${token}` }, "/other")).status,
    404,
  );
  const issuerResponse = await call({ authorization: `Bearer ${token}` });
  assert.equal(issuerResponse.status, 200);
  assert.deepEqual(await issuerResponse.json(), {
    issuerAddress: issuer.address,
  });

  // The app refuses a Worker that signs with an address other than its own config.
  const { appEnv } = setup();
  await assert.rejects(
    arenaIssuerFromService({
      ...appEnv,
      GUARDIAN_ARENA_ISSUER_ADDRESS: privateKeyToAccount(otherKey).address,
    }),
    /mismatch/,
  );
  await assert.rejects(
    arenaIssuerFromService({
      ...appEnv,
      GUARDIAN_ARENA_IDENTITY_SERVICE_TOKEN: "",
    }),
    /unavailable/,
  );
});

async function sourceFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await sourceFiles(path)));
    else if (/\.(?:m?js|jsx|ts|tsx)$/.test(entry.name)) files.push(path);
  }
  return files;
}

test("no web app route or page reads an issuer private key", async () => {
  const offenders = [];
  for (const file of await sourceFiles("web/app"))
    if (/ISSUER_PRIVATE_KEY/.test(await readFile(file, "utf8")))
      offenders.push(file);
  assert.deepEqual(offenders, []);
  const config = await readFile("web/wrangler.jsonc", "utf8");
  assert.match(config, /"binding": "GUARDIAN_ARENA_IDENTITY"/);
  assert.doesNotMatch(config, /ISSUER_PRIVATE_KEY/);
});
