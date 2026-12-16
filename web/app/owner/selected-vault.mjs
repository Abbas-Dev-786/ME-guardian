// The vault the owner workspace is acting on. Owner API routes accept only the
// signed-in wallet's own vaults and check each one on chain, so this value is a
// choice among those, never an authority. It lives in memory for the page.
let selected = null

export function setSelectedVault(vault) {
  selected =
    typeof vault === "string" && /^0x[0-9a-fA-F]{40}$/.test(vault)
      ? vault
      : null
}

export function selectedVault() {
  return selected
}

// fetch for vault-scoped owner routes: adds the selected vault as a header.
export function ownerFetch(input, init = {}) {
  if (!selected) return fetch(input, init)
  const headers = new Headers(init.headers || {})
  headers.set("x-guardian-vault", selected)
  return fetch(input, { ...init, headers })
}
