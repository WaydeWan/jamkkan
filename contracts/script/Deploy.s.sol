// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {HoldDesk} from "../src/HoldDesk.sol";

interface ScriptVm {
    function envAddress(string calldata name) external view returns (address);
    function startBroadcast() external;
    function stopBroadcast() external;
}

/// @notice Deploys a desk on HSK Chain mainnet (177) with the three HSKSwap markets, small limits and opening paused.
/// The sender becomes the owner; QUOTER_ADDRESS is the pricing key's address. Simulate first, without --broadcast:
///   QUOTER_ADDRESS=0x... forge script script/Deploy.s.sol --rpc-url https://mainnet.hsk.xyz --sender <owner>
contract Deploy {
    ScriptVm private constant vm = ScriptVm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);
    address private constant USDT = 0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029;
    address private constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address private constant FACTORY = 0x972cA9D1662F5e029cD18327D29026532E84c742;

    function run() external returns (HoldDesk desk) {
        require(block.chainid == 177, "HSK Chain mainnet only");
        address quoter = vm.envAddress("QUOTER_ADDRESS");
        vm.startBroadcast();
        desk = new HoldDesk(
            USDT,
            PERMIT2,
            FACTORY,
            quoter,
            HoldDesk.Limits({
                maxHoldUsdt: 100e6, // small against the pools: pushing one costs more than a hold this size can bring
                maxOpenUsdt: 1_000e6,
                maxDailyUsdt: 2_000e6,
                maxTraderDailyUsdt: 1_000e6,
                minWindow: 5 minutes,
                maxWindow: 8 hours,
                minFeeBpsPerHour: 2,
                minKeptBps: 1,
                maxHoldsPerTrader: 4
            })
        );
        desk.setOpeningPaused(true);
        // WHSK, WETH, WBTC. The pools remember 240 prices, 8 minutes at one a block, so the average is over 7 minutes:
        // 2% around it to open, 5% below it at most when the agent cashes out
        desk.setMarket(0xB210D2120d57b758EE163cFfb43e73728c471Cf1, true, 420, 200, 500);
        desk.setMarket(0xefd4bC9afD210517803f293ABABd701CaeeCdfd0, true, 420, 200, 500);
        desk.setMarket(0x6119CA49a79f5825C8B345F8d7aC36B272565b14, true, 420, 200, 500);
        vm.stopBroadcast();
    }
}
