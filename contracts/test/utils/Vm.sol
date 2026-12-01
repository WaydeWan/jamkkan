// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

interface Vm {
    function prank(address sender) external;
    function startPrank(address sender) external;
    function stopPrank() external;
    function warp(uint256 timestamp) external;
    function roll(uint256 blockNumber) external;
    function chainId(uint256 id) external;
    function addr(uint256 privateKey) external pure returns (address);
    function sign(uint256 privateKey, bytes32 digest) external pure returns (uint8 v, bytes32 r, bytes32 s);
    function expectRevert(bytes4 selector) external;
    function expectRevert(bytes calldata message) external;
    function expectRevert() external;
    function store(address target, bytes32 slot, bytes32 value) external;
    function load(address target, bytes32 slot) external view returns (bytes32);
    function envOr(string calldata name, string calldata defaultValue) external returns (string memory);
    function createSelectFork(string calldata rpcUrl) external returns (uint256);
    function createSelectFork(string calldata rpcUrl, uint256 blockNumber) external returns (uint256);
    function skip(bool on) external;
    function snapshotState() external returns (uint256);
    function revertToState(uint256 id) external returns (bool);
    function assume(bool condition) external pure;
    function label(address account, string calldata name) external;
}

abstract contract TestBase {
    Vm internal constant vm = Vm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);

    function assertEq(uint256 actual, uint256 expected, string memory what) internal pure {
        if (actual != expected) revert(string.concat(what, ": ", _str(actual), " != ", _str(expected)));
    }

    function assertEq(address actual, address expected, string memory what) internal pure {
        require(actual == expected, what);
    }

    function assertGe(uint256 actual, uint256 expected, string memory what) internal pure {
        if (actual < expected) revert(string.concat(what, ": ", _str(actual), " < ", _str(expected)));
    }

    function assertLe(uint256 actual, uint256 expected, string memory what) internal pure {
        if (actual > expected) revert(string.concat(what, ": ", _str(actual), " > ", _str(expected)));
    }

    function assertTrue(bool ok, string memory what) internal pure {
        require(ok, what);
    }

    function bound(uint256 x, uint256 lo, uint256 hi) internal pure returns (uint256) {
        return lo + (x % (hi - lo + 1));
    }

    function _str(uint256 v) private pure returns (string memory) {
        if (v == 0) return "0";
        uint256 d;
        for (uint256 t = v; t != 0; t /= 10) d++;
        bytes memory b = new bytes(d);
        for (; v != 0; v /= 10) b[--d] = bytes1(uint8(48 + v % 10));
        return string(b);
    }
}
