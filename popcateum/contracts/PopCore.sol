// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {Mailbox} from "../../solidity/contracts/Mailbox.sol";
import {MerkleTreeHook} from "../../solidity/contracts/hooks/MerkleTreeHook.sol";
import {IInterchainSecurityModule} from "../../solidity/contracts/interfaces/IInterchainSecurityModule.sol";
import {IPostDispatchHook} from "../../solidity/contracts/interfaces/hooks/IPostDispatchHook.sol";

/// @notice Unknown recipients cannot fall back to unauthenticated delivery.
contract DenyAllIsm is IInterchainSecurityModule {
    uint8 public constant moduleType =
        uint8(IInterchainSecurityModule.Types.NULL);

    function verify(
        bytes calldata,
        bytes calldata
    ) external pure returns (bool) {
        return false;
    }
}

/// @notice Source protocol fee is zero. Destination gas is paid by the processor.
contract ZeroFeeHook is IPostDispatchHook {
    address public immutable mailbox;

    constructor(address mailbox_) {
        mailbox = mailbox_;
    }

    function hookType() external pure returns (uint8) {
        return uint8(IPostDispatchHook.HookTypes.PROTOCOL_FEE);
    }

    function supportsMetadata(
        bytes calldata metadata
    ) external pure returns (bool) {
        return metadata.length == 0;
    }

    function postDispatch(
        bytes calldata metadata,
        bytes calldata
    ) external payable {
        require(msg.sender == mailbox, "Only mailbox");
        require(metadata.length == 0 && msg.value == 0, "Zero fee hook");
    }

    function quoteDispatch(
        bytes calldata metadata,
        bytes calldata
    ) external pure returns (uint256) {
        require(metadata.length == 0, "Unsupported hook metadata");
        return 0;
    }
}

/// @notice Deploys and initializes the actual upstream Hyperlane contracts atomically.
/// No proxy, initializer takeover window, hook/ISM setters, or retained mailbox owner.
contract PopCore {
    Mailbox public immutable mailbox;
    MerkleTreeHook public immutable merkleHook;
    ZeroFeeHook public immutable zeroFeeHook;
    DenyAllIsm public immutable denyAllIsm;

    constructor(uint32 domain) {
        require(domain != 0, "Zero domain");
        Mailbox deployedMailbox = new Mailbox(domain);
        MerkleTreeHook deployedMerkleHook = new MerkleTreeHook(
            address(deployedMailbox)
        );
        ZeroFeeHook deployedZeroFeeHook = new ZeroFeeHook(
            address(deployedMailbox)
        );
        DenyAllIsm deployedDenyAllIsm = new DenyAllIsm();
        deployedMailbox.initialize(
            address(this),
            address(deployedDenyAllIsm),
            address(deployedZeroFeeHook),
            address(deployedMerkleHook)
        );
        deployedMailbox.renounceOwnership();
        deployedMerkleHook.renounceOwnership();
        mailbox = deployedMailbox;
        merkleHook = deployedMerkleHook;
        zeroFeeHook = deployedZeroFeeHook;
        denyAllIsm = deployedDenyAllIsm;
    }
}
