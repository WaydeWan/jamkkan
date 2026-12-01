// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

interface IERC20 {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

interface IUniswapV3Factory {
    function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address);
}

interface IUniswapV3Pool {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool);
    function observe(uint32[] calldata secondsAgos) external view returns (int56[] memory, uint160[] memory);
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes calldata data)
        external
        returns (int256 amount0, int256 amount1);
}

/// @notice The part of Permit2 that moves tokens on one signature, bound to extra signed data.
interface ISignatureTransfer {
    struct TokenPermissions {
        address token;
        uint256 amount;
    }

    struct PermitTransferFrom {
        TokenPermissions permitted;
        uint256 nonce;
        uint256 deadline;
    }

    struct SignatureTransferDetails {
        address to;
        uint256 requestedAmount;
    }

    function permitWitnessTransferFrom(
        PermitTransferFrom memory permit,
        SignatureTransferDetails calldata transferDetails,
        address owner,
        bytes32 witness,
        string calldata witnessTypeString,
        bytes calldata signature
    ) external;
}

/// @title HoldDesk
/// @notice "Jamkkan" (Korean: hold on). An AI agent finds a trade, the desk makes the swap on HSKSwap at once
/// with the desk's own money, and the tokens wait here under the trader's name at that exact price.
/// The person then has until the hold runs out to say yes. A hold is a right, never a duty: the most it can
/// cost the trader is the asking fee, known in advance and charged by the second.
///
/// What the agent's key can do: spend the trader's prepaid asking purse inside limits, let a hold go, cash a
/// hold out into the trader's purse, relay the trader's signature. It cannot take, transfer or withdraw.
/// What the quoter's key can do: sign prices and fees. It cannot move anything.
/// What the owner (who funds the desk) can do: withdraw tokens nobody holds, stop new holds. The owner cannot
/// touch purses, fees in reserve, or tokens that are on hold. Pools come from HSKSwap's factory, the owner cannot
/// name one, and the desk believes what its own balances say, never what a pool reports.
contract HoldDesk {
    error NotOwner();
    error NotTrader();
    error NotAllowed();
    error OpeningPaused();
    error MarketClosed();
    error BadMarket();
    error BadLimits();
    error QuoteExpired();
    error QuoteUsed();
    error BadSignature();
    error BadQuote();
    error HoldTooLarge();
    error DeskFull();
    error DailyVolume();
    error TooManyHolds();
    error FeeTooLow();
    error PurseTooSmall();
    error AgentLimit();
    error NotEnoughInventory();
    error PriceMoved();
    error TwapDeviation();
    error HoldNotOpen();
    error HoldExpired();
    error NoGain();
    error TooExpensive();
    error BadCallback();
    error TransferFailed();
    error Reentrancy();
    error ZeroAddress();

    enum Status {
        None,
        Open,
        Taken,
        CashedOut,
        LetGo
    }

    struct Market {
        address pool;
        bool assetIsToken0;
        bool enabled;
        uint32 twapWindow;
        uint24 maxOpenDevTicks;
        uint24 maxCloseDevTicks;
    }

    /// @notice The daily limits count what was opened and not paid back, drain evenly over a day, and so cannot be
    /// used twice around midnight. `minKeptBps`: the part of the fee that is never refunded, in bps of the size.
    struct Limits {
        uint128 maxHoldUsdt;
        uint128 maxOpenUsdt;
        uint128 maxDailyUsdt;
        uint128 maxTraderDailyUsdt;
        uint32 minWindow;
        uint32 maxWindow;
        uint16 minFeeBpsPerHour;
        uint16 minKeptBps;
        uint16 maxHoldsPerTrader;
    }

    /// @notice How much of a daily limit was used, as of `at`.
    struct Meter {
        uint128 used;
        uint40 at;
    }

    /// @notice A trader's prepaid asking money and what their agent may do with it.
    struct Purse {
        uint128 balance;
        address agent;
        uint40 agentUntil;
        uint32 day;
        uint96 maxFeePerHold;
        uint96 maxFeePerDay;
        uint96 spentToday;
        uint128 maxHoldUsdt;
    }

    /// @notice A price the desk offers to hold, signed by the quoter (EIP-712).
    struct Quote {
        address trader;
        address asset;
        bool buy;
        uint128 amountIn;
        uint128 minOut;
        uint96 fee;
        uint96 minFee;
        uint32 window;
        uint40 deadline;
        bytes32 salt;
    }

    /// @notice `price` is what the trader pays to take the hold, `held` is what waits for them.
    /// A buy hold is priced in USDT and holds the asset; a sell hold is priced in the asset and holds USDT.
    struct Hold {
        address trader;
        uint40 openedAt;
        uint40 expiry;
        Status status;
        bool buy;
        address asset;
        uint96 minFee;
        uint128 price;
        uint128 held;
        uint96 fee;
        uint128 usdtSize;
        bool byAgent;
    }

    uint160 private constant MIN_SQRT = 4295128739;
    uint160 private constant MAX_SQRT = 1461446703485210103287273052203988822378723970342;
    uint24 public constant POOL_FEE = 3000;
    /// @dev Until this is left of a hold the agent may not cash out far below the average; then a low price beats none.
    uint256 private constant LAST_MINUTE = 1 minutes;
    /// @dev HSK Chain makes a block every two seconds; a pool writes at most one price a block.
    uint256 private constant BLOCK_SECONDS = 2;
    uint256 private constant HALF_ORDER = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 public constant QUOTE_TYPEHASH = keccak256(
        "Quote(address trader,address asset,bool buy,uint128 amountIn,uint128 minOut,uint96 fee,uint96 minFee,uint32 window,uint40 deadline,bytes32 salt)"
    );
    bytes32 public constant TAKE_TYPEHASH = keccak256("Take(uint256 holdId,address tokenOut,uint256 amountOut)");
    string public constant TAKE_WITNESS_TYPE =
        "Take witness)Take(uint256 holdId,address tokenOut,uint256 amountOut)TokenPermissions(address token,uint256 amount)";

    IERC20 public immutable usdt;
    ISignatureTransfer public immutable permit2;
    IUniswapV3Factory public immutable factory;
    bytes32 private immutable _domainSeparator;
    uint256 private immutable _domainChainId;

    address public owner;
    address public pendingOwner;
    address public quoter;
    bool public openingPaused;
    Limits public limits;
    uint256 public limitsSetAt;

    mapping(address asset => Market) public markets;
    mapping(address trader => Purse) public purses;
    mapping(address trader => uint256) public openHoldsOf;
    mapping(bytes32 quoteHash => bool) public quoteUsed;
    mapping(address token => uint256) public locked;
    mapping(uint256 id => Hold) public holds;

    uint256 public holdCount;
    uint256 public openUsdt;
    uint256 public totalPurses;
    uint256 public reservedFees;
    uint256 public feesEarned;
    Meter public volume;
    mapping(address trader => Meter) public volumeOf;

    uint256 private _entered;
    // what the desk owes during a swap, and to whom
    address private _swapPool;
    address private _payToken;
    uint256 private _payMax;

    event OwnerProposed(address indexed owner);
    event OwnerChanged(address indexed owner);
    event QuoterChanged(address indexed quoter);
    event MarketSet(address indexed asset, address pool, bool enabled, uint32 twapWindow, uint24 maxOpenDevTicks, uint24 maxCloseDevTicks);
    event LimitsSet(Limits limits);
    event OpeningPausedSet(bool paused);
    event Withdrawn(address indexed token, uint256 amount);
    event Unwound(address indexed asset, bool buy, uint256 amountIn, uint256 amountOut);
    event PurseFunded(address indexed trader, address indexed from, uint256 amount);
    event PurseWithdrawn(address indexed trader, uint256 amount);
    event AgentSet(address indexed trader, address indexed agent, uint40 until, uint96 maxFeePerHold, uint96 maxFeePerDay, uint128 maxHoldUsdt);
    event Opened(
        uint256 indexed id,
        address indexed trader,
        address indexed asset,
        bool buy,
        uint256 price,
        uint256 held,
        uint256 fee,
        uint40 expiry,
        bytes32 reason
    );
    event Taken(uint256 indexed id, address indexed trader, uint256 feePaid, bool bySignature);
    event CashedOut(uint256 indexed id, address indexed trader, uint256 gain, uint256 feePaid);
    event LetGo(uint256 indexed id, address indexed trader, uint256 feePaid, bool expired);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier nonReentrant() {
        if (_entered == 1) revert Reentrancy();
        _entered = 1;
        _;
        _entered = 0;
    }

    constructor(address usdt_, address permit2_, address factory_, address quoter_, Limits memory limits_) {
        if (usdt_ == address(0) || permit2_ == address(0) || factory_ == address(0) || quoter_ == address(0)) revert ZeroAddress();
        usdt = IERC20(usdt_);
        permit2 = ISignatureTransfer(permit2_);
        factory = IUniswapV3Factory(factory_);
        owner = msg.sender;
        quoter = quoter_;
        _setLimits(limits_);
        _domainChainId = block.chainid;
        _domainSeparator = _buildDomain();
        emit OwnerChanged(msg.sender);
        emit QuoterChanged(quoter_);
    }

    // ------------------------------------------------------------------ the writer's side

    function proposeOwner(address next) external onlyOwner {
        pendingOwner = next;
        emit OwnerProposed(next);
    }

    function acceptOwner() external {
        if (msg.sender != pendingOwner) revert NotOwner();
        owner = msg.sender;
        pendingOwner = address(0);
        emit OwnerChanged(msg.sender);
    }

    function setQuoter(address next) external onlyOwner {
        if (next == address(0)) revert ZeroAddress();
        quoter = next;
        emit QuoterChanged(next);
    }

    /// @notice Adds the HSKSwap market of an asset or changes its guards. The pool is the one HSKSwap's factory names.
    /// Once set, the pool and the averaging window never change and the closing guard can only be loosened, so an
    /// open hold can always be cashed out as it was opened. The pool must remember enough prices for the window even
    /// if somebody writes a new one in every block.
    function setMarket(address asset, bool enabled, uint32 twapWindow, uint24 maxOpenDevTicks, uint24 maxCloseDevTicks) external onlyOwner {
        if (
            twapWindow < 60 || twapWindow > 3600 || maxOpenDevTicks == 0 || maxOpenDevTicks > 1_000 || maxCloseDevTicks == 0
                || maxCloseDevTicks > 2_000
        ) {
            revert BadMarket();
        }
        Market storage m = markets[asset];
        if (m.pool == address(0)) {
            address pool = factory.getPool(asset, address(usdt), POOL_FEE);
            if (pool == address(0)) revert BadMarket();
            (,,, uint16 slots,,,) = IUniswapV3Pool(pool).slot0();
            if (slots == 0 || (uint256(slots) - 1) * BLOCK_SECONDS < twapWindow) revert BadMarket();
            m.pool = pool;
            m.assetIsToken0 = IUniswapV3Pool(pool).token0() == asset;
        } else if (m.twapWindow != twapWindow || maxCloseDevTicks < m.maxCloseDevTicks) {
            revert BadMarket();
        }
        m.enabled = enabled;
        m.twapWindow = twapWindow;
        m.maxOpenDevTicks = maxOpenDevTicks;
        m.maxCloseDevTicks = maxCloseDevTicks;
        emit MarketSet(asset, m.pool, enabled, twapWindow, maxOpenDevTicks, maxCloseDevTicks);
    }

    function setLimits(Limits calldata next) external onlyOwner {
        _setLimits(next);
    }

    /// @notice Stops new holds. Open holds keep every right; purses stay withdrawable.
    function setOpeningPaused(bool paused) external onlyOwner {
        openingPaused = paused;
        emit OpeningPausedSet(paused);
    }

    /// @notice Tokens that belong to the desk: not on hold, not in a purse, not a fee in reserve.
    function free(address token) public view returns (uint256) {
        uint256 owed = locked[token];
        if (token == address(usdt)) owed += totalPurses + reservedFees;
        uint256 balance = IERC20(token).balanceOf(address(this));
        return balance > owed ? balance - owed : 0;
    }

    function withdraw(address token, uint256 amount) external onlyOwner nonReentrant {
        if (amount > free(token)) revert NotEnoughInventory();
        _send(token, msg.sender, amount);
        emit Withdrawn(token, amount);
    }

    /// @notice Sells tokens people let go, or buys asset inventory for sell holds, within the price guard.
    function unwind(address asset, bool buy, uint128 amountIn, uint128 minOut) external onlyOwner nonReentrant returns (uint256 out) {
        Market memory m = markets[asset];
        if (m.pool == address(0)) revert MarketClosed();
        address tokenIn = buy ? address(usdt) : asset;
        if (amountIn == 0 || amountIn > free(tokenIn)) revert NotEnoughInventory();
        out = _swapNearAverage(m, asset, buy, amountIn);
        if (out < minOut) revert PriceMoved();
        emit Unwound(asset, buy, amountIn, out);
    }

    // ------------------------------------------------------------------ the trader's purse

    /// @notice Anyone can add asking money to a trader's purse.
    function fundPurse(address trader, uint128 amount) external nonReentrant {
        if (trader == address(0)) revert ZeroAddress();
        _pull(address(usdt), msg.sender, amount);
        purses[trader].balance += amount;
        totalPurses += amount;
        emit PurseFunded(trader, msg.sender, amount);
    }

    function withdrawPurse(uint128 amount) external nonReentrant {
        Purse storage p = purses[msg.sender];
        if (amount > p.balance) revert PurseTooSmall();
        p.balance -= amount;
        totalPurses -= amount;
        _send(address(usdt), msg.sender, amount);
        emit PurseWithdrawn(msg.sender, amount);
    }

    /// @notice Lets a key ask on your behalf until `until`. Zero agent or a past time switches it off at once.
    function setAgent(address agent, uint40 until, uint96 maxFeePerHold, uint96 maxFeePerDay, uint128 maxHoldUsdt) external {
        Purse storage p = purses[msg.sender];
        p.agent = agent;
        p.agentUntil = until;
        p.maxFeePerHold = maxFeePerHold;
        p.maxFeePerDay = maxFeePerDay;
        p.maxHoldUsdt = maxHoldUsdt;
        emit AgentSet(msg.sender, agent, until, maxFeePerHold, maxFeePerDay, maxHoldUsdt);
    }

    // ------------------------------------------------------------------ holds

    /// @notice Opens a hold: the desk swaps now with its own money and keeps the result for the trader.
    /// @param reason hash of the agent's written reasons, so the record can be checked later.
    function open(Quote calldata q, bytes calldata signature, bytes32 reason) external nonReentrant returns (uint256 id) {
        if (openingPaused) revert OpeningPaused();
        if (block.timestamp > q.deadline) revert QuoteExpired();
        bytes32 digest = quoteDigest(q);
        if (quoteUsed[digest]) revert QuoteUsed();
        if (_recover(digest, signature) != quoter) revert BadSignature();
        quoteUsed[digest] = true;

        Limits memory l = limits;
        if (q.window < l.minWindow || q.window > l.maxWindow || q.amountIn == 0 || q.minOut == 0 || q.minFee > q.fee) revert BadQuote();
        Market memory m = markets[q.asset];
        if (!m.enabled) revert MarketClosed();
        if (openHoldsOf[q.trader] >= l.maxHoldsPerTrader) revert TooManyHolds();

        // the swap happens now
        address tokenIn = q.buy ? address(usdt) : q.asset;
        if (q.amountIn > free(tokenIn)) revert NotEnoughInventory();
        uint256 out = _swapNearAverage(m, q.asset, q.buy, q.amountIn);
        if (out < q.minOut) revert PriceMoved();

        uint256 size = q.buy ? q.amountIn : out;
        if (size > l.maxHoldUsdt || out > type(uint128).max) revert HoldTooLarge();
        if (openUsdt + size > l.maxOpenUsdt) revert DeskFull();
        // a stolen pricing key can only do a day's volume of harm, inside the price guard
        _use(volume, size, l.maxDailyUsdt);
        _use(volumeOf[q.trader], size, l.maxTraderDailyUsdt);
        // fee >= size * bps/h * window, kept part >= size * bps, both rounded up
        if (q.fee < (size * l.minFeeBpsPerHour * q.window + 35_999_999) / 36_000_000) revert FeeTooLow();
        if (q.minFee < (size * l.minKeptBps + 9_999) / 10_000) revert FeeTooLow();

        Purse storage p = purses[q.trader];
        if (msg.sender != q.trader) _spendAgentBudget(p, q.fee, size);
        if (p.balance < q.fee) revert PurseTooSmall();
        p.balance -= q.fee;
        totalPurses -= q.fee;
        reservedFees += q.fee;

        address tokenOut = q.buy ? q.asset : address(usdt);
        locked[tokenOut] += out;
        openUsdt += size;
        openHoldsOf[q.trader] += 1;
        id = ++holdCount;
        uint40 expiry = uint40(block.timestamp + q.window);
        holds[id] = Hold({
            trader: q.trader,
            openedAt: uint40(block.timestamp),
            expiry: expiry,
            status: Status.Open,
            buy: q.buy,
            asset: q.asset,
            minFee: q.minFee,
            price: q.amountIn,
            held: uint128(out),
            fee: q.fee,
            usdtSize: uint128(size),
            byAgent: msg.sender != q.trader
        });
        emit Opened(id, q.trader, q.asset, q.buy, q.amountIn, out, q.fee, expiry, reason);
    }

    /// @notice Says yes: pays the held price and receives the held tokens. Only the trader.
    function take(uint256 id) external nonReentrant {
        Hold storage h = _liveHold(id);
        if (msg.sender != h.trader) revert NotTrader();
        (address tokenIn, address tokenOut) = _tokens(h);
        uint256 feePaid = _close(h, Status.Taken, tokenOut);
        _pull(tokenIn, h.trader, h.price);
        _send(tokenOut, h.trader, h.held);
        emit Taken(id, h.trader, feePaid, false);
    }

    /// @notice Says yes with one signature and no gas: anyone may relay the trader's Permit2 signature, which is
    /// bound to this hold and to exactly what the trader receives.
    function takeWithSignature(uint256 id, uint256 nonce, uint256 deadline, bytes calldata signature) external nonReentrant {
        Hold storage h = _liveHold(id);
        (address tokenIn, address tokenOut) = _tokens(h);
        uint256 feePaid = _close(h, Status.Taken, tokenOut);
        bytes32 witness = keccak256(abi.encode(TAKE_TYPEHASH, id, tokenOut, uint256(h.held)));
        uint256 before = IERC20(tokenIn).balanceOf(address(this));
        permit2.permitWitnessTransferFrom(
            ISignatureTransfer.PermitTransferFrom({
                permitted: ISignatureTransfer.TokenPermissions({token: tokenIn, amount: h.price}),
                nonce: nonce,
                deadline: deadline
            }),
            ISignatureTransfer.SignatureTransferDetails({to: address(this), requestedAmount: h.price}),
            h.trader,
            witness,
            TAKE_WITNESS_TYPE,
            signature
        );
        if (IERC20(tokenIn).balanceOf(address(this)) < before + h.price) revert TransferFailed();
        _send(tokenOut, h.trader, h.held);
        emit Taken(id, h.trader, feePaid, true);
    }

    /// @notice Says no. The trader or their agent at any time, anyone once the hold has run out.
    function letGo(uint256 id) external nonReentrant {
        Hold storage h = holds[id];
        if (h.status != Status.Open) revert HoldNotOpen();
        bool expired = block.timestamp > h.expiry;
        if (!expired && msg.sender != h.trader && !_isAgent(h.trader)) revert NotAllowed();
        (, address tokenOut) = _tokens(h);
        uint256 feePaid = _close(h, Status.LetGo, tokenOut);
        emit LetGo(id, h.trader, feePaid, expired);
    }

    /// @notice Turns a hold that is worth more than its price into USDT without the trader's money: the held
    /// tokens are traded back on HSKSwap, the desk gets its price, the trader's purse gets the difference.
    /// The agent cannot do it at a price much worse for the trader than the average, so a stolen agent key gets
    /// little out of pushing the pool. In the last minute it can: pushing the pool then takes a part of the gain, but
    /// does not simply make it run out. The trader sets `minGain` and needs no guard.
    function cashOut(uint256 id, uint256 minGain) external nonReentrant returns (uint256 gain) {
        Hold storage h = _liveHold(id);
        Market memory m = markets[h.asset];
        bool guarded;
        int24 average;
        if (msg.sender != h.trader) {
            if (!_isAgent(h.trader)) revert NotAllowed();
            guarded = block.timestamp + LAST_MINUTE < h.expiry;
            if (guarded) average = _average(m);
        }
        (, address tokenOut) = _tokens(h);
        uint256 feePaid = _close(h, Status.CashedOut, tokenOut);
        if (h.buy) {
            (, uint256 usdtOut) = _swap(m, h.asset, false, int256(uint256(h.held)), h.held);
            if (usdtOut < h.price) revert NoGain();
            gain = usdtOut - h.price;
        } else {
            (uint256 usdtIn,) = _swap(m, h.asset, true, -int256(uint256(h.price)), h.held);
            gain = h.held - usdtIn;
        }
        if (gain < minGain || gain == 0) revert NoGain();
        // a buy hold sold the asset, a sell hold bought it back
        if (guarded && _worse(m, !h.buy, average) > int24(m.maxCloseDevTicks)) revert TwapDeviation();
        purses[h.trader].balance += uint128(gain);
        totalPurses += gain;
        emit CashedOut(id, h.trader, gain, feePaid);
    }

    // ------------------------------------------------------------------ views

    /// @notice Fee charged if the hold closed now: by the second, never below the minimum fee.
    function feeDue(uint256 id) external view returns (uint256) {
        Hold storage h = holds[id];
        if (h.status != Status.Open) return 0;
        return _feeNow(h);
    }

    function domainSeparator() public view returns (bytes32) {
        return block.chainid == _domainChainId ? _domainSeparator : _buildDomain();
    }

    function quoteDigest(Quote calldata q) public view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                QUOTE_TYPEHASH, q.trader, q.asset, q.buy, q.amountIn, q.minOut, q.fee, q.minFee, q.window, q.deadline, q.salt
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
    }

    // ------------------------------------------------------------------ HSKSwap

    /// @dev Pays the pool of the swap that is running, once, in the token and up to the amount the desk decided on.
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata) external {
        address token = _payToken;
        if (token == address(0) || msg.sender != _swapPool) revert BadCallback();
        uint256 owed = amount0Delta > 0 ? uint256(amount0Delta) : uint256(amount1Delta);
        if (owed > _payMax) revert TooExpensive();
        _payToken = address(0);
        _send(token, msg.sender, owed);
    }

    // ------------------------------------------------------------------ internals

    function _setLimits(Limits memory next) private {
        if (
            next.maxHoldUsdt == 0 || next.maxOpenUsdt < next.maxHoldUsdt || next.maxTraderDailyUsdt < next.maxHoldUsdt
                || next.maxDailyUsdt < next.maxTraderDailyUsdt || next.minWindow < 5 minutes || next.maxWindow < next.minWindow
                || next.maxWindow > 7 days || next.minKeptBps == 0 || next.maxHoldsPerTrader == 0
        ) {
            revert BadLimits();
        }
        limits = next;
        limitsSetAt = block.timestamp;
        emit LimitsSet(next);
    }

    function _spendAgentBudget(Purse storage p, uint96 fee, uint256 size) private {
        if (msg.sender != p.agent || block.timestamp > p.agentUntil) revert NotAllowed();
        if (fee > p.maxFeePerHold || size > p.maxHoldUsdt) revert AgentLimit();
        uint32 today = uint32(block.timestamp / 1 days);
        uint256 spent = p.day == today ? uint256(p.spentToday) + fee : fee;
        if (spent > p.maxFeePerDay) revert AgentLimit();
        p.day = today;
        p.spentToday = uint96(spent);
    }

    function _isAgent(address trader) private view returns (bool) {
        Purse storage p = purses[trader];
        return msg.sender == p.agent && block.timestamp <= p.agentUntil;
    }

    /// @dev What is still used of a daily limit: a full limit drains in one day.
    function _used(Meter storage m, uint256 cap) private view returns (uint256 used) {
        used = m.used;
        uint256 drained = cap * (block.timestamp - m.at) / 1 days;
        used = used > drained ? used - drained : 0;
    }

    function _use(Meter storage m, uint256 size, uint256 cap) private {
        uint256 used = _used(m, cap) + size;
        if (used > cap) revert DailyVolume();
        m.used = uint128(used);
        m.at = uint40(block.timestamp);
    }

    /// @dev A hold that was paid for gives back what has not drained since it was opened.
    function _giveBack(Meter storage m, uint256 size, uint256 openedAt, uint256 cap) private {
        uint256 drained = cap * (block.timestamp - openedAt) / 1 days;
        uint256 back = size > drained ? size - drained : 0;
        uint256 used = _used(m, cap);
        m.used = uint128(used > back ? used - back : 0);
        m.at = uint40(block.timestamp);
    }

    function _liveHold(uint256 id) private view returns (Hold storage h) {
        h = holds[id];
        if (h.status != Status.Open) revert HoldNotOpen();
        if (block.timestamp > h.expiry) revert HoldExpired();
    }

    function _tokens(Hold storage h) private view returns (address tokenIn, address tokenOut) {
        return h.buy ? (address(usdt), h.asset) : (h.asset, address(usdt));
    }

    function _feeNow(Hold storage h) private view returns (uint256 due) {
        uint256 window = h.expiry - h.openedAt;
        uint256 elapsed = block.timestamp - h.openedAt;
        if (elapsed >= window) return h.fee;
        due = (uint256(h.fee) * elapsed + window - 1) / window;
        if (due < h.minFee) due = h.minFee;
    }

    /// @dev Releases the held tokens, charges the fee for the time used and returns the rest to the purse.
    function _close(Hold storage h, Status status, address tokenOut) private returns (uint256 due) {
        due = _feeNow(h);
        h.status = status;
        locked[tokenOut] -= h.held;
        openUsdt -= h.usdtSize;
        openHoldsOf[h.trader] -= 1;
        reservedFees -= h.fee;
        feesEarned += due;
        if (status != Status.LetGo && h.openedAt >= limitsSetAt) {
            // the desk has its money back, so the hold no longer counts (under new limits older holds still do)
            _giveBack(volume, h.usdtSize, h.openedAt, limits.maxDailyUsdt);
            _giveBack(volumeOf[h.trader], h.usdtSize, h.openedAt, limits.maxTraderDailyUsdt);
        }
        uint256 back = h.fee - due;
        if (back > 0) {
            Purse storage p = purses[h.trader];
            p.balance += uint128(back);
            totalPurses += back;
            // the agent's daily budget counts what asking really cost
            uint256 today = block.timestamp / 1 days;
            if (h.byAgent && p.day == today && h.openedAt / 1 days == today) p.spentToday -= uint96(back);
        }
    }

    function _average(Market memory m) private view returns (int24 average) {
        uint32[] memory ago = new uint32[](2);
        ago[0] = m.twapWindow;
        (int56[] memory cumulative,) = IUniswapV3Pool(m.pool).observe(ago);
        int56 delta = cumulative[1] - cumulative[0];
        int56 window = int56(uint56(m.twapWindow));
        average = int24(delta / window);
        if (delta < 0 && delta % window != 0) average--;
    }

    /// @dev How much worse than its average the pool is for this side now, in ticks of 0.01%. Negative: better.
    function _worse(Market memory m, bool buying, int24 average) private view returns (int24) {
        (, int24 spot,,,,,) = IUniswapV3Pool(m.pool).slot0();
        return buying == m.assetIsToken0 ? spot - average : average - spot;
    }

    /// @dev A swap of the desk's own money: it must not end at a price much worse than the average. A pool that is
    /// cheaper than its average is what the agent looks for, and pushing it there costs whoever does it.
    function _swapNearAverage(Market memory m, address asset, bool buy, uint256 amountIn) private returns (uint256 out) {
        int24 average = _average(m);
        (, out) = _swap(m, asset, buy, int256(amountIn), amountIn);
        if (_worse(m, buy, average) > int24(m.maxOpenDevTicks)) revert TwapDeviation();
    }

    /// @param amount positive: exact input; negative: exact output.
    /// @param maxIn most the pool may ask for.
    function _swap(Market memory m, address asset, bool buy, int256 amount, uint256 maxIn) private returns (uint256 amountIn, uint256 amountOut) {
        (address tokenIn, address tokenOut) = buy ? (address(usdt), asset) : (asset, address(usdt));
        uint256 inBefore = IERC20(tokenIn).balanceOf(address(this));
        uint256 outBefore = IERC20(tokenOut).balanceOf(address(this));
        bool zeroForOne = buy ? !m.assetIsToken0 : m.assetIsToken0;
        _swapPool = m.pool;
        _payToken = tokenIn;
        _payMax = maxIn;
        IUniswapV3Pool(m.pool).swap(address(this), zeroForOne, amount, zeroForOne ? MIN_SQRT + 1 : MAX_SQRT - 1, "");
        // the pool has asked for its payment, and cannot ask again
        if (_payToken != address(0)) revert BadCallback();
        // what really moved, not what the pool says
        amountIn = inBefore - IERC20(tokenIn).balanceOf(address(this));
        amountOut = IERC20(tokenOut).balanceOf(address(this)) - outBefore;
        // a thin pool may fill only part of the order
        if (amount > 0 ? amountIn != uint256(amount) : amountOut != uint256(-amount)) revert PriceMoved();
    }

    function _send(address token, address to, uint256 amount) private {
        (bool ok, bytes memory data) = token.call(abi.encodeCall(IERC20.transfer, (to, amount)));
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }

    function _pull(address token, address from, uint256 amount) private {
        uint256 before = IERC20(token).balanceOf(address(this));
        (bool ok, bytes memory data) = token.call(abi.encodeCall(IERC20.transferFrom, (from, address(this), amount)));
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TransferFailed();
        if (IERC20(token).balanceOf(address(this)) < before + amount) revert TransferFailed();
    }

    function _buildDomain() private view returns (bytes32) {
        return keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256("Jamkkan"), keccak256("1"), block.chainid, address(this))
        );
    }

    function _recover(bytes32 digest, bytes calldata signature) private pure returns (address signer) {
        if (signature.length != 65) revert BadSignature();
        bytes32 r = bytes32(signature[0:32]);
        bytes32 s = bytes32(signature[32:64]);
        uint8 v = uint8(signature[64]);
        if (uint256(s) > HALF_ORDER) revert BadSignature();
        signer = ecrecover(digest, v, r, s);
        if (signer == address(0)) revert BadSignature();
    }
}
