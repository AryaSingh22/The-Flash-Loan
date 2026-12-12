// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

contract MockERC20 is ERC20 {
    uint8 private immutable precision;

    constructor(string memory symbol_, uint8 precision_) ERC20(symbol_, symbol_) {
        precision = precision_;
        _mint(msg.sender, 100_000_000 * 10 ** uint256(precision_));
    }

    function decimals() public view override returns (uint8) {
        return precision;
    }
}
