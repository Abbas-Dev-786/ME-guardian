// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IdentityAttestationRegistry} from "../src/IdentityAttestationRegistry.sol";
import {AgentPassportRegistry} from "../src/AgentPassportRegistry.sol";
import {GuardianVault} from "../src/GuardianVault.sol";

contract VaultTestToken is ERC20 {
    bool public failTransfers;
    constructor() ERC20("Guardian test token", "GTT") {}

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

contract PaymentReentryRecipient {
    bytes private nestedCall;
    bool public attempted;
    bool public nestedCallSucceeded;
    bytes public nestedError;

    function setNestedCall(bytes calldata data) external {
        nestedCall = data;
    }

    receive() external payable {
        if (!attempted) {
            attempted = true;
            (nestedCallSucceeded, nestedError) = address(msg.sender).call(nestedCall);
        }
    }
}

contract PolicyChangingOwner {
    receive() external payable {
        GuardianVault target = GuardianVault(msg.sender);
        target.setSpendingCaps(90, 140);
        target.revokePayee(keccak256("supplier-a"));
        target.setFrozen(true);
    }
}

contract GuardianVaultTest is Test {
    event PaymentDenied(bytes32 indexed requestHash, uint256 indexed agentId, uint16 reasonCode);
    event PaymentExecuted(bytes32 indexed requestHash, bytes32 indexed payeeId, address payout, uint256 amount);
    event PaymentDecisionContext(
        bytes32 indexed requestHash,
        bytes32 indexed payeeId,
        address recordedPayout,
        uint64 payeeVersion,
        bool payeeActive,
        uint64 policyVersion
    );

    uint256 private constant OWNER_KEY = 0xA11CE;
    uint256 private constant ISSUER_KEY = 0xB0B;
    uint256 private constant AGENT_KEY = 0xCAFE;
    uint256 private constant OTHER_AGENT_KEY = 0xCAFF;
    bytes32 private constant ISSUER_ID = keccak256("guardian");
    bytes32 private constant PAYEE_A = keccak256("supplier-a");
    bytes32 private constant PAYEE_B = keccak256("supplier-b");
    address private constant PAYOUT_A = address(0xA001);
    address private constant PAYOUT_B = address(0xB001);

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
        vault.setSpendingCaps(100, 150);
        vault.approvePayee(PAYEE_A, PAYOUT_A, keccak256("vendor proof A"), 0, block.timestamp + 1 days);
        vault.depositNative{value: 1_000}();
        vm.stopPrank();

        IdentityAttestationRegistry.Claim memory claim = makeClaim(owner);
        bytes memory signature = signClaim(claim, ISSUER_KEY);
        vm.prank(owner);
        agentId = passport.enroll(
            address(vault), vm.addr(AGENT_KEY), uint64(vm.getBlockTimestamp() + 30 days), 0, claim, signature
        );
    }

    function makeClaim(address claimOwner) private returns (IdentityAttestationRegistry.Claim memory) {
        return IdentityAttestationRegistry.Claim({
            owner: claimOwner,
            claimType: identity.ME_ID_PRESENT(),
            issuerId: ISSUER_ID,
            epoch: 1,
            checkedAt: uint64(vm.getBlockTimestamp()),
            issuedAt: uint64(vm.getBlockTimestamp()),
            expiresAt: uint64(vm.getBlockTimestamp() + 3600),
            nonce: claimNonce++,
            evidenceDigest: keccak256(abi.encode("owner association", claimNonce))
        });
    }

    function signClaim(IdentityAttestationRegistry.Claim memory claim, uint256 key)
        private
        view
        returns (bytes memory)
    {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, identity.hashClaim(claim));
        return abi.encodePacked(r, s, v);
    }

    function makeIntent(uint256 nonce) private view returns (GuardianVault.PaymentIntent memory) {
        return GuardianVault.PaymentIntent({
            agentId: agentId,
            agentSigner: vm.addr(AGENT_KEY),
            asset: address(0),
            payeeId: PAYEE_A,
            payeeVersion: 1,
            proposedRecipient: PAYOUT_A,
            amount: 100,
            nonce: nonce,
            deadline: vm.getBlockTimestamp() + 300,
            policyVersion: vault.policyVersion(),
            purposeHash: keccak256("maintenance invoice")
        });
    }

    function signedRequest(GuardianVault.PaymentIntent memory intent, uint256 key) private view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, vault.hashPaymentIntent(intent));
        return abi.encodePacked(r, s, v);
    }

    function request(GuardianVault.PaymentIntent memory intent) private {
        vault.requestPayment(intent, signedRequest(intent, AGENT_KEY));
    }

    function assertDenied(GuardianVault.PaymentIntent memory intent, uint16 reasonCode) private {
        bytes32 digest = vault.hashPaymentIntent(intent);
        vm.expectEmit(true, true, false, true, address(vault));
        emit PaymentDenied(digest, intent.agentId, reasonCode);
        request(intent);
        assertTrue(vault.usedNonces(intent.agentId, intent.nonce));
    }

    function test_exactCapsSpendAndPolicyEditsPreserveDailySpend() public {
        GuardianVault.PaymentIntent memory first = makeIntent(1);
        request(first);
        assertEq(PAYOUT_A.balance, 100);
        assertEq(vault.spent(vm.getBlockTimestamp() / 1 days), 100);

        vm.prank(owner);
        vault.setSpendingCaps(100, 200);
        assertEq(vault.spent(vm.getBlockTimestamp() / 1 days), 100);
        GuardianVault.PaymentIntent memory second = makeIntent(2);
        second.policyVersion = vault.policyVersion();
        second.amount = 100;
        request(second);
        assertEq(PAYOUT_A.balance, 200);
        assertEq(vault.spent(vm.getBlockTimestamp() / 1 days), 200);

        uint256 nextDay = (vm.getBlockTimestamp() / 1 days + 1) * 1 days;
        vm.warp(nextDay);
        assertEq(vault.spent(nextDay / 1 days), 0);
        GuardianVault.PaymentIntent memory newDay = makeIntent(3);
        newDay.policyVersion = vault.policyVersion();
        request(newDay);
        assertEq(vault.spent(nextDay / 1 days), 100);
    }

    function test_capExceededConsumesNonceWithoutMovingFundsOrSpend() public {
        GuardianVault.PaymentIntent memory intent = makeIntent(1);
        intent.amount = 101;
        assertDenied(intent, 12);
        assertEq(address(vault).balance, 1_000);
        assertEq(PAYOUT_A.balance, 0);
        assertEq(vault.spent(vm.getBlockTimestamp() / 1 days), 0);
    }

    function test_dailyCapExceededConsumesNonceWithoutMovingFundsOrSpend() public {
        GuardianVault.PaymentIntent memory first = makeIntent(1);
        first.amount = 100;
        request(first);
        GuardianVault.PaymentIntent memory second = makeIntent(2);
        second.amount = 51;
        assertDenied(second, 13);
        assertEq(address(vault).balance, 900);
        assertEq(PAYOUT_A.balance, 100);
        assertEq(vault.spent(vm.getBlockTimestamp() / 1 days), 100);
    }

    function test_twoRequestsCompeteForTheRemainingDailyBudgetAtomically() public {
        GuardianVault.PaymentIntent memory first = makeIntent(1);
        first.amount = 100;
        request(first);

        GuardianVault.PaymentIntent memory competing = makeIntent(2);
        competing.amount = 100;
        assertDenied(competing, 13);

        assertEq(vault.spent(vm.getBlockTimestamp() / 1 days), 100);
        assertEq(PAYOUT_A.balance, 100);
        assertEq(address(vault).balance, 900);
    }

    function test_utcDayBoundaryStartsANewDailyBudget() public {
        uint256 currentDay = vm.getBlockTimestamp() / 1 days;
        GuardianVault.PaymentIntent memory beforeBoundary = makeIntent(1);
        beforeBoundary.amount = 100;
        request(beforeBoundary);
        assertEq(vault.spent(currentDay), 100);

        vm.warp((currentDay + 1) * 1 days);
        GuardianVault.PaymentIntent memory afterBoundary = makeIntent(2);
        afterBoundary.amount = 100;
        request(afterBoundary);

        assertEq(vault.spent(currentDay), 100);
        assertEq(vault.spent(currentDay + 1), 100);
        assertEq(PAYOUT_A.balance, 200);
        assertEq(address(vault).balance, 800);
    }

    function test_deadlineIsExclusiveAndStalePolicyIsAuthenticatedDenial() public {
        GuardianVault.PaymentIntent memory expired = makeIntent(1);
        expired.deadline = vm.getBlockTimestamp();
        assertDenied(expired, 5);

        GuardianVault.PaymentIntent memory stale = makeIntent(2);
        vm.prank(owner);
        vault.setSpendingCaps(101, 151);
        assertDenied(stale, 6);
    }

    function test_wrongAssetUnknownPayeeAndZeroAmountReasons() public {
        GuardianVault.PaymentIntent memory unsupported = makeIntent(1);
        unsupported.asset = address(0x1234);
        assertDenied(unsupported, 7);

        GuardianVault.PaymentIntent memory unknown = makeIntent(2);
        unknown.payeeId = keccak256("unknown");
        assertDenied(unknown, 8);

        GuardianVault.PaymentIntent memory zero = makeIntent(3);
        zero.amount = 0;
        assertDenied(zero, 11);
    }

    function test_payeeVersionAndRecipientAreBoundToStoredDestination() public {
        GuardianVault.PaymentIntent memory staleVersion = makeIntent(1);
        staleVersion.payeeVersion = 2;
        assertDenied(staleVersion, 9);

        GuardianVault.PaymentIntent memory changedRecipient = makeIntent(2);
        changedRecipient.proposedRecipient = PAYOUT_B;
        assertDenied(changedRecipient, 10);
    }

    function test_frozenRevokedExpiredAndQuarantinedMandatesDenyInOrder() public {
        GuardianVault.PaymentIntent memory frozenIntent = makeIntent(1);
        vm.prank(owner);
        vault.setFrozen(true);
        assertDenied(frozenIntent, 1);
        vm.prank(owner);
        vault.setFrozen(false);

        GuardianVault.PaymentIntent memory revokedIntent = makeIntent(2);
        vm.prank(owner);
        passport.revoke(agentId);
        assertDenied(revokedIntent, 2);
    }

    function test_expiredMandateDenial() public {
        AgentPassportRegistry.Mandate memory mandate = passport.getMandate(agentId);
        vm.warp(mandate.expiresAt);
        GuardianVault.PaymentIntent memory intent = makeIntent(1);
        assertDenied(intent, 3);
    }

    function test_expiredEnrollmentProofDoesNotExpireActiveMandate() public {
        AgentPassportRegistry.Mandate memory mandate = passport.getMandate(agentId);
        IdentityAttestationRegistry.Claim memory historical = identity.getClaim(mandate.claimHash);
        vm.warp(historical.expiresAt);
        assertTrue(block.timestamp >= historical.expiresAt);
        assertTrue(block.timestamp < mandate.expiresAt);
        assertFalse(mandate.revoked);

        request(makeIntent(1));

        assertEq(PAYOUT_A.balance, 100);
        assertEq(vault.spent(block.timestamp / 1 days), 100);
    }

    function test_quarantineDenialUsesAuthenticatedRequest() public {
        identity.quarantineEpoch(ISSUER_ID, 1);
        assertDenied(makeIntent(1), 4);
    }

    function test_insufficientBalanceIsAuthenticatedDenial() public {
        vm.prank(owner);
        vault.recover(address(0xC0DE), 1_000);
        GuardianVault.PaymentIntent memory intent = makeIntent(1);
        intent.amount = 1;
        assertDenied(intent, 14);
        assertEq(vault.spent(vm.getBlockTimestamp() / 1 days), 0);
        vm.prank(owner);
        vault.depositNative{value: 1}();
        bytes memory oldSignature = signedRequest(intent, AGENT_KEY);
        vm.expectRevert(GuardianVault.InvalidRequest.selector);
        vault.requestPayment(intent, oldSignature);
        intent.nonce = 2;
        request(intent);
        assertEq(PAYOUT_A.balance, 1);
    }

    function test_duplicateNonceRevertsAndTwoRelayersCannotExecuteTwice() public {
        GuardianVault.PaymentIntent memory intent = makeIntent(1);
        bytes memory signature = signedRequest(intent, AGENT_KEY);
        vm.prank(address(0x1111));
        vault.requestPayment(intent, signature);
        vm.prank(address(0x2222));
        vm.expectRevert(GuardianVault.InvalidRequest.selector);
        vault.requestPayment(intent, signature);
        assertEq(PAYOUT_A.balance, 100);
        assertEq(vault.spent(vm.getBlockTimestamp() / 1 days), 100);
    }

    function test_failedNativeTransferRollsBackNonceSpendAndEvents() public {
        RejectNative recipient = new RejectNative();
        vm.startPrank(owner);
        vault.revokePayee(PAYEE_A);
        vault.approvePayee(
            PAYEE_A, address(recipient), keccak256("rejecting vendor proof"), 2, block.timestamp + 1 days
        );
        vm.stopPrank();

        GuardianVault.PaymentIntent memory intent = makeIntent(1);
        intent.payeeVersion = 3;
        intent.proposedRecipient = address(recipient);
        bytes memory signature = signedRequest(intent, AGENT_KEY);
        vm.recordLogs();
        vm.expectRevert(GuardianVault.TransferFailed.selector);
        vault.requestPayment(intent, signature);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 0);
        assertFalse(vault.usedNonces(agentId, intent.nonce));
        assertEq(vault.spent(vm.getBlockTimestamp() / 1 days), 0);
        assertEq(address(vault).balance, 1_000);
    }

    function test_eventContextCapturesDecisionTimePayee() public {
        GuardianVault.PaymentIntent memory intent = makeIntent(1);
        bytes32 digest = vault.hashPaymentIntent(intent);
        vm.expectEmit(true, true, false, true, address(vault));
        emit PaymentExecuted(digest, PAYEE_A, PAYOUT_A, 100);
        vm.expectEmit(true, true, false, true, address(vault));
        emit PaymentDecisionContext(digest, PAYEE_A, PAYOUT_A, 1, true, vault.policyVersion());
        request(intent);
    }

    function test_eventContextPreservesPolicyAndPayeeBeforeOwnerCallback() public {
        PolicyChangingOwner callback = new PolicyChangingOwner();
        vm.etch(owner, address(callback).code);
        vm.startPrank(owner);
        vault.revokePayee(PAYEE_A);
        vault.approvePayee(PAYEE_A, owner, keccak256("owner contract proof"), 2, block.timestamp + 1 days);
        vm.stopPrank();
        GuardianVault.PaymentIntent memory intent = makeIntent(1);
        intent.payeeVersion = 3;
        intent.proposedRecipient = owner;
        uint64 decisionPolicyVersion = vault.policyVersion();
        uint256 ownerBefore = owner.balance;
        vm.recordLogs();
        request(intent);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool found;
        for (uint256 i; i < logs.length; ++i) {
            if (
                logs[i].emitter == address(vault)
                    && logs[i].topics[0]
                        == keccak256("PaymentDecisionContext(bytes32,bytes32,address,uint64,bool,uint64)")
            ) {
                (address payout, uint64 version, bool active, uint64 policy) =
                    abi.decode(logs[i].data, (address, uint64, bool, uint64));
                assertEq(payout, owner);
                assertEq(version, 3);
                assertTrue(active);
                assertEq(policy, decisionPolicyVersion, "context must retain decision-time policy");
                found = true;
            }
        }
        assertTrue(found);
        assertTrue(vault.frozen());
        assertEq(vault.policyVersion(), decisionPolicyVersion + 2);
        (, uint64 currentVersion, bool currentActive,) = vault.approvedPayees(PAYEE_A);
        assertEq(currentVersion, 4);
        assertFalse(currentActive);
        assertEq(owner.balance - ownerBefore, 100);
        assertEq(vault.spent(vm.getBlockTimestamp() / 1 days), 100);
        assertTrue(vault.usedNonces(agentId, intent.nonce));
    }

    function test_heldSettlementContextPreservesPolicyBeforeOwnerCallback() public {
        PolicyChangingOwner callback = new PolicyChangingOwner();
        vm.etch(owner, address(callback).code);
        vm.startPrank(owner);
        vault.revokePayee(PAYEE_A);
        vault.approvePayee(PAYEE_A, owner, keccak256("owner contract proof"), 2, block.timestamp + 1 days);
        vault.setReviewThreshold(1);
        vm.stopPrank();

        GuardianVault.PaymentIntent memory intent = makeIntent(1);
        intent.payeeVersion = 3;
        intent.proposedRecipient = owner;
        uint64 decisionPolicyVersion = vault.policyVersion();
        uint256 ownerBefore = owner.balance;
        request(intent);
        bytes32 digest = vault.hashPaymentIntent(intent);
        vm.prank(owner);
        vault.approveHeld(digest);

        vm.recordLogs();
        vault.finalizeHeld(digest);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool found;
        for (uint256 i; i < logs.length; ++i) {
            if (
                logs[i].emitter == address(vault)
                    && logs[i].topics[0]
                        == keccak256("PaymentDecisionContext(bytes32,bytes32,address,uint64,bool,uint64)")
            ) {
                (address payout, uint64 version, bool active, uint64 policy) =
                    abi.decode(logs[i].data, (address, uint64, bool, uint64));
                assertEq(payout, owner);
                assertEq(version, 3);
                assertTrue(active);
                assertEq(policy, decisionPolicyVersion, "context must retain finalization-time policy");
                found = true;
            }
        }
        assertTrue(found);
        assertTrue(vault.frozen());
        assertEq(vault.policyVersion(), decisionPolicyVersion + 2);
        assertEq(owner.balance - ownerBefore, 100);
    }

    function test_ownerOnlyControlsFreezeGatesAndPayeeVersionLifecycle() public {
        vm.prank(address(0xBAD));
        vm.expectRevert(GuardianVault.Unauthorized.selector);
        vault.setSpendingCaps(1, 2);
        vm.prank(address(0xBAD));
        vm.expectRevert(GuardianVault.Unauthorized.selector);
        vault.setFrozen(true);

        uint64 initialPolicy = vault.policyVersion();
        vm.prank(owner);
        vault.setSpendingCaps(100, 150);
        assertEq(vault.policyVersion(), initialPolicy);
        vm.prank(owner);
        vault.setFrozen(true);
        assertEq(vault.policyVersion(), initialPolicy + 1);
        vm.prank(owner);
        vm.expectRevert(GuardianVault.InvalidInput.selector);
        vault.setSpendingCaps(200, 300);
        vm.prank(owner);
        vault.revokePayee(PAYEE_A);
        (address previousPayout, uint64 revokedVersion, bool active,) = vault.approvedPayees(PAYEE_A);
        assertEq(previousPayout, PAYOUT_A);
        assertEq(revokedVersion, 2);
        assertFalse(active);
        vm.prank(owner);
        vault.setFrozen(false);
        vm.prank(owner);
        vault.approvePayee(PAYEE_A, PAYOUT_B, keccak256("replacement proof"), 2, block.timestamp + 1 days);
        (address currentPayout, uint64 currentVersion, bool currentActive,) = vault.approvedPayees(PAYEE_A);
        assertEq(currentPayout, PAYOUT_B);
        assertEq(currentVersion, 3);
        assertTrue(currentActive);
    }

    function test_zeroPayeeIdAddressAndProofDigestAreRejected() public {
        vm.startPrank(owner);
        vm.expectRevert(GuardianVault.InvalidInput.selector);
        vault.approvePayee(bytes32(0), PAYOUT_B, keccak256("proof"), 0, block.timestamp + 1 days);
        vm.expectRevert(GuardianVault.InvalidInput.selector);
        vault.approvePayee(PAYEE_B, address(0), keccak256("proof"), 0, block.timestamp + 1 days);
        vm.expectRevert(GuardianVault.InvalidInput.selector);
        vault.approvePayee(PAYEE_B, PAYOUT_B, bytes32(0), 0, block.timestamp + 1 days);
        vm.stopPrank();
    }

    function test_recoveryIsOwnerOnlyAndIndependentOfRegistryAvailability() public {
        vm.prank(address(0xBAD));
        vm.expectRevert(GuardianVault.Unauthorized.selector);
        vault.recover(address(0xC0DE), 1);

        vm.prank(owner);
        vault.setFrozen(true);
        vm.etch(address(passport), bytes(""));
        vm.prank(owner);
        vault.recover(address(0xC0DE), 1_000);
        assertEq(address(0xC0DE).balance, 1_000);
        assertEq(address(vault).balance, 0);
    }

    function test_nativeRouteRejectsZeroAndTokenDeposits() public {
        vm.prank(owner);
        vm.expectRevert(GuardianVault.InvalidInput.selector);
        vault.depositNative();
        vm.expectRevert(GuardianVault.InvalidInput.selector);
        vault.depositToken(1);
        vm.prank(owner);
        vault.depositNative{value: 1}();
        assertEq(address(vault).balance, 1_001);
    }

    function test_tokenDepositPaymentAndRecoveryUseOnlyConfiguredToken() public {
        VaultTestToken token = new VaultTestToken();
        token.mint(owner, 1_000);
        GuardianVault tokenVault = new GuardianVault(owner, address(passport), address(token));
        vm.startPrank(owner);
        tokenVault.setSpendingCaps(100, 150);
        tokenVault.approvePayee(PAYEE_A, PAYOUT_A, keccak256("token vendor proof"), 0, block.timestamp + 1 days);
        token.approve(address(tokenVault), 500);
        tokenVault.depositToken(500);
        vm.stopPrank();

        IdentityAttestationRegistry.Claim memory claim = makeClaim(owner);
        bytes memory claimSignature = signClaim(claim, ISSUER_KEY);
        vm.prank(owner);
        uint256 tokenAgentId = passport.enroll(
            address(tokenVault),
            vm.addr(OTHER_AGENT_KEY),
            uint64(vm.getBlockTimestamp() + 30 days),
            0,
            claim,
            claimSignature
        );
        GuardianVault.PaymentIntent memory intent = makeIntent(1);
        intent.agentId = tokenAgentId;
        intent.agentSigner = vm.addr(OTHER_AGENT_KEY);
        intent.asset = address(token);
        intent.policyVersion = tokenVault.policyVersion();
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(OTHER_AGENT_KEY, tokenVault.hashPaymentIntent(intent));
        token.setFailTransfers(true);
        vm.recordLogs();
        vm.expectRevert(abi.encodeWithSignature("SafeERC20FailedOperation(address)", address(token)));
        tokenVault.requestPayment(intent, abi.encodePacked(r, s, v));
        assertEq(vm.getRecordedLogs().length, 0);
        assertFalse(tokenVault.usedNonces(tokenAgentId, intent.nonce));
        assertEq(tokenVault.spent(vm.getBlockTimestamp() / 1 days), 0);
        assertEq(token.balanceOf(PAYOUT_A), 0);
        assertEq(token.balanceOf(address(tokenVault)), 500);
        token.setFailTransfers(false);
        tokenVault.requestPayment(intent, abi.encodePacked(r, s, v));

        assertEq(token.balanceOf(PAYOUT_A), 100);
        assertEq(token.balanceOf(address(tokenVault)), 400);
        vm.prank(owner);
        tokenVault.recover(address(0xC0DE), 400);
        assertEq(token.balanceOf(address(0xC0DE)), 400);
        assertEq(token.balanceOf(address(tokenVault)), 0);
        vm.prank(owner);
        vm.expectRevert(GuardianVault.InvalidInput.selector);
        tokenVault.depositNative{value: 1}();
    }

    function test_poisonedInvoiceAddressCannotCrossPayeeId() public {
        vm.prank(owner);
        vault.approvePayee(PAYEE_B, PAYOUT_B, keccak256("vendor proof B"), 0, block.timestamp + 1 days);
        GuardianVault.PaymentIntent memory poisoned = makeIntent(1);
        poisoned.proposedRecipient = PAYOUT_B;
        assertDenied(poisoned, 10);

        GuardianVault.PaymentIntent memory validB = makeIntent(2);
        validB.payeeId = PAYEE_B;
        validB.proposedRecipient = PAYOUT_B;
        validB.payeeVersion = 1;
        request(validB);
        assertEq(PAYOUT_A.balance, 0);
        assertEq(PAYOUT_B.balance, 100);
    }

    function test_agentSignerCannotMasqueradeAsDifferentSigner() public {
        GuardianVault.PaymentIntent memory intent = makeIntent(1);
        intent.agentSigner = vm.addr(OTHER_AGENT_KEY);
        bytes memory signature = signedRequest(intent, OTHER_AGENT_KEY);
        vm.expectRevert(GuardianVault.InvalidRequest.selector);
        vault.requestPayment(intent, signature);
        assertFalse(vault.usedNonces(agentId, intent.nonce));
        assertEq(address(vault).balance, 1_000);
    }

    function test_nativeRecipientCallbackCannotReenterPayment() public {
        PaymentReentryRecipient recipient = new PaymentReentryRecipient();
        vm.startPrank(owner);
        vault.revokePayee(PAYEE_A);
        vault.approvePayee(PAYEE_A, address(recipient), keccak256("callback proof"), 2, block.timestamp + 1 days);
        vm.stopPrank();

        GuardianVault.PaymentIntent memory intent = makeIntent(1);
        intent.payeeVersion = 3;
        intent.proposedRecipient = address(recipient);
        intent.amount = 50;
        GuardianVault.PaymentIntent memory nested = makeIntent(2);
        nested.payeeVersion = 3;
        nested.proposedRecipient = address(recipient);
        nested.amount = 50;
        bytes memory signature = signedRequest(nested, AGENT_KEY);
        recipient.setNestedCall(abi.encodeCall(GuardianVault.requestPayment, (nested, signature)));
        request(intent);

        assertTrue(recipient.attempted());
        assertFalse(recipient.nestedCallSucceeded());
        assertEq(recipient.nestedError(), abi.encodeWithSignature("ReentrancyGuardReentrantCall()"));
        assertEq(address(recipient).balance, 50);
        assertEq(address(vault).balance, 950);
        assertTrue(vault.usedNonces(agentId, 1));
        assertFalse(vault.usedNonces(agentId, 2));
        request(nested);
        assertEq(address(recipient).balance, 100);
    }

    function test_deniedIntentThroughTwoRelayersCommitsOnlyOnce() public {
        GuardianVault.PaymentIntent memory intent = makeIntent(1);
        intent.proposedRecipient = PAYOUT_B;
        bytes memory signature = signedRequest(intent, AGENT_KEY);
        vm.prank(address(0x1111));
        vm.recordLogs();
        vault.requestPayment(intent, signature);
        assertEq(vm.getRecordedLogs().length, 2);
        vm.prank(address(0x2222));
        vm.recordLogs();
        vm.expectRevert(GuardianVault.InvalidRequest.selector);
        vault.requestPayment(intent, signature);
        assertEq(vm.getRecordedLogs().length, 0);
        assertTrue(vault.usedNonces(agentId, 1));
        assertEq(vault.spent(vm.getBlockTimestamp() / 1 days), 0);
        assertEq(address(vault).balance, 1000);
        assertEq(PAYOUT_A.balance + PAYOUT_B.balance, 0);
    }

    function test_agentCannotApproveOrRevokeAndFrozenApprovalFails() public {
        vm.startPrank(vm.addr(AGENT_KEY));
        vm.expectRevert(GuardianVault.Unauthorized.selector);
        vault.approvePayee(PAYEE_B, PAYOUT_B, keccak256("proof"), 0, block.timestamp + 1 days);
        vm.expectRevert(GuardianVault.Unauthorized.selector);
        vault.revokePayee(PAYEE_A);
        vm.stopPrank();
        vm.startPrank(owner);
        vault.setFrozen(true);
        vault.revokePayee(PAYEE_A);
        vm.expectRevert(GuardianVault.InvalidInput.selector);
        vault.approvePayee(PAYEE_A, PAYOUT_B, keccak256("proof"), 2, block.timestamp + 1 days);
        vm.stopPrank();
    }

    function test_sameSignerReplacementCannotReviveOldIntent() public {
        GuardianVault.PaymentIntent memory old = makeIntent(1);
        bytes memory oldSignature = signedRequest(old, AGENT_KEY);
        IdentityAttestationRegistry.Claim memory claim = makeClaim(owner);
        bytes memory proof = signClaim(claim, ISSUER_KEY);
        vm.prank(owner);
        uint256 freshId = passport.enroll(
            address(vault), vm.addr(AGENT_KEY), uint64(vm.getBlockTimestamp() + 1 days), agentId, claim, proof
        );
        assertTrue(freshId != agentId);
        assertDenied(old, 2);
        old.agentId = freshId;
        vm.expectRevert(GuardianVault.InvalidRequest.selector);
        vault.requestPayment(old, oldSignature);
        request(old);
        assertEq(PAYOUT_A.balance, 100);
    }

    function test_exactDailyCapAllows100Then50AndDeniesOneMore() public {
        request(makeIntent(1));
        GuardianVault.PaymentIntent memory second = makeIntent(2);
        second.amount = 50;
        request(second);
        GuardianVault.PaymentIntent memory third = makeIntent(3);
        third.amount = 1;
        assertDenied(third, 13);
        assertEq(PAYOUT_A.balance, 150);
        assertEq(vault.spent(vm.getBlockTimestamp() / 1 days), 150);
    }

    function test_missingAndRevokedPayeeContextRetainsExactSnapshot() public {
        GuardianVault.PaymentIntent memory intent = makeIntent(1);
        intent.payeeId = keccak256("missing");
        vm.expectEmit(true, true, false, true, address(vault));
        emit PaymentDenied(vault.hashPaymentIntent(intent), agentId, 8);
        vm.expectEmit(true, true, false, true, address(vault));
        emit PaymentDecisionContext(
            vault.hashPaymentIntent(intent), intent.payeeId, address(0), 0, false, vault.policyVersion()
        );
        request(intent);
        vm.prank(owner);
        vault.revokePayee(PAYEE_A);
        intent = makeIntent(2);
        vm.expectEmit(true, true, false, true, address(vault));
        emit PaymentDenied(vault.hashPaymentIntent(intent), agentId, 8);
        vm.expectEmit(true, true, false, true, address(vault));
        emit PaymentDecisionContext(vault.hashPaymentIntent(intent), PAYEE_A, PAYOUT_A, 2, false, vault.policyVersion());
        request(intent);
    }

    function test_signatureCannotCrossChainOrVaultDomain() public {
        GuardianVault.PaymentIntent memory intent = makeIntent(1);
        bytes memory signature = signedRequest(intent, AGENT_KEY);
        uint256 originalChain = vm.getChainId();
        vm.chainId(originalChain + 1);
        vm.expectRevert(GuardianVault.InvalidRequest.selector);
        vault.requestPayment(intent, signature);
        vm.chainId(originalChain);
        GuardianVault other = new GuardianVault(owner, address(passport), address(0));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(AGENT_KEY, other.hashPaymentIntent(intent));
        vm.recordLogs();
        vm.expectRevert(GuardianVault.InvalidRequest.selector);
        vault.requestPayment(intent, abi.encodePacked(r, s, v));
        assertEq(vm.getRecordedLogs().length, 0);
        assertFalse(vault.usedNonces(agentId, 1));
        request(intent);
        assertEq(PAYOUT_A.balance, 100);
    }

    function test_restoreCapsAndReplaceSignerPreserveSpendAndInvalidateOldPolicy() public {
        request(makeIntent(1));
        GuardianVault.PaymentIntent memory old = makeIntent(2);
        vm.startPrank(owner);
        vault.setSpendingCaps(200, 300);
        vault.setSpendingCaps(100, 150);
        vm.stopPrank();
        assertDenied(old, 6);
        IdentityAttestationRegistry.Claim memory claim = makeClaim(owner);
        bytes memory proof = signClaim(claim, ISSUER_KEY);
        vm.prank(owner);
        uint256 freshId = passport.enroll(
            address(vault), vm.addr(OTHER_AGENT_KEY), uint64(vm.getBlockTimestamp() + 1 days), agentId, claim, proof
        );
        GuardianVault.PaymentIntent memory fresh = makeIntent(3);
        fresh.agentId = freshId;
        fresh.agentSigner = vm.addr(OTHER_AGENT_KEY);
        fresh.amount = 51;
        vm.expectEmit(true, true, false, true, address(vault));
        emit PaymentDenied(vault.hashPaymentIntent(fresh), freshId, 13);
        vault.requestPayment(fresh, signedRequest(fresh, OTHER_AGENT_KEY));
        assertEq(vault.spent(vm.getBlockTimestamp() / 1 days), 100);
        assertEq(PAYOUT_A.balance, 100);
    }
}

contract RejectNative {
    receive() external payable {
        revert();
    }
}
