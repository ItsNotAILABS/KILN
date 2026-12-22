// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {KilnEscrow} from "../contracts/KilnEscrow.sol";

/// @notice Dry-run deploy script for KilnEscrow (UNAUDITED).
/// Run WITHOUT --broadcast for a local simulation:
///     forge script script/DeployKilnEscrow.s.sol:DeployKilnEscrow
/// Refuses Ethereum mainnet (chainid == 1) so it cannot be broadcast there by mistake.
contract DeployKilnEscrow is Script {
    error MainnetRefused();

    function run() external returns (KilnEscrow escrow) {
        if (block.chainid == 1) revert MainnetRefused();
        address defaultArbiter = vm.envOr("KILN_ESCROW_ARBITER", address(0));
        vm.startBroadcast();
        escrow = new KilnEscrow();
        if (defaultArbiter != address(0)) {
            escrow.setDefaultArbiter(defaultArbiter);
        }
        vm.stopBroadcast();
        console2.log("KilnEscrow simulated/deployed at:", address(escrow));
        console2.log("Admin:", escrow.admin());
        console2.log("Default arbiter:", escrow.defaultArbiter());
    }
}
