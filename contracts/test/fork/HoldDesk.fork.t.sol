// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {HoldDesk, IERC20, IUniswapV3Pool} from "../../src/HoldDesk.sol";
import {TestBase} from "../utils/Vm.sol";

interface IQuoterV2 {
    struct QuoteExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint24 fee;
        uint160 sqrtPriceLimitX96;
    }

    function quoteExactInputSingle(QuoteExactInputSingleParams calldata params)
        external
        returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate);
}

interface IApprove {
    function approve(address spender, uint256 amount) external returns (bool);
}

interface IDomain {
    function DOMAIN_SEPARATOR() external view returns (bytes32);
}

/// @notice Somebody else trading on the real pool.
contract Whale {
    function trade(address pool, bool zeroForOne, uint256 amountIn) external {
        IUniswapV3Pool(pool).swap(
            address(this),
            zeroForOne,
            int256(amountIn),
            zeroForOne ? uint160(4295128740) : uint160(1461446703485210103287273052203988822378723970341),
            abi.encode(zeroForOne ? IUniswapV3Pool(pool).token0() : IUniswapV3Pool(pool).token1())
        );
    }

    function moveTo(address pool, uint160 limit) external {
        (uint160 p,,,,,,) = IUniswapV3Pool(pool).slot0();
        if (p == limit) return;
        bool down = limit < p;
        IUniswapV3Pool(pool).swap(
            address(this), down, int256(1e30), limit, abi.encode(down ? IUniswapV3Pool(pool).token0() : IUniswapV3Pool(pool).token1())
        );
    }

    function uniswapV3SwapCallback(int256 d0, int256 d1, bytes calldata data) external {
        IERC20(abi.decode(data, (address))).transfer(msg.sender, uint256(d0 > 0 ? d0 : d1));
    }
}

interface IPoolLiquidity {
    function mint(address recipient, int24 lower, int24 upper, uint128 amount, bytes calldata data) external returns (uint256, uint256);
    function burn(int24 lower, int24 upper, uint128 amount) external returns (uint256, uint256);
}

/// @notice Writes a price into the pool's memory in every block, with a dust position.
contract Poker {
    address private immutable pool;
    address private immutable t0;
    address private immutable t1;
    int24 private constant LOWER = -887220;
    int24 private constant UPPER = 887220;

    constructor(address pool_) {
        pool = pool_;
        t0 = IUniswapV3Pool(pool_).token0();
        t1 = IUniswapV3Pool(pool_).token1();
    }

    function start() external {
        IPoolLiquidity(pool).mint(address(this), LOWER, UPPER, 10_000, "");
    }

    function poke() external {
        IPoolLiquidity(pool).burn(LOWER, UPPER, 1);
    }

    function uniswapV3MintCallback(uint256 a, uint256 b, bytes calldata) external {
        if (a > 0) IERC20(t0).transfer(msg.sender, a);
        if (b > 0) IERC20(t1).transfer(msg.sender, b);
    }
}

/// @notice A trader with a stolen pricing key: opens holds at pushed prices and drops them.
contract Dropper {
    HoldDesk private immutable desk;
    address private immutable usdt;

    constructor(HoldDesk desk_, address usdt_) {
        desk = desk_;
        usdt = usdt_;
        IApprove(usdt_).approve(address(desk_), type(uint256).max);
    }

    function fund(uint128 amount) external {
        desk.fundPurse(address(this), amount);
    }

    function openAndDrop(HoldDesk.Quote calldata q, bytes calldata sig) external {
        desk.letGo(desk.open(q, sig, 0));
    }
}

/// @notice The whole life of holds on HSK Chain mainnet state: real HSKSwap pools, real tokens, real Permit2.
/// Runs only when HSK_RPC_URL is set:  HSK_RPC_URL=https://mainnet.hsk.xyz forge test --match-path "test/fork/*"
contract HoldDeskForkTest is TestBase {
    uint256 private constant BLOCK = 30_886_000;
    uint256 private constant QUOTER_KEY = 0xA11CE;
    uint256 private constant TRADER_KEY = 0xB0B0B0B0;
    address private constant USDT = 0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029;
    address private constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address private constant FACTORY = 0x972cA9D1662F5e029cD18327D29026532E84c742;
    address private constant QUOTER_V2 = 0x1095A23A4812185344D9abd5143191D8a3A7E36f;

    struct M {
        address asset;
        address pool;
        uint128 sellAmount;
    }

    M[3] private list;
    HoldDesk private desk;
    Whale private whale;
    address private owner = address(0x0911E5);
    address private agent = address(0xA6E27);
    address private trader;
    uint256 private salt;
    uint256 private clock;
    uint256 private height;

    function _fork() private {
        string memory rpc = vm.envOr("HSK_RPC_URL", "");
        if (bytes(rpc).length == 0) vm.skip(true);
        vm.createSelectFork(rpc, BLOCK);
        clock = block.timestamp;
        height = block.number;
        list[0] = M(0xB210D2120d57b758EE163cFfb43e73728c471Cf1, 0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC, 2_000e18);
        list[1] = M(0xefd4bC9afD210517803f293ABABd701CaeeCdfd0, 0xb92b79ed6b370D5cFee2E14B1D0983C258304C16, 0.05e18);
        list[2] = M(0x6119CA49a79f5825C8B345F8d7aC36B272565b14, 0xd9EA2cE468957Ba49cCC38C4758Ed6ecD561449A, 0.002e8);
        trader = vm.addr(TRADER_KEY);
        whale = new Whale();
        vm.startPrank(owner);
        desk = new HoldDesk(
            USDT, PERMIT2, FACTORY, vm.addr(QUOTER_KEY), HoldDesk.Limits(1_000e6, 10_000e6, 20_000e6, 20_000e6, 5 minutes, 8 hours, 3, 1, 10)
        );
        for (uint256 i; i < 3; i++) {
            desk.setMarket(list[i].asset, true, 420, 300, 500);
            (address pool,,,,,) = desk.markets(list[i].asset);
            assertEq(pool, list[i].pool, "the factory names the pool we know");
        }
        vm.stopPrank();
        _deal(USDT, address(desk), 5_000e6);
        _deal(USDT, trader, 5_000e6);
        _deal(USDT, address(whale), 1_000_000e6);
        for (uint256 i; i < 3; i++) {
            _deal(list[i].asset, address(desk), uint256(list[i].sellAmount) * 20);
            _deal(list[i].asset, trader, uint256(list[i].sellAmount) * 20);
            _deal(list[i].asset, address(whale), uint256(list[i].sellAmount) * 400);
        }
        vm.startPrank(trader);
        IApprove(USDT).approve(address(desk), type(uint256).max);
        IApprove(USDT).approve(PERMIT2, type(uint256).max);
        for (uint256 i; i < 3; i++) {
            IApprove(list[i].asset).approve(address(desk), type(uint256).max);
            IApprove(list[i].asset).approve(PERMIT2, type(uint256).max);
        }
        desk.fundPurse(trader, 50e6);
        desk.setAgent(agent, uint40(block.timestamp + 30 days), 2e6, 20e6, 500e6);
        vm.stopPrank();
    }

    function _pass(uint256 secs) private {
        clock += secs;
        height += secs / 2;
        vm.warp(clock);
        vm.roll(height);
    }

    /// @dev Finds the token's balance mapping and writes a balance into the fork.
    function _deal(address token, address who, uint256 amount) private {
        for (uint256 slot; slot < 64; slot++) {
            bytes32 key = keccak256(abi.encode(who, slot));
            bytes32 old = vm.load(token, key);
            vm.store(token, key, bytes32(amount));
            if (IERC20(token).balanceOf(who) == amount) return;
            vm.store(token, key, old);
        }
        revert("balance slot not found");
    }

    function _open(address asset, bool buy, uint128 amountIn, uint128 minOut) private returns (uint256 id) {
        HoldDesk.Quote memory q = HoldDesk.Quote({
            trader: trader,
            asset: asset,
            buy: buy,
            amountIn: amountIn,
            minOut: minOut,
            fee: 0.5e6,
            minFee: 0.02e6,
            window: 4 hours,
            deadline: uint40(block.timestamp + 60),
            salt: bytes32(++salt)
        });
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(QUOTER_KEY, desk.quoteDigest(q));
        vm.prank(agent);
        id = desk.open(q, abi.encodePacked(r, s, v), keccak256("fork"));
    }

    function _hold(uint256 id) private view returns (HoldDesk.Hold memory h) {
        (h.trader, h.openedAt, h.expiry, h.status, h.buy, h.asset, h.minFee, h.price, h.held, h.fee, h.usdtSize, h.byAgent) = desk.holds(id);
    }

    function _quoteOut(address asset, bool buy, uint256 amountIn) private returns (uint256 out) {
        (address a, address b) = buy ? (USDT, asset) : (asset, USDT);
        (out,,,) = IQuoterV2(QUOTER_V2).quoteExactInputSingle(IQuoterV2.QuoteExactInputSingleParams(a, b, amountIn, 3000, 0));
    }

    function testForkOpenGivesExactlyTheQuotedSwap() public {
        _fork();
        for (uint256 i; i < 3; i++) {
            uint256 expected = _quoteOut(list[i].asset, true, 100e6);
            uint256 id = _open(list[i].asset, true, 100e6, uint128(expected));
            assertEq(_hold(id).held, expected, "buy hold equals the pool quote");
            expected = _quoteOut(list[i].asset, false, list[i].sellAmount);
            id = _open(list[i].asset, false, list[i].sellAmount, uint128(expected));
            assertEq(_hold(id).held, expected, "sell hold equals the pool quote");
        }
    }

    function testForkYesAfterSomebodyElseMovedThePool() public {
        _fork();
        for (uint256 i; i < 3; i++) {
            uint256 expected = _quoteOut(list[i].asset, true, 100e6);
            uint256 id = _open(list[i].asset, true, 100e6, uint128(expected));
            // somebody buys on the same pool
            whale.trade(list[i].pool, IUniswapV3Pool(list[i].pool).token0() == USDT, 4_000e6);
            uint256 later = _quoteOut(list[i].asset, true, 100e6);
            assertTrue(later < expected, "waiting without a hold costs more");
            vm.warp(block.timestamp + 40 minutes);
            uint256 before = IERC20(list[i].asset).balanceOf(trader);
            vm.prank(trader);
            desk.take(id);
            assertEq(IERC20(list[i].asset).balanceOf(trader) - before, expected, "the held price was kept");
        }
    }

    function testForkYesBySignatureThroughTheRealPermit2() public {
        _fork();
        uint256 id = _open(list[1].asset, true, 100e6, 1);
        HoldDesk.Hold memory h = _hold(id);
        bytes32 witness = keccak256(abi.encode(desk.TAKE_TYPEHASH(), id, h.asset, uint256(h.held)));
        bytes32 typeHash = keccak256(
            abi.encodePacked(
                "PermitWitnessTransferFrom(TokenPermissions permitted,address spender,uint256 nonce,uint256 deadline,",
                desk.TAKE_WITNESS_TYPE()
            )
        );
        uint256 deadline = block.timestamp + 600;
        bytes32 structHash = keccak256(
            abi.encode(
                typeHash,
                keccak256(abi.encode(keccak256("TokenPermissions(address token,uint256 amount)"), USDT, uint256(h.price))),
                address(desk),
                uint256(42),
                deadline,
                witness
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", IDomain(PERMIT2).DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(TRADER_KEY, digest);
        uint256 before = IERC20(h.asset).balanceOf(trader);
        uint256 usdtBefore = IERC20(USDT).balanceOf(trader);
        vm.prank(address(0x4E1A7)); // a relayer pays the gas
        desk.takeWithSignature(id, 42, deadline, abi.encodePacked(r, s, v));
        assertEq(IERC20(h.asset).balanceOf(trader) - before, h.held, "received");
        assertEq(usdtBefore - IERC20(USDT).balanceOf(trader), h.price, "paid");
    }

    function testForkCashOutAfterTheMove() public {
        _fork();
        uint256 id = _open(list[1].asset, true, 100e6, 1);
        whale.trade(list[1].pool, IUniswapV3Pool(list[1].pool).token0() == USDT, 1_000e6);
        uint256 deskBefore = IERC20(USDT).balanceOf(address(desk));
        vm.prank(agent);
        uint256 gain = desk.cashOut(id, 1);
        assertTrue(gain > 1e6, "gain in USDT without the trader's money");
        assertEq(IERC20(USDT).balanceOf(address(desk)), deskBefore + 100e6 + gain, "desk whole");
    }

    function testForkSellHoldCashOut() public {
        _fork();
        uint256 id = _open(list[1].asset, false, list[1].sellAmount, 1);
        whale.trade(list[1].pool, IUniswapV3Pool(list[1].pool).token0() == list[1].asset, 0.6e18);
        uint256 assetBefore = IERC20(list[1].asset).balanceOf(address(desk));
        vm.prank(agent);
        uint256 gain = desk.cashOut(id, 1);
        assertTrue(gain > 0, "gain");
        assertEq(IERC20(list[1].asset).balanceOf(address(desk)), assetBefore + list[1].sellAmount, "desk has its asset back");
    }

    function testForkNoAnswerCostsTheFeeOnly() public {
        _fork();
        uint256 usdt = IERC20(USDT).balanceOf(trader);
        uint256 id = _open(list[2].asset, true, 100e6, 1);
        vm.warp(block.timestamp + 4 hours + 1);
        desk.letGo(id);
        assertEq(IERC20(USDT).balanceOf(trader), usdt, "wallet untouched");
        (uint128 purse,,,,,,,) = desk.purses(trader);
        assertEq(purse, 49.5e6, "the fee");
    }

    function testForkWritingAPriceInEveryBlockDoesNotBlindTheGuard() public {
        _fork();
        M memory m = list[1];
        Poker poker = new Poker(m.pool);
        _deal(m.asset, address(poker), 1e12);
        _deal(USDT, address(poker), 1e6);
        uint256 id = _open(m.asset, true, 100e6, 1);
        whale.trade(m.pool, IUniswapV3Pool(m.pool).token0() == USDT, 1_000e6); // the hold is ahead
        poker.start();
        // ten minutes of it: more writes than the 240 prices the pool remembers
        for (uint256 i; i < 300; i++) {
            _pass(2);
            poker.poke();
        }
        vm.prank(agent);
        assertTrue(desk.cashOut(id, 1) > 1e6, "still cashed out");
    }

    function testForkAJumpInTheLastMinutesCanBeCashedOut() public {
        _fork();
        M memory m = list[1];
        uint256 id = _open(m.asset, true, 100e6, 1);
        _pass(4 hours - 60);
        whale.trade(m.pool, IUniswapV3Pool(m.pool).token0() == USDT, 6_000e6); // more than 10% up
        vm.prank(agent);
        assertTrue(desk.cashOut(id, 1) > 8e6, "the whole jump is the trader's");
    }

    function testForkStolenAgentKeyCannotSellCheaply() public {
        _fork();
        M memory m = list[1];
        uint256 id = _open(m.asset, true, 200e6, 1);
        bool usdtFirst = IUniswapV3Pool(m.pool).token0() == USDT;
        whale.trade(m.pool, usdtFirst, 4_000e6);
        _pass(10 minutes);
        uint256 fair = _quoteOut(m.asset, false, _hold(id).held) - 200e6;
        assertTrue(fair > 10e6, "well ahead");
        whale.trade(m.pool, !usdtFirst, 1.2e18); // push the price down before the cash-out
        vm.prank(agent);
        vm.expectRevert(HoldDesk.TwapDeviation.selector);
        desk.cashOut(id, 0);
        // the trader still can, at a price of their own choosing
        vm.prank(trader);
        vm.expectRevert(HoldDesk.NoGain.selector);
        desk.cashOut(id, fair * 9 / 10);
    }

    function testForkPushingThePoolAtTheEndDoesNotMakeTheGainRunOut() public {
        _fork();
        M memory m = list[1];
        uint256 id = _open(m.asset, true, 100e6, 1);
        bool usdtFirst = IUniswapV3Pool(m.pool).token0() == USDT;
        whale.trade(m.pool, usdtFirst, 6_000e6); // the hold is well ahead
        _pass(4 hours - 10 minutes);
        whale.trade(m.pool, !usdtFirst, 1.4e18); // somebody pushes the price down for the last minutes
        vm.prank(agent);
        vm.expectRevert(HoldDesk.TwapDeviation.selector);
        desk.cashOut(id, 1);
        for (uint256 i; i < 240; i++) _pass(2);
        whale.trade(m.pool, usdtFirst, 2_000e6); // back, so that the average does not get used to it
        _pass(10);
        whale.trade(m.pool, !usdtFirst, 1.4e18);
        assertTrue(_hold(id).expiry - clock <= 2 minutes, "the last two minutes");
        vm.prank(agent);
        assertTrue(desk.cashOut(id, 1) > 1e6, "less than it was, but not nothing");
    }

    /// What a stolen pricing key is worth, with the limits of script/Deploy.s.sol: push the pool to the edge of the
    /// band, sell the desk's money into it at that price, drop the hold, pull the pool back.
    function testForkStolenPricingKeyWorstCase() public {
        _fork();
        M memory m = list[1];
        vm.startPrank(owner);
        desk.setLimits(HoldDesk.Limits(200e6, 1_000e6, 2_000e6, 1_000e6, 5 minutes, 8 hours, 2, 1, 4));
        desk.setMarket(m.asset, true, 420, 200, 500);
        vm.stopPrank();
        Dropper[2] memory d = [new Dropper(desk, USDT), new Dropper(desk, USDT)];
        for (uint256 i; i < 2; i++) {
            _deal(USDT, address(d[i]), 10e6);
            d[i].fund(10e6);
        }
        (uint160 home,,,,,,) = IUniswapV3Pool(m.pool).slot0();
        uint256 fair = (uint256(home) * uint256(home) >> 96) * 1e18 >> 96; // WETH is token0
        uint256 before = IERC20(USDT).balanceOf(address(desk)) + IERC20(m.asset).balanceOf(address(desk)) * fair / 1e18;
        // pushed so far that a 200 USDT order still ends inside 200 ticks
        uint160 pushed = uint160(uint256(home) * 1_004_900 / 1_000_000);
        uint256 opened;
        for (uint256 i; i < 14; i++) {
            // just before midnight, then just after it
            _pass(i == 0 ? 1 days - (clock % 1 days) - 40 : i == 7 ? 60 : 2);
            whale.moveTo(m.pool, pushed);
            HoldDesk.Quote memory q = HoldDesk.Quote({
                trader: address(d[opened < 5 ? 0 : 1]), asset: m.asset, buy: true, amountIn: 200e6, minOut: 1, fee: 0.02e6, minFee: 0.02e6,
                window: 5 minutes, deadline: uint40(clock + 60), salt: bytes32(++salt)
            });
            (uint8 v, bytes32 r, bytes32 s) = vm.sign(QUOTER_KEY, desk.quoteDigest(q));
            try d[opened < 5 ? 0 : 1].openAndDrop(q, abi.encodePacked(r, s, v)) {
                opened++;
            } catch {}
            whale.moveTo(m.pool, home);
        }
        uint256 afterwards = IERC20(USDT).balanceOf(address(desk)) + IERC20(m.asset).balanceOf(address(desk)) * fair / 1e18;
        assertEq(opened, 10, "one day's volume, also around midnight");
        uint256 loss = before - afterwards;
        assertTrue(loss > 20e6 && loss < 46e6, "at most 2.3% of 2,000 USDT");
    }

    /// What the agent lives off: somebody trades too much for the pool, and the price is held a moment later, long
    /// before the average has caught up.
    function testForkAPriceSomebodyElseLeftCheapCanBeHeldAtOnce() public {
        _fork();
        M memory m = list[1];
        uint256 usual = _quoteOut(m.asset, true, 100e6);
        whale.trade(m.pool, IUniswapV3Pool(m.pool).token0() == m.asset, 1.2e18);
        uint256 cheap = _quoteOut(m.asset, true, 100e6);
        assertTrue(cheap > usual * 104 / 100, "more than 4% cheaper");
        uint256 id = _open(m.asset, true, 100e6, uint128(cheap));
        assertEq(_hold(id).held, cheap, "held");
        // selling into the same pool at that moment is refused
        HoldDesk.Quote memory q = HoldDesk.Quote(
            trader, m.asset, false, m.sellAmount, 1, 0.5e6, 0.02e6, 4 hours, uint40(block.timestamp + 60), bytes32(uint256(78))
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(QUOTER_KEY, desk.quoteDigest(q));
        vm.prank(agent);
        vm.expectRevert(HoldDesk.TwapDeviation.selector);
        desk.open(q, abi.encodePacked(r, s, v), 0);
    }

    function testForkManipulationInOneTransactionIsRefused() public {
        _fork();
        // push the pool 4% up and ask the desk to buy at that price
        whale.trade(list[1].pool, IUniswapV3Pool(list[1].pool).token0() == USDT, 1_600e6);
        HoldDesk.Quote memory q = HoldDesk.Quote(
            trader, list[1].asset, true, 100e6, 1, 0.5e6, 0, 4 hours, uint40(block.timestamp + 60), bytes32(uint256(77))
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(QUOTER_KEY, desk.quoteDigest(q));
        vm.prank(agent);
        vm.expectRevert(HoldDesk.TwapDeviation.selector);
        desk.open(q, abi.encodePacked(r, s, v), 0);
    }
}
