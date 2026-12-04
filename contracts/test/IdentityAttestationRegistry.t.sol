// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IdentityAttestationRegistry} from "../src/IdentityAttestationRegistry.sol";

contract PassportRegistryStub {
    address public immutable identityRegistry;

    constructor(address registry) {
        identityRegistry = registry;
    }
}

contract IdentityAttestationRegistryTest is Test {
    IdentityAttestationRegistry registry;
    uint256 constant ISSUER_KEY = 0xA11CE;
    bytes32 constant ISSUER_ID = keccak256("guardian");
    address constant OWNER = address(0x1234);

    function setUp() public {
        registry = new IdentityAttestationRegistry(address(this));
        registry.setPassportRegistry(address(this));
        registry.rotateIssuer(ISSUER_ID, vm.addr(ISSUER_KEY));
    }

    function identityRegistry() external view returns (address) {
        return address(registry);
    }

    function claim() internal view returns (IdentityAttestationRegistry.Claim memory result) {
        result = IdentityAttestationRegistry.Claim({
            owner: OWNER,
            claimType: keccak256("ME_ID_PRESENT"),
            issuerId: ISSUER_ID,
            epoch: 1,
            checkedAt: uint64(block.timestamp),
            issuedAt: uint64(block.timestamp),
            expiresAt: uint64(block.timestamp + 3600),
            nonce: 1,
            evidenceDigest: keccak256("observation")
        });
    }

    function sign(IdentityAttestationRegistry.Claim memory value, uint256 key) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, registry.hashClaim(value));
        return abi.encodePacked(r, s, v);
    }

    function test_validClaimAndReplay() public {
        IdentityAttestationRegistry.Claim memory value = claim();
        bytes memory signature = sign(value, ISSUER_KEY);
        bytes32 digest = registry.consumeClaim(value, signature, OWNER);
        assertEq(digest, registry.hashClaim(value));
        vm.expectRevert();
        registry.consumeClaim(value, signature, OWNER);
    }

    function test_badSignerAndOwnerRejected() public {
        IdentityAttestationRegistry.Claim memory value = claim();
        bytes memory wrong = sign(value, 123);
        bytes memory correct = sign(value, ISSUER_KEY);
        vm.expectRevert();
        registry.consumeClaim(value, wrong, OWNER);
        vm.expectRevert();
        registry.consumeClaim(value, correct, address(0x456));
    }

    function test_expiredAndRevokedClaimsRejected() public {
        IdentityAttestationRegistry.Claim memory value = claim();
        bytes memory signature = sign(value, ISSUER_KEY);
        registry.revokeClaim(ISSUER_ID, 1, registry.hashClaim(value));
        vm.expectRevert();
        registry.consumeClaim(value, signature, OWNER);
        value.nonce = 2;
        signature = sign(value, ISSUER_KEY);
        vm.warp(value.expiresAt);
        vm.expectRevert();
        registry.consumeClaim(value, signature, OWNER);
    }

    function test_onlyPassportMayConsumeClaim() public {
        IdentityAttestationRegistry.Claim memory value = claim();
        bytes memory signature = sign(value, ISSUER_KEY);
        vm.prank(address(0xBAD));
        vm.expectRevert();
        registry.consumeClaim(value, signature, OWNER);
    }

    function test_longLivedClaimAndQuarantinedEpochRejected() public {
        IdentityAttestationRegistry.Claim memory value = claim();
        value.expiresAt += 1;
        bytes memory signature = sign(value, ISSUER_KEY);
        vm.expectRevert();
        registry.consumeClaim(value, signature, OWNER);
        value.expiresAt -= 1;
        signature = sign(value, ISSUER_KEY);
        registry.quarantineEpoch(ISSUER_ID, 1);
        vm.expectRevert();
        registry.consumeClaim(value, signature, OWNER);
    }

    function test_retiredEpochCannotEnroll() public {
        IdentityAttestationRegistry.Claim memory value = claim();
        bytes memory signature = sign(value, ISSUER_KEY);
        registry.rotateIssuer(ISSUER_ID, vm.addr(0xB0B));
        vm.expectRevert();
        registry.consumeClaim(value, signature, OWNER);
    }

    function test_claimTimestampBoundsAreExclusiveAndOrdered() public {
        IdentityAttestationRegistry.Claim memory value = claim();
        value.checkedAt += 1;
        bytes memory signature = sign(value, ISSUER_KEY);
        vm.expectRevert(IdentityAttestationRegistry.InvalidClaim.selector);
        registry.consumeClaim(value, signature, OWNER);

        value = claim();
        value.issuedAt += 1;
        signature = sign(value, ISSUER_KEY);
        vm.expectRevert(IdentityAttestationRegistry.InvalidClaim.selector);
        registry.consumeClaim(value, signature, OWNER);

        value = claim();
        value.expiresAt = value.checkedAt;
        signature = sign(value, ISSUER_KEY);
        vm.expectRevert(IdentityAttestationRegistry.InvalidClaim.selector);
        registry.consumeClaim(value, signature, OWNER);
    }

    function test_claimHistoryRemainsReadableAfterExpiry() public {
        IdentityAttestationRegistry.Claim memory value = claim();
        bytes32 digest = registry.consumeClaim(value, sign(value, ISSUER_KEY), OWNER);
        vm.warp(value.expiresAt);
        IdentityAttestationRegistry.Claim memory stored = registry.getClaim(digest);
        assertEq(stored.owner, value.owner);
        assertEq(stored.claimType, value.claimType);
        assertEq(stored.issuerId, value.issuerId);
        assertEq(stored.epoch, value.epoch);
        assertEq(stored.nonce, value.nonce);
        assertEq(stored.evidenceDigest, value.evidenceDigest);
    }

    function test_onlyAdminCanRotateOrQuarantineAndOnlyCurrentSignerCanRevoke() public {
        vm.prank(address(0xBAD));
        vm.expectRevert(IdentityAttestationRegistry.Unauthorized.selector);
        registry.rotateIssuer(ISSUER_ID, vm.addr(0xB0B));

        vm.prank(address(0xBAD));
        vm.expectRevert(IdentityAttestationRegistry.Unauthorized.selector);
        registry.quarantineEpoch(ISSUER_ID, 1);

        vm.prank(vm.addr(0xBAD));
        vm.expectRevert(IdentityAttestationRegistry.Unauthorized.selector);
        registry.revokeClaim(ISSUER_ID, 1, keccak256("claim"));

        vm.prank(vm.addr(ISSUER_KEY));
        registry.revokeClaim(ISSUER_ID, 1, keccak256("claim"));
        assertTrue(registry.revokedClaims(ISSUER_ID, 1, keccak256("claim")));
    }

    function test_passportRegistryLinkMustBeValidAndIsOneTime() public {
        IdentityAttestationRegistry unlinked = new IdentityAttestationRegistry(address(this));
        vm.expectRevert(IdentityAttestationRegistry.InvalidConfiguration.selector);
        unlinked.setPassportRegistry(address(0x1234));

        PassportRegistryStub passportStub = new PassportRegistryStub(address(unlinked));
        unlinked.setPassportRegistry(address(passportStub));
        vm.expectRevert(IdentityAttestationRegistry.InvalidConfiguration.selector);
        unlinked.setPassportRegistry(address(passportStub));
    }

    function test_registryHasNoNativeRecoveryOrTransferPath() public {
        vm.deal(address(this), 1);
        (bool accepted,) = address(registry).call{value: 1}("");
        assertFalse(accepted);
        assertEq(address(registry).balance, 0);
    }
}
