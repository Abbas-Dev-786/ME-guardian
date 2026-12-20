import assert from "node:assert/strict";
import test from "node:test";
import { encodeAbiParameters, encodeEventTopics } from "viem";
import passportAbi from "../web/shared/abi/AgentPassportRegistry.json" with { type: "json" };
import { eventsNamed } from "../web/shared/event-logs.mjs";

const registry = "0x091966940a4c8e4B726a573305D0A5F68bfbbF3C";
const owner = "0x4110B283ff6B1be31c48FcaB84F47512Ed7ab554";
const vault = "0x660d0E2046A8c76e05C742BB55405cf84b98453b";
const signer = "0x5b64F94Cd6c7Be8D5D35f5d2fD07E2774e3DAdd6";

// The logs of the demo vault's replacing enrollment on 2026-12-20
// (0xbfd0618b...9558): AgentRevoked for agent 3, then AgentRegistered for 4.
const logs = [
  {
    address: registry.toLowerCase(),
    topics: encodeEventTopics({
      abi: passportAbi,
      eventName: "AgentRevoked",
      args: { agentId: 3n },
    }),
    data: "0x",
  },
  {
    address: registry.toLowerCase(),
    topics: encodeEventTopics({
      abi: passportAbi,
      eventName: "AgentRegistered",
      args: { agentId: 4n, owner, vault },
    }),
    data: encodeAbiParameters([{ type: "address" }], [signer]),
  },
];

test("a replacing enrollment yields exactly one AgentRegistered event", () => {
  const registered = eventsNamed({
    logs,
    address: registry,
    abi: passportAbi,
    eventName: "AgentRegistered",
  });
  assert.equal(registered.length, 1);
  assert.equal(registered[0].agentId, 4n);
  assert.equal(registered[0].signer, signer);
});

test("only the named event from the given address is returned", () => {
  assert.deepEqual(
    eventsNamed({
      logs,
      address: vault,
      abi: passportAbi,
      eventName: "AgentRegistered",
    }),
    [],
  );
  const revoked = eventsNamed({
    logs,
    address: registry,
    abi: passportAbi,
    eventName: "AgentRevoked",
  });
  assert.deepEqual(
    revoked.map((event) => event.agentId),
    [3n],
  );
});
