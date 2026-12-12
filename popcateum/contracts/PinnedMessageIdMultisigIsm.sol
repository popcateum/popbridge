// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {AbstractMessageIdMultisigIsm} from "../../solidity/contracts/isms/multisig/AbstractMessageIdMultisigIsm.sol";
import {MessageIdMultisigIsmMetadata} from "../../solidity/contracts/isms/libs/MessageIdMultisigIsmMetadata.sol";
import {Message} from "../../solidity/contracts/libs/Message.sol";
import {IInterchainSecurityModule} from "../../solidity/contracts/interfaces/IInterchainSecurityModule.sol";

/// @notice Native Hyperlane MessageIdMultisig checkpoint signatures with a fixed
/// source domain/tree and immutable validator configuration. This is not a light client.
contract PinnedMessageIdMultisigIsm is
    AbstractMessageIdMultisigIsm,
    IInterchainSecurityModule
{
    using Message for bytes;
    using MessageIdMultisigIsmMetadata for bytes;

    uint8 public constant moduleType =
        uint8(IInterchainSecurityModule.Types.MESSAGE_ID_MULTISIG);
    uint32 public immutable originDomain;
    bytes32 public immutable originMerkleHook;
    uint8 public immutable threshold;
    address[] private validatorSet;

    constructor(
        uint32 originDomain_,
        bytes32 originMerkleHook_,
        address[] memory validators_,
        uint8 threshold_
    ) {
        require(
            originDomain_ != 0 && originMerkleHook_ != bytes32(0),
            "Invalid origin"
        );
        require(
            uint256(originMerkleHook_) <= type(uint160).max,
            "EVM hook required"
        );
        require(
            validators_.length >= 3 && validators_.length <= 32,
            "Validator count"
        );
        require(
            threshold_ > validators_.length / 2 &&
                threshold_ <= validators_.length,
            "Invalid quorum"
        );
        address previous;
        for (uint256 i; i < validators_.length; ++i) {
            require(validators_[i] > previous, "Unsorted validators");
            previous = validators_[i];
            validatorSet.push(previous);
        }
        originDomain = originDomain_;
        originMerkleHook = originMerkleHook_;
        threshold = threshold_;
    }

    function validatorsAndThreshold(
        bytes calldata message
    ) external view returns (address[] memory, uint8) {
        require(message.origin() == originDomain, "Wrong origin");
        return (validatorSet, threshold);
    }

    function validators() external view returns (address[] memory) {
        return validatorSet;
    }

    function verify(
        bytes calldata metadata,
        bytes calldata message
    ) external view returns (bool) {
        require(message.origin() == originDomain, "Wrong origin");
        require(
            metadata.length == 68 + uint256(threshold) * 65,
            "Exact quorum required"
        );
        require(
            metadata.originMerkleTreeHook() == originMerkleHook,
            "Wrong origin hook"
        );
        bytes32 checkpointDigest = digest(metadata, message);
        uint256 validatorIndex;
        for (uint256 i; i < threshold; ++i) {
            address signer = ECDSA.recover(
                checkpointDigest,
                signatureAt(metadata, i)
            );
            while (
                validatorIndex < validatorSet.length &&
                validatorSet[validatorIndex] != signer
            ) {
                ++validatorIndex;
            }
            require(
                validatorIndex < validatorSet.length,
                "Invalid signer order or signer"
            );
            ++validatorIndex;
        }
        return true;
    }
}
