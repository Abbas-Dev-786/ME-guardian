// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IdentityAttestationRegistry} from "../src/IdentityAttestationRegistry.sol";
import {AgentPassportRegistry} from "../src/AgentPassportRegistry.sol";
import {GuardianVault} from "../src/GuardianVault.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

contract GateToken is ERC20 {
    constructor() ERC20("Gate token", "GATE") {}

    function mint(address account, uint256 amount) external {
        _mint(account, amount);
    }
}

contract RejectNative {
    receive() external payable {
        revert();
    }
}

contract Gate1Test is Test {
    event PaymentDenied(bytes32 indexed requestHash, uint256 indexed agentId, uint16 reasonCode);
    uint256 constant OWNER_KEY = 0xA11CE;
    uint256 constant ISSUER_KEY = 0xB0B;
    uint256 constant AGENT_KEY = 0xCAFE;
    bytes32 constant ISSUER = keccak256("guardian");
    bytes32 constant PAYEE = keccak256("supplier");
    address constant RECIPIENT = address(0x1234);
    IdentityAttestationRegistry identity;
    AgentPassportRegistry passport;
    GuardianVault vault;
    address owner;
    uint256 agentId;

    function setUp() public {
        vm.warp(1_700_000_000);
        owner = vm.addr(OWNER_KEY);
        identity = new IdentityAttestationRegistry(address(this));
        passport = new AgentPassportRegistry(address(identity));
        identity.setPassportRegistry(address(passport));
        identity.rotateIssuer(ISSUER, vm.addr(ISSUER_KEY));
        vault = new GuardianVault(owner, address(passport), address(0));
        vm.deal(owner, 10 ether);
        vm.startPrank(owner);
        vault.setSpendingCaps(2 ether, 3 ether);
        vault.approvePayee(PAYEE, RECIPIENT, keccak256("proof"), 0, block.timestamp + 1 days);
        vault.depositNative{value: 5 ether}();
        IdentityAttestationRegistry.Claim memory value = IdentityAttestationRegistry.Claim({
            owner: owner,
            claimType: keccak256("ME_ID_PRESENT"),
            issuerId: ISSUER,
            epoch: 1,
            checkedAt: uint64(block.timestamp),
            issuedAt: uint64(block.timestamp),
            expiresAt: uint64(block.timestamp + 3600),
            nonce: 1,
            evidenceDigest: keccak256("evidence")
        });
        bytes memory signature = sign(identity.hashClaim(value), ISSUER_KEY);
        agentId =
            passport.enroll(address(vault), vm.addr(AGENT_KEY), uint64(block.timestamp + 1 days), 0, value, signature);
        vm.stopPrank();
    }

    function sign(bytes32 digest, uint256 key) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function intent(uint256 nonce) internal view returns (GuardianVault.PaymentIntent memory) {
        return GuardianVault.PaymentIntent({
            agentId: agentId,
            agentSigner: vm.addr(AGENT_KEY),
            asset: address(0),
            payeeId: PAYEE,
            payeeVersion: 1,
            proposedRecipient: RECIPIENT,
            amount: 1 ether,
            nonce: nonce,
            deadline: block.timestamp + 300,
            policyVersion: vault.policyVersion(),
            purposeHash: keccak256("test invoice")
        });
    }

    function test_paymentFreezeAndRecovery() public {
        GuardianVault.PaymentIntent memory value = intent(1);
        vault.requestPayment(value, sign(vault.hashPaymentIntent(value), AGENT_KEY));
        assertEq(RECIPIENT.balance, 1 ether);
        assertEq(address(vault).balance, 4 ether);
        assertEq(vault.spent(block.timestamp / 1 days), 1 ether);
        assertTrue(vault.usedNonces(agentId, 1));

        vm.prank(owner);
        vault.setFrozen(true);
        value = intent(2);
        vault.requestPayment(value, sign(vault.hashPaymentIntent(value), AGENT_KEY));
        assertEq(RECIPIENT.balance, 1 ether);
        assertEq(address(vault).balance, 4 ether);
        assertTrue(vault.usedNonces(agentId, 2));
        assertEq(vault.spent(block.timestamp / 1 days), 1 ether);
        vm.prank(address(0xBAD));
        vm.expectRevert();
        vault.recover(address(0xBEEF), 1 ether);
        vm.prank(owner);
        vault.recover(address(0xBEEF), 4 ether);
        assertEq(address(0xBEEF).balance, 4 ether);
        assertEq(address(vault).balance, 0);
    }

    function test_wrongRecipientDeniedAndNonceConsumed() public {
        GuardianVault.PaymentIntent memory value = intent(1);
        value.proposedRecipient = address(0xBAD);
        bytes32 digest = vault.hashPaymentIntent(value);
        bytes memory signature = sign(digest, AGENT_KEY);
        vm.expectEmit(true, true, false, true, address(vault));
        emit PaymentDenied(digest, agentId, 10);
        vault.requestPayment(value, signature);
        assertEq(address(vault).balance, 5 ether);
        assertEq(RECIPIENT.balance, 0);
        assertTrue(vault.usedNonces(agentId, 1));
        assertEq(vault.spent(block.timestamp / 1 days), 0);
        vm.expectRevert();
        vault.requestPayment(value, signature);
    }

    function test_wrongSignerRevertsWithoutConsumingNonce() public {
        GuardianVault.PaymentIntent memory value = intent(1);
        bytes32 digest = vault.hashPaymentIntent(value);
        bytes memory signature = sign(digest, 0x12345);
        vm.expectRevert();
        vault.requestPayment(value, signature);
        assertFalse(vault.usedNonces(agentId, 1));
        assertEq(address(vault).balance, 5 ether);
    }

    function test_freezeAndUnfreezeInvalidateOldIntent() public {
        GuardianVault.PaymentIntent memory value = intent(1);
        bytes32 digest = vault.hashPaymentIntent(value);
        bytes memory signature = sign(digest, AGENT_KEY);
        vm.startPrank(owner);
        vault.setFrozen(true);
        vault.setFrozen(false);
        vm.stopPrank();
        vm.expectEmit(true, true, false, true, address(vault));
        emit PaymentDenied(digest, agentId, 6);
        vault.requestPayment(value, signature);
        assertTrue(vault.usedNonces(agentId, 1));
        assertEq(address(vault).balance, 5 ether);
    }

    function test_failedNativeTransferRollsBackNonceAndSpend() public {
        RejectNative recipient = new RejectNative();
        vm.startPrank(owner);
        vault.revokePayee(PAYEE);
        vault.approvePayee(PAYEE, address(recipient), keccak256("proof"), 2, block.timestamp + 1 days);
        vm.stopPrank();
        GuardianVault.PaymentIntent memory value = intent(1);
        value.payeeVersion = 3;
        value.proposedRecipient = address(recipient);
        bytes32 digest = vault.hashPaymentIntent(value);
        bytes memory signature = sign(digest, AGENT_KEY);
        vm.expectRevert();
        vault.requestPayment(value, signature);
        assertFalse(vault.usedNonces(agentId, 1));
        assertEq(vault.spent(block.timestamp / 1 days), 0);
        assertEq(address(vault).balance, 5 ether);
    }

    function test_tokenDepositPaymentAndRecovery() public {
        GateToken token = new GateToken();
        token.mint(owner, 10 ether);
        vault = new GuardianVault(owner, address(passport), address(token));
        vm.startPrank(owner);
        vault.setSpendingCaps(2 ether, 3 ether);
        vault.approvePayee(PAYEE, RECIPIENT, keccak256("proof"), 0, block.timestamp + 1 days);
        token.approve(address(vault), 5 ether);
        vault.depositToken(5 ether);
        IdentityAttestationRegistry.Claim memory value = IdentityAttestationRegistry.Claim({
            owner: owner,
            claimType: keccak256("ME_ID_PRESENT"),
            issuerId: ISSUER,
            epoch: 1,
            checkedAt: uint64(block.timestamp),
            issuedAt: uint64(block.timestamp),
            expiresAt: uint64(block.timestamp + 3600),
            nonce: 2,
            evidenceDigest: keccak256("token evidence")
        });
        bytes memory signature = sign(identity.hashClaim(value), ISSUER_KEY);
        agentId =
            passport.enroll(address(vault), vm.addr(AGENT_KEY), uint64(block.timestamp + 1 days), 0, value, signature);
        vm.stopPrank();
        GuardianVault.PaymentIntent memory payment = intent(1);
        payment.asset = address(token);
        vault.requestPayment(payment, sign(vault.hashPaymentIntent(payment), AGENT_KEY));
        assertEq(token.balanceOf(RECIPIENT), 1 ether);
        assertEq(token.balanceOf(address(vault)), 4 ether);
        vm.prank(owner);
        vault.recover(address(0xBEEF), 4 ether);
        assertEq(token.balanceOf(address(0xBEEF)), 4 ether);
        assertEq(token.balanceOf(address(vault)), 0);
    }
}
