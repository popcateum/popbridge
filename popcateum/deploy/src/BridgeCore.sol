// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity 0.8.33;

import {ProxyAdmin} from "@openzeppelin/contracts/proxy/transparent/ProxyAdmin.sol";
import {TransparentUpgradeableProxy} from "@openzeppelin/contracts/proxy/transparent/TransparentUpgradeableProxy.sol";
import {Mailbox} from "@hyperlane/Mailbox.sol";
import {MerkleTreeHook} from "@hyperlane/hooks/MerkleTreeHook.sol";
import {ProtocolFee} from "@hyperlane/hooks/ProtocolFee.sol";
import {IInterchainSecurityModule} from "@hyperlane/interfaces/IInterchainSecurityModule.sol";
import {ValidatorAnnounce} from "@hyperlane/isms/multisig/ValidatorAnnounce.sol";
import {StorageMessageIdMultisigIsm} from "@hyperlane/isms/multisig/StorageMultisigIsm.sol";
import {AtomicInitDomainRoutingIsm} from "@hyperlane/isms/routing/AtomicInitDomainRoutingIsm.sol";

contract PopMailbox is Mailbox {
    constructor() Mailbox(1213) {
        _disableInitializers();
    }
}

/// @dev Hyperlane's storage implementation disables initialize on direct deployment.
contract InboundISM is StorageMessageIdMultisigIsm {
    constructor(address owner_, address[] memory members, uint8 quorum) StorageMessageIdMultisigIsm(members, quorum) {
        require(owner_ != address(0), "zero owner");
        require(quorum > 0 && quorum <= members.length, "invalid committee");
        for (uint256 i; i < members.length; ++i) {
            require(members[i] != address(0), "zero validator");
            for (uint256 j; j < i; ++j) {
                require(members[i] != members[j], "duplicate validator");
            }
        }
        _transferOwnership(owner_);
    }
}

/// @notice Atomic deployment and immutable address record. No post-deployment privileges.
abstract contract BridgeCore {
    uint32 public immutable domain;
    address public immutable owner;
    address public immutable proxyAdmin;
    address public immutable ism;
    address public immutable mailbox;

    constructor(uint32 domain_, address owner_, address[] memory remoteValidators, uint8 threshold) {
        require(block.chainid == domain_, "wrong chain");
        domain = domain_;
        owner = owner_;
        ism = address(new InboundISM(owner_, remoteValidators, threshold));
        ProxyAdmin admin = new ProxyAdmin();
        admin.transferOwnership(owner_);
        proxyAdmin = address(admin);
    }
}

/// @notice Reuses the shared Ethereum deployment without changing it.
contract EthereumCore is BridgeCore {
    constructor(address owner_, address[] memory popValidators, uint8 quorum, address existingMailbox)
        BridgeCore(1, owner_, popValidators, quorum)
    {
        require(Mailbox(existingMailbox).localDomain() == 1, "wrong Ethereum mailbox");
        mailbox = existingMailbox;
    }
}

contract PopCore is BridgeCore {
    address public immutable mailboxImplementation;
    address public immutable merkleTreeHook;
    address public immutable validatorAnnounce;
    address public immutable defaultIsm;
    address public immutable protocolFee;

    constructor(address owner_, address[] memory ethValidators, uint8 quorum)
        BridgeCore(1213, owner_, ethValidators, quorum)
    {
        mailboxImplementation = address(new PopMailbox());
        // Hooks need the proxy's localDomain(). Initialize before this transaction returns.
        mailbox = address(new TransparentUpgradeableProxy(mailboxImplementation, proxyAdmin, ""));
        MerkleTreeHook tree = new MerkleTreeHook(mailbox);
        tree.transferOwnership(owner_);
        merkleTreeHook = address(tree);
        ValidatorAnnounce announce = new ValidatorAnnounce(mailbox);
        announce.transferOwnership(owner_);
        validatorAnnounce = address(announce);
        protocolFee = address(new ProtocolFee(0, 0, owner_, owner_));

        uint32[] memory origins = new uint32[](1);
        origins[0] = 1;
        IInterchainSecurityModule[] memory modules = new IInterchainSecurityModule[](1);
        modules[0] = IInterchainSecurityModule(ism);
        defaultIsm = address(new AtomicInitDomainRoutingIsm(owner_, origins, modules));
        Mailbox(mailbox).initialize(owner_, defaultIsm, merkleTreeHook, protocolFee);
    }
}
