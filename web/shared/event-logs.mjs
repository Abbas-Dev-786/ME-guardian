import { decodeEventLog } from "viem"

// The `eventName` events that `address` emitted in a receipt's logs. Each log
// is decoded against the whole ABI and kept only if its own topic is that
// event. decodeEventLog with `eventName` alone does not check the topic: it
// also decoded the AgentRevoked log of a replacing enrollment as an
// AgentRegistered event for the revoked agent.
export function eventsNamed({ logs, address, abi, eventName }) {
  const emitter = address.toLowerCase()
  return logs.flatMap((log) => {
    if (log.address.toLowerCase() !== emitter) return []
    try {
      const event = decodeEventLog({ abi, data: log.data, topics: log.topics })
      return event.eventName === eventName ? [event.args] : []
    } catch {
      return []
    }
  })
}
