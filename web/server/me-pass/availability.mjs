import { runtimeEnv } from "../runtime-env.mjs"
import { mePassAvailable } from "./provider.mjs"

// The only ME Pass fact the page may see: a boolean. True only when the
// feature is enabled and fully configured. Any failure reads as false.
export async function mePassAvailableNow(config) {
  try {
    return mePassAvailable({ ...process.env, ...(await runtimeEnv()) }, config)
  } catch {
    return false
  }
}
