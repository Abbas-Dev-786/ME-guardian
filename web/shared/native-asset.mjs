// Display and invoice label for a vault whose asset is the chain's native
// token (supportedAsset is the zero address). Invoices and proposal grounding
// name the token by its code, so a generic label would make grounding refuse
// every proposal. Chains without a known code keep the generic label, which
// grounding rejects as unusable (fail closed) instead of guessing a code.
const nativeAssetSymbols = new Map([[400, "MEC"]])

export const GENERIC_NATIVE_ASSET_LABEL = "Native asset"

export function nativeAssetSymbol(chainId) {
  return nativeAssetSymbols.get(Number(chainId)) ?? GENERIC_NATIVE_ASSET_LABEL
}
