// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.33;

import {TransparentUpgradeableProxy} from "@openzeppelin/contracts/proxy/transparent/TransparentUpgradeableProxy.sol";
import {HypNative} from "@hyperlane/token/HypNative.sol";
import {HypERC20} from "@hyperlane/token/HypERC20.sol";
import {BridgeCore} from "./BridgeCore.sol";

contract NativeImplementation is HypNative {
    constructor(address mailbox_) HypNative(1, 1, mailbox_) {
        _disableInitializers();
    }
}

contract SyntheticImplementation is HypERC20 {
    constructor(address mailbox_) HypERC20(18, 1, 1, mailbox_) {
        _disableInitializers();
    }
}

/// @notice Initializes both routers with final ownership and no remote peers.
/// @dev The owner connects the verified remote proxies in a separate transaction.
contract BridgeRoutes {
    BridgeCore public immutable core;
    address public immutable nativeRouter;
    address public immutable syntheticRouter;
    address public immutable nativeImplementation;
    address public immutable syntheticImplementation;

    constructor(BridgeCore core_) {
        core = core_;
        require(block.chainid == core_.domain(), "wrong chain");
        address admin = core_.proxyAdmin();
        address owner = core_.owner();
        address ism = core_.ism();
        address mailbox = core_.mailbox();
        nativeImplementation = address(new NativeImplementation(mailbox));
        nativeRouter = address(
            new TransparentUpgradeableProxy(
                nativeImplementation, admin, abi.encodeCall(HypNative.initialize, (address(0), ism, owner))
            )
        );

        bool pop = block.chainid == 1213;
        syntheticImplementation = address(new SyntheticImplementation(mailbox));
        syntheticRouter = address(
            new TransparentUpgradeableProxy(
                syntheticImplementation,
                admin,
                abi.encodeCall(
                    HypERC20.initialize,
                    (0, pop ? "Bridged ETH" : "Bridged POP", pop ? "bETH" : "bPOP", address(0), ism, owner)
                )
            )
        );
    }
}
