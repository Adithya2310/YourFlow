// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {YourFlowVault} from "../src/YourFlowVault.sol";
import {TestHtsToken, TestRouter} from "./Doubles.sol";

contract YourFlowVaultTest is Test {
    TestHtsToken usdc;
    TestRouter router;
    YourFlowVault vault;

    address owner = address(this);
    address agent = makeAddr("agent");
    address vendor = makeAddr("vendor");
    address attacker = makeAddr("attacker");
    address whbar = makeAddr("whbar");

    uint256 constant USDC = 1e6;
    uint256 constant HBAR = 1e8;
    bytes32 constant INV = keccak256(abi.encode("acme-cloud", "INV-2026-0042"));

    function setUp() public {
        vm.warp(1_780_000_000);
        usdc = new TestHtsToken();
        router = new TestRouter(usdc, 40_443_200); // ~0.404 HBAR per USDC => 80 USDC ~ 32.35 HBAR
        usdc.mint(address(router), 1_000_000 * USDC);
        vm.deal(address(router), 1_000_000 * HBAR);
        vault = new YourFlowVault(address(usdc), whbar, address(router), agent);
        vault.associateStablecoin();
        usdc.associate(); // the owner account must be associated to receive withdrawals, as on Hedera
        usdc.mint(address(vault), 420 * USDC);
        vm.deal(address(vault), 60 * HBAR);
        _mandate(1, vendor);
    }

    function _mandate(uint64 version, address payee) internal {
        address[] memory p = new address[](1);
        p[0] = payee;
        uint256[] memory perInv = new uint256[](1);
        perInv[0] = 1_000 * USDC;
        uint256[] memory perMonth = new uint256[](1);
        perMonth[0] = 1_500 * USDC;
        vault.setMandate(
            keccak256(abi.encode("policy", version)),
            version,
            uint64(block.timestamp + 7 days),
            p,
            perInv,
            perMonth,
            YourFlowVault.Limits({
                monthlyCap: 2_000 * USDC,
                maxSwapInTinybar: 50 * HBAR,
                maxMonthlySellTinybar: 500 * HBAR,
                maxBuyStable: 200 * USDC
            })
        );
    }

    // ---------------------------------------------------------------- acceptance flow

    function test_reserveShowsShortfall_swapCovers_payOnce() public {
        vm.prank(agent);
        vault.reserve(INV, vendor, 500 * USDC);
        assertEq(vault.freeStable(), -80 * int256(USDC));
        assertEq(vault.shortfall(), 80 * USDC);

        // Reservation blocks a buy that would consume the reserved funds.
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(YourFlowVault.ReservedFunds.selector, 100 * USDC, -80 * int256(USDC)));
        vault.buyHbarWithStable(100 * USDC, 0, block.timestamp + 60);

        uint256 hbarBefore = address(vault).balance;
        vm.prank(agent);
        uint256 spent = vault.swapHbarForExactStable(80 * USDC, 40 * HBAR, block.timestamp + 60);
        assertEq(vault.shortfall(), 0);
        assertEq(address(vault).balance, hbarBefore - spent, "unused HBAR refunded");
        assertApproxEqAbs(spent, 3_235_456_000, 1, "smallest sale for exactly 80 USDC");
        assertEq(router.lastPath(0), whbar);
        assertEq(router.lastPath(1), address(usdc));

        vm.prank(agent);
        vault.pay(INV);
        assertEq(usdc.balanceOf(vendor), 500 * USDC);
        assertEq(vault.totalReserved(), 0);

        // Replayed / forwarded invoice: same key cannot be reserved or paid again.
        vm.startPrank(agent);
        vm.expectRevert(abi.encodeWithSelector(YourFlowVault.AlreadyUsed.selector, INV, YourFlowVault.Status.Paid));
        vault.reserve(INV, vendor, 500 * USDC);
        vm.expectRevert(abi.encodeWithSelector(YourFlowVault.NotReserved.selector, INV));
        vault.pay(INV);
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- agent cannot escape the mandate

    function test_agentCannotPayUnlistedPayee() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(YourFlowVault.PayeeNotAllowed.selector, attacker));
        vault.reserve(INV, attacker, 1 * USDC);
    }

    function test_agentHasNoAdminOrWithdrawPower() public {
        vm.startPrank(agent);
        vm.expectRevert(YourFlowVault.NotOwner.selector);
        vault.withdrawStable(1);
        vm.expectRevert(YourFlowVault.NotOwner.selector);
        vault.withdrawHbar(1);
        vm.expectRevert(YourFlowVault.NotOwner.selector);
        vault.setAgent(attacker);
        vm.expectRevert(YourFlowVault.NotOwner.selector);
        vault.transferOwnership(attacker);
        vm.expectRevert(YourFlowVault.NotOwner.selector);
        vault.cancelReservation(INV);
        address[] memory none = new address[](0);
        uint256[] memory zero = new uint256[](0);
        vm.expectRevert(YourFlowVault.NotOwner.selector);
        vault.setMandate(
            bytes32(uint256(1)), 9, uint64(block.timestamp + 1 days), none, zero, zero, YourFlowVault.Limits(0, 0, 0, 0)
        );
        vm.stopPrank();
    }

    function test_strangersCannotActAsAgent() public {
        vm.prank(attacker);
        vm.expectRevert(YourFlowVault.NotAgent.selector);
        vault.reserve(INV, vendor, 1 * USDC);
    }

    function test_perInvoiceCap() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(YourFlowVault.OverInvoiceCap.selector, 1_001 * USDC, 1_000 * USDC));
        vault.reserve(INV, vendor, 1_001 * USDC);
    }

    function test_payeeMonthlyCapAcrossInvoices() public {
        usdc.mint(address(vault), 2_000 * USDC);
        vm.startPrank(agent);
        vault.reserve(keccak256("a"), vendor, 1_000 * USDC);
        vault.pay(keccak256("a"));
        vault.reserve(keccak256("b"), vendor, 600 * USDC);
        vm.expectRevert(abi.encodeWithSelector(YourFlowVault.OverPayeeMonthlyCap.selector, 1_600 * USDC, 1_500 * USDC));
        vault.pay(keccak256("b"));
        vm.stopPrank();
        // A new 30-day window resets spend accounting.
        vm.warp(block.timestamp + 31 days);
        _mandate(2, vendor);
        vm.prank(agent);
        vault.pay(keccak256("b"));
        assertEq(usdc.balanceOf(vendor), 1_600 * USDC);
    }

    function test_swapOnlyCoversShortfall() public {
        vm.prank(agent);
        vm.expectRevert(YourFlowVault.NoShortfall.selector);
        vault.swapHbarForExactStable(1 * USDC, 1 * HBAR, block.timestamp + 60);

        vm.prank(agent);
        vault.reserve(INV, vendor, 500 * USDC);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(YourFlowVault.OverShortfall.selector, 81 * USDC, 80 * USDC));
        vault.swapHbarForExactStable(81 * USDC, 40 * HBAR, block.timestamp + 60);
    }

    function test_swapInputCapped() public {
        vm.prank(agent);
        vault.reserve(INV, vendor, 500 * USDC);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(YourFlowVault.OverSwapCap.selector, 51 * HBAR, 50 * HBAR));
        vault.swapHbarForExactStable(80 * USDC, 51 * HBAR, block.timestamp + 60);
    }

    function test_freeFundsCanBeTraded() public {
        vm.prank(agent);
        uint256 out = vault.buyHbarWithStable(100 * USDC, 1, block.timestamp + 60);
        assertGt(out, 0);
        assertEq(router.lastPath(0), address(usdc));
    }

    // ---------------------------------------------------------------- mandate lifecycle

    function test_payoutChangeInvalidatesOldPayee() public {
        vm.prank(agent);
        vault.reserve(INV, vendor, 100 * USDC);
        _mandate(2, attacker); // owner-approved change of payout wallet
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(YourFlowVault.PayeeNotAllowed.selector, vendor));
        vault.pay(INV);
    }

    function test_mandateVersionMustIncrease() public {
        vm.expectRevert(abi.encodeWithSelector(YourFlowVault.StaleVersion.selector, 1, 1));
        _mandate(1, vendor);
    }

    function test_expiredMandateFailsClosed() public {
        vm.warp(block.timestamp + 8 days);
        vm.prank(agent);
        vm.expectRevert(YourFlowVault.MandateInactive.selector);
        vault.reserve(INV, vendor, 1 * USDC);
    }

    function test_reservedStableCannotBeWithdrawnEvenByOwner() public {
        vm.prank(agent);
        vault.reserve(INV, vendor, 400 * USDC);
        vm.expectRevert(abi.encodeWithSelector(YourFlowVault.ReservedFunds.selector, 21 * USDC, int256(20 * USDC)));
        vault.withdrawStable(21 * USDC);
        vault.withdrawStable(20 * USDC);
    }

    function test_ownerRotationIsTwoStep() public {
        address next = makeAddr("next");
        vault.transferOwnership(next);
        assertEq(vault.owner(), owner);
        vm.prank(attacker);
        vm.expectRevert(YourFlowVault.NotPendingOwner.selector);
        vault.acceptOwnership();
        vm.prank(next);
        vault.acceptOwnership();
        assertEq(vault.owner(), next);
    }

    receive() external payable {}
}
