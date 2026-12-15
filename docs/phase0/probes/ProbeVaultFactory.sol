// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;
import {GuardianVault} from "./GuardianVault.sol";

/// Measurement probe only: the hash-checked factory shape from decision 5.
contract ProbeVaultFactory {
    event VaultCreated(address indexed owner, address indexed vault, uint256 chainId, address asset);
    error UnknownVaultCode();
    error CreateFailed();
    address public immutable passportRegistry;
    bytes32 public immutable vaultCreationCodeHash;

    constructor(address registry, bytes32 codeHash) {
        passportRegistry = registry;
        vaultCreationCodeHash = codeHash;
    }

    function createVault(bytes calldata creationCode, address asset, bytes32 salt) external returns (address vault) {
        if (keccak256(creationCode) != vaultCreationCodeHash) revert UnknownVaultCode();
        bytes memory init = abi.encodePacked(creationCode, abi.encode(msg.sender, passportRegistry, asset));
        bytes32 ownerSalt = keccak256(abi.encode(msg.sender, salt));
        assembly { vault := create2(0, add(init, 0x20), mload(init), ownerSalt) }
        if (vault == address(0)) revert CreateFailed();
        emit VaultCreated(msg.sender, vault, block.chainid, asset);
    }
}
