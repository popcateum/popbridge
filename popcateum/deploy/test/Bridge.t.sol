// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity 0.8.33;

import {PopCore, EthereumCore, InboundISM, PopMailbox} from "../src/BridgeCore.sol";
import {BridgeRoutes, NativeImplementation, SyntheticImplementation} from "../src/BridgeRoutes.sol";
import {ProxyAdmin} from "@openzeppelin/contracts/proxy/transparent/ProxyAdmin.sol";
import {Mailbox} from "@hyperlane/Mailbox.sol";
import {MerkleTreeHook} from "@hyperlane/hooks/MerkleTreeHook.sol";
import {ValidatorAnnounce} from "@hyperlane/isms/multisig/ValidatorAnnounce.sol";
import {ProtocolFee} from "@hyperlane/hooks/ProtocolFee.sol";

import {Deploy} from "./Deploy.sol";

/// Local stand-in for the pre-existing Ethereum core. Never used by the CLI.
contract EthereumFixture {
    Mailbox public immutable mailbox;
    MerkleTreeHook public immutable merkleTreeHook;
    ValidatorAnnounce public immutable validatorAnnounce;
    ProtocolFee public immutable interchainGasPaymaster;

    constructor() {
        mailbox = new Mailbox(1);
        merkleTreeHook = new MerkleTreeHook(address(mailbox));
        validatorAnnounce = new ValidatorAnnounce(address(mailbox));
        // Only the address is needed in self-claim mode.
        interchainGasPaymaster = new ProtocolFee(0, 0, msg.sender, msg.sender);
        mailbox.initialize(
            msg.sender, address(validatorAnnounce), address(merkleTreeHook), address(interchainGasPaymaster)
        );
    }
}

contract BridgeTest is Deploy {
    address constant OWNER = address(0x1234);
    address[] members;

    function setUp() public {
        vm.chainId(1213);
        members.push(address(1));
        members.push(address(2));
    }

    function testAtomicPopCoreAndRoutes() public {
        PopCore core = PopCore(this.deploy("BridgeCore.sol:PopCore", abi.encode(OWNER, members, uint8(2))));
        Mailbox box = Mailbox(core.mailbox());
        require(box.owner() == OWNER && box.localDomain() == 1213);
        require(address(box.defaultHook()) == core.merkleTreeHook());
        require(address(box.requiredHook()) == core.protocolFee());
        require(ProxyAdmin(core.proxyAdmin()).owner() == OWNER);
        require(InboundISM(core.ism()).owner() == OWNER);
        PopMailbox impl = PopMailbox(core.mailboxImplementation());
        vm.expectRevert();
        box.initialize(address(this), address(box), address(box), address(box));
        vm.expectRevert();
        impl.initialize(address(this), address(box), address(box), address(box));

        BridgeRoutes routes = BridgeRoutes(this.deploy("BridgeRoutes.sol:BridgeRoutes", abi.encode(core)));
        NativeImplementation native = NativeImplementation(payable(routes.nativeRouter()));
        SyntheticImplementation synth = SyntheticImplementation(routes.syntheticRouter());
        require(native.owner() == OWNER && synth.owner() == OWNER);
        require(synth.totalSupply() == 0 && synth.decimals() == 18);
        require(address(box.recipientIsm(address(synth))) == core.ism());
        require(native.domains().length == 0 && synth.domains().length == 0);
        vm.expectRevert();
        native.initialize(address(0), address(box), address(this));
        vm.expectRevert();
        synth.initialize(1, "x", "x", address(0), address(box), address(this));
        NativeImplementation logic = NativeImplementation(payable(routes.nativeImplementation()));
        SyntheticImplementation erc20 = SyntheticImplementation(routes.syntheticImplementation());
        vm.expectRevert();
        logic.initialize(address(0), address(0), address(this));
        vm.expectRevert();
        erc20.initialize(1, "x", "x", address(0), address(0), address(this));
        vm.expectRevert();
        native.transferRemote(1, bytes32(uint256(1)), 0);
        vm.expectRevert();
        native.enrollRemoteRouter(1, bytes32(uint256(1)));
        vm.prank(OWNER);
        native.enrollRemoteRouter(1, bytes32(uint256(1)));
        require(native.routers(1) == bytes32(uint256(1)));
    }

    function testExistingEthereumCoreUnchanged() public {
        vm.chainId(1);
        EthereumFixture fixture = EthereumFixture(this.deploy("Bridge.t.sol:EthereumFixture", ""));
        Mailbox box = fixture.mailbox();
        EthereumCore core =
            EthereumCore(this.deploy("BridgeCore.sol:EthereumCore", abi.encode(OWNER, members, uint8(2), box)));
        require(core.mailbox() == address(box) && box.owner() == address(this));
        require(address(box.defaultHook()) == address(fixture.merkleTreeHook()));
        require(InboundISM(core.ism()).threshold() == 2);
        vm.chainId(1213);
        vm.expectRevert();
        this.deploy("BridgeRoutes.sol:BridgeRoutes", abi.encode(core));
    }

    function testInvalidTopologyReverts() public {
        vm.expectRevert();
        this.deploy("BridgeCore.sol:EthereumCore", abi.encode(OWNER, members, uint8(2), address(0)));
        vm.chainId(1);
        vm.expectRevert();
        this.deploy("BridgeCore.sol:PopCore", abi.encode(OWNER, members, uint8(2)));
        vm.expectRevert();
        this.deploy("BridgeCore.sol:EthereumCore", abi.encode(OWNER, members, uint8(2), address(0)));
    }

    function testInvalidCommitteeReverts() public {
        vm.expectRevert();
        new InboundISM(address(0), members, 1);
        vm.expectRevert();
        new InboundISM(OWNER, members, 0);
        vm.expectRevert();
        new InboundISM(OWNER, members, 3);
        members[0] = address(0);
        vm.expectRevert();
        new InboundISM(OWNER, members, 1);
        members[0] = members[1];
        vm.expectRevert();
        new InboundISM(OWNER, members, 2);
    }
}
