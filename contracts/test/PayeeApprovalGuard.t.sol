// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IdentityAttestationRegistry} from "../src/IdentityAttestationRegistry.sol";
import {AgentPassportRegistry} from "../src/AgentPassportRegistry.sol";
import {GuardianVault} from "../src/GuardianVault.sol";

contract PayeeApprovalGuardTest is Test {
    GuardianVault private vault;
    address private owner = address(0x1234);
    bytes32 private payeeId = keccak256("supplier");
    bytes32 private proof = keccak256("supplier proof");

    function setUp() public {
        vm.warp(1_700_000_000);
        IdentityAttestationRegistry identity = new IdentityAttestationRegistry(address(this));
        AgentPassportRegistry passport = new AgentPassportRegistry(address(identity));
        vault = new GuardianVault(owner, address(passport), address(0));
    }

    function testCurrentVersionAndUnexpiredProofApproveExactPayee() public {
        vm.prank(owner);
        vault.approvePayee(payeeId, address(0xA001), proof, 0, block.timestamp + 1);
        (address payout, uint64 version, bool active, bytes32 storedProof) = vault.approvedPayees(payeeId);
        assertEq(payout, address(0xA001));
        assertEq(version, 1);
        assertTrue(active);
        assertEq(storedProof, proof);
    }

    function testApprovalSignedBeforeAnotherApprovalAndRevocationCannotBeReplayed() public {
        uint256 deadline = vm.getBlockTimestamp() + 100;
        vm.startPrank(owner);
        vault.approvePayee(payeeId, address(0xA001), proof, 0, deadline);
        vault.revokePayee(payeeId);

        vm.expectRevert(GuardianVault.InvalidInput.selector);
        vault.approvePayee(payeeId, address(0xB001), proof, 0, deadline);

        (, uint64 currentVersion, bool active,) = vault.approvedPayees(payeeId);
        assertEq(currentVersion, 2);
        assertFalse(active);
        vault.approvePayee(payeeId, address(0xB001), proof, currentVersion, deadline);
        vm.stopPrank();
    }

    function testProofDeadlineIsExclusive() public {
        uint256 deadline = vm.getBlockTimestamp() + 1;
        vm.warp(deadline);
        vm.prank(owner);
        vm.expectRevert(GuardianVault.InvalidInput.selector);
        vault.approvePayee(payeeId, address(0xA001), proof, 0, deadline);
        (, uint64 version, bool active,) = vault.approvedPayees(payeeId);
        assertEq(version, 0);
        assertFalse(active);
    }

    function testOnlyOwnerCanApproveEvenWithCurrentVersionAndDeadline() public {
        vm.expectRevert(GuardianVault.Unauthorized.selector);
        vault.approvePayee(payeeId, address(0xA001), proof, 0, block.timestamp + 1);
    }
}
