// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IdentityAttestationRegistry} from "../../src/IdentityAttestationRegistry.sol";
import {AgentPassportRegistry} from "../../src/AgentPassportRegistry.sol";
import {GuardianVault} from "../../src/GuardianVault.sol";

contract GuardianVaultHandler is Test {
    uint256 private constant AGENT_KEY = 0xCAFE;
    bytes32 private constant ISSUER_ID = keccak256("guardian");
    bytes32 private constant PAYEE_ID = keccak256("invariant supplier");
    address public constant PAYOUT = address(0xBEEF);
    address public constant RECOVERY_RECIPIENT = address(0xC0DE);

    GuardianVault public immutable vault;
    AgentPassportRegistry public immutable passport;
    IdentityAttestationRegistry public immutable identity;
    address public immutable owner;
    uint256 public immutable agentId;
    uint256 public nextNonce = 1;
    uint256 public initialDeposit;
    uint256 public totalAgentPaid;
    uint256 public totalOwnerRecovered;
    uint256 public successfulPayments;
    uint256 public deniedPayments;
    uint256 public recoveryCount;
    uint256 private trackedDay;
    uint256 private trackedDaySpend;
    mapping(bytes32 => bool) private observedRequests;

    constructor(
        GuardianVault vault_,
        AgentPassportRegistry passport_,
        IdentityAttestationRegistry identity_,
        address owner_,
        uint256 agentId_
    ) {
        vault = vault_;
        passport = passport_;
        identity = identity_;
        owner = owner_;
        agentId = agentId_;
        initialDeposit = address(vault_).balance;
        trackedDay = block.timestamp / 1 days;
    }

    function submitValid(uint256 amountSeed, uint256 relayerSeed) external {
        uint256 amount = bound(amountSeed, 1, 100);
        GuardianVault.PaymentIntent memory intent = _intent(nextNonce++, amount, PAYOUT);
        bytes memory signature = _sign(intent);
        uint256 vaultBefore = address(vault).balance;
        uint256 payoutBefore = PAYOUT.balance;
        uint256 day = block.timestamp / 1 days;
        uint256 spentBefore = vault.spent(day);
        bool eligible = _eligible(intent, day, spentBefore, vaultBefore);
        address relayer = address(uint160(bound(relayerSeed, 1, 0xFFFF)));
        vm.prank(relayer);
        vault.requestPayment(intent, signature);
        _recordPayment(vaultBefore, payoutBefore, intent, eligible, day, spentBefore);
    }

    function submitPoisoned(uint256 amountSeed, uint256 relayerSeed) external {
        uint256 amount = bound(amountSeed, 1, 100);
        GuardianVault.PaymentIntent memory intent = _intent(nextNonce++, amount, address(0xBAD));
        bytes memory signature = _sign(intent);
        uint256 vaultBefore = address(vault).balance;
        uint256 payoutBefore = PAYOUT.balance;
        uint256 day = block.timestamp / 1 days;
        uint256 spentBefore = vault.spent(day);
        bool eligible = _eligible(intent, day, spentBefore, vaultBefore);
        address relayer = address(uint160(bound(relayerSeed, 1, 0xFFFF)));
        vm.prank(relayer);
        vault.requestPayment(intent, signature);
        _recordPayment(vaultBefore, payoutBefore, intent, eligible, day, spentBefore);
    }

    function replayConsumedRequest(uint256 amountSeed, uint256 relayerSeed) external {
        GuardianVault.PaymentIntent memory intent = _intent(nextNonce, bound(amountSeed, 1, 100), PAYOUT);
        bytes memory signature = _sign(intent);
        this.submitValid(amountSeed, relayerSeed);
        uint256 balanceBefore = address(vault).balance;
        uint256 spentBefore = vault.spent(block.timestamp / 1 days);
        (bool success, bytes memory reason) =
            address(vault).call(abi.encodeCall(GuardianVault.requestPayment, (intent, signature)));
        assertFalse(success, "consumed request executed twice");
        assertEq(reason, abi.encodeWithSelector(GuardianVault.InvalidRequest.selector));
        assertEq(address(vault).balance, balanceBefore);
        assertEq(vault.spent(block.timestamp / 1 days), spentBefore);
    }

    function submitInvalidSignature(uint256 amountSeed) external {
        GuardianVault.PaymentIntent memory intent = _intent(nextNonce++, bound(amountSeed, 1, 100), PAYOUT);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(0xBAD, vault.hashPaymentIntent(intent));
        uint256 balanceBefore = address(vault).balance;
        uint256 spentBefore = vault.spent(block.timestamp / 1 days);
        (bool success, bytes memory reason) =
            address(vault).call(abi.encodeCall(GuardianVault.requestPayment, (intent, abi.encodePacked(r, s, v))));
        assertFalse(success, "unauthentic request committed");
        assertEq(reason, abi.encodeWithSelector(GuardianVault.InvalidRequest.selector));
        assertFalse(vault.usedNonces(agentId, intent.nonce));
        assertEq(address(vault).balance, balanceBefore);
        assertEq(vault.spent(block.timestamp / 1 days), spentBefore);
    }

    function changePolicy(uint256 txCapSeed, uint256 dailyCapSeed) external {
        if (vault.frozen()) {
            vm.prank(owner);
            vault.setFrozen(false);
        }
        uint256 perTxCap = bound(txCapSeed, 1, 500);
        uint256 dailyCap = bound(dailyCapSeed, perTxCap, 1_000);
        vm.prank(owner);
        vault.setSpendingCaps(perTxCap, dailyCap);
        if (dailyCapSeed % 2 == 0) {
            vm.prank(owner);
            vault.setFrozen(true);
        }
    }

    function toggleFreeze() external {
        bool nextFrozen = !vault.frozen();
        vm.prank(owner);
        vault.setFrozen(nextFrozen);
    }

    function changePayee(uint256 seed) external {
        if (vault.frozen()) {
            vm.prank(owner);
            vault.setFrozen(false);
        }
        (address payout,, bool active,) = vault.approvedPayees(PAYEE_ID);
        if (active) {
            vm.prank(owner);
            vault.revokePayee(PAYEE_ID);
        }
        if (seed % 2 == 0) {
            (, uint64 version,,) = vault.approvedPayees(PAYEE_ID);
            vm.prank(owner);
            vault.approvePayee(PAYEE_ID, PAYOUT, keccak256(abi.encode(seed, payout)), version, block.timestamp + 1 days);
        }
    }

    function rotateIssuer(uint256 seed) external {
        (address signer,) = identity.issuers(ISSUER_ID);
        address nextSigner = address(uint160(bound(seed, 1, 0xFFFF)));
        if (nextSigner == signer) nextSigner = address(uint160(uint160(nextSigner) + 1));
        vm.prank(owner);
        identity.rotateIssuer(ISSUER_ID, nextSigner);
    }

    function quarantineIssuer() external {
        if (identity.isEpochQuarantined(ISSUER_ID, 1)) return;
        vm.prank(owner);
        identity.quarantineEpoch(ISSUER_ID, 1);
    }

    function recover(uint256 amountSeed) external {
        uint256 balance = address(vault).balance;
        if (balance == 0) return;
        uint256 amount = bound(amountSeed, 1, balance);
        uint256 beforeBalance = RECOVERY_RECIPIENT.balance;
        vm.prank(owner);
        vault.recover(RECOVERY_RECIPIENT, amount);
        totalOwnerRecovered += RECOVERY_RECIPIENT.balance - beforeBalance;
        recoveryCount++;
    }

    function revokeMandate() external {
        AgentPassportRegistry.Mandate memory mandate = passport.getMandate(agentId);
        if (mandate.revoked) return;
        vm.prank(owner);
        passport.revoke(agentId);
    }

    function advanceTime(uint256 daysSeed) external {
        uint256 daysToAdvance = bound(daysSeed, 0, 2);
        vm.warp(vm.getBlockTimestamp() + daysToAdvance * 1 days + 1);
        uint256 currentDay = vm.getBlockTimestamp() / 1 days;
        if (currentDay != trackedDay) {
            trackedDay = currentDay;
            trackedDaySpend = 0;
        }
    }

    function currentDaySpend() external view returns (uint256) {
        return block.timestamp / 1 days == trackedDay ? trackedDaySpend : 0;
    }

    function _intent(uint256 nonce, uint256 amount, address proposedRecipient)
        private
        view
        returns (GuardianVault.PaymentIntent memory)
    {
        (, uint64 payeeVersion,,) = vault.approvedPayees(PAYEE_ID);
        return GuardianVault.PaymentIntent({
            agentId: agentId,
            agentSigner: vm.addr(AGENT_KEY),
            asset: address(0),
            payeeId: PAYEE_ID,
            payeeVersion: payeeVersion,
            proposedRecipient: proposedRecipient,
            amount: amount,
            nonce: nonce,
            deadline: block.timestamp + 1,
            policyVersion: vault.policyVersion(),
            purposeHash: keccak256(abi.encode("invariant payment", nonce))
        });
    }

    function _sign(GuardianVault.PaymentIntent memory intent) private view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(AGENT_KEY, vault.hashPaymentIntent(intent));
        return abi.encodePacked(r, s, v);
    }

    function _eligible(
        GuardianVault.PaymentIntent memory intent,
        uint256 day,
        uint256 spentBefore,
        uint256 vaultBalanceBefore
    ) private view returns (bool) {
        AgentPassportRegistry.Mandate memory mandate = passport.getMandate(agentId);
        (address payout, uint64 payeeVersion, bool active,) = vault.approvedPayees(intent.payeeId);
        uint256 dailyCap = vault.dailyCap();
        return !vault.frozen() && !mandate.revoked && block.timestamp < mandate.expiresAt && mandate.owner == owner
            && mandate.vault == address(vault) && mandate.signer == vm.addr(AGENT_KEY)
            && !identity.isEpochQuarantined(mandate.issuerId, mandate.epoch) && intent.agentId == agentId
            && intent.agentSigner == vm.addr(AGENT_KEY) && intent.policyVersion == vault.policyVersion()
            && intent.deadline > block.timestamp && intent.asset == address(0) && active && payout == PAYOUT
            && intent.payeeVersion == payeeVersion && intent.proposedRecipient == payout && intent.amount > 0
            && intent.amount <= vault.perTxCap() && spentBefore <= dailyCap && intent.amount <= dailyCap - spentBefore
            && intent.amount <= vaultBalanceBefore && vault.spent(day) == spentBefore;
    }

    function _recordPayment(
        uint256 vaultBefore,
        uint256 payoutBefore,
        GuardianVault.PaymentIntent memory intent,
        bool eligible,
        uint256 day,
        uint256 spentBefore
    ) private {
        bytes32 requestHash = vault.hashPaymentIntent(intent);
        assertFalse(observedRequests[requestHash], "duplicate committed decision");
        observedRequests[requestHash] = true;
        assertTrue(vault.usedNonces(agentId, intent.nonce));
        uint256 vaultAfter = address(vault).balance;
        if (vaultBefore > vaultAfter) {
            uint256 amount = vaultBefore - vaultAfter;
            assertTrue(eligible, "outflow without eligible mandate and policy");
            assertEq(intent.proposedRecipient, PAYOUT);
            assertEq(amount, intent.amount);
            assertEq(PAYOUT.balance - payoutBefore, amount);
            assertTrue(vault.usedNonces(agentId, intent.nonce));
            assertEq(vault.spent(day), spentBefore + amount);
            uint256 currentDay = block.timestamp / 1 days;
            if (currentDay != trackedDay) {
                trackedDay = currentDay;
                trackedDaySpend = 0;
            }
            totalAgentPaid += amount;
            trackedDaySpend += amount;
            successfulPayments++;
        } else {
            assertEq(PAYOUT.balance, payoutBefore);
            assertFalse(eligible, "eligible intent did not execute");
            assertEq(vault.spent(day), spentBefore);
            deniedPayments++;
        }
    }
}

contract GuardianVaultInvariantTest is Test {
    uint256 private constant OWNER_KEY = 0xA11CE;
    uint256 private constant ISSUER_KEY = 0xB0B;
    bytes32 private constant ISSUER_ID = keccak256("guardian");
    bytes32 private constant PAYEE_ID = keccak256("invariant supplier");
    address private constant INVARIANT_PAYOUT = address(0xBEEF);

    IdentityAttestationRegistry private identity;
    AgentPassportRegistry private passport;
    GuardianVault private vault;
    GuardianVaultHandler private handler;
    address private owner;

    function setUp() public {
        vm.warp(1_700_000_000);
        owner = vm.addr(OWNER_KEY);
        identity = new IdentityAttestationRegistry(owner);
        passport = new AgentPassportRegistry(address(identity));
        vm.prank(owner);
        identity.setPassportRegistry(address(passport));
        vm.prank(owner);
        identity.rotateIssuer(ISSUER_ID, vm.addr(ISSUER_KEY));
        vault = new GuardianVault(owner, address(passport), address(0));
        vm.deal(owner, 20_000);
        vm.startPrank(owner);
        vault.setSpendingCaps(100, 500);
        vault.approvePayee(PAYEE_ID, INVARIANT_PAYOUT, keccak256("invariant proof"), 0, block.timestamp + 1 days);
        vault.depositNative{value: 10_000}();
        vm.stopPrank();

        IdentityAttestationRegistry.Claim memory claim = IdentityAttestationRegistry.Claim({
            owner: owner,
            claimType: identity.ME_ID_PRESENT(),
            issuerId: ISSUER_ID,
            epoch: 1,
            checkedAt: uint64(block.timestamp),
            issuedAt: uint64(block.timestamp),
            expiresAt: uint64(block.timestamp + 3600),
            nonce: 1,
            evidenceDigest: keccak256("invariant observation")
        });
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ISSUER_KEY, identity.hashClaim(claim));
        vm.prank(owner);
        uint256 agentId = passport.enroll(
            address(vault), vm.addr(0xCAFE), uint64(block.timestamp + 30 days), 0, claim, abi.encodePacked(r, s, v)
        );
        handler = new GuardianVaultHandler(vault, passport, identity, owner, agentId);
        targetContract(address(handler));
    }

    function test_handlerExercisesAllowedAndDeniedPaths() public {
        handler.submitValid(50, 1);
        handler.submitPoisoned(50, 2);
        assertEq(handler.successfulPayments(), 1);
        assertEq(handler.deniedPayments(), 1);
        assertEq(address(vault).balance, 9_950);
    }

    function invariant_nativeBalancesConserveAllConfiguredOutflow() public view {
        assertEq(
            address(vault).balance + handler.PAYOUT().balance + handler.RECOVERY_RECIPIENT().balance,
            handler.initialDeposit()
        );
        assertEq(handler.PAYOUT().balance, handler.totalAgentPaid());
        assertEq(handler.RECOVERY_RECIPIENT().balance, handler.totalOwnerRecovered());
    }

    function invariant_currentDaySpendMatchesObservedSuccessfulPayments() public view {
        assertEq(vault.spent(block.timestamp / 1 days), handler.currentDaySpend());
    }

    function invariant_agentOutflowNeverExceedsInitialCustody() public view {
        assertLe(handler.totalAgentPaid(), handler.initialDeposit());
        assertLe(handler.totalOwnerRecovered(), handler.initialDeposit());
        assertLe(handler.successfulPayments(), handler.nextNonce() - 1);
    }
}
