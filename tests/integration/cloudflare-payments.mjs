import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";
import { toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { d1OwnerDatabase } from "../../web/server/owner-state.mjs";
import {
  postCloudflarePayment,
  getCloudflarePayment,
} from "../../web/server/payments/cloudflare-owner-route.mjs";
import signerWorker from "../../web/cloudflare/payment-signer-worker.mjs";
import relayerWorker from "../../web/cloudflare/payment-relayer-worker.mjs";

export async function exerciseCloudflarePayments({
  client,
  address,
  chain,
  owner,
  agent,
  vendor,
  payeeId,
  deployment,
}) {
  const sqlite = new DatabaseSync(":memory:");
  try {
    for (const file of [
      "0001_identity.sql",
      "0003_payment_operations.sql",
      "0004_owner_settings.sql",
    ])
      sqlite.exec(
        await readFile(
          new URL(`../../web/migrations/${file}`, import.meta.url),
          "utf8",
        ),
      );
    const d1 = {
      prepare(sql) {
        return {
          bind(...args) {
            return {
              async first() {
                return sqlite.prepare(sql).get(...args) || null;
              },
              async run() {
                return {
                  meta: {
                    changes: Number(sqlite.prepare(sql).run(...args).changes),
                  },
                };
              },
            };
          },
        };
      },
      async batch(statements) {
        sqlite.exec("BEGIN");
        try {
          const result = [];
          for (const item of statements) result.push(await item.run());
          sqlite.exec("COMMIT");
          return result;
        } catch (error) {
          sqlite.exec("ROLLBACK");
          throw error;
        }
      },
    };
    const relayerKey = `0x${"6".repeat(64)}`;
    const relayer = privateKeyToAccount(relayerKey);
    await client.request({
      method: "anvil_setBalance",
      params: [relayer.address, toHex(10n ** 20n)],
    });
    const session = "s".repeat(43);
    sqlite
      .prepare(
        "INSERT INTO owner_sessions (token_hash,address,expires_at,challenge_id,verified_at) VALUES (?,?,?,?,?)",
      )
      .run(
        createHash("sha256").update(session).digest("hex"),
        owner.address,
        Date.now() + 60000,
        "challenge",
        Date.now(),
      );
    const signerToken = "a".repeat(48),
      relayerToken = "b".repeat(48);
    const common = {
      GUARDIAN_IDENTITY_DB: d1,
      EXPECTED_EVM_CHAIN_ID: String(chain.id),
      EVM_RPC_URL: address,
      GUARDIAN_EXPECTED_OWNER: owner.address,
      GUARDIAN_DEPLOYMENT_JSON: JSON.stringify(deployment),
      GUARDIAN_AGENT_ID: "1",
      GUARDIAN_PAYMENT_MAX_BASE_UNITS: "150",
    };
    const signerEnv = {
      ...common,
      GUARDIAN_AGENT_PRIVATE_KEY: `0x${"4".repeat(64)}`,
      GUARDIAN_SIGNER_SERVICE_TOKEN: signerToken,
    };
    const relayerEnv = {
      ...common,
      GUARDIAN_RELAYER_PRIVATE_KEY: relayerKey,
      GUARDIAN_RELAYER_GAS_LIMIT: "1000000",
      GUARDIAN_RELAYER_SERVICE_TOKEN: relayerToken,
    };
    assert.equal(
      privateKeyToAccount(signerEnv.GUARDIAN_AGENT_PRIVATE_KEY).address,
      agent.address,
    );
    const state = {
      db: d1OwnerDatabase(d1),
      env: {
        ...common,
        GUARDIAN_SIGNER_SERVICE_TOKEN: signerToken,
        GUARDIAN_RELAYER_SERVICE_TOKEN: relayerToken,
        GUARDIAN_SIGNER: {
          fetch: (url, init) =>
            signerWorker.fetch(new Request(url, init), signerEnv),
        },
        GUARDIAN_RELAYER: {
          fetch: (url, init) =>
            relayerWorker.fetch(new Request(url, init), relayerEnv),
        },
      },
    };
    const config = {
      origin: "https://guardian.test",
      rpcUrl: address,
      chainId: chain.id,
      confirmations: 1,
    };
    const headers = {
      host: "guardian.test",
      origin: config.origin,
      cookie: `guardian_session=${session}`,
      "content-type": "application/json",
    };
    const operationId = randomUUID();
    const body = JSON.stringify({
      operationId,
      payeeId,
      proposedRecipient: vendor.address,
      amount: "0.000000000000000001",
      purpose: "Cloudflare integration",
    });
    const request = () =>
      new Request(`${config.origin}/api/owner/payment-operations`, {
        method: "POST",
        headers,
        body,
      });
    const response = await postCloudflarePayment(request(), state, config);
    const submitted = await response.json();
    assert.equal(response.status, 200, JSON.stringify(submitted));
    assert.ok(submitted.transactionHash, JSON.stringify(submitted));
    const retry = await postCloudflarePayment(request(), state, config);
    assert.equal(
      (await retry.json()).transactionHash,
      submitted.transactionHash,
    );
    const status = await getCloudflarePayment(
      new Request(
        `${config.origin}/api/owner/payment-operations?operationId=${operationId}`,
        { headers },
      ),
      state,
      config,
    );
    const result = await status.json();
    assert.equal(result.status, "confirmed-executed", JSON.stringify(result));
    assert.equal(
      await client.getBalance({ address: vendor.address, blockTag: "latest" }),
      101n,
    );

    await client.request({
      method: "anvil_setBalance",
      params: [relayer.address, toHex(0n)],
    });
    const insufficientGasOperationId = randomUUID();
    const insufficientGasResponse = await postCloudflarePayment(
      new Request(`${config.origin}/api/owner/payment-operations`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          operationId: insufficientGasOperationId,
          payeeId,
          proposedRecipient: vendor.address,
          amount: "0.000000000000000001",
          purpose: "Insufficient gas test",
        }),
      }),
      state,
      config,
    );
    assert.equal(insufficientGasResponse.status, 400);
    const insufficientGas = sqlite
      .prepare(
        "SELECT status,signature,relayer_nonce,signed_raw_tx FROM payment_operations WHERE operation_id=? AND owner_address=?",
      )
      .get(insufficientGasOperationId, owner.address.toLowerCase());
    assert.equal(insufficientGas.status, "signed");
    assert.ok(insufficientGas.signature);
    assert.equal(insufficientGas.relayer_nonce, null);
    assert.equal(insufficientGas.signed_raw_tx, null);
    assert.equal(await client.getBalance({ address: vendor.address }), 101n);
  } finally {
    sqlite.close();
  }
}
