// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;
import {Test} from "forge-std/Test.sol";
import {GuardianVault} from "../src/GuardianVault.sol";
import {AgentPassportRegistry} from "../src/AgentPassportRegistry.sol";
import {IdentityAttestationRegistry} from "../src/IdentityAttestationRegistry.sol";
import {ProbeVaultFactory} from "../src/ProbeVaultFactory.sol";

contract FactoryMeasure is Test {
    function test_measure() public {
        IdentityAttestationRegistry identity = new IdentityAttestationRegistry(address(this));
        AgentPassportRegistry passport = new AgentPassportRegistry(address(identity));
        bytes memory code = type(GuardianVault).creationCode;
        uint256 g0 = gasleft();
        ProbeVaultFactory factory = new ProbeVaultFactory(address(passport), keccak256(code));
        uint256 factoryDeployGas = g0 - gasleft();
        address alice = address(0xA11CE);
        address bob = address(0xB0B);
        vm.prank(alice);
        g0 = gasleft();
        address v1 = factory.createVault(code, address(0), bytes32(0));
        uint256 createGas = g0 - gasleft();
        vm.prank(bob);
        address v2 = factory.createVault(code, address(0), bytes32(0));
        // Owner is the caller; the same salt for different callers yields different vaults.
        assertEq(GuardianVault(payable(v1)).owner(), alice);
        assertEq(GuardianVault(payable(v2)).owner(), bob);
        assertTrue(v1 != v2);
        assertEq(GuardianVault(payable(v1)).passportRegistry(), address(passport));
        // Runtime code differs per owner (immutables), so a single runtime hash cannot verify vaults.
        assertTrue(keccak256(v1.code) != keccak256(v2.code));
        // Wrong creation code is rejected.
        bytes memory tampered = abi.encodePacked(code, hex"00");
        vm.expectRevert(ProbeVaultFactory.UnknownVaultCode.selector);
        factory.createVault(tampered, address(0), bytes32(0));
        // The same owner cannot reuse a salt (CREATE2 collision).
        vm.prank(alice);
        vm.expectRevert(ProbeVaultFactory.CreateFailed.selector);
        factory.createVault(code, address(0), bytes32(0));
        emit log_named_uint("factory_deploy_gas", factoryDeployGas);
        emit log_named_uint("vault_create_via_factory_gas", createGas);
        emit log_named_uint("vault_creation_code_bytes", code.length);
    }
}
