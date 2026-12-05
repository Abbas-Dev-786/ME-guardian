// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IdentityAttestationRegistry} from "./IdentityAttestationRegistry.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IPassportVault {
    function owner() external view returns (address);
    function passportRegistry() external view returns (address);
    function frozen() external view returns (bool);
    function policyVersion() external view returns (uint64);
}

/// @notice Records owner-authorized agent mandates backed by identity claims.
contract AgentPassportRegistry is ReentrancyGuard {
    struct Mandate {
        address owner;
        address vault;
        address signer;
        uint64 expiresAt;
        bool revoked;
        bytes32 issuerId;
        uint64 epoch;
        bytes32 claimHash;
        uint64 enrolledPolicyVersion;
    }

    error Unauthorized();
    error InvalidMandate();

    IdentityAttestationRegistry public immutable identityRegistry;
    uint256 public nextAgentId = 1;
    mapping(uint256 => Mandate) private mandates;
    event AgentRegistered(uint256 indexed agentId, address indexed owner, address indexed vault, address signer);
    event AgentRevoked(uint256 indexed agentId);

    constructor(address registry) {
        if (registry == address(0) || registry.code.length == 0) revert InvalidMandate();
        identityRegistry = IdentityAttestationRegistry(registry);
    }

    /// @notice Enroll a signer using a current owner-bound identity claim.
    function enroll(
        address vault,
        address signer,
        uint64 mandateExpiry,
        uint256 replacesAgentId,
        IdentityAttestationRegistry.Claim calldata claim,
        bytes calldata signature
    ) external nonReentrant returns (uint256 agentId) {
        if (vault == address(0) || signer == address(0) || mandateExpiry <= block.timestamp) {
            revert InvalidMandate();
        }
        IPassportVault target = IPassportVault(vault);
        if (target.owner() != msg.sender) revert Unauthorized();
        if (target.passportRegistry() != address(this) || target.frozen()) revert InvalidMandate();
        if (replacesAgentId != 0) {
            Mandate storage prior = mandates[replacesAgentId];
            if (prior.owner != msg.sender || prior.vault != vault || prior.revoked) revert InvalidMandate();
            prior.revoked = true;
            emit AgentRevoked(replacesAgentId);
        }
        bytes32 digest = identityRegistry.hashClaim(claim);
        agentId = nextAgentId++;
        mandates[agentId] = Mandate({
            owner: msg.sender,
            vault: vault,
            signer: signer,
            expiresAt: mandateExpiry,
            revoked: false,
            issuerId: claim.issuerId,
            epoch: claim.epoch,
            claimHash: digest,
            enrolledPolicyVersion: target.policyVersion()
        });
        // nonReentrant is entered before this call; a failure reverts the new mandate.
        // forge-lint: disable-next-line(reentrancy-no-eth)
        if (identityRegistry.consumeClaim(claim, signature, msg.sender) != digest) revert InvalidMandate();
        emit AgentRegistered(agentId, msg.sender, vault, signer);
    }

    /// @notice Permanently revoke a mandate.
    function revoke(uint256 agentId) external {
        Mandate storage mandate = mandates[agentId];
        if (mandate.owner != msg.sender || msg.sender == address(0)) revert Unauthorized();
        if (mandate.revoked) revert InvalidMandate();
        mandate.revoked = true;
        emit AgentRevoked(agentId);
    }

    /// @notice Return the stored historical mandate.
    function getMandate(uint256 agentId) external view returns (Mandate memory) {
        return mandates[agentId];
    }
}
