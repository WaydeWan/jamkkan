// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {HoldDesk} from "../src/HoldDesk.sol";
import {MockPermit2, MockPool, MockToken} from "./mocks/Mocks.sol";
import {TestBase} from "./utils/Vm.sol";

abstract contract Fixture is TestBase {
    uint256 internal constant QUOTER_KEY = 0xA11CE;
    uint256 internal constant TRADER_KEY = 0xB0B;
    address internal owner = address(0x0911E5);
    address internal agent = address(0xA6E27);
    address internal stranger = address(0x57A46E);
    address internal trader;

    MockToken internal usdt;
    MockToken internal weth;
    MockPool internal pool;
    MockPermit2 internal permit2;
    HoldDesk internal desk;
    uint256 internal salt;

    function _setUp() internal {
        vm.warp(1_800_000_000);
        trader = vm.addr(TRADER_KEY);
        usdt = new MockToken("USDT", 6);
        weth = new MockToken("WETH", 18);
        pool = new MockPool(address(weth), address(usdt));
        permit2 = new MockPermit2();
        pool.set(100e18, 300_000e6); // 3,000 USDT per WETH
        weth.mint(address(pool), 1_000e18);
        usdt.mint(address(pool), 3_000_000e6);
        HoldDesk.Limits memory l = HoldDesk.Limits({
            maxHoldUsdt: 1_000e6,
            maxOpenUsdt: 5_000e6,
            maxDailyUsdt: 50_000e6,
            maxWindow: 8 hours,
            minFeeBpsPerHour: 3,
            maxHoldsPerTrader: 5
        });
        vm.startPrank(owner);
        desk = new HoldDesk(address(usdt), address(permit2), vm.addr(QUOTER_KEY), l);
        desk.setMarket(address(weth), address(pool), true, 600, 200, 500);
        vm.stopPrank();
        usdt.mint(address(desk), 4_000e6);
        weth.mint(address(desk), 1e18);

        usdt.mint(trader, 10_000e6);
        weth.mint(trader, 5e18);
        vm.startPrank(trader);
        usdt.approve(address(desk), type(uint256).max);
        weth.approve(address(desk), type(uint256).max);
        usdt.approve(address(permit2), type(uint256).max);
        weth.approve(address(permit2), type(uint256).max);
        desk.fundPurse(trader, 20e6);
        desk.setAgent(agent, uint40(block.timestamp + 30 days), 2e6, 5e6, 500e6);
        vm.stopPrank();
    }

    function _quote(bool buy, uint128 amountIn) internal returns (HoldDesk.Quote memory q) {
        // 5 bps an hour for four hours, 0.4 USDT at least
        uint256 size = buy ? amountIn : uint256(amountIn) * 3_000e6 / 1e18;
        uint256 fee = size * 20 / 10_000;
        q = HoldDesk.Quote({
            trader: trader,
            asset: address(weth),
            buy: buy,
            amountIn: amountIn,
            minOut: 1,
            fee: uint96(fee < 0.4e6 ? 0.4e6 : fee),
            minFee: 0.05e6,
            window: 4 hours,
            deadline: uint40(block.timestamp + 60),
            salt: bytes32(++salt)
        });
    }

    function _signed(HoldDesk.Quote memory q) internal view returns (bytes memory) {
        return _signAs(QUOTER_KEY, desk.quoteDigest(q));
    }

    function _signAs(uint256 key, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _open(bool buy, uint128 amountIn) internal returns (uint256 id) {
        HoldDesk.Quote memory q = _quote(buy, amountIn);
        bytes memory sig = _signed(q);
        vm.prank(agent);
        id = desk.open(q, sig, keccak256("why"));
    }

    function _hold(uint256 id) internal view returns (HoldDesk.Hold memory h) {
        (
            h.trader, h.openedAt, h.expiry, h.status, h.buy, h.asset, h.minFee, h.price, h.held, h.fee, h.usdtSize, h.byAgent
        ) = desk.holds(id);
    }

    function _purse(address who) internal view returns (uint256 balance) {
        (uint128 b,,,,,,,) = desk.purses(who);
        return b;
    }

    function _takeSignature(uint256 id, uint256 nonce, uint256 deadline, uint256 key) internal view returns (bytes memory) {
        HoldDesk.Hold memory h = _hold(id);
        address tokenIn = h.buy ? address(usdt) : h.asset;
        address tokenOut = h.buy ? h.asset : address(usdt);
        bytes32 witness = keccak256(abi.encode(desk.TAKE_TYPEHASH(), id, tokenOut, uint256(h.held)));
        bytes32 typeHash = keccak256(
            abi.encodePacked(
                "PermitWitnessTransferFrom(TokenPermissions permitted,address spender,uint256 nonce,uint256 deadline,",
                desk.TAKE_WITNESS_TYPE()
            )
        );
        bytes32 structHash = keccak256(
            abi.encode(
                typeHash,
                keccak256(abi.encode(keccak256("TokenPermissions(address token,uint256 amount)"), tokenIn, uint256(h.price))),
                address(desk),
                nonce,
                deadline,
                witness
            )
        );
        return _signAs(key, keccak256(abi.encodePacked("\x19\x01", permit2.domainSeparator(), structHash)));
    }
}

contract HoldDeskTest is Fixture {
    function setUp() public {
        _setUp();
    }

    // ------------------------------------------------------------ opening

    function testOpenBuysNowWithTheDesksMoney() public {
        uint256 deskUsdt = usdt.balanceOf(address(desk));
        uint256 traderUsdt = usdt.balanceOf(trader);
        uint256 id = _open(true, 200e6);
        HoldDesk.Hold memory h = _hold(id);
        assertEq(uint256(h.status), uint256(HoldDesk.Status.Open), "status");
        assertEq(h.price, 200e6, "price");
        assertTrue(h.held > 0.066e18 && h.held < 0.0667e18, "held about 200 USDT of WETH after the fee");
        assertEq(usdt.balanceOf(address(desk)), deskUsdt - 200e6, "the desk paid");
        assertEq(usdt.balanceOf(trader), traderUsdt, "the trader paid nothing");
        assertEq(desk.locked(address(weth)), h.held, "locked");
        assertEq(_purse(trader), 20e6 - 0.4e6, "fee reserved from the purse");
        assertEq(desk.reservedFees(), 0.4e6, "reserved");
        assertEq(desk.openUsdt(), 200e6, "exposure");
    }

    function testOpenSellUsesInventory() public {
        uint256 id = _open(false, 0.05e18);
        HoldDesk.Hold memory h = _hold(id);
        assertEq(h.price, 0.05e18, "price in WETH");
        assertTrue(h.held > 149e6 && h.held < 150e6, "held USDT");
        assertEq(desk.locked(address(usdt)), h.held, "locked USDT");
        assertEq(weth.balanceOf(address(desk)), 0.95e18, "inventory sold");
    }

    function testTraderCanOpenWithoutAgentLimits() public {
        HoldDesk.Quote memory q = _quote(true, 900e6);
        q.fee = 3e6;
        bytes memory sig = _signed(q);
        vm.prank(trader);
        desk.open(q, sig, 0);
        assertEq(desk.openUsdt(), 900e6, "opened");
    }

    function testStrangerCannotSpendThePurse() public {
        HoldDesk.Quote memory q = _quote(true, 200e6);
        bytes memory sig = _signed(q);
        vm.prank(stranger);
        vm.expectRevert(HoldDesk.NotAllowed.selector);
        desk.open(q, sig, 0);
    }

    function testAgentStopsWorkingWhenItsTimeIsUp() public {
        vm.warp(block.timestamp + 31 days);
        HoldDesk.Quote memory q = _quote(true, 200e6);
        bytes memory sig = _signed(q);
        vm.prank(agent);
        vm.expectRevert(HoldDesk.NotAllowed.selector);
        desk.open(q, sig, 0);
    }

    function testTraderCanSwitchTheAgentOffAtOnce() public {
        vm.prank(trader);
        desk.setAgent(address(0), 0, 0, 0, 0);
        HoldDesk.Quote memory q = _quote(true, 200e6);
        bytes memory sig = _signed(q);
        vm.prank(agent);
        vm.expectRevert(HoldDesk.NotAllowed.selector);
        desk.open(q, sig, 0);
    }

    function testAgentFeePerHoldLimit() public {
        HoldDesk.Quote memory q = _quote(true, 200e6);
        q.fee = 2e6 + 1;
        bytes memory sig = _signed(q);
        vm.prank(agent);
        vm.expectRevert(HoldDesk.AgentLimit.selector);
        desk.open(q, sig, 0);
    }

    function testAgentFeePerDayLimit() public {
        for (uint256 i; i < 2; i++) {
            HoldDesk.Quote memory q = _quote(true, 100e6);
            q.fee = 2e6;
            bytes memory sig = _signed(q);
            vm.prank(agent);
            desk.open(q, sig, 0);
        }
        HoldDesk.Quote memory last = _quote(true, 100e6);
        last.fee = 1e6 + 1;
        bytes memory lastSig = _signed(last);
        vm.prank(agent);
        vm.expectRevert(HoldDesk.AgentLimit.selector);
        desk.open(last, lastSig, 0);
        // a new day, a new budget
        vm.warp(block.timestamp + 1 days);
        last.deadline = uint40(block.timestamp + 60);
        lastSig = _signed(last);
        vm.prank(agent);
        desk.open(last, lastSig, 0);
    }

    function testUnusedFeesGoBackToTheDailyBudget() public {
        for (uint256 i; i < 6; i++) {
            HoldDesk.Quote memory q = _quote(true, 100e6);
            q.fee = 2e6; // six of these would be 12 USDT, the daily limit is 5
            bytes memory sig = _signed(q);
            vm.prank(agent);
            uint256 id = desk.open(q, sig, 0);
            vm.prank(agent);
            desk.letGo(id);
        }
        (,,,,,, uint96 spent,) = desk.purses(trader);
        assertEq(spent, 6 * 0.05e6, "only the fees really charged");
    }

    function testTradersOwnHoldsDoNotTouchTheAgentsBudget() public {
        HoldDesk.Quote memory q = _quote(true, 100e6);
        q.fee = 2e6;
        bytes memory sig = _signed(q);
        vm.startPrank(trader);
        uint256 id = desk.open(q, sig, 0);
        desk.letGo(id);
        vm.stopPrank();
        (,,,,,, uint96 spent,) = desk.purses(trader);
        assertEq(spent, 0, "untouched");
    }

    function testAgentSizeLimit() public {
        HoldDesk.Quote memory q = _quote(true, 500e6 + 1);
        bytes memory sig = _signed(q);
        vm.prank(agent);
        vm.expectRevert(HoldDesk.AgentLimit.selector);
        desk.open(q, sig, 0);
    }

    function testEmptyPurse() public {
        vm.prank(trader);
        desk.withdrawPurse(20e6);
        HoldDesk.Quote memory q = _quote(true, 200e6);
        bytes memory sig = _signed(q);
        vm.prank(agent);
        vm.expectRevert(HoldDesk.PurseTooSmall.selector);
        desk.open(q, sig, 0);
    }

    function testQuoteChecks() public {
        HoldDesk.Quote memory q = _quote(true, 200e6);
        bytes memory bad = _signAs(0xBAD, desk.quoteDigest(q));
        vm.startPrank(agent);
        vm.expectRevert(HoldDesk.BadSignature.selector);
        desk.open(q, bad, 0);
        vm.expectRevert(HoldDesk.BadSignature.selector);
        desk.open(q, hex"1234", 0);

        bytes memory sig = _signed(q);
        q.fee = 0.39e6; // any change breaks the signature
        vm.expectRevert(HoldDesk.BadSignature.selector);
        desk.open(q, sig, 0);

        q.fee = 0.4e6;
        desk.open(q, sig, 0);
        vm.expectRevert(HoldDesk.QuoteUsed.selector);
        desk.open(q, sig, 0);
        vm.stopPrank();

        q = _quote(true, 200e6);
        sig = _signed(q);
        vm.warp(q.deadline + 1);
        vm.prank(agent);
        vm.expectRevert(HoldDesk.QuoteExpired.selector);
        desk.open(q, sig, 0);
    }

    function testQuoteIsBoundToDeskAndChain() public {
        HoldDesk.Quote memory q = _quote(true, 200e6);
        bytes memory sig = _signed(q);
        vm.chainId(1);
        vm.prank(agent);
        vm.expectRevert(HoldDesk.BadSignature.selector);
        desk.open(q, sig, 0);
    }

    function testMalleableSignatureRefused() public {
        HoldDesk.Quote memory q = _quote(true, 200e6);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(QUOTER_KEY, desk.quoteDigest(q));
        uint256 n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        bytes memory flipped = abi.encodePacked(r, bytes32(n - uint256(s)), v == 27 ? uint8(28) : uint8(27));
        vm.prank(agent);
        vm.expectRevert(HoldDesk.BadSignature.selector);
        desk.open(q, flipped, 0);
    }

    function testFeeFloorByWindowAndSize() public {
        // 200 USDT * 3 bps/h * 4 h = 0.24 USDT
        HoldDesk.Quote memory q = _quote(true, 200e6);
        q.fee = 239_999;
        bytes memory sig = _signed(q);
        vm.prank(agent);
        vm.expectRevert(HoldDesk.FeeTooLow.selector);
        desk.open(q, sig, 0);
        q.fee = 240_000;
        sig = _signed(q);
        vm.prank(agent);
        desk.open(q, sig, 0);
    }

    function testBadQuotes() public {
        HoldDesk.Quote memory q = _quote(true, 200e6);
        q.window = 8 hours + 1;
        _expectOpen(q, HoldDesk.BadQuote.selector);
        q = _quote(true, 200e6);
        q.window = 0;
        _expectOpen(q, HoldDesk.BadQuote.selector);
        q = _quote(true, 0);
        _expectOpen(q, HoldDesk.BadQuote.selector);
        q = _quote(true, 200e6);
        q.minOut = 0;
        _expectOpen(q, HoldDesk.BadQuote.selector);
        q = _quote(true, 200e6);
        q.minFee = q.fee + 1;
        _expectOpen(q, HoldDesk.BadQuote.selector);
        q = _quote(true, 200e6);
        q.asset = address(0x1234);
        _expectOpen(q, HoldDesk.MarketClosed.selector);
    }

    function testPriceGuards() public {
        HoldDesk.Quote memory q = _quote(true, 200e6);
        q.minOut = 0.0667e18;
        _expectOpen(q, HoldDesk.PriceMoved.selector);
        pool.setTicks(201, 0);
        _expectOpen(_quote(true, 200e6), HoldDesk.TwapDeviation.selector);
        pool.setTicks(-201, 0);
        _expectOpen(_quote(true, 200e6), HoldDesk.TwapDeviation.selector);
        pool.setTicks(200, 0);
        _open(true, 200e6);
    }

    function testDeskLimits() public {
        HoldDesk.Quote memory q = _quote(true, 1_000e6 + 1);
        q.fee = 10e6;
        bytes memory sig = _signed(q);
        vm.prank(trader);
        vm.expectRevert(HoldDesk.HoldTooLarge.selector);
        desk.open(q, sig, 0);

        usdt.mint(address(desk), 10_000e6);
        vm.prank(trader);
        desk.fundPurse(trader, 100e6);
        for (uint256 i; i < 5; i++) {
            q = _quote(true, 1_000e6);
            q.fee = 2e6;
            sig = _signed(q);
            vm.prank(trader);
            desk.open(q, sig, 0);
        }
        q = _quote(true, 100e6);
        sig = _signed(q);
        vm.prank(trader);
        vm.expectRevert(HoldDesk.TooManyHolds.selector);
        desk.open(q, sig, 0);
        // another trader meets the desk's own cap
        q.trader = stranger;
        q.salt = bytes32(uint256(999));
        vm.prank(trader);
        desk.fundPurse(stranger, 10e6);
        sig = _signed(q);
        vm.prank(stranger);
        vm.expectRevert(HoldDesk.DeskFull.selector);
        desk.open(q, sig, 0);

        // letting go frees exposure but not the day's volume, so a stolen pricing key cannot churn the desk
        for (uint256 id = 1; id <= 5; id++) {
            vm.prank(trader);
            desk.letGo(id);
        }
        vm.prank(owner);
        desk.setLimits(HoldDesk.Limits(1_000e6, 5_000e6, 5_050e6, 8 hours, 3, 5));
        vm.prank(stranger);
        vm.expectRevert(HoldDesk.DailyVolume.selector);
        desk.open(q, sig, 0);
        uint256 tomorrow = 1_800_000_000 + 1 days;
        vm.warp(tomorrow);
        q.deadline = uint40(tomorrow + 60);
        sig = _signed(q);
        vm.prank(stranger);
        desk.open(q, sig, 0);
        assertEq(desk.volumeToday(), 100e6, "a new day starts at zero");
    }

    function testCannotHoldMoreThanTheInventory() public {
        _expectOpen(_quote(false, 1.01e18), HoldDesk.NotEnoughInventory.selector);
    }

    function testLockedTokensAreNotInventory() public {
        _open(true, 400e6);
        uint256 locked = desk.locked(address(weth));
        assertEq(desk.free(address(weth)), 1e18, "free is the old inventory only");
        assertTrue(locked > 0, "locked");
        vm.prank(owner);
        vm.expectRevert(HoldDesk.NotEnoughInventory.selector);
        desk.withdraw(address(weth), 1e18 + 1);
    }

    function testPauseStopsOpeningOnly() public {
        uint256 id = _open(true, 200e6);
        vm.prank(owner);
        desk.setOpeningPaused(true);
        _expectOpen(_quote(true, 200e6), HoldDesk.OpeningPaused.selector);
        vm.startPrank(trader);
        desk.take(id);
        desk.withdrawPurse(1e6);
        vm.stopPrank();
    }

    // ------------------------------------------------------------ yes

    function testTakeAtTheHeldPriceAfterTheMarketMoved() public {
        uint256 id = _open(true, 200e6);
        uint256 held = _hold(id).held;
        pool.movePrice(800); // WETH is 8% dearer now
        vm.warp(block.timestamp + 1 hours);
        uint256 before = weth.balanceOf(trader);
        vm.prank(trader);
        desk.take(id);
        assertEq(weth.balanceOf(trader) - before, held, "the tokens that were on hold");
        assertEq(usdt.balanceOf(trader), 10_000e6 - 20e6 - 200e6, "paid the old price");
        assertEq(_purse(trader), 20e6 - 0.1e6, "one of four hours charged");
        assertEq(desk.feesEarned(), 0.1e6, "fee earned");
        assertEq(desk.reservedFees(), 0, "nothing in reserve");
        assertEq(desk.openUsdt(), 0, "exposure back");
        assertEq(desk.openHoldsOf(trader), 0, "count back");
        assertEq(desk.locked(address(weth)), 0, "unlocked");
    }

    function testTakeSellHold() public {
        uint256 id = _open(false, 0.05e18);
        uint256 held = _hold(id).held;
        pool.movePrice(-900);
        uint256 before = usdt.balanceOf(trader);
        vm.prank(trader);
        desk.take(id);
        assertEq(usdt.balanceOf(trader) - before, held, "USDT at the old price");
        assertEq(weth.balanceOf(trader), 5e18 - 0.05e18, "gave the WETH");
        assertEq(weth.balanceOf(address(desk)), 1e18, "inventory back to where it was");
    }

    function testOnlyTheTraderTakes() public {
        uint256 id = _open(true, 200e6);
        vm.prank(agent);
        vm.expectRevert(HoldDesk.NotTrader.selector);
        desk.take(id);
        vm.prank(owner);
        vm.expectRevert(HoldDesk.NotTrader.selector);
        desk.take(id);
    }

    function testTakeUntilTheLastSecond() public {
        uint256 id = _open(true, 200e6);
        uint256 expiry = _hold(id).expiry;
        vm.warp(expiry);
        vm.prank(trader);
        desk.take(id);
        assertEq(desk.feesEarned(), 0.4e6, "full fee");
        id = _open(true, 200e6);
        vm.warp(_hold(id).expiry + 1);
        vm.prank(trader);
        vm.expectRevert(HoldDesk.HoldExpired.selector);
        desk.take(id);
    }

    function testTakeTwice() public {
        uint256 id = _open(true, 200e6);
        vm.startPrank(trader);
        desk.take(id);
        vm.expectRevert(HoldDesk.HoldNotOpen.selector);
        desk.take(id);
        vm.stopPrank();
    }

    function testTakeWithOneSignatureAndNoGas() public {
        uint256 id = _open(true, 200e6);
        uint256 held = _hold(id).held;
        bytes memory sig = _takeSignature(id, 7, block.timestamp + 600, TRADER_KEY);
        uint256 before = weth.balanceOf(trader);
        vm.prank(stranger); // anyone can relay
        desk.takeWithSignature(id, 7, block.timestamp + 600, sig);
        assertEq(weth.balanceOf(trader) - before, held, "delivered to the trader, not to the relayer");
        assertEq(weth.balanceOf(stranger), 0, "relayer got nothing");
    }

    function testSignatureIsBoundToTheHold() public {
        uint256 a = _open(true, 200e6);
        uint256 b = _open(true, 200e6);
        bytes memory sig = _takeSignature(a, 7, block.timestamp + 600, TRADER_KEY);
        vm.expectRevert();
        desk.takeWithSignature(b, 7, block.timestamp + 600, sig);
        desk.takeWithSignature(a, 7, block.timestamp + 600, sig);
        vm.expectRevert(HoldDesk.HoldNotOpen.selector);
        desk.takeWithSignature(a, 7, block.timestamp + 600, sig);
    }

    function testAgentCannotSignForTheTrader() public {
        uint256 id = _open(true, 200e6);
        bytes memory sig = _takeSignature(id, 7, block.timestamp + 600, 0xBAD);
        vm.prank(agent);
        vm.expectRevert();
        desk.takeWithSignature(id, 7, block.timestamp + 600, sig);
    }

    // ------------------------------------------------------------ no

    function testLetGoEarlyGivesBackTheUnusedFee() public {
        uint256 id = _open(true, 200e6);
        vm.warp(block.timestamp + 30 minutes);
        vm.prank(agent);
        desk.letGo(id);
        assertEq(desk.feesEarned(), 0.05e6, "the minimum fee: half an hour would be 0.05 as well");
        assertEq(_purse(trader), 20e6 - 0.05e6, "rest returned");
        assertEq(desk.locked(address(weth)), 0, "the WETH is the desk's now");
        assertGe(desk.free(address(weth)), 1.066e18, "inventory grew");
    }

    function testMinimumFee() public {
        uint256 id = _open(true, 200e6);
        vm.prank(trader);
        desk.letGo(id);
        assertEq(desk.feesEarned(), 0.05e6, "minimum fee");
    }

    function testStrangerCanOnlyClearExpiredHolds() public {
        uint256 id = _open(true, 200e6);
        vm.prank(stranger);
        vm.expectRevert(HoldDesk.NotAllowed.selector);
        desk.letGo(id);
        vm.warp(_hold(id).expiry + 1);
        vm.prank(stranger);
        desk.letGo(id);
        assertEq(desk.feesEarned(), 0.4e6, "full fee");
        assertEq(_purse(trader), 20e6 - 0.4e6, "nothing back");
    }

    function testMostATraderCanLoseIsTheFee() public {
        uint256 usdtBefore = usdt.balanceOf(trader);
        uint256 wethBefore = weth.balanceOf(trader);
        uint256 id = _open(true, 400e6);
        pool.movePrice(-6_000); // the market falls 60%
        vm.warp(_hold(id).expiry + 1);
        desk.letGo(id);
        assertEq(usdt.balanceOf(trader), usdtBefore, "wallet untouched");
        assertEq(weth.balanceOf(trader), wethBefore, "wallet untouched");
        assertEq(_purse(trader), 20e6 - 0.8e6, "lost the fee, nothing else");
    }

    // ------------------------------------------------------------ cash out

    function testCashOutPaysTheGainWithoutTheTradersMoney() public {
        uint256 id = _open(true, 200e6);
        pool.movePrice(500);
        vm.warp(block.timestamp + 1 hours);
        uint256 deskUsdt = usdt.balanceOf(address(desk));
        vm.prank(agent);
        uint256 gain = desk.cashOut(id, 5e6);
        assertGe(gain, 5e6, "gain");
        assertEq(_purse(trader), 20e6 - 0.1e6 + gain, "gain and unused fee in the purse");
        assertEq(usdt.balanceOf(address(desk)), deskUsdt + 200e6 + gain, "the desk has its price back");
        vm.prank(trader);
        desk.withdrawPurse(uint128(gain)); // it is the trader's money
    }

    function testCashOutSellHold() public {
        uint256 id = _open(false, 0.05e18);
        pool.movePrice(-500);
        vm.prank(agent);
        uint256 gain = desk.cashOut(id, 1e6);
        assertGe(gain, 6e6, "gain");
        assertEq(weth.balanceOf(address(desk)), 1e18, "the desk has exactly its WETH back");
    }

    function testCashOutNeverCostsTheDesk() public {
        uint256 id = _open(true, 200e6);
        vm.prank(agent);
        vm.expectRevert(HoldDesk.NoGain.selector);
        desk.cashOut(id, 0); // round trip costs two pool fees
        pool.movePrice(500);
        vm.prank(agent);
        vm.expectRevert(HoldDesk.NoGain.selector);
        desk.cashOut(id, 100e6); // less than the agent asked for
        vm.prank(stranger);
        vm.expectRevert(HoldDesk.NotAllowed.selector);
        desk.cashOut(id, 0);
        pool.setTicks(501, 0);
        vm.prank(agent);
        vm.expectRevert(HoldDesk.TwapDeviation.selector);
        desk.cashOut(id, 0);
        pool.setTicks(0, 0);
        vm.warp(_hold(id).expiry + 1);
        vm.prank(agent);
        vm.expectRevert(HoldDesk.HoldExpired.selector);
        desk.cashOut(id, 0);
    }

    // ------------------------------------------------------------ owner and quoter

    function testOwnerCannotReachPursesFeesOrHolds() public {
        _open(true, 200e6);
        _open(false, 0.05e18);
        uint256 freeUsdt = desk.free(address(usdt));
        uint256 owed = desk.locked(address(usdt)) + desk.totalPurses() + desk.reservedFees();
        assertEq(usdt.balanceOf(address(desk)), freeUsdt + owed, "books match");
        vm.startPrank(owner);
        vm.expectRevert(HoldDesk.NotEnoughInventory.selector);
        desk.withdraw(address(usdt), freeUsdt + 1);
        desk.withdraw(address(usdt), freeUsdt);
        vm.stopPrank();
        assertEq(usdt.balanceOf(address(desk)), owed, "what is owed stays");
    }

    function testMarketPoolCannotBeSwapped() public {
        MockPool other = new MockPool(address(weth), address(usdt));
        vm.startPrank(owner);
        vm.expectRevert(HoldDesk.BadMarket.selector);
        desk.setMarket(address(weth), address(other), true, 600, 200, 500);
        // the owner cannot make open holds impossible to cash out either
        vm.expectRevert(HoldDesk.BadMarket.selector);
        desk.setMarket(address(weth), address(pool), true, 600, 200, 499);
        vm.expectRevert(HoldDesk.BadMarket.selector);
        desk.setMarket(address(weth), address(pool), true, 3600, 200, 500);
        desk.setMarket(address(weth), address(pool), false, 600, 100, 600);
        vm.stopPrank();
        _expectOpen(_quote(true, 200e6), HoldDesk.MarketClosed.selector);
    }

    function testMarketMustPairWithUsdt() public {
        MockToken other = new MockToken("X", 18);
        MockPool wrong = new MockPool(address(weth), address(other));
        vm.prank(owner);
        vm.expectRevert(HoldDesk.BadMarket.selector);
        desk.setMarket(address(other), address(wrong), true, 600, 200, 500);
    }

    function testOnlyOwner() public {
        vm.startPrank(stranger);
        vm.expectRevert(HoldDesk.NotOwner.selector);
        desk.withdraw(address(usdt), 1);
        vm.expectRevert(HoldDesk.NotOwner.selector);
        desk.setQuoter(stranger);
        vm.expectRevert(HoldDesk.NotOwner.selector);
        desk.setOpeningPaused(true);
        vm.expectRevert(HoldDesk.NotOwner.selector);
        desk.proposeOwner(stranger);
        vm.expectRevert(HoldDesk.NotOwner.selector);
        desk.acceptOwner();
        vm.expectRevert(HoldDesk.NotOwner.selector);
        desk.unwind(address(weth), false, 1, 1);
        vm.stopPrank();
        vm.prank(owner);
        desk.proposeOwner(stranger);
        vm.prank(stranger);
        desk.acceptOwner();
        assertEq(desk.owner(), stranger, "two-step handover");
    }

    function testQuoterMovesNothingOut() public {
        vm.startPrank(vm.addr(QUOTER_KEY));
        vm.expectRevert(HoldDesk.NotOwner.selector);
        desk.withdraw(address(usdt), 1);
        vm.expectRevert(HoldDesk.NotOwner.selector);
        desk.unwind(address(weth), false, 0.1e18, 290e6);
        vm.stopPrank();
        // the owner may unwind inventory through the pool, the proceeds stay in the desk
        vm.startPrank(owner);
        uint256 before = usdt.balanceOf(address(desk));
        uint256 out = desk.unwind(address(weth), false, 0.1e18, 290e6);
        assertEq(usdt.balanceOf(address(desk)), before + out, "proceeds stay");
        vm.expectRevert(HoldDesk.PriceMoved.selector);
        desk.unwind(address(weth), false, 0.1e18, 400e6);
        vm.stopPrank();
    }

    function testCallbackOnlyFromThePoolDuringASwap() public {
        vm.expectRevert(HoldDesk.BadCallback.selector);
        desk.uniswapV3SwapCallback(1, -1, abi.encode(address(usdt)));
        vm.prank(address(pool));
        vm.expectRevert(HoldDesk.BadCallback.selector);
        desk.uniswapV3SwapCallback(1, -1, abi.encode(address(usdt)));
    }

    function testTransferFailureReverts() public {
        uint256 id = _open(true, 200e6);
        usdt.setReturnsFalse(true);
        vm.prank(trader);
        vm.expectRevert(HoldDesk.TransferFailed.selector);
        desk.take(id);
        vm.prank(trader);
        vm.expectRevert(HoldDesk.TransferFailed.selector);
        desk.withdrawPurse(1e6);
    }

    function testBadLimits() public {
        HoldDesk.Limits memory l = HoldDesk.Limits(0, 1, 1, 60, 0, 1);
        vm.startPrank(owner);
        vm.expectRevert(HoldDesk.BadLimits.selector);
        desk.setLimits(l);
        l = HoldDesk.Limits(10, 5, 10, 60, 0, 1);
        vm.expectRevert(HoldDesk.BadLimits.selector);
        desk.setLimits(l);
        l = HoldDesk.Limits(10, 10, 9, 60, 0, 1);
        vm.expectRevert(HoldDesk.BadLimits.selector);
        desk.setLimits(l);
        l = HoldDesk.Limits(10, 10, 10, 59, 0, 1);
        vm.expectRevert(HoldDesk.BadLimits.selector);
        desk.setLimits(l);
        l = HoldDesk.Limits(10, 10, 10, 60, 0, 0);
        vm.expectRevert(HoldDesk.BadLimits.selector);
        desk.setLimits(l);
        vm.stopPrank();
    }

    // ------------------------------------------------------------ fuzz

    function testFuzzFeeBySecond(uint32 window, uint96 fee, uint96 minFee, uint32 wait) public {
        window = uint32(bound(window, 60, 8 hours));
        uint256 floor = (uint256(200e6) * 3 * window + 35_999_999) / 36_000_000;
        fee = uint96(bound(fee, floor, 2e6));
        minFee = uint96(bound(minFee, 0, fee));
        wait = uint32(bound(wait, 0, window));
        HoldDesk.Quote memory q = _quote(true, 200e6);
        q.window = window;
        q.fee = fee;
        q.minFee = minFee;
        bytes memory sig = _signed(q);
        vm.prank(agent);
        uint256 id = desk.open(q, sig, 0);
        vm.warp(block.timestamp + wait);
        uint256 due = desk.feeDue(id);
        assertLe(due, fee, "never above the quoted fee");
        assertGe(due, minFee, "never below the minimum");
        uint256 purse = _purse(trader);
        vm.prank(trader);
        desk.letGo(id);
        assertEq(_purse(trader), purse + fee - due, "refund");
        assertEq(desk.feesEarned(), due, "earned");
        assertEq(desk.totalPurses(), _purse(trader), "totals");
    }

    function testFuzzAgentNeverSpendsMoreThanItsDay(uint96[8] memory fees, bool[8] memory close) public {
        uint256 charged;
        for (uint256 i; i < 8; i++) {
            HoldDesk.Quote memory q = _quote(true, 100e6);
            q.fee = uint96(bound(fees[i], 0.15e6, 3e6));
            bytes memory sig = _signed(q);
            vm.prank(agent);
            try desk.open(q, sig, 0) returns (uint256 id) {
                charged += q.fee;
                if (close[i]) {
                    uint256 purse = _purse(trader);
                    vm.prank(agent);
                    desk.letGo(id);
                    charged -= _purse(trader) - purse;
                }
            } catch {}
            assertLe(charged, 5e6, "inside the daily limit");
        }
    }

    function testFuzzCashOutReturnsThePrice(uint128 amountIn, int16 move) public {
        amountIn = uint128(bound(amountIn, 10e6, 500e6));
        uint256 deskBefore = usdt.balanceOf(address(desk));
        uint256 id = _open(true, amountIn);
        int256 bps = int256(move) % 3_000;
        pool.movePrice(bps);
        vm.prank(agent);
        try desk.cashOut(id, 0) returns (uint256 gain) {
            assertEq(usdt.balanceOf(address(desk)), deskBefore + gain, "price back, gain on top");
        } catch {
            assertEq(uint256(_hold(id).status), uint256(HoldDesk.Status.Open), "unchanged when there is no gain");
        }
    }

    function _expectOpen(HoldDesk.Quote memory q, bytes4 selector) private {
        bytes memory sig = _signed(q);
        vm.prank(trader);
        vm.expectRevert(selector);
        desk.open(q, sig, 0);
    }
}
