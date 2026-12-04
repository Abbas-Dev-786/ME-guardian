import assert from "node:assert/strict";
import test from "node:test";
import { keccak256 } from "viem";
import {
  deploymentPrefix,
  smokePrefix,
  verifyBuild,
  enrollmentIssuerId,
} from "../web/scripts/lib/phase02-build.mjs";

const address = "0x1111111111111111111111111111111111111111";
const artifacts = {
  vault: {
    bytecode: { object: "0x1234" },
    deployedBytecode: { object: "0x5678", immutableReferences: {} },
  },
};
const manifest = {
  vault: address,
  issuer: { id: "0x" + "12".repeat(32) },
  contracts: {
    GuardianVault: {
      address,
      artifactBytecodeHash: keccak256("0x1234"),
      runtimeHash: keccak256("0x5678"),
    },
  },
};

test("changed builds get separate queues while restarting a build preserves its queue", () => {
  assert.equal(
    deploymentPrefix(artifacts),
    deploymentPrefix(structuredClone(artifacts)),
  );
  const changed = structuredClone(artifacts);
  changed.vault.bytecode.object = "0x1235";
  assert.notEqual(deploymentPrefix(changed), deploymentPrefix(artifacts));
  assert.notEqual(
    smokePrefix(manifest),
    smokePrefix({ ...manifest, vault: "0x" + "22".repeat(20) }),
  );
});

test("fresh enrollment obtains issuer identity without a preexisting issuance", () => {
  assert.equal(enrollmentIssuerId(manifest), manifest.issuer.id);
  assert.throws(() => enrollmentIssuerId({}), /issuer/);
});

test("live smoke rejects obsolete builds and altered deployed runtime", async () => {
  const ctx = { artifacts, client: { getCode: async () => "0x5678" } };
  await verifyBuild(ctx, manifest);
  const old = structuredClone(manifest);
  old.contracts.GuardianVault.artifactBytecodeHash = keccak256("0x1235");
  await assert.rejects(verifyBuild(ctx, old), /build/);
  await assert.rejects(
    verifyBuild(
      { ...ctx, client: { getCode: async () => "0x5679" } },
      manifest,
    ),
    /runtime/,
  );
  const wrong = structuredClone(manifest);
  wrong.contracts.GuardianVault.address = "0x" + "22".repeat(20);
  await assert.rejects(verifyBuild(ctx, wrong), /address/);
});
