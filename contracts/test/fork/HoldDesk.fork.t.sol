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

    function uniswapV3SwapCallback(int256 d0, int256 d1, bytes calldata data) external {
        IERC20(abi.decode(data, (address))).transfer(msg.sender, uint256(d0 > 0 ? d0 : d1));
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

    function _fork() private returns (bool) {
        string memory rpc = vm.envOr("HSK_RPC_URL", "");
        if (bytes(rpc).length == 0) return false;
        vm.createSelectFork(rpc, BLOCK);
        list[0] = M(0xB210D2120d57b758EE163cFfb43e73728c471Cf1, 0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC, 2_000e18);
        list[1] = M(0xefd4bC9afD210517803f293ABABd701CaeeCdfd0, 0xb92b79ed6b370D5cFee2E14B1D0983C258304C16, 0.05e18);
        list[2] = M(0x6119CA49a79f5825C8B345F8d7aC36B272565b14, 0xd9EA2cE468957Ba49cCC38C4758Ed6ecD561449A, 0.002e8);
        trader = vm.addr(TRADER_KEY);
        whale = new Whale();
        vm.startPrank(owner);
        desk = new HoldDesk(USDT, PERMIT2, vm.addr(QUOTER_KEY), HoldDesk.Limits(1_000e6, 10_000e6, 20_000e6, 8 hours, 3, 10));
        for (uint256 i; i < 3; i++) desk.setMarket(list[i].asset, list[i].pool, true, 1800, 300, 700);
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
        return true;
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
        if (!_fork()) return;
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
        if (!_fork()) return;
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
        if (!_fork()) return;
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
        if (!_fork()) return;
        uint256 id = _open(list[1].asset, true, 100e6, 1);
        whale.trade(list[1].pool, IUniswapV3Pool(list[1].pool).token0() == USDT, 1_000e6);
        uint256 deskBefore = IERC20(USDT).balanceOf(address(desk));
        vm.prank(agent);
        uint256 gain = desk.cashOut(id, 1);
        assertTrue(gain > 1e6, "gain in USDT without the trader's money");
        assertEq(IERC20(USDT).balanceOf(address(desk)), deskBefore + 100e6 + gain, "desk whole");
    }

    function testForkSellHoldCashOut() public {
        if (!_fork()) return;
        uint256 id = _open(list[1].asset, false, list[1].sellAmount, 1);
        whale.trade(list[1].pool, IUniswapV3Pool(list[1].pool).token0() == list[1].asset, 0.6e18);
        uint256 assetBefore = IERC20(list[1].asset).balanceOf(address(desk));
        vm.prank(agent);
        uint256 gain = desk.cashOut(id, 1);
        assertTrue(gain > 0, "gain");
        assertEq(IERC20(list[1].asset).balanceOf(address(desk)), assetBefore + list[1].sellAmount, "desk has its asset back");
    }

    function testForkNoAnswerCostsTheFeeOnly() public {
        if (!_fork()) return;
        uint256 usdt = IERC20(USDT).balanceOf(trader);
        uint256 id = _open(list[2].asset, true, 100e6, 1);
        vm.warp(block.timestamp + 4 hours + 1);
        desk.letGo(id);
        assertEq(IERC20(USDT).balanceOf(trader), usdt, "wallet untouched");
        (uint128 purse,,,,,,,) = desk.purses(trader);
        assertEq(purse, 49.5e6, "the fee");
    }

    function testForkManipulationInOneTransactionIsRefused() public {
        if (!_fork()) return;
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
