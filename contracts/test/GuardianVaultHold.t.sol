// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IdentityAttestationRegistry} from "../src/IdentityAttestationRegistry.sol";
import {AgentPassportRegistry} from "../src/AgentPassportRegistry.sol";
import {GuardianVault} from "../src/GuardianVault.sol";

contract HoldTestToken is ERC20 {
    bool public failTransfers;

    constructor() ERC20("Hold test token", "HTT") {}

    function setFailTransfers(bool value) external {
        failTransfers = value;
    }

    function transfer(address to, uint256 value) public override returns (bool) {
        if (failTransfers) return false;
        return super.transfer(to, value);
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

contract GuardianVaultHoldTest is Test {
    uint256 private constant OWNER_KEY = 0xA11CE;
    uint256 private constant ISSUER_KEY = 0xB0B;
    uint256 private constant AGENT_KEY = 0xCAFE;
    bytes32 private constant ISSUER_ID = keccak256("guardian-hold-test");
    bytes32 private constant PAYEE_ID = keccak256("supplier-hold-test");
    address private constant PAYOUT = address(0xA001);

    IdentityAttestationRegistry private identity;
    AgentPassportRegistry private passport;
    GuardianVault private vault;
    address private owner;
    uint256 private agentId;
    uint256 private claimNonce = 1;

    function setUp() public {
        vm.warp(1_700_000_000);
        owner = vm.addr(OWNER_KEY);
        identity = new IdentityAttestationRegistry(address(this));
        passport = new AgentPassportRegistry(address(identity));
        identity.setPassportRegistry(address(passport));
        identity.rotateIssuer(ISSUER_ID, vm.addr(ISSUER_KEY));
        vault = new GuardianVault(owner, address(passport), address(0));

        vm.deal(owner, 10_000);
        vm.startPrank(owner);
        vault.setSpendingCaps(200, 150);
        vault.approvePayee(PAYEE_ID, PAYOUT, keccak256("supplier proof"), 0, block.timestamp + 1 days);
        vault.depositNative{value: 1_000}();
        vm.stopPrank();

        IdentityAttestationRegistry.Claim memory claim = _claim();
        bytes memory claimSignature = _signClaim(claim);
        address signer = vm.addr(AGENT_KEY);
        uint64 mandateExpiry = uint64(block.timestamp + 30 days);
        vm.prank(owner);
        agentId = passport.enroll(address(vault), signer, mandateExpiry, 0, claim, claimSignature);
    }

    function test_holdConsumesNonceButDoesNotReserveSpendOrMoveFunds() public {
        _setThreshold(100);
        GuardianVault.PaymentIntent memory intent = _intent(1, 100);
        bytes32 requestHash = vault.hashPaymentIntent(intent);
        vault.requestPayment(intent, _signIntent(intent));

        (, GuardianVault.HoldStatus status,) = _held(requestHash);
        assertEq(uint8(status), uint8(GuardianVault.HoldStatus.Pending));
        assertTrue(vault.usedNonces(agentId, intent.nonce));
        assertEq(vault.spent(block.timestamp / 1 days), 0);
        assertEq(address(vault).balance, 1_000);
        assertEq(PAYOUT.balance, 0);
    }

    function test_approvalRequiresSeparateFinalizationAndExecutesOnlyOnce() public {
        _setThreshold(100);
        GuardianVault.PaymentIntent memory intent = _intent(1, 100);
        bytes32 requestHash = vault.hashPaymentIntent(intent);
        vault.requestPayment(intent, _signIntent(intent));

        vm.prank(owner);
        vault.approveHeld(requestHash);
        assertEq(PAYOUT.balance, 0);
        assertEq(vault.spent(block.timestamp / 1 days), 0);

        vm.prank(address(0xBEEF));
        vault.finalizeHeld(requestHash);
        assertEq(PAYOUT.balance, 100);
        assertEq(address(vault).balance, 900);
        assertEq(vault.spent(block.timestamp / 1 days), 100);
        vm.expectRevert(GuardianVault.InvalidHold.selector);
        vault.finalizeHeld(requestHash);
    }

    function test_ownerCanDeclineAndAnyoneCanCloseAfterExpiry() public {
        _setThreshold(100);
        GuardianVault.PaymentIntent memory declined = _intent(1, 100);
        bytes32 declinedHash = vault.hashPaymentIntent(declined);
        vault.requestPayment(declined, _signIntent(declined));
        vm.prank(owner);
        vault.declineHeld(declinedHash);
        (, GuardianVault.HoldStatus declinedStatus,) = _held(declinedHash);
        assertEq(uint8(declinedStatus), uint8(GuardianVault.HoldStatus.Declined));

        GuardianVault.PaymentIntent memory expired = _intent(2, 100);
        expired.deadline = block.timestamp + 20;
        bytes32 expiredHash = vault.hashPaymentIntent(expired);
        vault.requestPayment(expired, _signIntent(expired));
        vm.prank(owner);
        vault.approveHeld(expiredHash);
        vm.warp(expired.deadline);
        vault.closeExpiredHold(expiredHash);
        (, GuardianVault.HoldStatus expiredStatus,) = _held(expiredHash);
        assertEq(uint8(expiredStatus), uint8(GuardianVault.HoldStatus.Expired));
        assertEq(PAYOUT.balance, 0);
    }

    function test_finalizationRechecksRevocationAndKeepsHoldUnexecuted() public {
        _setThreshold(100);
        GuardianVault.PaymentIntent memory intent = _intent(1, 100);
        bytes32 requestHash = vault.hashPaymentIntent(intent);
        vault.requestPayment(intent, _signIntent(intent));
        vm.prank(owner);
        vault.approveHeld(requestHash);

        vm.prank(owner);
        vault.revokePayee(PAYEE_ID);
        vm.expectRevert(abi.encodeWithSelector(GuardianVault.HeldPaymentNoLongerValid.selector, 8));
        vault.finalizeHeld(requestHash);

        (, GuardianVault.HoldStatus status,) = _held(requestHash);
        assertEq(uint8(status), uint8(GuardianVault.HoldStatus.Approved));
        assertTrue(vault.usedNonces(agentId, intent.nonce));
        assertEq(vault.spent(block.timestamp / 1 days), 0);
        assertEq(PAYOUT.balance, 0);
    }

    function test_concurrentApprovedHoldsCompeteForDailyBudgetAtFinalization() public {
        _setThreshold(100);
        GuardianVault.PaymentIntent memory first = _intent(1, 100);
        GuardianVault.PaymentIntent memory second = _intent(2, 100);
        bytes32 firstHash = vault.hashPaymentIntent(first);
        bytes32 secondHash = vault.hashPaymentIntent(second);
        vault.requestPayment(first, _signIntent(first));
        vault.requestPayment(second, _signIntent(second));
        vm.startPrank(owner);
        vault.approveHeld(firstHash);
        vault.approveHeld(secondHash);
        vm.stopPrank();

        vault.finalizeHeld(firstHash);
        vm.expectRevert(abi.encodeWithSelector(GuardianVault.HeldPaymentNoLongerValid.selector, 13));
        vault.finalizeHeld(secondHash);
        assertEq(vault.spent(block.timestamp / 1 days), 100);
        assertEq(PAYOUT.balance, 100);
        (, GuardianVault.HoldStatus status,) = _held(secondHash);
        assertEq(uint8(status), uint8(GuardianVault.HoldStatus.Approved));
    }

    function test_failedTransferRollsBackFinalizationAndCanRetry() public {
        HoldTestToken token = new HoldTestToken();
        token.mint(owner, 500);
        GuardianVault tokenVault = new GuardianVault(owner, address(passport), address(token));
        vm.startPrank(owner);
        tokenVault.setSpendingCaps(200, 250);
        tokenVault.approvePayee(PAYEE_ID, PAYOUT, keccak256("token supplier proof"), 0, block.timestamp + 1 days);
        token.approve(address(tokenVault), 500);
        tokenVault.depositToken(500);
        tokenVault.setReviewThreshold(100);
        vm.stopPrank();

        IdentityAttestationRegistry.Claim memory claim = _claim();
        bytes memory claimSignature = _signClaim(claim);
        address signer = vm.addr(AGENT_KEY);
        uint64 mandateExpiry = uint64(block.timestamp + 30 days);
        vm.prank(owner);
        uint256 tokenAgentId = passport.enroll(address(tokenVault), signer, mandateExpiry, 0, claim, claimSignature);
        GuardianVault.PaymentIntent memory intent = _intent(11, 100);
        intent.agentId = tokenAgentId;
        intent.asset = address(token);
        intent.policyVersion = tokenVault.policyVersion();
        bytes32 requestHash = tokenVault.hashPaymentIntent(intent);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(AGENT_KEY, requestHash);
        tokenVault.requestPayment(intent, abi.encodePacked(r, s, v));
        vm.prank(owner);
        tokenVault.approveHeld(requestHash);

        token.setFailTransfers(true);
        vm.expectRevert(abi.encodeWithSignature("SafeERC20FailedOperation(address)", address(token)));
        tokenVault.finalizeHeld(requestHash);
        (, GuardianVault.HoldStatus status,) = _heldFor(tokenVault, requestHash);
        assertEq(uint8(status), uint8(GuardianVault.HoldStatus.Approved));
        assertEq(tokenVault.spent(block.timestamp / 1 days), 0);
        assertEq(token.balanceOf(address(tokenVault)), 500);

        token.setFailTransfers(false);
        tokenVault.finalizeHeld(requestHash);
        assertEq(uint8(_statusFor(tokenVault, requestHash)), uint8(GuardianVault.HoldStatus.Executed));
        assertEq(token.balanceOf(PAYOUT), 100);
    }

    function test_zeroThresholdRetainsP0ExecutionAndHardDenials() public {
        GuardianVault.PaymentIntent memory valid = _intent(1, 100);
        vault.requestPayment(valid, _signIntent(valid));
        assertEq(PAYOUT.balance, 100);

        GuardianVault.PaymentIntent memory invalidPayee = _intent(2, 10);
        invalidPayee.payeeId = keccak256("unknown-payee");
        uint16 denied = _submitAndGetDenial(invalidPayee);
        assertEq(denied, 8);
    }

    function _claim() private returns (IdentityAttestationRegistry.Claim memory claim) {
        claim = IdentityAttestationRegistry.Claim({
            owner: owner,
            claimType: identity.ME_ID_PRESENT(),
            issuerId: ISSUER_ID,
            epoch: 1,
            checkedAt: uint64(block.timestamp),
            issuedAt: uint64(block.timestamp),
            expiresAt: uint64(block.timestamp + 3600),
            nonce: claimNonce++,
            evidenceDigest: keccak256(abi.encode("owner association", claimNonce))
        });
    }

    function _signClaim(IdentityAttestationRegistry.Claim memory claim) private view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ISSUER_KEY, identity.hashClaim(claim));
        return abi.encodePacked(r, s, v);
    }

    function _intent(uint256 nonce, uint256 amount) private view returns (GuardianVault.PaymentIntent memory) {
        return GuardianVault.PaymentIntent({
            agentId: agentId,
            agentSigner: vm.addr(AGENT_KEY),
            asset: address(0),
            payeeId: PAYEE_ID,
            payeeVersion: 1,
            proposedRecipient: PAYOUT,
            amount: amount,
            nonce: nonce,
            deadline: block.timestamp + 300,
            policyVersion: vault.policyVersion(),
            purposeHash: keccak256("hold test")
        });
    }

    function _signIntent(GuardianVault.PaymentIntent memory intent) private view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(AGENT_KEY, vault.hashPaymentIntent(intent));
        return abi.encodePacked(r, s, v);
    }

    function _setThreshold(uint256 threshold) private {
        vm.prank(owner);
        vault.setReviewThreshold(threshold);
    }

    function _held(bytes32 requestHash)
        private
        view
        returns (GuardianVault.PaymentIntent memory intent, GuardianVault.HoldStatus status, uint256 heldAt)
    {
        return vault.getHeldPayment(requestHash);
    }

    function _heldFor(GuardianVault target, bytes32 requestHash)
        private
        view
        returns (GuardianVault.PaymentIntent memory intent, GuardianVault.HoldStatus status, uint256 heldAt)
    {
        return target.getHeldPayment(requestHash);
    }

    function _statusFor(GuardianVault target, bytes32 requestHash) private view returns (GuardianVault.HoldStatus) {
        (, GuardianVault.HoldStatus status,) = target.getHeldPayment(requestHash);
        return status;
    }

    function _submitAndGetDenial(GuardianVault.PaymentIntent memory intent) private returns (uint16 reason) {
        bytes32 requestHash = vault.hashPaymentIntent(intent);
        vm.recordLogs();
        vault.requestPayment(intent, _signIntent(intent));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32 topic = keccak256("PaymentDenied(bytes32,uint256,uint16)");
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter == address(vault) && logs[i].topics[0] == topic) {
                assertEq(logs[i].topics[1], requestHash);
                reason = abi.decode(logs[i].data, (uint16));
                return reason;
            }
        }
        fail("missing PaymentDenied event");
    }
}
