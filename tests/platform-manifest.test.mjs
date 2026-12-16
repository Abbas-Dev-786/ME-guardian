import assert from "node:assert/strict";
import test from "node:test";
import { parsePlatformManifest } from "../web/server/vaults/platform.mjs";

const address = (n) => `0x${n.repeat(40)}`;
const hash = (n) => `0x${n.repeat(64)}`;
const valid = () => ({
  chainId: 400,
  registrySets: [
    {
      id: "set-1",
      identityRegistry: address("1"),
      passportRegistry: address("2"),
      factory: {
        address: address("3"),
        runtimeHash: hash("a"),
        vaultCreationCodeHash: hash("b"),
        deployBlock: 10,
      },
    },
  ],
});

test("platform manifest accepts a complete manifest and normalises addresses", () => {
  const manifest = parsePlatformManifest(JSON.stringify(valid()), 400);
  assert.equal(manifest.registrySets[0].factory.deployBlock, 10);
  assert.equal(manifest.legacy, null);
});

test("platform manifest rejects the wrong chain, bad fields and duplicate sets", () => {
  assert.throws(() => parsePlatformManifest(valid(), 31337), /chain/);
  const badAddress = valid();
  badAddress.registrySets[0].factory.address = "0x1234";
  assert.throws(() => parsePlatformManifest(badAddress, 400), /address/);
  const badHash = valid();
  badHash.registrySets[0].factory.runtimeHash = "0x12";
  assert.throws(() => parsePlatformManifest(badHash, 400), /hash/);
  const badBlock = valid();
  badBlock.registrySets[0].factory.deployBlock = -1;
  assert.throws(() => parsePlatformManifest(badBlock, 400), /deployBlock/);
  const duplicate = valid();
  duplicate.registrySets.push(structuredClone(duplicate.registrySets[0]));
  assert.throws(() => parsePlatformManifest(duplicate, 400), /duplicate/);
  assert.throws(
    () => parsePlatformManifest({ chainId: 400 }, 400),
    /registrySets/,
  );
});
