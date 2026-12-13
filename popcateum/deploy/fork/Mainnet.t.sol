// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity 0.8.33;

import {BridgeCore, PopCore} from "../src/BridgeCore.sol";
import {BridgeRoutes, NativeImplementation} from "../src/BridgeRoutes.sol";
import {Deploy} from "../test/Deploy.sol";
import {Quote} from "@hyperlane/interfaces/ITokenBridge.sol";
import {MerkleTreeHook} from "@hyperlane/hooks/MerkleTreeHook.sol";

interface ForkVm {
    function envUint(string calldata name) external view returns (uint256);
    function createSelectFork(string calldata aliasName, uint256 blockNumber) external returns (uint256);
    function selectFork(uint256 id) external;
    function deal(address to, uint256 value) external;
    function readFile(string calldata path) external view returns (string memory);
    function parseJsonAddress(string calldata json, string calldata key) external pure returns (address);
}

/// Read two live states and exercise the real Ethereum dispatch path in local EVMs.
contract MainnetTest is Deploy {
    ForkVm constant forks = ForkVm(address(vm));

    function testMainnetDispatches() public {
        string memory config = forks.readFile("../hyperlane/node.example.json");
        address mailbox = forks.parseJsonAddress(config, ".chains[1].mailbox");
        address ethereumTree = forks.parseJsonAddress(config, ".chains[1].merkleTreeHook");
        address[] memory validators = new address[](1);
        validators[0] = address(0x1234);

        uint256 pop = forks.createSelectFork("popcateum", forks.envUint("POP_FORK_BLOCK"));
        BridgeCore pc =
            BridgeCore(this.deploy("BridgeCore.sol:PopCore", abi.encode(address(this), validators, uint8(1))));
        BridgeRoutes pr = BridgeRoutes(this.deploy("BridgeRoutes.sol:BridgeRoutes", abi.encode(pc)));
        address popNative = pr.nativeRouter();
        address popSynthetic = pr.syntheticRouter();

        forks.createSelectFork("ethereum", forks.envUint("ETH_FORK_BLOCK"));
        BridgeCore ec = BridgeCore(
            this.deploy("BridgeCore.sol:EthereumCore", abi.encode(address(this), validators, uint8(1), mailbox))
        );
        BridgeRoutes er = BridgeRoutes(this.deploy("BridgeRoutes.sol:BridgeRoutes", abi.encode(ec)));
        address ethSynthetic = er.syntheticRouter();
        dispatch(er.nativeRouter(), 1213, popSynthetic, ethereumTree);

        forks.selectFork(pop);
        dispatch(popNative, 1, ethSynthetic, PopCore(address(pc)).merkleTreeHook());
    }

    function dispatch(address router, uint32 destination, address recipient, address hook) internal {
        forks.deal(address(this), 1 ether);
        NativeImplementation native = NativeImplementation(payable(router));
        native.enrollRemoteRouter(destination, bytes32(uint256(uint160(recipient))));
        uint256 beforeCount = MerkleTreeHook(hook).count();
        bytes32 user = bytes32(uint256(uint160(address(this))));
        Quote[] memory quotes = native.quoteTransferRemote(destination, user, 1);
        native.transferRemote{value: 1 + quotes[0].amount}(destination, user, 1);
        require(MerkleTreeHook(hook).count() == beforeCount + 1, "tree insertion failed");
        require(router.balance == 1, "unexpected escrow balance");
    }

    receive() external payable {}
}
