// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity 0.8.33;

interface Vm {
    function chainId(uint256) external;
    function getCode(string calldata) external returns (bytes memory);
    function expectRevert() external;
    function prank(address) external;
}

abstract contract Deploy {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    // Load initcode from the same artifacts viem consumes. Keep test bytecode small.
    function deploy(string memory artifact, bytes memory args) external returns (address result) {
        bytes memory code = abi.encodePacked(vm.getCode(artifact), args);
        require(code.length <= 49152, "oversized initcode");
        assembly {
            result := create(0, add(code, 32), mload(code))
            if iszero(result) {
                returndatacopy(0, 0, returndatasize())
                revert(0, returndatasize())
            }
        }
    }
}
