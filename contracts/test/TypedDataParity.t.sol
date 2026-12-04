// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IdentityAttestationRegistry} from "../src/IdentityAttestationRegistry.sol";
import {AgentPassportRegistry} from "../src/AgentPassportRegistry.sol";
import {GuardianVault} from "../src/GuardianVault.sol";

contract TypedDataParityTest is Test {
    address constant TARGET = address(0x1111111111111111111111111111111111111111);
    address constant OWNER = address(0x2222222222222222222222222222222222222222);
    bytes32 constant ID = 0x3333333333333333333333333333333333333333333333333333333333333333;
    bytes32 constant DATA = 0x4444444444444444444444444444444444444444444444444444444444444444;

    function test_claimDigestMatchesViem() public {
        vm.chainId(400);
        IdentityAttestationRegistry instance = new IdentityAttestationRegistry(address(this));
        vm.etch(TARGET, address(instance).code);
        IdentityAttestationRegistry.Claim memory claim = IdentityAttestationRegistry.Claim({
            owner: OWNER,
            claimType: keccak256("ME_ID_PRESENT"),
            issuerId: ID,
            epoch: 1,
            checkedAt: 1700000000,
            issuedAt: 1700000000,
            expiresAt: 1700003600,
            nonce: 7,
            evidenceDigest: DATA
        });
        assertEq(
            IdentityAttestationRegistry(TARGET).hashClaim(claim),
            0x76b3f162083d2e57eba83c2a45aee3e516bcf5e25c9a0ba78fa1e87abbe22933
        );
    }

    function test_paymentDigestMatchesViem() public {
        vm.chainId(400);
        IdentityAttestationRegistry identity = new IdentityAttestationRegistry(address(this));
        AgentPassportRegistry passport = new AgentPassportRegistry(address(identity));
        GuardianVault instance = new GuardianVault(address(this), address(passport), address(0));
        vm.etch(TARGET, address(instance).code);
        GuardianVault.PaymentIntent memory value = GuardianVault.PaymentIntent({
            agentId: 1,
            agentSigner: OWNER,
            asset: address(0),
            payeeId: ID,
            payeeVersion: 1,
            proposedRecipient: OWNER,
            amount: 100,
            nonce: 7,
            deadline: 1700003600,
            policyVersion: 2,
            purposeHash: DATA
        });
        assertEq(
            GuardianVault(TARGET).hashPaymentIntent(value),
            0x7a9cd9fbdc87cb000d093b6b626f14df6eb76919f72a91df6dec804a927f6377
        );
    }
}
