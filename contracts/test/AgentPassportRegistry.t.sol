// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IdentityAttestationRegistry} from "../src/IdentityAttestationRegistry.sol";
import {AgentPassportRegistry} from "../src/AgentPassportRegistry.sol";
import {GuardianVault} from "../src/GuardianVault.sol";

contract AgentPassportRegistryTest is Test {
    event PaymentDenied(bytes32 indexed requestHash, uint256 indexed agentId, uint16 reasonCode);

    uint256 private constant OWNER_KEY = 0xA11CE;
    uint256 private constant ISSUER_KEY = 0xB0B;
    uint256 private constant ROTATED_ISSUER_KEY = 0xB0C;
    uint256 private constant AGENT_KEY = 0xCAFE;
    uint256 private constant REPLACEMENT_AGENT_KEY = 0xCAFF;
    bytes32 private constant ISSUER_ID = keccak256("guardian");
    bytes32 private constant PAYEE_ID = keccak256("supplier");
    uint64 private constant CLAIM_TTL = 3600;

    IdentityAttestationRegistry private identity;
    AgentPassportRegistry private passport;
    GuardianVault private vault;
    address private owner;
    address private payout;
    uint256 private nextClaimNonce = 1;

    function setUp() public {
        vm.warp(1_700_000_000);
        owner = vm.addr(OWNER_KEY);
        payout = address(0xBEEF);
        identity = new IdentityAttestationRegistry(address(this));
        passport = new AgentPassportRegistry(address(identity));
        identity.setPassportRegistry(address(passport));
        identity.rotateIssuer(ISSUER_ID, vm.addr(ISSUER_KEY));
        vault = new GuardianVault(owner, address(passport), address(0));
        vm.deal(owner, 2_000);
        vm.startPrank(owner);
        vault.setSpendingCaps(100, 150);
        vault.approvePayee(PAYEE_ID, payout, keccak256("proof"), 0, block.timestamp + 1 days);
        vault.depositNative{value: 500}();
        vm.stopPrank();
    }

    function makeClaim() private returns (IdentityAttestationRegistry.Claim memory value) {
        (, uint64 epoch) = identity.issuers(ISSUER_ID);
        uint64 currentTime = uint64(vm.getBlockTimestamp());
        value = IdentityAttestationRegistry.Claim({
            owner: owner,
            claimType: identity.ME_ID_PRESENT(),
            issuerId: ISSUER_ID,
            epoch: epoch,
            checkedAt: currentTime,
            issuedAt: currentTime,
            expiresAt: currentTime + CLAIM_TTL,
            nonce: nextClaimNonce++,
            evidenceDigest: keccak256(abi.encode("observation", nextClaimNonce))
        });
    }

    function signClaim(IdentityAttestationRegistry.Claim memory value, uint256 key)
        private
        view
        returns (bytes memory)
    {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, identity.hashClaim(value));
        return abi.encodePacked(r, s, v);
    }

    function enroll(uint256 key, uint256 replacesAgentId)
        private
        returns (uint256 agentId, IdentityAttestationRegistry.Claim memory value)
    {
        value = makeClaim();
        bytes memory signature = signClaim(value, ISSUER_KEY);
        vm.prank(owner);
        agentId = passport.enroll(
            address(vault), vm.addr(key), uint64(vm.getBlockTimestamp() + 1 days), replacesAgentId, value, signature
        );
    }

    function makeIntent(uint256 agentId, address agentSigner, uint256 nonce)
        private
        view
        returns (GuardianVault.PaymentIntent memory)
    {
        return GuardianVault.PaymentIntent({
            agentId: agentId,
            agentSigner: agentSigner,
            asset: address(0),
            payeeId: PAYEE_ID,
            payeeVersion: 1,
            proposedRecipient: payout,
            amount: 10,
            nonce: nonce,
            deadline: vm.getBlockTimestamp() + 300,
            policyVersion: vault.policyVersion(),
            purposeHash: keccak256("supplier invoice")
        });
    }

    function test_enrollmentBindsOwnerVaultClaimAndPolicyVersion() public {
        (uint256 agentId, IdentityAttestationRegistry.Claim memory value) = enroll(AGENT_KEY, 0);
        AgentPassportRegistry.Mandate memory mandate = passport.getMandate(agentId);

        assertEq(agentId, 1);
        assertEq(mandate.owner, owner);
        assertEq(mandate.vault, address(vault));
        assertEq(mandate.signer, vm.addr(AGENT_KEY));
        assertEq(mandate.issuerId, ISSUER_ID);
        assertEq(mandate.epoch, 1);
        assertEq(mandate.claimHash, identity.hashClaim(value));
        assertEq(mandate.enrolledPolicyVersion, vault.policyVersion());
        assertFalse(mandate.revoked);
    }

    function test_nonOwnerCannotEnroll() public {
        IdentityAttestationRegistry.Claim memory value = makeClaim();
        bytes memory signature = signClaim(value, ISSUER_KEY);
        vm.prank(address(0x1234));
        vm.expectRevert(AgentPassportRegistry.Unauthorized.selector);
        passport.enroll(
            address(vault), vm.addr(AGENT_KEY), uint64(vm.getBlockTimestamp() + 1 days), 0, value, signature
        );
        assertEq(passport.nextAgentId(), 1);
        assertFalse(identity.usedNonces(ISSUER_ID, 1, value.nonce));
    }

    function test_enrollmentRejectsFrozenWrongVaultAndExpiredMandate() public {
        IdentityAttestationRegistry.Claim memory value = makeClaim();
        bytes memory signature = signClaim(value, ISSUER_KEY);
        vm.prank(owner);
        vault.setFrozen(true);
        vm.prank(owner);
        vm.expectRevert(AgentPassportRegistry.InvalidMandate.selector);
        passport.enroll(
            address(vault), vm.addr(AGENT_KEY), uint64(vm.getBlockTimestamp() + 1 days), 0, value, signature
        );
        assertFalse(identity.usedNonces(ISSUER_ID, 1, value.nonce));

        vm.prank(owner);
        vault.setFrozen(false);
        GuardianVault wrongVault = new GuardianVault(owner, address(identity), address(0));
        vm.prank(owner);
        vm.expectRevert(AgentPassportRegistry.InvalidMandate.selector);
        passport.enroll(
            address(wrongVault), vm.addr(AGENT_KEY), uint64(vm.getBlockTimestamp() + 1 days), 0, value, signature
        );

        vm.prank(owner);
        vm.expectRevert(AgentPassportRegistry.InvalidMandate.selector);
        passport.enroll(address(vault), vm.addr(AGENT_KEY), uint64(vm.getBlockTimestamp()), 0, value, signature);
    }

    function test_expiredClaimAndRetiredIssuerEpochCannotEnroll() public {
        IdentityAttestationRegistry.Claim memory value = makeClaim();
        bytes memory signature = signClaim(value, ISSUER_KEY);
        vm.warp(value.expiresAt);
        vm.prank(owner);
        vm.expectRevert();
        passport.enroll(
            address(vault), vm.addr(AGENT_KEY), uint64(vm.getBlockTimestamp() + 1 days), 0, value, signature
        );
        assertFalse(identity.usedNonces(ISSUER_ID, 1, value.nonce));

        vm.warp(value.issuedAt);
        value = makeClaim();
        signature = signClaim(value, ISSUER_KEY);
        identity.rotateIssuer(ISSUER_ID, vm.addr(ROTATED_ISSUER_KEY));
        vm.prank(owner);
        vm.expectRevert();
        passport.enroll(
            address(vault), vm.addr(AGENT_KEY), uint64(vm.getBlockTimestamp() + 1 days), 0, value, signature
        );
    }

    function test_freshClaimAfterExpiredProofCreatesANewMandate() public {
        (uint256 originalId, IdentityAttestationRegistry.Claim memory original) = enroll(AGENT_KEY, 0);
        vm.warp(original.expiresAt);

        (uint256 freshId, IdentityAttestationRegistry.Claim memory fresh) = enroll(REPLACEMENT_AGENT_KEY, 0);

        assertEq(freshId, originalId + 1);
        assertTrue(fresh.nonce != original.nonce);
        assertTrue(fresh.checkedAt >= original.expiresAt);
        assertEq(passport.getMandate(originalId).signer, vm.addr(AGENT_KEY));
        assertEq(passport.getMandate(freshId).signer, vm.addr(REPLACEMENT_AGENT_KEY));
    }

    function test_replacementRevokesPriorAndAllocatesFreshId() public {
        (uint256 firstId,) = enroll(AGENT_KEY, 0);
        (uint256 secondId,) = enroll(REPLACEMENT_AGENT_KEY, firstId);

        AgentPassportRegistry.Mandate memory first = passport.getMandate(firstId);
        AgentPassportRegistry.Mandate memory second = passport.getMandate(secondId);
        assertEq(firstId, 1);
        assertEq(secondId, 2);
        assertTrue(first.revoked);
        assertFalse(second.revoked);
        assertEq(first.signer, vm.addr(AGENT_KEY));
        assertEq(second.signer, vm.addr(REPLACEMENT_AGENT_KEY));
    }

    function test_replacementRequiresSameOwnerVaultAndActivePredecessor() public {
        (uint256 firstId,) = enroll(AGENT_KEY, 0);
        IdentityAttestationRegistry.Claim memory value = makeClaim();
        bytes memory signature = signClaim(value, ISSUER_KEY);
        vm.prank(address(0x1234));
        vm.expectRevert(AgentPassportRegistry.Unauthorized.selector);
        passport.enroll(
            address(vault),
            vm.addr(REPLACEMENT_AGENT_KEY),
            uint64(vm.getBlockTimestamp() + 1 days),
            firstId,
            value,
            signature
        );
        vm.prank(owner);
        vm.expectRevert(AgentPassportRegistry.InvalidMandate.selector);
        passport.enroll(
            address(vault),
            vm.addr(REPLACEMENT_AGENT_KEY),
            uint64(vm.getBlockTimestamp() + 1 days),
            99,
            value,
            signature
        );
        vm.prank(owner);
        passport.revoke(firstId);
        vm.prank(owner);
        vm.expectRevert(AgentPassportRegistry.InvalidMandate.selector);
        passport.enroll(
            address(vault),
            vm.addr(REPLACEMENT_AGENT_KEY),
            uint64(vm.getBlockTimestamp() + 1 days),
            firstId,
            value,
            signature
        );
        assertEq(passport.nextAgentId(), 2);
    }

    function test_ownerMayRevokeDuringFreeze() public {
        (uint256 agentId,) = enroll(AGENT_KEY, 0);
        vm.prank(owner);
        vault.setFrozen(true);
        vm.prank(owner);
        passport.revoke(agentId);
        assertTrue(passport.getMandate(agentId).revoked);
    }

    function test_claimRevokedAfterEnrollmentDoesNotRevokeExistingMandate() public {
        (uint256 agentId, IdentityAttestationRegistry.Claim memory value) = enroll(AGENT_KEY, 0);
        identity.revokeClaim(ISSUER_ID, value.epoch, identity.hashClaim(value));

        GuardianVault.PaymentIntent memory intent = makeIntent(agentId, vm.addr(AGENT_KEY), 1);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(AGENT_KEY, vault.hashPaymentIntent(intent));
        vault.requestPayment(intent, abi.encodePacked(r, s, v));

        assertEq(payout.balance, 10);
        assertTrue(vault.usedNonces(agentId, 1));
        assertFalse(passport.getMandate(agentId).revoked);
        assertTrue(identity.revokedClaims(ISSUER_ID, value.epoch, identity.hashClaim(value)));
    }

    function test_routineIssuerRotationRejectsOldClaimButExistingMandateStillPays() public {
        (uint256 agentId,) = enroll(AGENT_KEY, 0);
        IdentityAttestationRegistry.Claim memory unused = makeClaim();
        bytes memory staleSignature = signClaim(unused, ISSUER_KEY);
        identity.rotateIssuer(ISSUER_ID, vm.addr(ROTATED_ISSUER_KEY));
        vm.prank(owner);
        vm.expectRevert();
        passport.enroll(
            address(vault),
            vm.addr(REPLACEMENT_AGENT_KEY),
            uint64(vm.getBlockTimestamp() + 1 days),
            0,
            unused,
            staleSignature
        );

        GuardianVault.PaymentIntent memory intent = makeIntent(agentId, vm.addr(AGENT_KEY), 2);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(AGENT_KEY, vault.hashPaymentIntent(intent));
        vault.requestPayment(intent, abi.encodePacked(r, s, v));
        assertEq(payout.balance, 10);
        assertFalse(passport.getMandate(agentId).revoked);
    }

    function test_quarantineBlocksExistingMandateWithAuthenticatedDenial() public {
        (uint256 agentId,) = enroll(AGENT_KEY, 0);
        identity.quarantineEpoch(ISSUER_ID, 1);
        GuardianVault.PaymentIntent memory intent = makeIntent(agentId, vm.addr(AGENT_KEY), 1);
        bytes32 digest = vault.hashPaymentIntent(intent);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(AGENT_KEY, digest);
        vm.expectEmit(true, true, false, true, address(vault));
        emit PaymentDenied(digest, agentId, 4);
        vault.requestPayment(intent, abi.encodePacked(r, s, v));
        assertEq(payout.balance, 0);
        assertTrue(vault.usedNonces(agentId, 1));
        assertEq(address(vault).balance, 500);
    }
}
