// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {ISignatureTransfer} from "../../src/HoldDesk.sol";

contract MockToken {
    string public symbol;
    uint8 public immutable decimals;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    bool public returnsFalse;

    constructor(string memory symbol_, uint8 decimals_) {
        symbol = symbol_;
        decimals = decimals_;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function setReturnsFalse(bool on) external {
        returnsFalse = on;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        if (returnsFalse) return false;
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        if (returnsFalse) return false;
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) allowance[from][msg.sender] = allowed - amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// @notice Names the pool of a pair, like HSKSwap's factory.
contract MockFactory {
    mapping(address => mapping(address => mapping(uint24 => address))) public getPool;

    function set(address a, address b, uint24 fee, address pool) external {
        getPool[a][b][fee] = pool;
        getPool[b][a][fee] = pool;
    }
}

interface ICallback {
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external;
}

interface IIntruder {
    function poke(address desk) external;
}

interface IReenter {
    function withdrawPurse(uint128 amount) external;
}

/// @notice Constant-product pool with a 0.3% fee behind the Uniswap V3 pool interface.
contract MockPool {
    address public immutable token0;
    address public immutable token1;
    uint256 public r0;
    uint256 public r1;
    int24 public spotTick;
    int24 public averageTick;
    int24 public tickPerSwap;
    uint16 public slots = 1000;
    bool public cheat;
    bool public twice;
    bool public reenter;
    uint256 public greed;
    uint256 public short;
    bool public tooOld;
    address public middle;

    constructor(address t0, address t1) {
        token0 = t0;
        token1 = t1;
    }

    function set(uint256 reserve0, uint256 reserve1) external {
        r0 = reserve0;
        r1 = reserve1;
    }

    function setTicks(int24 spot, int24 average) external {
        spotTick = spot;
        averageTick = average;
    }

    /// @notice Every swap moves the price up by this many ticks.
    function setTickPerSwap(int24 ticks) external {
        tickPerSwap = ticks;
    }

    function setSlots(uint16 n) external {
        slots = n;
    }

    /// @notice The prices the average needs are no longer remembered.
    function setTooOld(bool on) external {
        tooOld = on;
    }

    /// @notice Gives the tokens away and never asks for payment.
    function setCheat(bool on) external {
        cheat = on;
    }

    /// @notice Asks for payment twice.
    function setTwice(bool on) external {
        twice = on;
    }

    /// @notice Calls another function of its customer while the swap runs.
    function setReenter(bool on) external {
        reenter = on;
    }

    /// @notice Lets a third contract act while the swap runs.
    function setMiddle(address who) external {
        middle = who;
    }

    /// @notice Asks for this much more than the order.
    function setGreed(uint256 extra) external {
        greed = extra;
    }

    /// @notice Delivers this much less than it reports.
    function setShort(uint256 missing) external {
        short = missing;
    }

    /// @notice Moves the price by `bps` of token0's price in token1.
    function movePrice(int256 bps) external {
        r1 = uint256(int256(r1) * (10_000 + bps) / 10_000);
    }

    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool) {
        return (0, spotTick, 0, slots, slots, 0, true);
    }

    function observe(uint32[] calldata ago) external view returns (int56[] memory ticks, uint160[] memory seconds_) {
        require(!tooOld, "OLD");
        ticks = new int56[](ago.length);
        seconds_ = new uint160[](ago.length);
        int56 base = 1_000_000_000;
        for (uint256 i; i < ago.length; i++) ticks[i] = base - int56(uint56(ago[i])) * int56(averageTick);
    }

    function swap(address recipient, bool zeroForOne, int256 amount, uint160, bytes calldata data)
        external
        returns (int256 amount0, int256 amount1)
    {
        (uint256 rIn, uint256 rOut) = zeroForOne ? (r0, r1) : (r1, r0);
        uint256 amountIn;
        uint256 amountOut;
        if (amount > 0) {
            amountIn = uint256(amount);
            uint256 net = amountIn * 997 / 1000;
            amountOut = rOut * net / (rIn + net);
        } else {
            amountOut = uint256(-amount);
            require(amountOut < rOut, "thin");
            uint256 net = rIn * amountOut / (rOut - amountOut) + 1;
            amountIn = net * 1000 / 997 + 1;
        }
        (address tokenIn, address tokenOut) = zeroForOne ? (token0, token1) : (token1, token0);
        MockToken(tokenOut).transfer(recipient, amountOut - short);
        (amount0, amount1) = zeroForOne ? (int256(amountIn), -int256(amountOut)) : (-int256(amountOut), int256(amountIn));
        if (reenter) IReenter(msg.sender).withdrawPurse(0);
        if (middle != address(0)) IIntruder(middle).poke(msg.sender);
        if (!cheat) {
            uint256 before = MockToken(tokenIn).balanceOf(address(this));
            (int256 ask0, int256 ask1) = zeroForOne ? (amount0 + int256(greed), amount1) : (amount0, amount1 + int256(greed));
            ICallback(msg.sender).uniswapV3SwapCallback(ask0, ask1, data);
            if (twice) ICallback(msg.sender).uniswapV3SwapCallback(ask0, ask1, data);
            require(MockToken(tokenIn).balanceOf(address(this)) >= before + amountIn, "unpaid");
        }
        spotTick += tickPerSwap;
        if (zeroForOne) {
            r0 += amountIn;
            r1 -= amountOut;
        } else {
            r1 += amountIn;
            r0 -= amountOut;
        }
    }
}

/// @notice Checks a Permit2 witness signature the way Permit2 does, for unit tests (fork tests use the real one).
contract MockPermit2 {
    bytes32 private constant TOKEN_PERMISSIONS = keccak256("TokenPermissions(address token,uint256 amount)");
    mapping(address => mapping(uint256 => bool)) public used;

    function domainSeparator() public view returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,uint256 chainId,address verifyingContract)"),
                keccak256("Permit2"),
                block.chainid,
                address(this)
            )
        );
    }

    function permitWitnessTransferFrom(
        ISignatureTransfer.PermitTransferFrom memory permit,
        ISignatureTransfer.SignatureTransferDetails calldata d,
        address owner,
        bytes32 witness,
        string calldata witnessTypeString,
        bytes calldata signature
    ) external {
        require(block.timestamp <= permit.deadline, "SignatureExpired");
        require(d.requestedAmount <= permit.permitted.amount, "InvalidAmount");
        require(!used[owner][permit.nonce], "InvalidNonce");
        used[owner][permit.nonce] = true;
        bytes32 typeHash = keccak256(
            abi.encodePacked(
                "PermitWitnessTransferFrom(TokenPermissions permitted,address spender,uint256 nonce,uint256 deadline,",
                witnessTypeString
            )
        );
        bytes32 structHash = keccak256(
            abi.encode(
                typeHash,
                keccak256(abi.encode(TOKEN_PERMISSIONS, permit.permitted.token, permit.permitted.amount)),
                msg.sender,
                permit.nonce,
                permit.deadline,
                witness
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
        require(
            ecrecover(digest, uint8(signature[64]), bytes32(signature[0:32]), bytes32(signature[32:64])) == owner,
            "InvalidSigner"
        );
        MockToken(permit.permitted.token).transferFrom(owner, d.to, d.requestedAmount);
    }
}
