export const vendorRegistrationTypes = {
  VendorRegistration: [
    { name: "vendorKey", type: "address" },
    { name: "payeeId", type: "bytes32" },
    { name: "payoutAddress", type: "address" },
    { name: "vault", type: "address" },
    { name: "chainId", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
    { name: "proofVersion", type: "uint64" },
  ],
}

export function vendorRegistrationTypedData({ chainId, vault, message }) {
  return {
    domain: {
      name: "GuardianVendorRegistration",
      version: "1",
      chainId,
      verifyingContract: vault,
    },
    types: vendorRegistrationTypes,
    primaryType: "VendorRegistration",
    message,
  }
}
