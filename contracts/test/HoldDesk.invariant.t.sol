// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {HoldDesk} from "../src/HoldDesk.sol";
import {Fixture} from "./HoldDesk.t.sol";
import {MockPool, MockToken} from "./mocks/Mocks.sol";
import {TestBase} from "./utils/Vm.sol";

/// @notice Random life of a desk: two traders, their agents, the owner, the quoter, a moving price, time passing.
contract Handler is Fixture {
    address internal other = address(0x07EE5);
    uint256 public agentFees; // fees the agent committed for `trader` since the last limit change
    uint256 public calls;
    uint256 public opened;
    uint256 public taken;
    uint256 public cashed;
    uint256 public letGone;
    uint256 public walletSpent; // what the trader's wallet paid through takes
    uint256 public worstCashOut = type(uint256).max;

    constructor() {
        _setUp();
        usdt.mint(other, 1_000e6);
        vm.startPrank(other);
        usdt.approve(address(desk), type(uint256).max);
        desk.fundPurse(other, 10e6);
        desk.setAgent(agent, uint40(block.timestamp + 365 days), 2e6, 5e6, 500e6);
        vm.stopPrank();
    }

    function deskOf() external view returns (HoldDesk) {
        return desk;
    }

    function tokens() external view returns (MockToken, MockToken) {
        return (usdt, weth);
    }

    function open(uint256 who, bool buy, uint128 amount, uint32 window, uint96 fee) external {
        calls++;
        HoldDesk.Quote memory q = _quote(buy, buy ? uint128(bound(amount, 5e6, 600e6)) : uint128(bound(amount, 0.002e18, 0.2e18)));
        q.trader = who % 2 == 0 ? trader : other;
        q.window = uint32(bound(window, 5 minutes, 8 hours));
        q.fee = uint96(bound(fee, 0.05e6, 3e6));
        bytes memory sig = _signed(q);
        vm.prank(agent);
        try desk.open(q, sig, keccak256("r")) {
            opened++;
        } catch {}
    }

    function take(uint256 id) external {
        id = bound(id, 1, desk.holdCount() + 1);
        HoldDesk.Hold memory h = _hold(id);
        vm.prank(h.trader);
        try desk.take(id) {
            taken++;
        } catch {}
    }

    function takeSigned(uint256 id, uint256 nonce) external {
        id = bound(id, 1, desk.holdCount() + 1);
        if (_hold(id).status != HoldDesk.Status.Open) return;
        bytes memory sig = _takeSignature(id, nonce, block.timestamp + 60, TRADER_KEY);
        vm.prank(stranger);
        try desk.takeWithSignature(id, nonce, block.timestamp + 60, sig) {
            taken++;
        } catch {}
    }

    function letGo(uint256 id, bool byStranger) external {
        id = bound(id, 1, desk.holdCount() + 1);
        vm.prank(byStranger ? stranger : agent);
        try desk.letGo(id) {
            letGone++;
        } catch {}
    }

    function cashOut(uint256 id) external {
        id = bound(id, 1, desk.holdCount() + 1);
        // the newest live hold at or below this one
        for (uint256 i; i < 12 && id > 1; i++) {
            HoldDesk.Hold memory x = _hold(id);
            if (x.status == HoldDesk.Status.Open && block.timestamp <= x.expiry) break;
            id--;
        }
        uint256 before = usdt.balanceOf(address(desk)) * 1;
        HoldDesk.Hold memory h = _hold(id);
        uint256 wethBefore = weth.balanceOf(address(desk));
        vm.prank(agent);
        try desk.cashOut(id, 0) returns (uint256 gain) {
            cashed++;
            if (h.buy) require(usdt.balanceOf(address(desk)) >= before + h.price + gain, "the desk lost on a cash-out");
            else require(weth.balanceOf(address(desk)) == wethBefore + h.price, "the desk lost asset on a cash-out");
        } catch {}
    }

    function movePrice(int16 bps) external {
        pool.movePrice(int256(bps) % 1_500);
        // keep the mock pool able to pay
        usdt.mint(address(pool), 100_000e6);
        weth.mint(address(pool), 100e18);
    }

    function wait(uint32 secs) external {
        vm.warp(block.timestamp + bound(secs, 1, 3 hours));
    }

    function fund(uint128 amount) external {
        vm.prank(trader);
        try desk.fundPurse(trader, uint128(bound(amount, 1, 50e6))) {} catch {}
    }

    function withdrawPurse(uint128 amount) external {
        vm.prank(trader);
        try desk.withdrawPurse(uint128(bound(amount, 1, 5e6))) {} catch {}
    }

    function ownerWithdraw(bool which, uint256 amount) external {
        address token = which ? address(usdt) : address(weth);
        amount = bound(amount, 0, desk.free(token));
        vm.prank(owner);
        try desk.withdraw(token, amount / 10) {} catch {}
    }

    function unwind(bool buy, uint128 amount) external {
        uint256 max = desk.free(buy ? address(usdt) : address(weth));
        if (max == 0) return;
        vm.prank(owner);
        try desk.unwind(address(weth), buy, uint128(bound(amount, 1, max / 5 + 1)), 1) {} catch {}
    }

    function purseOf(address who) external view returns (uint256) {
        return _purse(who);
    }

    function traders() external view returns (address, address) {
        return (trader, other);
    }

    function holdOf(uint256 id) external view returns (HoldDesk.Hold memory) {
        return _hold(id);
    }

    /// @notice Every open hold can still be taken by its trader for exactly its price.
    function proveTakeable(uint256 id) external {
        HoldDesk.Hold memory h = _hold(id);
        if (h.status != HoldDesk.Status.Open || block.timestamp > h.expiry) return;
        address tokenIn = h.buy ? address(usdt) : h.asset;
        address tokenOut = h.buy ? h.asset : address(usdt);
        MockToken(tokenIn).mint(h.trader, h.price);
        vm.startPrank(h.trader);
        MockToken(tokenIn).approve(address(desk), type(uint256).max);
        uint256 a = MockToken(tokenIn).balanceOf(h.trader);
        uint256 b = MockToken(tokenOut).balanceOf(h.trader);
        desk.take(id);
        vm.stopPrank();
        require(a - MockToken(tokenIn).balanceOf(h.trader) == h.price, "price");
        require(MockToken(tokenOut).balanceOf(h.trader) - b == h.held, "held");
    }
}

contract HoldDeskInvariants is TestBase {
    Handler internal handler;

    function setUp() public {
        handler = new Handler();
    }

    function targetContracts() public view returns (address[] memory list) {
        list = new address[](1);
        list[0] = address(handler);
    }

    /// forge-config: default.invariant.runs = 64
    function invariant_booksBalance() public view {
        HoldDesk desk = handler.deskOf();
        (MockToken usdt, MockToken weth) = handler.tokens();
        (address a, address b) = handler.traders();
        uint256 lockedUsdt;
        uint256 lockedWeth;
        uint256 fees;
        uint256 size;
        uint256 countA;
        uint256 countB;
        for (uint256 id = 1; id <= desk.holdCount(); id++) {
            HoldDesk.Hold memory h = handler.holdOf(id);
            if (h.status != HoldDesk.Status.Open) continue;
            if (h.buy) lockedWeth += h.held;
            else lockedUsdt += h.held;
            fees += h.fee;
            size += h.usdtSize;
            if (h.trader == a) countA++;
            else countB++;
        }
        assertEq(desk.locked(address(usdt)), lockedUsdt, "locked USDT");
        assertEq(desk.locked(address(weth)), lockedWeth, "locked WETH");
        assertEq(desk.reservedFees(), fees, "reserved fees");
        assertEq(desk.openUsdt(), size, "open size");
        assertEq(desk.openHoldsOf(a), countA, "count a");
        assertEq(desk.openHoldsOf(b), countB, "count b");
        assertEq(desk.totalPurses(), handler.purseOf(a) + handler.purseOf(b), "purses");
        // the desk always has everything it owes
        assertGe(usdt.balanceOf(address(desk)), lockedUsdt + desk.totalPurses() + fees, "USDT solvency");
        assertGe(weth.balanceOf(address(desk)), lockedWeth, "WETH solvency");
    }

    function invariant_everyOpenHoldCanBeTaken() public {
        HoldDesk desk = handler.deskOf();
        uint256 n = desk.holdCount();
        for (uint256 id = 1; id <= n; id++) handler.proveTakeable(id);
    }

    /// @notice The random handler must really reach every ending, otherwise the invariants prove nothing.
    function testHandlerReachesEveryEnding() public {
        for (uint256 i = 1; i <= 800; i++) {
            uint256 r = uint256(keccak256(abi.encode(i)));
            if (i % 4 == 1) handler.open(r, r >> 8 & 1 == 0, uint128(r >> 16), uint32(r >> 32), uint96(r >> 64));
            else if (i % 12 == 2) handler.take(r);
            else if (i % 12 == 6) handler.takeSigned(r, r >> 128);
            else if (i % 12 == 10) handler.letGo(r, r >> 9 & 1 == 0);
            else if (i % 12 == 3) handler.movePrice(int16(int256(r >> 200)));
            else if (i % 12 == 7) handler.cashOut(r);
            else if (i % 12 == 11) handler.cashOut(handler.deskOf().holdCount());
            else if (i % 12 == 4) handler.wait(uint32(r >> 20));
            else if (i % 12 == 8) handler.fund(uint128(r >> 30));
        }
        assertGe(handler.opened(), 20, "opened");
        assertGe(handler.taken(), 3, "taken");
        assertGe(handler.letGone(), 3, "let go");
        assertGe(handler.cashed(), 1, "cashed out");
        invariant_booksBalance();
        invariant_everyOpenHoldCanBeTaken();
    }
}
