// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Eighteen-decimal representation of the paired chain's native coin.
contract PopWrapped is ERC20 {
    address public immutable router;

    constructor(
        string memory name_,
        string memory symbol_
    ) ERC20(name_, symbol_) {
        router = msg.sender;
    }

    modifier onlyRouter() {
        require(msg.sender == router, "Only router");
        _;
    }

    function mint(address recipient, uint256 amount) external onlyRouter {
        _mint(recipient, amount);
    }

    function burnFrom(address sender, uint256 amount) external onlyRouter {
        _spendAllowance(sender, msg.sender, amount);
        _burn(sender, amount);
    }
}
