// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IdentityAttestationRegistry} from "../src/IdentityAttestationRegistry.sol";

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
}
