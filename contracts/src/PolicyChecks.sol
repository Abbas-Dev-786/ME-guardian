// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Stable, ordered denial reasons for authenticated payment intents.
/// @dev Keep the numeric values synchronized with web/shared/reason-codes.json.
library PolicyChecks {
    uint16 internal constant ALLOWED = 0;
    uint16 internal constant VAULT_FROZEN = 1;
    uint16 internal constant MANDATE_REVOKED = 2;
    uint16 internal constant MANDATE_EXPIRED = 3;
    uint16 internal constant ISSUER_EPOCH_QUARANTINED = 4;
    uint16 internal constant INTENT_EXPIRED = 5;
    uint16 internal constant STALE_POLICY_VERSION = 6;
    uint16 internal constant UNSUPPORTED_ASSET = 7;
    uint16 internal constant PAYEE_INACTIVE = 8;
    uint16 internal constant PAYEE_VERSION_MISMATCH = 9;
    uint16 internal constant RECIPIENT_MISMATCH = 10;
    uint16 internal constant ZERO_AMOUNT = 11;
    uint16 internal constant PER_TRANSACTION_CAP = 12;
    uint16 internal constant DAILY_CAP = 13;
    uint16 internal constant INSUFFICIENT_BALANCE = 14;

    struct Input {
        bool frozen;
        bool mandateRevoked;
        bool mandateExpired;
        bool epochQuarantined;
        bool intentExpired;
        bool stalePolicy;
        bool unsupportedAsset;
        bool payeeActive;
        bool payeeVersionMatches;
        bool recipientMatches;
        uint256 amount;
        uint256 perTxCap;
        uint256 spentToday;
        uint256 dailyCap;
        uint256 vaultBalance;
    }

    /// @notice Return the first failing hard check in the canonical order.
    function firstFailure(Input memory input) internal pure returns (uint16) {
        if (input.frozen) return VAULT_FROZEN;
        if (input.mandateRevoked) return MANDATE_REVOKED;
        if (input.mandateExpired) return MANDATE_EXPIRED;
        if (input.epochQuarantined) return ISSUER_EPOCH_QUARANTINED;
        if (input.intentExpired) return INTENT_EXPIRED;
        if (input.stalePolicy) return STALE_POLICY_VERSION;
        if (input.unsupportedAsset) return UNSUPPORTED_ASSET;
        if (!input.payeeActive) return PAYEE_INACTIVE;
        if (!input.payeeVersionMatches) return PAYEE_VERSION_MISMATCH;
        if (!input.recipientMatches) return RECIPIENT_MISMATCH;
        if (input.amount == 0) return ZERO_AMOUNT;
        if (input.amount > input.perTxCap) return PER_TRANSACTION_CAP;
        if (input.spentToday > input.dailyCap || input.amount > input.dailyCap - input.spentToday) return DAILY_CAP;
        if (input.amount > input.vaultBalance) return INSUFFICIENT_BALANCE;
        return ALLOWED;
    }
}
