// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {IdentityAttestationRegistry} from "../src/IdentityAttestationRegistry.sol";
import {AgentPassportRegistry} from "../src/AgentPassportRegistry.sol";
import {GuardianVault} from "../src/GuardianVault.sol";
import {GuardianVaultFactory} from "../src/GuardianVaultFactory.sol";

/// @dev A second, unrelated factory with the same shape, used as a look-alike announcer.
contract LookalikeFactory {
    event VaultCreated(address indexed owner, address indexed vault, uint256 chainId, address asset);

    function announce(address owner, address vault) external {
        emit VaultCreated(owner, vault, block.chainid, address(0));
    }
}

contract GuardianVaultFactoryTest is Test {
    event VaultCreated(address indexed owner, address indexed vault, uint256 chainId, address asset);

    address private constant ALICE = address(0xA11CE);
    address private constant BOB = address(0xB0B);
    address private constant CAROL = address(0xCA201);

    IdentityAttestationRegistry private identity;
    AgentPassportRegistry private passport;
    GuardianVaultFactory private factory;
    bytes private code;

    function setUp() public {
        identity = new IdentityAttestationRegistry(address(this));
        passport = new AgentPassportRegistry(address(identity));
        code = type(GuardianVault).creationCode;
        factory = new GuardianVaultFactory(address(passport), keccak256(code));
        vm.deal(ALICE, 10 ether);
        vm.deal(BOB, 10 ether);
    }

    function _create(address caller, bytes32 salt) private returns (GuardianVault vault) {
        vm.prank(caller);
        vault = GuardianVault(payable(factory.createVault(code, address(0), salt)));
    }

    function _predict(address caller, bytes32 salt, address asset) private view returns (address) {
        bytes memory init = abi.encodePacked(code, abi.encode(caller, address(passport), asset));
        bytes32 ownerSalt = keccak256(abi.encode(caller, salt));
        return address(
            uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(factory), ownerSalt, keccak256(init)))))
        );
    }

    // ---- creation ----------------------------------------------------------------------------

    function test_callerBecomesOwnerAndVaultIsBoundToTheFactoryRegistry() public {
        GuardianVault vault = _create(ALICE, bytes32(uint256(1)));
        assertEq(vault.owner(), ALICE);
        assertEq(vault.passportRegistry(), address(passport));
        assertEq(vault.supportedAsset(), address(0));
        assertEq(factory.vaultOwner(address(vault)), ALICE);
        assertEq(address(vault), _predict(ALICE, bytes32(uint256(1)), address(0)));
    }

    function test_emitsVaultCreatedWithOwnerVaultChainAndAsset() public {
        address expected = _predict(ALICE, bytes32(uint256(7)), address(0));
        vm.expectEmit(true, true, false, true, address(factory));
        emit VaultCreated(ALICE, expected, block.chainid, address(0));
        vm.prank(ALICE);
        factory.createVault(code, address(0), bytes32(uint256(7)));
    }

    function test_oneEventIsEmittedAndItsTopicsAreOwnerThenVault() public {
        vm.recordLogs();
        GuardianVault vault = _create(ALICE, bytes32(0));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 1);
        assertEq(logs[0].emitter, address(factory));
        assertEq(logs[0].topics[0], keccak256("VaultCreated(address,address,uint256,address)"));
        assertEq(address(uint160(uint256(logs[0].topics[1]))), ALICE);
        assertEq(address(uint160(uint256(logs[0].topics[2]))), address(vault));
    }

    function test_twoOwnersGetSeparateVaultsWithDifferentRuntimeCode() public {
        GuardianVault a = _create(ALICE, bytes32(uint256(1)));
        GuardianVault b = _create(BOB, bytes32(uint256(1)));
        assertTrue(address(a) != address(b));
        assertEq(a.owner(), ALICE);
        assertEq(b.owner(), BOB);
        // Immutables make each runtime different, which is why a single runtime hash cannot verify
        // factory vaults and the factory itself is the trust anchor.
        assertTrue(keccak256(address(a).code) != keccak256(address(b).code));
    }

    function test_sameCallerCannotReuseASalt() public {
        _create(ALICE, bytes32(uint256(1)));
        vm.prank(ALICE);
        vm.expectRevert(GuardianVaultFactory.CreateFailed.selector);
        factory.createVault(code, address(0), bytes32(uint256(1)));
        // A different salt works.
        _create(ALICE, bytes32(uint256(2)));
    }

    function test_vaultForAnotherOwnerCannotBeCreatedOrBlocked() public {
        // Bob uses Alice's salt first. It does not touch the address Alice will get.
        _create(BOB, bytes32(uint256(1)));
        GuardianVault a = _create(ALICE, bytes32(uint256(1)));
        assertEq(a.owner(), ALICE);
    }

    // ---- wrong code and bad inputs -----------------------------------------------------------

    function test_rejectsCreationCodeWithAnyChange() public {
        bytes memory appended = abi.encodePacked(code, hex"00");
        vm.prank(ALICE);
        vm.expectRevert(GuardianVaultFactory.UnknownVaultCode.selector);
        factory.createVault(appended, address(0), bytes32(0));

        bytes memory flipped = code;
        flipped[flipped.length - 1] = bytes1(uint8(flipped[flipped.length - 1]) ^ 0x01);
        vm.prank(ALICE);
        vm.expectRevert(GuardianVaultFactory.UnknownVaultCode.selector);
        factory.createVault(flipped, address(0), bytes32(0));

        vm.prank(ALICE);
        vm.expectRevert(GuardianVaultFactory.UnknownVaultCode.selector);
        factory.createVault(hex"", address(0), bytes32(0));
    }

    function test_rejectsAnAssetThatIsNotAContract() public {
        vm.prank(ALICE);
        vm.expectRevert(GuardianVaultFactory.CreateFailed.selector);
        factory.createVault(code, address(0xDEAD), bytes32(0));
    }

    function test_constructorRejectsAnUnusableRegistryOrHash() public {
        bytes32 hash = keccak256(code);
        vm.expectRevert(GuardianVaultFactory.InvalidConfiguration.selector);
        new GuardianVaultFactory(address(0), hash);
        vm.expectRevert(GuardianVaultFactory.InvalidConfiguration.selector);
        new GuardianVaultFactory(address(0xBEEF), hash);
        vm.expectRevert(GuardianVaultFactory.InvalidConfiguration.selector);
        new GuardianVaultFactory(address(passport), bytes32(0));
    }

    function test_aVaultDeployedOutsideTheFactoryIsNotRegistered() public {
        GuardianVault outside = new GuardianVault(ALICE, address(passport), address(0));
        assertEq(outside.owner(), ALICE);
        assertEq(factory.vaultOwner(address(outside)), address(0));
    }

    function test_aLookalikeFactoryCanAnnounceButIsNotTheRealFactory() public {
        LookalikeFactory fake = new LookalikeFactory();
        GuardianVault real = _create(BOB, bytes32(0));
        vm.expectEmit(true, true, false, true, address(fake));
        emit VaultCreated(ALICE, address(real), block.chainid, address(0));
        fake.announce(ALICE, address(real));
        // The real factory's own record still names the real owner.
        assertEq(factory.vaultOwner(address(real)), BOB);
        assertEq(real.owner(), BOB);
    }

    // ---- each owner controls only their own vault --------------------------------------------

    function test_eachOwnerConfiguresOnlyTheirOwnVault() public {
        GuardianVault a = _create(ALICE, bytes32(0));
        GuardianVault b = _create(BOB, bytes32(0));

        vm.prank(ALICE);
        a.setSpendingCaps(50, 200);
        vm.prank(BOB);
        b.setSpendingCaps(70, 300);
        assertEq(a.perTxCap(), 50);
        assertEq(b.perTxCap(), 70);

        vm.prank(BOB);
        vm.expectRevert(GuardianVault.Unauthorized.selector);
        a.setSpendingCaps(1, 2);
        vm.prank(ALICE);
        vm.expectRevert(GuardianVault.Unauthorized.selector);
        b.setFrozen(true);
        vm.prank(CAROL);
        vm.expectRevert(GuardianVault.Unauthorized.selector);
        a.setReviewThreshold(10);

        vm.prank(ALICE);
        a.setFrozen(true);
        assertTrue(a.frozen());
        assertFalse(b.frozen());
    }

    function test_eachOwnerRecoversOnlyTheirOwnFunds() public {
        GuardianVault a = _create(ALICE, bytes32(0));
        GuardianVault b = _create(BOB, bytes32(0));
        vm.prank(ALICE);
        a.depositNative{value: 3 ether}();
        vm.prank(BOB);
        b.depositNative{value: 2 ether}();

        vm.prank(BOB);
        vm.expectRevert(GuardianVault.Unauthorized.selector);
        a.recover(BOB, 1 ether);
        vm.prank(CAROL);
        vm.expectRevert(GuardianVault.Unauthorized.selector);
        b.recover(CAROL, 1 ether);
        assertEq(address(a).balance, 3 ether);
        assertEq(address(b).balance, 2 ether);

        uint256 aliceBefore = ALICE.balance;
        vm.prank(ALICE);
        a.recover(ALICE, 3 ether);
        assertEq(ALICE.balance, aliceBefore + 3 ether);
        assertEq(address(a).balance, 0);
        assertEq(address(b).balance, 2 ether);
    }

    function test_recoveryAndFreezeStillWorkWhenFrozen() public {
        GuardianVault a = _create(ALICE, bytes32(0));
        vm.prank(ALICE);
        a.depositNative{value: 1 ether}();
        vm.prank(ALICE);
        a.setFrozen(true);
        uint256 before = ALICE.balance;
        vm.prank(ALICE);
        a.recover(ALICE, 1 ether);
        assertEq(ALICE.balance, before + 1 ether);
    }

    function test_theFactoryHasNoPowerOverTheVaultsItCreates() public {
        GuardianVault a = _create(ALICE, bytes32(0));
        vm.startPrank(address(factory));
        vm.expectRevert(GuardianVault.Unauthorized.selector);
        a.setFrozen(true);
        vm.expectRevert(GuardianVault.Unauthorized.selector);
        a.recover(address(factory), 0);
        vm.expectRevert(GuardianVault.Unauthorized.selector);
        a.setSpendingCaps(1, 1);
        vm.stopPrank();
    }

    function test_theFactoryExposesNoOwnerOrAdminFunction() public {
        for (uint256 i = 0; i < 4; i++) {
            bytes4[4] memory selectors = [
                bytes4(keccak256("owner()")),
                bytes4(keccak256("admin()")),
                bytes4(keccak256("transferOwnership(address)")),
                bytes4(keccak256("upgradeTo(address)"))
            ];
            (bool ok,) = address(factory).call(abi.encodeWithSelector(selectors[i]));
            assertFalse(ok);
        }
        (bool received,) = address(factory).call{value: 1 wei}("");
        assertFalse(received);
    }

    // ---- fuzz --------------------------------------------------------------------------------

    function testFuzz_ownerIsAlwaysTheCaller(address caller, bytes32 salt) public {
        vm.assume(caller != address(0) && caller != address(factory) && caller.code.length == 0);
        GuardianVault vault = _create(caller, salt);
        assertEq(vault.owner(), caller);
        assertEq(factory.vaultOwner(address(vault)), caller);
        assertEq(address(vault), _predict(caller, salt, address(0)));
    }

    function testFuzz_anotherCallerNeverGetsTheSameVaultAddress(address a, address b, bytes32 salt) public view {
        vm.assume(a != b);
        assertTrue(_predict(a, salt, address(0)) != _predict(b, salt, address(0)));
    }

    function testFuzz_onlyTheExactCreationCodeIsAccepted(uint256 position, uint8 flip) public {
        position = bound(position, 0, code.length - 1);
        flip = uint8(bound(flip, 1, 255));
        bytes memory changed = code;
        changed[position] = bytes1(uint8(changed[position]) ^ flip);
        vm.prank(ALICE);
        vm.expectRevert(GuardianVaultFactory.UnknownVaultCode.selector);
        factory.createVault(changed, address(0), bytes32(0));
    }

    function test_reportsGasAndCodeSizes() public {
        uint256 start = gasleft();
        GuardianVault vault = _create(ALICE, bytes32(0));
        uint256 used = start - gasleft();
        emit log_named_uint("createVault gas", used);
        emit log_named_uint("factory runtime bytes", address(factory).code.length);
        emit log_named_uint("vault runtime bytes", address(vault).code.length);
        assertLt(address(factory).code.length, 24_576);
    }
}
