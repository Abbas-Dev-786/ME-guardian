// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";

interface IPassportRegistryIdentity {
    function identityRegistry() external view returns (address);
}

/// @notice Records Guardian's enrollment-time identity observations.
contract IdentityAttestationRegistry is EIP712 {
    struct Claim {
        address owner;
        bytes32 claimType;
        bytes32 issuerId;
        uint64 epoch;
        uint64 checkedAt;
        uint64 issuedAt;
        uint64 expiresAt;
        uint256 nonce;
        bytes32 evidenceDigest;
    }

    struct Issuer {
        address signer;
        uint64 epoch;
    }

    error Unauthorized();
    error InvalidConfiguration();
    error InvalidClaim();

    bytes32 public constant ME_ID_PRESENT = keccak256("ME_ID_PRESENT");
    bytes32 private constant CLAIM_TYPEHASH = keccak256(
        "Claim(address owner,bytes32 claimType,bytes32 issuerId,uint64 epoch,uint64 checkedAt,uint64 issuedAt,uint64 expiresAt,uint256 nonce,bytes32 evidenceDigest)"
    );
    address public immutable admin;
    address public passportRegistry;
    mapping(bytes32 => Issuer) public issuers;
    mapping(bytes32 => mapping(uint64 => bool)) public isEpochQuarantined;
    mapping(bytes32 => mapping(uint64 => mapping(bytes32 => bool))) public revokedClaims;
    mapping(bytes32 => mapping(uint64 => mapping(uint256 => bool))) public usedNonces;
    mapping(bytes32 => Claim) private claims;

    event IssuerRotated(bytes32 indexed issuerId, uint64 epoch, address signer);
    event EpochQuarantined(bytes32 indexed issuerId, uint64 epoch);
    event ClaimRevoked(bytes32 indexed issuerId, uint64 epoch, bytes32 indexed claimHash);
    event ClaimConsumed(bytes32 indexed claimHash, address indexed owner);

    constructor(address initialAdmin) EIP712("GuardianIdentityAttestation", "1") {
        if (initialAdmin == address(0)) revert InvalidConfiguration();
        admin = initialAdmin;
    }

    modifier onlyAdmin() {
        if (msg.sender != admin) revert Unauthorized();
        _;
    }

    /// @notice Set the sole passport registry permitted to consume claims.
    function setPassportRegistry(address registry) external onlyAdmin {
        if (
            passportRegistry != address(0) || registry == address(0) || registry.code.length == 0
                || IPassportRegistryIdentity(registry).identityRegistry() != address(this)
        ) revert InvalidConfiguration();
        passportRegistry = registry;
    }

    /// @notice Rotate an issuer and advance its signing epoch.
    function rotateIssuer(bytes32 issuerId, address signer) external onlyAdmin {
        if (issuerId == bytes32(0) || signer == address(0)) revert InvalidConfiguration();
        Issuer storage issuer = issuers[issuerId];
        issuer.epoch += 1;
        issuer.signer = signer;
        emit IssuerRotated(issuerId, issuer.epoch, signer);
    }

    /// @notice Suspend mandates enrolled using a compromised issuer epoch.
    function quarantineEpoch(bytes32 issuerId, uint64 epoch) external onlyAdmin {
        if (epoch == 0 || epoch > issuers[issuerId].epoch) revert InvalidConfiguration();
        isEpochQuarantined[issuerId][epoch] = true;
        emit EpochQuarantined(issuerId, epoch);
    }

    /// @notice Revoke one claim without affecting existing mandates.
    function revokeClaim(bytes32 issuerId, uint64 epoch, bytes32 claimHash) external {
        Issuer memory issuer = issuers[issuerId];
        if (msg.sender != admin && (msg.sender != issuer.signer || epoch != issuer.epoch)) {
            revert Unauthorized();
        }
        revokedClaims[issuerId][epoch][claimHash] = true;
        emit ClaimRevoked(issuerId, epoch, claimHash);
    }

    /// @notice Compute the domain-bound digest signed by the issuer.
    function hashClaim(Claim memory claim) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(CLAIM_TYPEHASH, claim)));
    }

    /// @notice Consume a current, unrevoked claim once for the expected owner.
    function consumeClaim(Claim calldata claim, bytes calldata signature, address expectedOwner)
        external
        returns (bytes32 claimHash)
    {
        if (msg.sender != passportRegistry) revert Unauthorized();
        Issuer memory issuer = issuers[claim.issuerId];
        claimHash = hashClaim(claim);
        if (
            claim.owner == address(0) || claim.owner != expectedOwner || claim.claimType != ME_ID_PRESENT
                || claim.epoch == 0 || claim.epoch != issuer.epoch || issuer.signer == address(0)
                || claim.checkedAt > claim.issuedAt || claim.issuedAt > block.timestamp
                || block.timestamp >= claim.expiresAt || claim.expiresAt - claim.checkedAt > 3600
                || isEpochQuarantined[claim.issuerId][claim.epoch]
                || revokedClaims[claim.issuerId][claim.epoch][claimHash]
                || usedNonces[claim.issuerId][claim.epoch][claim.nonce]
        ) revert InvalidClaim();
        if (ECDSA.recover(claimHash, signature) != issuer.signer) revert InvalidClaim();
        usedNonces[claim.issuerId][claim.epoch][claim.nonce] = true;
        claims[claimHash] = claim;
        emit ClaimConsumed(claimHash, claim.owner);
    }

    /// @notice Return the historical fields of a consumed claim.
    function getClaim(bytes32 claimHash) external view returns (Claim memory) {
        return claims[claimHash];
    }
}
