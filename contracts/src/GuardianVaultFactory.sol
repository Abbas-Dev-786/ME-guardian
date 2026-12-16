// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Creates a GuardianVault for whoever calls it and records that it did.
/// @dev The caller is always the vault owner: there is no owner parameter, so nobody can create
/// or announce a vault on behalf of another address. The factory has no admin, no upgrade path and
/// no function that calls a vault, so it holds no power over the vaults it creates.
///
/// The factory deliberately does not embed the vault creation code. Embedding it would put the
/// factory over the 24,576-byte deployed-code limit. Instead the caller supplies the creation code
/// and the factory accepts it only if its hash equals the hash fixed at construction. Every vault
/// from one factory therefore runs exactly the audited code and uses the factory's passport registry.
contract GuardianVaultFactory {
    /// @notice Emitted once per created vault. `owner` and `vault` are indexed so a scanner can
    /// filter by either. Only events from the pinned factory address are trustworthy.
    event VaultCreated(address indexed owner, address indexed vault, uint256 chainId, address asset);

    /// @dev The supplied creation code does not hash to `vaultCreationCodeHash`.
    error UnknownVaultCode();
    /// @dev The registry or code hash given to the constructor is unusable.
    error InvalidConfiguration();
    /// @dev CREATE2 failed: the salt was already used by this caller, or the vault constructor
    /// reverted (for example because `asset` is not a contract).
    error CreateFailed();

    /// @notice The passport registry every vault from this factory is bound to.
    address public immutable passportRegistry;
    /// @notice keccak256 of the only GuardianVault creation code this factory will deploy.
    bytes32 public immutable vaultCreationCodeHash;
    /// @notice The owner of each vault this factory created. Zero for any other address.
    mapping(address vault => address vaultOwner) public vaultOwner;

    constructor(address registry, bytes32 codeHash) {
        if (registry == address(0) || registry.code.length == 0 || codeHash == bytes32(0)) {
            revert InvalidConfiguration();
        }
        passportRegistry = registry;
        vaultCreationCodeHash = codeHash;
    }

    /// @notice Deploy a vault owned by `msg.sender`.
    /// @param creationCode The GuardianVault creation code, without constructor arguments.
    /// @param asset The single asset the vault holds. `address(0)` is the native asset.
    /// @param salt Caller-chosen salt. It is mixed with `msg.sender`, so another address cannot
    /// reserve or predict-and-block this caller's vault address.
    function createVault(bytes calldata creationCode, address asset, bytes32 salt) external returns (address vault) {
        if (keccak256(creationCode) != vaultCreationCodeHash) revert UnknownVaultCode();
        bytes memory initCode = bytes.concat(creationCode, abi.encode(msg.sender, passportRegistry, asset));
        bytes32 ownerSalt = keccak256(abi.encode(msg.sender, salt));
        // Checks-effects-interactions: the only external effect is the CREATE2 itself, and the
        // vault constructor makes no calls, so nothing can re-enter before the mapping is written.
        assembly ("memory-safe") {
            vault := create2(0, add(initCode, 0x20), mload(initCode), ownerSalt)
        }
        if (vault == address(0)) revert CreateFailed();
        vaultOwner[vault] = msg.sender;
        emit VaultCreated(msg.sender, vault, block.chainid, asset);
    }
}
