// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {AgentPassportRegistry} from "./AgentPassportRegistry.sol";
import {PolicyChecks} from "./PolicyChecks.sol";

/// @notice Holds one asset and enforces owner-authorized agent payments.
contract GuardianVault is EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct PaymentIntent {
        uint256 agentId;
        address agentSigner;
        address asset;
        bytes32 payeeId;
        uint64 payeeVersion;
        address proposedRecipient;
        uint256 amount;
        uint256 nonce;
        uint256 deadline;
        uint64 policyVersion;
        bytes32 purposeHash;
    }

    struct ApprovedPayee {
        address payoutAddress;
        uint64 version;
        bool active;
        bytes32 proofDigest;
    }

    error Unauthorized();
    error InvalidInput();
    error InvalidRequest();
    error TransferFailed();

    bytes32 private constant INTENT_TYPEHASH = keccak256(
        "PaymentIntent(uint256 agentId,address agentSigner,address asset,bytes32 payeeId,uint64 payeeVersion,address proposedRecipient,uint256 amount,uint256 nonce,uint256 deadline,uint64 policyVersion,bytes32 purposeHash)"
    );
    address public immutable owner;
    address public immutable passportRegistry;
    address public immutable supportedAsset;
    bool public frozen;
    uint64 public policyVersion = 1;
    uint256 public perTxCap;
    uint256 public dailyCap;
    mapping(uint256 => uint256) public spent;
    mapping(bytes32 => ApprovedPayee) public approvedPayees;
    mapping(uint256 => mapping(uint256 => bool)) public usedNonces;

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
    event PayeeApproved(bytes32 indexed payeeId, address payout, uint64 version, bytes32 proofDigest);
    event PayeeRevoked(bytes32 indexed payeeId, uint64 version);
    event VaultFrozen(bool frozen);
    event SpendingCapsChanged(uint256 perTxCap, uint256 dailyCap, uint64 policyVersion);
    event OwnerRecovered(address asset, address recipient, uint256 amount);

    constructor(address initialOwner, address registry, address asset) EIP712("GuardianVault", "1") {
        if (
            initialOwner == address(0) || registry == address(0) || registry.code.length == 0
                || (asset != address(0) && asset.code.length == 0)
        ) revert InvalidInput();
        owner = initialOwner;
        passportRegistry = registry;
        supportedAsset = asset;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert Unauthorized();
        _;
    }

    /// @notice Deposit the configured native asset.
    function depositNative() external payable {
        if (supportedAsset != address(0) || msg.value == 0) revert InvalidInput();
    }

    /// @notice Deposit the configured ERC-20 asset.
    function depositToken(uint256 amount) external nonReentrant {
        if (supportedAsset == address(0) || amount == 0) revert InvalidInput();
        IERC20(supportedAsset).safeTransferFrom(msg.sender, address(this), amount);
    }

    /// @notice Set per-transaction and UTC calendar-day spending caps.
    function setSpendingCaps(uint256 perTransaction, uint256 perDay) external onlyOwner {
        if (frozen) revert InvalidInput();
        if (perTxCap != perTransaction || dailyCap != perDay) {
            perTxCap = perTransaction;
            dailyCap = perDay;
            policyVersion++;
            emit SpendingCapsChanged(perTransaction, perDay, policyVersion);
        }
    }

    /// @notice Suspend or resume agent payments.
    function setFrozen(bool value) external onlyOwner {
        if (frozen != value) {
            frozen = value;
            policyVersion++;
            emit VaultFrozen(value);
        }
    }

    /// @notice Approve a payee only while the reviewed version and proof deadline are valid.
    /// @param expectedVersion The inactive payee version reviewed by the owner.
    /// @param deadline Exclusive deadline for submitting this approval.
    function approvePayee(
        bytes32 payeeId,
        address payout,
        bytes32 proofDigest,
        uint64 expectedVersion,
        uint256 deadline
    ) external onlyOwner {
        ApprovedPayee storage payee = approvedPayees[payeeId];
        if (
            frozen || payeeId == bytes32(0) || payout == address(0) || proofDigest == bytes32(0) || payee.active
                || payee.version != expectedVersion || block.timestamp >= deadline
        ) {
            revert InvalidInput();
        }
        payee.version++;
        payee.payoutAddress = payout;
        payee.proofDigest = proofDigest;
        payee.active = true;
        emit PayeeApproved(payeeId, payout, payee.version, proofDigest);
    }

    /// @notice Revoke an approved payee, including while frozen.
    function revokePayee(bytes32 payeeId) external onlyOwner {
        ApprovedPayee storage payee = approvedPayees[payeeId];
        if (!payee.active) revert InvalidInput();
        payee.active = false;
        payee.version++;
        emit PayeeRevoked(payeeId, payee.version);
    }

    /// @notice Compute the signed request digest.
    function hashPaymentIntent(PaymentIntent memory intent) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(INTENT_TYPEHASH, intent)));
    }

    /// @notice Authenticate an agent request, then commit a denial or transfer.
    function requestPayment(PaymentIntent calldata intent, bytes calldata signature) external nonReentrant {
        AgentPassportRegistry registry = AgentPassportRegistry(passportRegistry);
        AgentPassportRegistry.Mandate memory mandate = registry.getMandate(intent.agentId);
        bytes32 digest = hashPaymentIntent(intent);
        if (
            mandate.owner != owner || mandate.vault != address(this) || mandate.signer == address(0)
                || mandate.signer != intent.agentSigner || usedNonces[intent.agentId][intent.nonce]
                || ECDSA.recover(digest, signature) != mandate.signer
        ) revert InvalidRequest();

        ApprovedPayee memory payee = approvedPayees[intent.payeeId];
        // Owner contracts may change policy during the recipient callback.
        // Historical context must describe the policy that authorized this decision.
        uint64 decisionPolicyVersion = policyVersion;
        uint16 reason = _denialReason(intent, mandate, payee, registry);
        usedNonces[intent.agentId][intent.nonce] = true;
        if (reason != 0) {
            emit PaymentDenied(digest, intent.agentId, reason);
        } else {
            spent[block.timestamp / 1 days] += intent.amount;
            _transfer(payee.payoutAddress, intent.amount);
            emit PaymentExecuted(digest, intent.payeeId, payee.payoutAddress, intent.amount);
        }
        emit PaymentDecisionContext(
            digest, intent.payeeId, payee.payoutAddress, payee.version, payee.active, decisionPolicyVersion
        );
    }

    function _denialReason(
        PaymentIntent calldata intent,
        AgentPassportRegistry.Mandate memory mandate,
        ApprovedPayee memory payee,
        AgentPassportRegistry registry
    ) internal view returns (uint16) {
        uint256 balance = supportedAsset == address(0)
            ? address(this).balance
            : IERC20(supportedAsset).balanceOf(address(this));
        return PolicyChecks.firstFailure(
            PolicyChecks.Input({
                frozen: frozen,
                mandateRevoked: mandate.revoked,
                mandateExpired: block.timestamp >= mandate.expiresAt,
                epochQuarantined: registry.identityRegistry().isEpochQuarantined(mandate.issuerId, mandate.epoch),
                intentExpired: block.timestamp >= intent.deadline,
                stalePolicy: intent.policyVersion != policyVersion,
                unsupportedAsset: intent.asset != supportedAsset,
                payeeActive: payee.active,
                payeeVersionMatches: intent.payeeVersion == payee.version,
                recipientMatches: intent.proposedRecipient == payee.payoutAddress,
                amount: intent.amount,
                perTxCap: perTxCap,
                spentToday: spent[block.timestamp / 1 days],
                dailyCap: dailyCap,
                vaultBalance: balance
            })
        );
    }

    /// @notice Recover configured assets to an owner-selected address.
    function recover(address recipient, uint256 amount) external nonReentrant onlyOwner {
        if (recipient == address(0) || amount == 0) revert InvalidInput();
        _transfer(recipient, amount);
        emit OwnerRecovered(supportedAsset, recipient, amount);
    }

    function _transfer(address recipient, uint256 amount) private {
        if (supportedAsset == address(0)) {
            // Both callers are non-reentrant. The destination is either the
            // stored approved payee or selected by the owner for recovery.
            // forge-lint: disable-next-line(reentrancy-eth, arbitrary-send-eth)
            (bool success,) = recipient.call{value: amount}("");
            if (!success) revert TransferFailed();
        } else {
            IERC20(supportedAsset).safeTransfer(recipient, amount);
        }
    }
}
