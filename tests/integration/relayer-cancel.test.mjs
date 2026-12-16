import assert from "node:assert/strict";
import test from "node:test";
import { keccak256, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { cancelStuckRelays } from "../../web/server/payments/relayer-cancel.mjs";
import { account, fund, startAnvil } from "../helpers/anvil.mjs";
import { openTestD1 } from "../helpers/d1.mjs";

const relayerKey = `0x${"07".repeat(32)}`;
const relayer = privateKeyToAccount(relayerKey);

// A relayed operation whose signed transaction was never mined, with an
// intent deadline that has already passed.
async function stuckOperation(db, client, id) {
  const nonce = await client.getTransactionCount({
    address: relayer.address,
    blockTag: "latest",
  });
  const fees = await client.estimateFeesPerGas();
  const raw = await relayer.signTransaction({
    chainId: 31337,
    to: account("c").address,
    value: 1n,
    gas: 21000n,
    nonce,
    type: "eip1559",
    maxFeePerGas: fees.maxFeePerGas,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
  });
  await db
    .prepare(
      "INSERT INTO payment_operations (operation_id,owner_address,payload_hash,status,created_at,updated_at,request_hash,intent_json,relayer_address,relayer_nonce,signed_raw_tx,tx_hash,chain_id,vault_address) " +
        "VALUES (?,?,?,'submitted',0,0,?,?,?,?,?,?,31337,?)",
    )
    .bind(
      id,
      account("2").address.toLowerCase(),
      "h",
      keccak256(toHex(id)),
      JSON.stringify({ deadline: "1" }),
      relayer.address.toLowerCase(),
      String(nonce),
      raw,
      keccak256(raw),
      account("3").address.toLowerCase(),
    )
    .run();
  return { raw, hash: keccak256(raw), nonce };
}

const status = async (db, id) =>
  (
    await db
      .prepare("SELECT status FROM payment_operations WHERE operation_id=?")
      .bind(id)
      .first()
  ).status;

test(
  "cancellation: the original mined first, and a lost cancellation is sent again",
  { timeout: 120000 },
  async (t) => {
    const anvil = await startAnvil(t);
    const { client } = anvil;
    await fund(client, [relayer]);
    const { db } = await openTestD1(t);
    const env = {
      GUARDIAN_IDENTITY_DB: db,
      GUARDIAN_RELAYER_PRIVATE_KEY: relayerKey,
      EXPECTED_EVM_CHAIN_ID: "31337",
      EVM_RPC_URL: anvil.url,
    };
    const run = () => cancelStuckRelays(env, { client });
    await client.request({ method: "evm_setAutomine", params: [false] });

    // Race: Guardian records and broadcasts a cancellation, but the original
    // transaction is the one that gets mined.
    const race = await stuckOperation(db, client, "race");
    const first = await run();
    assert.equal(first.cancelled.length, 1);
    assert.equal(await status(db, "race"), "cancelling");
    await client.request({
      method: "anvil_dropTransaction",
      params: [first.cancelled[0].cancellation],
    });
    await client.request({
      method: "eth_sendRawTransaction",
      params: [race.raw],
    });
    await client.request({ method: "anvil_mine", params: ["0x1"] });
    assert.equal(
      (await client.getTransactionReceipt({ hash: race.hash })).status,
      "success",
    );
    const settled = await run();
    assert.deepEqual(settled.settled, [
      { operationId: "race", status: "submitted" },
    ]);
    assert.equal(
      await status(db, "race"),
      "submitted",
      "the original's own result is reconciled as usual",
    );

    // Lost broadcast: the cancellation never reaches the pool. The next run
    // sends the stored cancellation again, and then settles it.
    await stuckOperation(db, client, "lost");
    const sent = await run();
    const cancellation = sent.cancelled[0].cancellation;
    await client.request({
      method: "anvil_dropTransaction",
      params: [cancellation],
    });
    assert.equal(
      await client.request({
        method: "eth_getTransactionByHash",
        params: [cancellation],
      }),
      null,
    );
    const resent = await run();
    assert.deepEqual(resent.settled, [], "not settled while unmined");
    assert.notEqual(
      await client.request({
        method: "eth_getTransactionByHash",
        params: [cancellation],
      }),
      null,
      "the stored cancellation is back in the pool",
    );
    await client.request({ method: "anvil_mine", params: ["0x1"] });
    const done = await run();
    assert.deepEqual(done.settled, [
      { operationId: "lost", status: "cancelled" },
    ]);
    assert.equal(await status(db, "lost"), "cancelled");
  },
);
