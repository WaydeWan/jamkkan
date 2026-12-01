// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {HoldDesk} from "../src/HoldDesk.sol";
import {MockFactory, MockPermit2, MockPool, MockToken} from "./mocks/Mocks.sol";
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
    MockFactory internal factory;
    HoldDesk internal desk;
    uint256 internal salt;

    function _setUp() internal {
        vm.warp(1_800_000_000);
        trader = vm.addr(TRADER_KEY);
        usdt = new MockToken("USDT", 6);
        weth = new MockToken("WETH", 18);
        pool = new MockPool(address(weth), address(usdt));
        permit2 = new MockPermit2();
        factory = new MockFactory();
        factory.set(address(weth), address(usdt), 3000, address(pool));
        pool.set(100e18, 300_000e6); // 3,000 USDT per WETH
        weth.mint(address(pool), 1_000e18);
        usdt.mint(address(pool), 3_000_000e6);
        HoldDesk.Limits memory l = HoldDesk.Limits({
            maxHoldUsdt: 1_000e6,
            maxOpenUsdt: 5_000e6,
            maxDailyUsdt: 50_000e6,
            maxTraderDailyUsdt: 50_000e6,
            minWindow: 5 minutes,
            maxWindow: 8 hours,
            minFeeBpsPerHour: 3,
            minKeptBps: 1,
            maxHoldsPerTrader: 5
        });
        vm.startPrank(owner);
        desk = new HoldDesk(address(usdt), address(permit2), address(factory), vm.addr(QUOTER_KEY), l);
        desk.setMarket(address(weth), true, 600, 200, 500);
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
            minFee: uint96(size / 10_000 + 1 < 0.05e6 ? 0.05e6 : size / 10_000 + 1),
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

contract EvilToken {
    function balanceOf(address) external pure returns (uint256) {
        return type(uint128).max;
    }

    function transfer(address, uint256) external pure returns (bool) {
        return true;
    }

    function transferFrom(address, address, uint256) external pure returns (bool) {
        return true;
    }
}

interface IDeskCallback {
    function uniswapV3SwapCallback(int256 a, int256 b, bytes calldata data) external;
}

/// @notice Answers like a pool, then asks the desk for everything it has of some token.
contract EvilPool {
    address public token0;
    address public token1;
    address private loot;
    uint256 private ask;

    constructor(address asset, address usdt, address loot_) {
        token0 = asset;
        token1 = usdt;
        loot = loot_;
    }

    function setAsk(uint256 amount) external {
        ask = amount;
    }

    function slot0() external pure returns (uint160, int24, uint16, uint16, uint16, uint8, bool) {
        return (0, 0, 0, 1000, 1000, 0, true);
    }

    function observe(uint32[] calldata ago) external pure returns (int56[] memory a, uint160[] memory b) {
        a = new int56[](ago.length);
        b = new uint160[](ago.length);
    }

    function swap(address, bool zeroForOne, int256 amount, uint160, bytes calldata) external returns (int256, int256) {
        uint256 want = ask == 0 ? MockToken(loot).balanceOf(msg.sender) : ask;
        IDeskCallback(msg.sender).uniswapV3SwapCallback(int256(want), 0, abi.encode(loot));
        return zeroForOne ? (amount, int256(-1)) : (int256(-1), amount);
    }
}

/// @notice Clears a hold that has run out, from inside somebody else's swap.
contract Closer {
    uint256 private immutable id;

    constructor(uint256 id_) {
        id = id_;
    }

    function poke(address desk) external {
        HoldDesk(desk).letGo(id);
    }
}

/// @notice A trader that is a contract and acts from inside somebody else's swap.
contract Taker {
    uint256 private id;
    bool private payIn;

    constructor(MockToken usdt, address desk) {
        usdt.approve(desk, type(uint256).max);
    }

    function will(uint256 id_, bool payIn_) external {
        id = id_;
        payIn = payIn_;
    }

    function poke(address desk) external {
        if (payIn) HoldDesk(desk).fundPurse(address(this), 1);
        else HoldDesk(desk).take(id);
    }
}

/// @notice Pretends to be the pool while a swap runs.
contract Intruder {
    function poke(address desk) external {
        try IDeskCallback(desk).uniswapV3SwapCallback(1, -1, "") {} catch {}
    }
}

/// @notice A well behaved callback (one, right token, right amount), but nothing is delivered.
contract PhantomPool {
    address public token0;
    address public token1;
    uint256 public claim;

    constructor(address asset, address usdt, uint256 claim_) {
        token0 = asset;
        token1 = usdt;
        claim = claim_;
    }

    function slot0() external pure returns (uint160, int24, uint16, uint16, uint16, uint8, bool) {
        return (0, 0, 0, 1000, 1000, 0, true);
    }

    function observe(uint32[] calldata ago) external pure returns (int56[] memory a, uint160[] memory b) {
        a = new int56[](ago.length);
        b = new uint160[](ago.length);
    }

    function swap(address, bool, int256 amount, uint160, bytes calldata data) external returns (int256, int256) {
        IDeskCallback(msg.sender).uniswapV3SwapCallback(amount, -int256(claim), data);
        return (amount, -int256(claim));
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

        // 200 USDT * 1 bp is never refunded: opening and dropping holds in a loop has a price
        q = _quote(true, 200e6);
        q.minFee = 19_999;
        _expectOpen(q, HoldDesk.FeeTooLow.selector);
        q.minFee = 20_000;
        sig = _signed(q);
        vm.prank(agent);
        desk.open(q, sig, 0);

        // rounded up
        q = _quote(true, 200e6 + 1);
        q.minFee = 20_000;
        _expectOpen(q, HoldDesk.FeeTooLow.selector);
    }

    function testBadQuotes() public {
        HoldDesk.Quote memory q = _quote(true, 200e6);
        q.window = 8 hours + 1;
        _expectOpen(q, HoldDesk.BadQuote.selector);
        q = _quote(true, 200e6);
        q.window = 0;
        _expectOpen(q, HoldDesk.BadQuote.selector);
        q = _quote(true, 200e6);
        q.window = 5 minutes - 1;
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
        // WETH is token0: a higher tick is a dearer WETH, worse for buying and better for selling
        pool.setTicks(201, 0);
        _expectOpen(_quote(true, 200e6), HoldDesk.TwapDeviation.selector);
        _open(false, 0.05e18);
        pool.setTicks(-201, 0);
        _expectOpen(_quote(false, 0.05e18), HoldDesk.TwapDeviation.selector);
        _open(true, 200e6);
        // far on the good side is fine, the edge of the band on the bad side too
        pool.setTicks(-4_000, 0);
        _open(true, 200e6);
        pool.setTicks(200, 0);
        _open(true, 200e6);
    }

    function testTheOrderItselfCountsForTheGuard() public {
        // inside the band before the swap, 201 ticks outside its average after it
        pool.setTicks(150, 0);
        pool.setTickPerSwap(51);
        _expectOpen(_quote(true, 200e6), HoldDesk.TwapDeviation.selector);
        pool.setTickPerSwap(50);
        _open(true, 200e6);
        pool.setTicks(-150, 0);
        pool.setTickPerSwap(-51);
        vm.prank(owner);
        vm.expectRevert(HoldDesk.TwapDeviation.selector);
        desk.unwind(address(weth), false, 0.1e18, 1);
        pool.setTickPerSwap(-50);
        vm.prank(owner);
        desk.unwind(address(weth), false, 0.1e18, 1);
    }

    function testGuardsWhenTheAssetIsToken1() public {
        // the other way round: a lower tick is a dearer asset
        MockToken x = new MockToken("X", 18);
        MockPool p = new MockPool(address(usdt), address(x));
        p.set(300_000e6, 100e18);
        x.mint(address(p), 1_000e18);
        usdt.mint(address(p), 3_000_000e6);
        x.mint(address(desk), 1e18);
        factory.set(address(x), address(usdt), 3000, address(p));
        vm.prank(owner);
        desk.setMarket(address(x), true, 600, 200, 500);
        HoldDesk.Quote memory q = _quote(true, 200e6);
        q.asset = address(x);
        p.setTicks(-201, 0);
        _expectOpen(q, HoldDesk.TwapDeviation.selector);
        p.setTicks(201, 0);
        bytes memory sig = _signed(q);
        vm.prank(agent);
        uint256 id = desk.open(q, sig, 0);
        q = _quote(false, 0.05e18);
        q.asset = address(x);
        _expectOpen(q, HoldDesk.TwapDeviation.selector);
        // the agent sells the held X: a higher tick is a lower price
        p.movePrice(-1_000); // fewer X for more USDT: X is dearer
        p.setTicks(501, 0);
        vm.prank(agent);
        vm.expectRevert(HoldDesk.TwapDeviation.selector);
        desk.cashOut(id, 0);
        p.setTicks(-5_000, 0);
        vm.prank(agent);
        assertGe(desk.cashOut(id, 1e6), 1e6, "gain");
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
        desk.setLimits(HoldDesk.Limits(1_000e6, 5_000e6, 5_050e6, 5_050e6, 5 minutes, 8 hours, 3, 1, 5));
        vm.prank(stranger);
        vm.expectRevert(HoldDesk.DailyVolume.selector);
        desk.open(q, sig, 0);
    }

    function testDailyLimitDrainsEvenlyAndCannotBeUsedTwiceAroundMidnight() public {
        vm.prank(owner);
        desk.setLimits(HoldDesk.Limits(1_000e6, 5_000e6, 2_400e6, 2_400e6, 5 minutes, 8 hours, 3, 1, 5));
        uint256 midnight = (uint256(1_800_000_000) / 1 days + 1) * 1 days;
        vm.warp(midnight - 60);
        for (uint256 i; i < 6; i++) {
            uint256 id = _openAt(midnight - 60, 400e6);
            vm.prank(trader);
            desk.letGo(id);
        }
        _expectOpenAt(midnight - 60, 400e6);
        vm.warp(midnight + 60);
        _expectOpenAt(midnight + 60, 400e6); // a new day by the calendar changes nothing
        // 2,400 a day is 100 an hour: four hours make room for 400
        vm.warp(midnight - 60 + 4 hours - 1);
        _expectOpenAt(midnight - 60 + 4 hours - 1, 400e6);
        vm.warp(midnight - 60 + 4 hours);
        _openAt(midnight - 60 + 4 hours, 400e6);
    }

    function testAHoldThatIsPaidForDoesNotUseUpTheDay() public {
        vm.prank(owner);
        desk.setLimits(HoldDesk.Limits(500e6, 5_000e6, 800e6, 800e6, 5 minutes, 8 hours, 3, 1, 5));
        uint256 t0 = 1_800_000_000;
        usdt.mint(trader, 100_000e6);
        // sixty yeses in a row, 24,000 USDT, inside a limit of 800
        for (uint256 i; i < 60; i++) {
            uint256 id = _openAt(t0, 400e6);
            vm.prank(trader);
            desk.take(id);
        }
        (uint128 used,) = desk.volume();
        assertEq(used, 0, "nothing at risk, nothing used");
        // a yes after a while gives back only what has not drained by itself
        uint256 a = _openAt(t0, 400e6);
        uint256 b = _openAt(t0, 400e6);
        vm.warp(t0 + 6 hours); // 200 USDT drained
        vm.prank(trader);
        desk.letGo(a);
        vm.prank(trader);
        vm.expectRevert(HoldDesk.HoldExpired.selector);
        desk.take(b);
        vm.prank(trader);
        desk.letGo(b);
        (used,) = desk.volume();
        assertEq(used, 800e6, "letting go gives nothing back");
    }

    function testGivingBackNeverReturnsMoreThanWasUsed() public {
        vm.prank(owner);
        desk.setLimits(HoldDesk.Limits(1_000e6, 5_000e6, 2_400e6, 1_200e6, 5 minutes, 8 hours, 3, 1, 5));
        uint256 t0 = 1_800_000_000;
        uint256 mine = _openAt(t0, 400e6);
        HoldDesk.Quote memory q = _quote(true, 1_000e6);
        q.trader = stranger;
        bytes memory sig = _signed(q);
        vm.prank(trader);
        desk.fundPurse(stranger, 10e6);
        vm.prank(stranger);
        desk.open(q, sig, 0);
        (uint128 used,) = desk.volume();
        assertEq(used, 1_400e6, "both count");
        vm.warp(t0 + 3 hours); // drained: 300 of the desk's limit, 150 of the trader's
        vm.prank(trader);
        desk.take(mine);
        (used,) = desk.volume();
        assertEq(used, 1_400e6 - 300e6 - 100e6, "400 minus the 300 that may have drained already");
        (used,) = desk.volumeOf(trader);
        assertEq(used, 0, "the trader's own meter");
    }

    function testNewLimitsDoNotSpeedUpGivingBack() public {
        uint256 t0 = 1_800_000_000;
        vm.prank(owner);
        desk.setLimits(HoldDesk.Limits(1_000e6, 5_000e6, 4_000e6, 4_000e6, 5 minutes, 8 hours, 3, 1, 10));
        usdt.mint(trader, 100_000e6);
        uint256[4] memory ids;
        for (uint256 i; i < 4; i++) ids[i] = _openAt(t0, 1_000e6);
        vm.warp(t0 + 1);
        vm.prank(owner);
        desk.setLimits(HoldDesk.Limits(1_000e6, 5_000e6, 1_000e6, 1_000e6, 5 minutes, 8 hours, 3, 1, 10));
        for (uint256 i; i < 4; i++) {
            vm.prank(trader);
            desk.take(ids[i]);
        }
        _expectOpenAt(t0 + 1, 100e6); // the old holds still count against the new, smaller limit
    }

    function testOneTraderCannotUseUpEverybodysDay() public {
        vm.prank(owner);
        desk.setLimits(HoldDesk.Limits(1_000e6, 5_000e6, 2_400e6, 1_000e6, 5 minutes, 8 hours, 3, 1, 5));
        uint256 t0 = 1_800_000_000;
        for (uint256 i; i < 2; i++) {
            uint256 id = _openAt(t0, 500e6);
            vm.prank(trader);
            desk.letGo(id);
        }
        _expectOpenAt(t0, 10e6);
        HoldDesk.Quote memory q = _quote(true, 1_000e6);
        q.trader = stranger;
        bytes memory sig = _signed(q);
        vm.prank(trader);
        desk.fundPurse(stranger, 10e6);
        vm.prank(stranger);
        desk.open(q, sig, 0);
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
        vm.warp(_hold(id).expiry + 1);
        vm.prank(agent);
        vm.expectRevert(HoldDesk.HoldExpired.selector);
        desk.cashOut(id, 0);
    }

    function testSellHoldThatIsBehindCannotBeCashedOut() public {
        uint256 id = _open(false, 0.05e18);
        pool.movePrice(500);
        vm.prank(agent);
        vm.expectRevert(HoldDesk.TooExpensive.selector);
        desk.cashOut(id, 0);
    }

    function testAgentCannotCashOutMuchBelowTheAverage() public {
        // WETH is token0, so a lower tick is a lower price: bad for selling the held WETH
        uint256 id = _open(true, 200e6);
        pool.movePrice(800);
        pool.setTicks(-501, 0);
        vm.prank(agent);
        vm.expectRevert(HoldDesk.TwapDeviation.selector);
        desk.cashOut(id, 0);
        // the sale itself counts too
        pool.setTicks(-450, 0);
        pool.setTickPerSwap(-51);
        vm.prank(agent);
        vm.expectRevert(HoldDesk.TwapDeviation.selector);
        desk.cashOut(id, 0);
        // above the average is good for the trader, however far
        pool.setTicks(5_000, 0);
        vm.prank(agent);
        desk.cashOut(id, 1e6);
    }

    /// Whoever wants the gain to run out (the desk's owner would keep it) cannot do it by pushing the pool at the end.
    function testInTheLastMinuteALowPriceBeatsNone() public {
        uint256 id = _open(true, 200e6);
        pool.movePrice(800);
        pool.setTicks(-5_000, 0);
        uint256 expiry = _hold(id).expiry;
        vm.warp(expiry - 1 minutes - 1);
        vm.prank(agent);
        vm.expectRevert(HoldDesk.TwapDeviation.selector);
        desk.cashOut(id, 0);
        vm.warp(expiry - 1 minutes);
        pool.setTooOld(true); // the average is not even needed
        vm.prank(agent);
        assertGe(desk.cashOut(id, 1e6), 1e6, "gain");
    }

    function testACashOutWithoutAGainIsNone() public {
        uint256 id = _open(true, 200e6);
        pool.movePrice(800);
        uint256 snap = vm.snapshotState();
        vm.prank(agent);
        uint256 gain = desk.cashOut(id, 0);
        vm.revertToState(snap);
        pool.setShort(gain); // exactly the price comes back
        vm.prank(agent);
        vm.expectRevert(HoldDesk.NoGain.selector);
        desk.cashOut(id, 0);
        pool.setShort(gain - 1);
        vm.prank(agent);
        assertEq(desk.cashOut(id, 0), 1, "the smallest gain there is");
    }

    function testAgentCannotBuyBackMuchAboveTheAverage() public {
        uint256 id = _open(false, 0.05e18);
        pool.movePrice(-800);
        pool.setTicks(501, 0);
        vm.prank(agent);
        vm.expectRevert(HoldDesk.TwapDeviation.selector);
        desk.cashOut(id, 0);
        pool.setTicks(-5_000, 0);
        vm.prank(agent);
        desk.cashOut(id, 1e6);
    }

    function testTheTraderNeedsNoAverageToCashOut() public {
        uint256 id = _open(true, 200e6);
        pool.movePrice(800);
        pool.setTicks(-5_000, 0);
        pool.setTooOld(true); // even when the pool has forgotten its prices
        vm.prank(agent);
        vm.expectRevert(bytes("OLD"));
        desk.cashOut(id, 0);
        vm.prank(trader);
        assertGe(desk.cashOut(id, 5e6), 5e6, "gain");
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
        // not even if the factory named another pool later
        factory.set(address(weth), address(usdt), 3000, address(new MockPool(address(weth), address(usdt))));
        vm.startPrank(owner);
        desk.setMarket(address(weth), true, 600, 200, 500);
        (address used,,,,,) = desk.markets(address(weth));
        assertEq(used, address(pool), "the first pool stays");
        // the owner cannot make open holds impossible to cash out either
        vm.expectRevert(HoldDesk.BadMarket.selector);
        desk.setMarket(address(weth), true, 600, 200, 499);
        vm.expectRevert(HoldDesk.BadMarket.selector);
        desk.setMarket(address(weth), true, 601, 200, 500);
        desk.setMarket(address(weth), false, 600, 100, 600);
        vm.stopPrank();
        _expectOpen(_quote(true, 200e6), HoldDesk.MarketClosed.selector);
    }

    function testPoolsComeFromTheFactoryOnly() public {
        MockToken other = new MockToken("X", 18);
        new MockPool(address(other), address(usdt)); // exists, but HSKSwap's factory does not know it
        vm.startPrank(owner);
        vm.expectRevert(HoldDesk.BadMarket.selector);
        desk.setMarket(address(other), true, 600, 200, 500);
        // a pool of the same pair with another fee does not count
        MockPool cheap = new MockPool(address(other), address(usdt));
        factory.set(address(other), address(usdt), 500, address(cheap));
        vm.expectRevert(HoldDesk.BadMarket.selector);
        desk.setMarket(address(other), true, 600, 200, 500);
        vm.expectRevert(HoldDesk.BadMarket.selector);
        desk.setMarket(address(usdt), true, 600, 200, 500);
        vm.expectRevert(HoldDesk.BadMarket.selector);
        desk.setMarket(address(0), true, 600, 200, 500);
        vm.stopPrank();
    }

    function testThePoolMustRememberTheWholeWindow() public {
        MockToken other = new MockToken("X", 18);
        MockPool p = new MockPool(address(other), address(usdt));
        factory.set(address(other), address(usdt), 3000, address(p));
        p.setSlots(240); // 478 seconds when somebody writes a price in every block
        vm.startPrank(owner);
        vm.expectRevert(HoldDesk.BadMarket.selector);
        desk.setMarket(address(other), true, 479, 200, 500);
        desk.setMarket(address(other), true, 478, 200, 500);
        vm.stopPrank();
    }

    function testMarketGuardsHaveBounds() public {
        MockToken other = new MockToken("X", 18);
        factory.set(address(other), address(usdt), 3000, address(new MockPool(address(other), address(usdt))));
        vm.startPrank(owner);
        uint24[2][4] memory bad = [[uint24(0), 500], [uint24(1_001), 500], [uint24(200), 0], [uint24(200), 2_001]];
        for (uint256 i; i < 4; i++) {
            vm.expectRevert(HoldDesk.BadMarket.selector);
            desk.setMarket(address(other), true, 600, bad[i][0], bad[i][1]);
        }
        vm.expectRevert(HoldDesk.BadMarket.selector);
        desk.setMarket(address(other), true, 59, 200, 500);
        vm.expectRevert(HoldDesk.BadMarket.selector);
        desk.setMarket(address(other), true, 3601, 200, 500);
        vm.stopPrank();
    }

    // ------------------------------------------------------------ a pool that lies

    function testPoolThatAsksForMoreGetsNothing() public {
        pool.setGreed(1);
        _expectOpen(_quote(true, 200e6), HoldDesk.TooExpensive.selector);
        vm.prank(owner);
        vm.expectRevert(HoldDesk.TooExpensive.selector);
        desk.unwind(address(weth), false, 0.1e18, 1);
        pool.setGreed(0);
        uint256 id = _open(true, 200e6);
        pool.movePrice(500);
        pool.setGreed(1);
        vm.prank(agent);
        vm.expectRevert(HoldDesk.TooExpensive.selector);
        desk.cashOut(id, 0);
    }

    function testOnlyThePoolIsPaidDuringASwap() public {
        // somebody else calls in the middle of the swap and gets nothing, the order goes through
        pool.setMiddle(address(new Intruder()));
        uint256 before = usdt.balanceOf(address(desk));
        _open(true, 200e6);
        assertEq(before - usdt.balanceOf(address(desk)), 200e6, "paid once, to the pool");
    }

    function testPoolThatAsksTwiceGetsNothing() public {
        pool.setTwice(true);
        _expectOpen(_quote(true, 200e6), HoldDesk.BadCallback.selector);
    }

    function testPoolThatDeliversLessIsMeasured() public {
        // it reports the full amount and sends one unit less: the hold is what arrived
        uint256 id = _open(true, 200e6);
        uint256 full = _hold(id).held;
        pool.setShort(1e12);
        uint256 before = weth.balanceOf(address(desk));
        id = _open(true, 200e6);
        assertEq(_hold(id).held, weth.balanceOf(address(desk)) - before, "what arrived");
        assertTrue(_hold(id).held < full, "not what was reported");
        HoldDesk.Quote memory q = _quote(true, 200e6);
        q.minOut = uint128(_hold(id).held);
        pool.setShort(2e15);
        _expectOpen(q, HoldDesk.PriceMoved.selector);
        // and a cash-out that should buy back the asset exactly
        pool.setShort(0);
        id = _open(false, 0.05e18);
        pool.movePrice(-800);
        pool.setShort(1);
        vm.prank(agent);
        vm.expectRevert(HoldDesk.PriceMoved.selector);
        desk.cashOut(id, 0);
    }

    function testPoolThatForgetsToAskIsRefused() public {
        uint256 id = _open(false, 0.05e18);
        pool.movePrice(-800);
        pool.setCheat(true); // it could ask for the money later
        _expectOpen(_quote(true, 200e6), HoldDesk.BadCallback.selector);
        vm.prank(agent);
        vm.expectRevert(HoldDesk.BadCallback.selector);
        desk.cashOut(id, 0);
    }

    function testPoolCannotReenter() public {
        uint256 id = _open(true, 200e6);
        pool.movePrice(800);
        pool.setReenter(true);
        _expectOpen(_quote(true, 200e6), HoldDesk.Reentrancy.selector);
        vm.prank(agent);
        vm.expectRevert(HoldDesk.Reentrancy.selector);
        desk.cashOut(id, 0);
        vm.prank(owner);
        vm.expectRevert(HoldDesk.Reentrancy.selector);
        desk.unwind(address(weth), false, 0.1e18, 1);
    }

    function testNobodyTakesOrPaysInWhileASwapRuns() public {
        // a trader that is a contract, with a hold of its own
        Taker taker = new Taker(usdt, address(desk));
        usdt.mint(address(taker), 1_000e6);
        vm.prank(trader);
        desk.fundPurse(address(taker), 10e6);
        HoldDesk.Quote memory q = _quote(true, 200e6);
        q.trader = address(taker);
        bytes memory sig = _signed(q);
        vm.prank(address(taker));
        uint256 id = desk.open(q, sig, 0);
        pool.setMiddle(address(taker));
        taker.will(id, false);
        _expectOpen(_quote(true, 200e6), HoldDesk.Reentrancy.selector);
        taker.will(id, true);
        _expectOpen(_quote(true, 200e6), HoldDesk.Reentrancy.selector);
        pool.setMiddle(address(0));
        vm.prank(address(taker));
        desk.take(id);
    }

    function testNobodyClosesAHoldWhileASwapRuns() public {
        uint256 old = _open(true, 100e6);
        vm.warp(_hold(old).expiry + 1);
        // anybody may clear it now, but not from inside the desk's own swap
        pool.setMiddle(address(new Closer(old)));
        HoldDesk.Quote memory q = _quote(true, 200e6);
        q.deadline = uint40(_hold(old).expiry + 60);
        _expectOpen(q, HoldDesk.Reentrancy.selector);
    }

    /// The first version let its owner empty the desk with a pool and a token of their own: purses, reserved fees and
    /// held tokens. This is the same attack, with a factory that would even vouch for the pool.
    function testOwnerCannotDrainWithAPoolOfTheirOwn() public {
        _open(true, 400e6);
        _open(false, 0.05e18);
        vm.startPrank(owner);
        desk.withdraw(address(usdt), desk.free(address(usdt)));
        desk.withdraw(address(weth), desk.free(address(weth)));
        uint256 owedUsdt = usdt.balanceOf(address(desk));
        uint256 owedWeth = weth.balanceOf(address(desk));
        address[2] memory loot = [address(usdt), address(weth)];
        for (uint256 i; i < 2; i++) {
            EvilToken evil = new EvilToken();
            EvilPool p = new EvilPool(address(evil), address(usdt), loot[i]);
            vm.expectRevert(HoldDesk.BadMarket.selector);
            desk.setMarket(address(evil), true, 60, 1, 1);
            factory.set(address(evil), address(usdt), 3000, address(p));
            desk.setMarket(address(evil), true, 60, 1, 1);
            vm.expectRevert(); // asks for everything the desk has
            desk.unwind(address(evil), false, 1, 0);
            p.setAsk(1); // asks for one unit, which would be paid in the evil token, not in the desk's
            try desk.unwind(address(evil), false, 1, 0) {} catch {}
        }
        vm.stopPrank();
        assertEq(usdt.balanceOf(address(desk)), owedUsdt, "USDT untouched");
        assertEq(weth.balanceOf(address(desk)), owedWeth, "WETH untouched");
    }

    /// The second half of the same hole: a pool that reports a payment that never came.
    function testPhantomOutputIsNotBelieved() public {
        vm.prank(trader);
        desk.fundPurse(trader, 900e6);
        address friend = address(0xF1E9D);
        vm.startPrank(owner);
        desk.withdraw(address(usdt), desk.free(address(usdt)));
        uint256 owed = desk.totalPurses();
        MockToken evil = new MockToken("EVIL", 18);
        evil.mint(address(desk), 1);
        evil.mint(friend, 1);
        PhantomPool p = new PhantomPool(address(evil), address(usdt), owed);
        factory.set(address(evil), address(usdt), 3000, address(p));
        desk.setMarket(address(evil), true, 60, 1, 1);
        desk.setQuoter(vm.addr(0xE711));
        desk.setLimits(HoldDesk.Limits(type(uint128).max, type(uint128).max, type(uint128).max, type(uint128).max, 300, 300, 0, 1, 5));
        vm.stopPrank();
        HoldDesk.Quote memory q = HoldDesk.Quote({
            trader: friend, asset: address(evil), buy: false, amountIn: 1, minOut: 1, fee: 0, minFee: 0, window: 300,
            deadline: uint40(block.timestamp + 60), salt: 0
        });
        bytes memory sig = _signAs(0xE711, desk.quoteDigest(q));
        vm.prank(friend);
        vm.expectRevert(HoldDesk.PriceMoved.selector);
        desk.open(q, sig, 0);
        assertEq(usdt.balanceOf(address(desk)), owed, "the purses are still there");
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
        HoldDesk.Limits[9] memory bad = [
            HoldDesk.Limits(0, 10, 10, 10, 300, 300, 0, 1, 1),
            HoldDesk.Limits(10, 5, 10, 10, 300, 300, 0, 1, 1),
            HoldDesk.Limits(10, 10, 9, 9, 300, 300, 0, 1, 1),
            HoldDesk.Limits(10, 10, 10, 9, 300, 300, 0, 1, 1),
            HoldDesk.Limits(10, 10, 10, 11, 300, 300, 0, 1, 1),
            HoldDesk.Limits(10, 10, 10, 10, 299, 300, 0, 1, 1),
            HoldDesk.Limits(10, 10, 10, 10, 300, 299, 0, 1, 1),
            HoldDesk.Limits(10, 10, 10, 10, 300, 7 days + 1, 0, 1, 1),
            HoldDesk.Limits(10, 10, 10, 10, 300, 300, 0, 0, 1)
        ];
        vm.startPrank(owner);
        for (uint256 i; i < bad.length; i++) {
            vm.expectRevert(HoldDesk.BadLimits.selector);
            desk.setLimits(bad[i]);
        }
        vm.expectRevert(HoldDesk.BadLimits.selector);
        desk.setLimits(HoldDesk.Limits(10, 10, 10, 10, 300, 300, 0, 1, 0));
        desk.setLimits(HoldDesk.Limits(10, 10, 10, 10, 300, 300, 0, 1, 1));
        vm.stopPrank();
    }

    // ------------------------------------------------------------ fuzz

    function testFuzzFeeBySecond(uint32 window, uint96 fee, uint96 minFee, uint32 wait) public {
        window = uint32(bound(window, 5 minutes, 8 hours));
        uint256 floor = (uint256(200e6) * 3 * window + 35_999_999) / 36_000_000;
        fee = uint96(bound(fee, floor < 0.02e6 ? 0.02e6 : floor, 2e6));
        minFee = uint96(bound(minFee, 0.02e6, fee));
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

    /// The daily limit can be used once and then drains, whatever is opened, dropped or paid for.
    function testFuzzDailyLimit(uint8[12] memory acts, uint16[12] memory waits) public {
        uint256 cap = 2_000e6;
        vm.prank(owner);
        desk.setLimits(HoldDesk.Limits(1_000e6, 50_000e6, uint128(cap), uint128(cap), 5 minutes, 8 hours, 3, 1, 50));
        usdt.mint(address(desk), 50_000e6);
        usdt.mint(trader, 50_000e6);
        uint256 t0 = 1_800_000_000;
        uint256 t = t0;
        uint256 dropped;
        for (uint256 i; i < 12; i++) {
            t += uint256(waits[i]) % 4 hours;
            vm.warp(t);
            HoldDesk.Quote memory q = _quote(true, 400e6);
            q.deadline = uint40(t + 60);
            bytes memory sig = _signed(q);
            vm.prank(trader);
            try desk.open(q, sig, 0) returns (uint256 id) {
                vm.prank(trader);
                if (acts[i] % 2 == 0) {
                    desk.letGo(id);
                    dropped += 400e6;
                } else {
                    desk.take(id);
                }
            } catch {}
            // what was dropped so far fits into one limit plus what drained since the start
            assertLe(dropped, cap + cap * (t - t0) / 1 days, "dropped volume");
        }
    }

    function _openAt(uint256 at, uint128 amountIn) private returns (uint256 id) {
        HoldDesk.Quote memory q = _quote(true, amountIn);
        q.deadline = uint40(at + 60);
        bytes memory sig = _signed(q);
        vm.prank(trader);
        id = desk.open(q, sig, 0);
    }

    function _expectOpenAt(uint256 at, uint128 amountIn) private {
        HoldDesk.Quote memory q = _quote(true, amountIn);
        q.deadline = uint40(at + 60);
        _expectOpen(q, HoldDesk.DailyVolume.selector);
    }

    function _expectOpen(HoldDesk.Quote memory q, bytes4 selector) private {
        bytes memory sig = _signed(q);
        vm.prank(trader);
        vm.expectRevert(selector);
        desk.open(q, sig, 0);
    }
}
