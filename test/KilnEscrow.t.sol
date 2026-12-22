// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {KilnEscrow} from "../contracts/KilnEscrow.sol";

contract MockToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 a) external {
        balanceOf[to] += a;
    }

    function approve(address s, uint256 a) external returns (bool) {
        allowance[msg.sender][s] = a;
        return true;
    }

    function transfer(address to, uint256 a) external returns (bool) {
        balanceOf[msg.sender] -= a;
        balanceOf[to] += a;
        return true;
    }

    function transferFrom(address f, address to, uint256 a) external returns (bool) {
        allowance[f][msg.sender] -= a;
        balanceOf[f] -= a;
        balanceOf[to] += a;
        return true;
    }
}

contract KilnEscrowTest is Test {
    KilnEscrow escrow;
    MockToken token;
    address payer = address(0xA11CE);
    address worker = address(0xB0B);
    uint256 signerPk = 0x51A9E7;
    address signer;
    bytes32 manifest = keccak256("manifest");

    function setUp() public {
        escrow = new KilnEscrow();
        token = new MockToken();
        signer = vm.addr(signerPk);
        token.mint(payer, 1000);
        vm.prank(payer);
        token.approve(address(escrow), type(uint256).max);
        vm.warp(1_000_000);
    }

    function _open(uint64 deadline, bytes32 expected) internal returns (uint256 id) {
        vm.prank(payer);
        id = escrow.openJob(worker, signer, address(token), 100, deadline, expected);
    }

    function _sign(uint256 id, bytes32 m, uint256 pk) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, escrow.receiptDigest(id, m));
        return abi.encodePacked(r, s, v);
    }

    function test_HappyPath() public {
        uint256 id = _open(uint64(block.timestamp + 100), manifest);
        assertEq(token.balanceOf(address(escrow)), 100);
        vm.prank(worker);
        escrow.acceptJob(id);
        escrow.submitReceipt(id, manifest, _sign(id, manifest, signerPk));
        escrow.release(id);
        assertEq(token.balanceOf(worker), 100);
        assertEq(uint8(escrow.getJob(id).status), uint8(KilnEscrow.Status.Released));
    }

    function test_BindLaterThenRelease() public {
        uint256 id = _open(uint64(block.timestamp + 100), bytes32(0));
        vm.prank(payer);
        escrow.bindManifest(id, manifest);
        vm.prank(worker);
        escrow.acceptJob(id);
        bytes memory other = _sign(id, keccak256("other"), signerPk);
        vm.expectRevert(KilnEscrow.ManifestMismatch.selector);
        escrow.submitReceipt(id, keccak256("other"), other);
        escrow.submitReceipt(id, manifest, _sign(id, manifest, signerPk));
        escrow.release(id);
        assertEq(token.balanceOf(worker), 100);
    }

    function test_WrongSignerRejected() public {
        uint256 id = _open(uint64(block.timestamp + 100), manifest);
        vm.prank(worker);
        escrow.acceptJob(id);
        bytes memory bad = _sign(id, manifest, 0xBAD);
        vm.expectRevert(KilnEscrow.BadReceiptSignature.selector);
        escrow.submitReceipt(id, manifest, bad);
        vm.expectRevert(KilnEscrow.BadState.selector);
        escrow.release(id);
        assertEq(token.balanceOf(worker), 0);
    }

    function test_ReceiptForOtherJobRejected() public {
        uint256 a = _open(uint64(block.timestamp + 100), manifest);
        uint256 b = _open(uint64(block.timestamp + 100), manifest);
        vm.prank(worker);
        escrow.acceptJob(a);
        vm.prank(worker);
        escrow.acceptJob(b);
        bytes memory sigA = _sign(a, manifest, signerPk);
        vm.expectRevert(KilnEscrow.BadReceiptSignature.selector);
        escrow.submitReceipt(b, manifest, sigA);
    }

    function test_RefundAfterDeadline() public {
        uint256 id = _open(uint64(block.timestamp + 100), manifest);
        vm.prank(worker);
        escrow.acceptJob(id);
        vm.expectRevert(KilnEscrow.DeadlineNotReached.selector);
        escrow.refundAfterDeadline(id);
        vm.warp(block.timestamp + 100);
        bytes memory sig = _sign(id, manifest, signerPk);
        vm.expectRevert(KilnEscrow.ReceiptTooLate.selector);
        escrow.submitReceipt(id, manifest, sig);
        escrow.refundAfterDeadline(id);
        assertEq(token.balanceOf(payer), 1000);
    }

    function test_CancelBeforeAccept() public {
        uint256 id = _open(uint64(block.timestamp + 100), manifest);
        vm.prank(worker);
        vm.expectRevert(KilnEscrow.NotPayer.selector);
        escrow.cancelBeforeAccept(id);
        vm.prank(payer);
        escrow.cancelBeforeAccept(id);
        assertEq(token.balanceOf(payer), 1000);
    }

    function test_PauseBlocksOpenButNotRefund() public {
        uint256 id = _open(uint64(block.timestamp + 100), manifest);
        vm.expectRevert(KilnEscrow.NotAdmin.selector);
        vm.prank(payer);
        escrow.setPaused(true);
        escrow.setPaused(true);
        vm.prank(payer);
        vm.expectRevert(KilnEscrow.Paused_.selector);
        escrow.openJob(worker, signer, address(token), 1, uint64(block.timestamp + 10), manifest);
        vm.warp(block.timestamp + 100);
        escrow.refundAfterDeadline(id);
        assertEq(token.balanceOf(payer), 1000);
    }
}
