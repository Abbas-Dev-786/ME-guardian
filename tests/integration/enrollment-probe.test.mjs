import assert from "node:assert/strict";
import test from "node:test";
import { createWalletClient, http, keccak256, stringToHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { enrollWithoutGuardianClaim } from "../../web/shared/enrollment-probe.mjs";
import {
  account,
  deployRegistrySet,
  fund,
  startAnvil,
} from "../helpers/anvil.mjs";

// The /demo enrollment check: a claim not signed by the registered issuer is
// refused with InvalidClaim, and the same claim signed by the issuer would be
// accepted, so the refusal is about who signed it and nothing else.
test("the registry refuses an ME ID claim not signed by Guardian's issuer", async (t) => {
  const anvil = await startAnvil(t);
  const { client } = anvil;
  const [admin, owner] = ["1", "2"].map(account);
  const issuer = privateKeyToAccount(`0x${"09".repeat(32)}`);
  await fund(client, [admin, owner]);
  const set = await deployRegistrySet(anvil, admin);
  const issuerId = keccak256(stringToHex("Guardian Phase 1 testnet attester"));
  const wallet = createWalletClient({
    account: admin,
    chain: anvil.chain,
    transport: http(anvil.url),
  });
  await client.waitForTransactionReceipt({
    hash: await wallet.writeContract({
      address: set.identity,
      abi: set.artifacts.IdentityAttestationRegistry.abi,
      functionName: "rotateIssuer",
      args: [issuerId, issuer.address],
    }),
  });
  const vault = await set.createVault(owner, 1);
  const probe = (signer) =>
    enrollWithoutGuardianClaim({
      client,
      passportRegistry: set.passport,
      identityRegistry: set.identity,
      vault,
      owner: owner.address,
      issuerId,
      ...(signer ? { signer } : {}),
    });

  const refused = await probe();
  assert.equal(refused.refused, true);
  assert.equal(refused.errorName, "InvalidClaim");
  assert.equal(refused.registeredIssuer, issuer.address);
  assert.notEqual(refused.claimSigner, issuer.address);

  const accepted = await probe(issuer);
  assert.equal(accepted.refused, false, JSON.stringify(accepted));
});
