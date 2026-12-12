// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/security/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/security/ReentrancyGuard.sol";
import {IMailbox} from "../../solidity/contracts/interfaces/IMailbox.sol";
import {IMessageRecipient} from "../../solidity/contracts/interfaces/IMessageRecipient.sol";
import {IInterchainSecurityModule} from "../../solidity/contracts/interfaces/IInterchainSecurityModule.sol";
import {MerkleTreeHook} from "../../solidity/contracts/hooks/MerkleTreeHook.sol";
import {PinnedMessageIdMultisigIsm} from "./PinnedMessageIdMultisigIsm.sol";
import {PopWrapped} from "./PopWrapped.sol";

/// @notice One immutable native-coin route in each direction, using real Hyperlane
/// Mailbox authentication and a pinned MessageIdMultisig ISM. No custody sweep.
contract PopRouter is
    Ownable2Step,
    Pausable,
    ReentrancyGuard,
    IMessageRecipient
{
    struct Limits {
        uint256 max;
        uint256 daily;
    }
    struct Volume {
        uint256 day;
        uint256 amount;
    }

    IMailbox public immutable mailbox;
    MerkleTreeHook public immutable merkleHook;
    IInterchainSecurityModule public immutable interchainSecurityModule;
    PopWrapped public immutable wrappedToken;
    uint32 public immutable localDomain;
    uint32 public immutable remoteDomain;
    uint256 public immutable nativeMax;
    uint256 public immutable nativeDaily;
    uint256 public immutable wrappedMax;
    uint256 public immutable wrappedDaily;
    bytes32 public peerRouter;
    uint256 public nativeLocked;
    Volume public nativeOutbound;
    Volume public nativeInbound;
    Volume public wrappedOutbound;
    Volume public wrappedInbound;

    event PeerPaired(uint32 indexed domain, bytes32 router);
    event BridgeTransfer(
        bytes32 indexed messageId,
        address indexed sender,
        address indexed recipient,
        uint256 amount,
        bool wrapped,
        bool sponsored,
        bytes32 checkpointRoot,
        uint32 checkpointIndex
    );
    event BridgeReceived(
        address indexed sender,
        address indexed recipient,
        uint256 amount,
        bool nativeRelease,
        bool sponsored
    );

    constructor(
        address mailbox_,
        address merkleHook_,
        address ism_,
        uint32 remoteDomain_,
        address owner_,
        string memory wrappedName_,
        string memory wrappedSymbol_,
        Limits memory nativeLimits,
        Limits memory wrappedLimits
    ) {
        require(
            mailbox_.code.length > 0 &&
                merkleHook_.code.length > 0 &&
                ism_.code.length > 0,
            "Missing contract"
        );
        require(owner_ != address(0), "Zero owner");
        IMailbox localMailbox = IMailbox(mailbox_);
        require(
            remoteDomain_ != 0 && remoteDomain_ != localMailbox.localDomain(),
            "Invalid remote"
        );
        require(
            address(MerkleTreeHook(merkleHook_).mailbox()) == mailbox_,
            "Hook mailbox mismatch"
        );
        require(
            address(localMailbox.requiredHook()) == merkleHook_,
            "Required hook mismatch"
        );
        require(
            PinnedMessageIdMultisigIsm(ism_).originDomain() == remoteDomain_,
            "ISM origin mismatch"
        );
        require(
            nativeLimits.max > 0 && nativeLimits.daily >= nativeLimits.max,
            "Native limits"
        );
        require(
            wrappedLimits.max > 0 && wrappedLimits.daily >= wrappedLimits.max,
            "Wrapped limits"
        );
        mailbox = localMailbox;
        merkleHook = MerkleTreeHook(merkleHook_);
        interchainSecurityModule = IInterchainSecurityModule(ism_);
        localDomain = localMailbox.localDomain();
        remoteDomain = remoteDomain_;
        nativeMax = nativeLimits.max;
        nativeDaily = nativeLimits.daily;
        wrappedMax = wrappedLimits.max;
        wrappedDaily = wrappedLimits.daily;
        wrappedToken = new PopWrapped(wrappedName_, wrappedSymbol_);
        _transferOwnership(owner_);
        _pause();
    }

    function pairPeer(address peer) external onlyOwner {
        require(peerRouter == bytes32(0), "Already paired");
        require(peer != address(0), "Zero peer");
        peerRouter = bytes32(uint256(uint160(peer)));
        emit PeerPaired(remoteDomain, peerRouter);
    }

    function pause() external onlyOwner {
        _pause();
    }
    function unpause() external onlyOwner {
        require(peerRouter != bytes32(0), "Pair first");
        _unpause();
    }

    /// @dev Sponsored is a signed relay preference, not an exchange rate or on-chain gas credit.
    /// The source wallet pays its transaction gas; the destination processor pays delivery gas.
    function send(
        bool wrapped,
        address recipient,
        uint256 amount,
        bool sponsored
    ) external payable whenNotPaused nonReentrant returns (bytes32 messageId) {
        require(
            recipient != address(0) &&
                bytes32(uint256(uint160(recipient))) != peerRouter,
            "Invalid recipient"
        );
        if (wrapped) {
            require(msg.value == 0, "Unexpected native value");
            _consume(wrappedOutbound, amount, wrappedMax, wrappedDaily);
            wrappedToken.burnFrom(msg.sender, amount);
        } else {
            require(msg.value == amount, "Incorrect native value");
            _consume(nativeOutbound, amount, nativeMax, nativeDaily);
            nativeLocked += amount;
        }
        bytes memory body = abi.encode(
            uint8(1),
            wrapped,
            msg.sender,
            recipient,
            amount,
            sponsored
        );
        messageId = mailbox.dispatch(remoteDomain, peerRouter, body);
        (bytes32 root, uint32 index) = merkleHook.latestCheckpoint();
        emit BridgeTransfer(
            messageId,
            msg.sender,
            recipient,
            amount,
            wrapped,
            sponsored,
            root,
            index
        );
    }

    function handle(
        uint32 origin,
        bytes32 sender,
        bytes calldata body
    ) external payable whenNotPaused nonReentrant {
        require(msg.sender == address(mailbox), "Only mailbox");
        require(
            origin == remoteDomain &&
                sender == peerRouter &&
                sender != bytes32(0),
            "Unknown peer"
        );
        require(msg.value == 0 && body.length == 192, "Invalid delivery");
        (
            uint8 version,
            bool remoteWrapped,
            address originalSender,
            address recipient,
            uint256 amount,
            bool sponsored
        ) = abi.decode(body, (uint8, bool, address, address, uint256, bool));
        require(
            version == 1 && originalSender != address(0),
            "Invalid message"
        );
        require(
            recipient != address(0) && recipient != address(this),
            "Invalid recipient"
        );
        if (remoteWrapped) {
            _consume(nativeInbound, amount, nativeMax, nativeDaily);
            require(nativeLocked >= amount, "Insufficient native escrow");
            nativeLocked -= amount;
            (bool success, ) = recipient.call{value: amount}("");
            require(success, "Native release failed");
        } else {
            _consume(wrappedInbound, amount, wrappedMax, wrappedDaily);
            wrappedToken.mint(recipient, amount);
        }
        emit BridgeReceived(
            originalSender,
            recipient,
            amount,
            remoteWrapped,
            sponsored
        );
    }

    function _consume(
        Volume storage volume,
        uint256 amount,
        uint256 max,
        uint256 daily
    ) private {
        require(amount > 0 && amount <= max, "Transfer limit");
        uint256 day = block.timestamp / 1 days;
        if (volume.day != day) {
            volume.day = day;
            volume.amount = 0;
        }
        require(volume.amount + amount <= daily, "Daily limit");
        volume.amount += amount;
    }
}
