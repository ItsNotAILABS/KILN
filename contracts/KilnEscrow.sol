// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title KILN receipt-gated escrow (EVM counterpart)
/// @notice Escrows an ERC-20 payment for an agent job and releases it to the
/// worker only after the job's designated receipt signer attests that the
/// agreed transfer manifest was delivered. UNAUDITED. Local chains only.
///
/// @dev HONEST DIFFERENCE FROM THE SOLANA PROGRAM (solana/programs/kiln-escrow):
/// the Solana program verifies a Solana ed25519 signature through the Ed25519
/// precompile, so a KILN transfer identity (a Solana-format ed25519 key) can
/// sign the receipt directly. The EVM has no ed25519 precompile, so this
/// contract verifies a secp256k1 signature with `ecrecover` over the same
/// message layout, bound to this chain id and contract:
///     keccak256("kiln-escrow/1:receipt" || chainId || address(this) || jobId || manifestId)
/// with the EIP-191 personal_sign prefix. A Solana transfer identity therefore
/// CANNOT sign receipts for this contract; the receipt signer here must be an
/// EVM key (see swarm/lib/escrow-eth.mjs). Like Solana, the contract never sees
/// file bytes: checking that the received bytes match the manifest happens
/// off-chain before the receipt signer signs.
interface IKilnEscrowToken {
    function balanceOf(address account) external view returns (uint256);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
}

contract KilnEscrow {
    enum Status {
        None,
        Open,
        Accepted,
        Delivered,
        Released,
        Refunded,
        Cancelled,
        Disputed
    }

    struct Job {
        address payer;
        address worker;
        address receiptSigner;
        address arbiter;
        address token;
        uint256 amount;
        uint64 deadline;
        uint64 challengeWindow;
        uint64 deliveredAt;
        bytes32 expectedManifest;
        bytes32 manifestId;
        Status status;
    }

    address public immutable admin;
    address public defaultArbiter;
    bool public paused;
    uint256 public jobCount;
    mapping(uint256 => Job) private _jobs;

    event Initialized(address indexed admin);
    event Paused(bool paused);
    event DefaultArbiterChanged(address indexed arbiter);
    event JobOpened(
        uint256 indexed jobId,
        address indexed payer,
        address indexed worker,
        address token,
        uint256 amount,
        uint64 deadline,
        uint64 challengeWindow,
        bytes32 expectedManifest
    );
    event ManifestBound(uint256 indexed jobId, bytes32 manifestId);
    event JobAccepted(uint256 indexed jobId, address indexed worker);
    event ReceiptSubmitted(uint256 indexed jobId, bytes32 manifestId);
    event Released(uint256 indexed jobId, address indexed worker, uint256 amount);
    event Refunded(uint256 indexed jobId, address indexed payer, uint256 amount);
    event Cancelled(uint256 indexed jobId, address indexed payer, uint256 amount);
    event JobDisputed(uint256 indexed jobId);
    event DisputeResolved(uint256 indexed jobId, bool payWorker, uint256 amount);

    error Paused_();
    error NotAdmin();
    error NotPayer();
    error NotWorker();
    error NotArbiter();
    error BadState();
    error BadDeadline();
    error BadAmount();
    error ZeroAddress();
    error InvalidParties();
    error ManifestNotBound();
    error ManifestAlreadyBound();
    error ManifestMismatch();
    error DeadlineNotReached();
    error ReceiptTooLate();
    error BadReceiptSignature();
    error NoSuchJob();
    error TransferFailed();
    error MalleableSignature();
    error ChallengeWindowActive();
    error ChallengeWindowExpired();

    modifier whenNotPaused() {
        if (paused) revert Paused_();
        _;
    }

    constructor() {
        admin = msg.sender;
        defaultArbiter = msg.sender;
        emit Initialized(msg.sender);
    }

    function setPaused(bool p) external {
        if (msg.sender != admin) revert NotAdmin();
        paused = p;
        emit Paused(p);
    }

    function setDefaultArbiter(address a) external {
        if (msg.sender != admin) revert NotAdmin();
        if (a == address(0)) revert ZeroAddress();
        defaultArbiter = a;
        emit DefaultArbiterChanged(a);
    }

    function getJob(uint256 jobId) external view returns (Job memory) {
        Job memory j = _jobs[jobId];
        if (j.status == Status.None) revert NoSuchJob();
        return j;
    }

    /// @param arbiter address(0) falls back to `defaultArbiter`.
    /// @param challengeWindow Seconds after receipt submission during which the
    ///        payer can dispute before `release` unlocks (0 = immediate atomic release).
    /// @param expectedManifest bytes32(0) means "bind later" via bindManifest.
    function openJob(
        address worker,
        address receiptSigner,
        address arbiter,
        address token,
        uint256 amount,
        uint64 deadline,
        uint64 challengeWindow,
        bytes32 expectedManifest
    ) external whenNotPaused returns (uint256 jobId) {
        if (worker == address(0) || receiptSigner == address(0) || token == address(0)) {
            revert ZeroAddress();
        }
        if (worker == msg.sender) revert InvalidParties();
        if (amount == 0) revert BadAmount();
        if (deadline <= block.timestamp) revert BadDeadline();
        address resolvedArbiter = arbiter == address(0) ? defaultArbiter : arbiter;
        jobId = ++jobCount;
        _jobs[jobId] = Job({
            payer: msg.sender,
            worker: worker,
            receiptSigner: receiptSigner,
            arbiter: resolvedArbiter,
            token: token,
            amount: amount,
            deadline: deadline,
            challengeWindow: challengeWindow,
            deliveredAt: 0,
            expectedManifest: expectedManifest,
            manifestId: bytes32(0),
            status: Status.Open
        });
        _pullExact(token, msg.sender, amount);
        emit JobOpened(jobId, msg.sender, worker, token, amount, deadline, challengeWindow, expectedManifest);
    }

    function bindManifest(uint256 jobId, bytes32 manifest) external {
        Job storage j = _job(jobId);
        if (msg.sender != j.payer) revert NotPayer();
        if (j.status != Status.Open && j.status != Status.Accepted) revert BadState();
        if (block.timestamp >= j.deadline) revert ReceiptTooLate();
        if (j.expectedManifest != bytes32(0)) revert ManifestAlreadyBound();
        if (manifest == bytes32(0)) revert ManifestMismatch();
        j.expectedManifest = manifest;
        emit ManifestBound(jobId, manifest);
    }

    function acceptJob(uint256 jobId) external whenNotPaused {
        Job storage j = _job(jobId);
        if (msg.sender != j.worker) revert NotWorker();
        if (j.status != Status.Open) revert BadState();
        if (block.timestamp >= j.deadline) revert ReceiptTooLate();
        j.status = Status.Accepted;
        emit JobAccepted(jobId, j.worker);
    }

    function cancelBeforeAccept(uint256 jobId) external {
        Job storage j = _job(jobId);
        if (msg.sender != j.payer) revert NotPayer();
        if (j.status != Status.Open) revert BadState();
        j.status = Status.Cancelled;
        _push(j.token, j.payer, j.amount);
        emit Cancelled(jobId, j.payer, j.amount);
    }

    function receiptDigest(uint256 jobId, bytes32 manifestId) public view returns (bytes32) {
        bytes32 inner =
            keccak256(abi.encodePacked("kiln-escrow/1:receipt", block.chainid, address(this), jobId, manifestId));
        return keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", inner));
    }

    /// @notice Anyone may submit a receipt; it only counts if it recovers to the job's receipt signer.
    function submitReceipt(uint256 jobId, bytes32 manifestId, bytes calldata signature) external whenNotPaused {
        _recordReceipt(jobId, manifestId, signature);
    }

    /// @notice Atomic receipt + release in a single tx when `challengeWindow == 0`.
    function submitReceiptAndRelease(uint256 jobId, bytes32 manifestId, bytes calldata signature)
        external
        whenNotPaused
    {
        Job storage j = _recordReceipt(jobId, manifestId, signature);
        if (j.challengeWindow > 0) revert ChallengeWindowActive();
        j.status = Status.Released;
        _push(j.token, j.worker, j.amount);
        emit Released(jobId, j.worker, j.amount);
    }

    /// @notice Permissionless once delivered and past any challengeWindow: pays the worker.
    function release(uint256 jobId) external whenNotPaused {
        Job storage j = _job(jobId);
        if (j.status != Status.Delivered) revert BadState();
        if (j.challengeWindow > 0 && block.timestamp < uint256(j.deliveredAt) + uint256(j.challengeWindow)) {
            revert ChallengeWindowActive();
        }
        j.status = Status.Released;
        _push(j.token, j.worker, j.amount);
        emit Released(jobId, j.worker, j.amount);
    }

    /// @notice After the deadline, an open or accepted job (no receipt) returns funds to the payer.
    /// Still allowed while paused.
    function refundAfterDeadline(uint256 jobId) external {
        Job storage j = _job(jobId);
        if (j.status != Status.Open && j.status != Status.Accepted) revert BadState();
        if (block.timestamp < j.deadline) revert DeadlineNotReached();
        j.status = Status.Refunded;
        _push(j.token, j.payer, j.amount);
        emit Refunded(jobId, j.payer, j.amount);
    }

    /// @notice Payer disputes an accepted job before settlement, or a delivered job
    ///         inside its challengeWindow. Freezes funds until `resolveDispute`.
    function disputeJob(uint256 jobId) external {
        Job storage j = _job(jobId);
        if (msg.sender != j.payer) revert NotPayer();
        if (j.status == Status.Accepted) {
            // ok
        } else if (j.status == Status.Delivered) {
            if (j.challengeWindow == 0 || block.timestamp >= uint256(j.deliveredAt) + uint256(j.challengeWindow)) {
                revert ChallengeWindowExpired();
            }
        } else {
            revert BadState();
        }
        j.status = Status.Disputed;
        emit JobDisputed(jobId);
    }

    /// @notice Arbiter resolves a disputed job to the worker or back to the payer.
    /// Still allowed while paused so disputed funds cannot be trapped.
    function resolveDispute(uint256 jobId, bool payWorker) external {
        Job storage j = _job(jobId);
        if (msg.sender != j.arbiter) revert NotArbiter();
        if (j.status != Status.Disputed) revert BadState();
        if (payWorker) {
            j.status = Status.Released;
            _push(j.token, j.worker, j.amount);
        } else {
            j.status = Status.Refunded;
            _push(j.token, j.payer, j.amount);
        }
        emit DisputeResolved(jobId, payWorker, j.amount);
    }

    function _recordReceipt(uint256 jobId, bytes32 manifestId, bytes calldata signature)
        private
        returns (Job storage j)
    {
        j = _job(jobId);
        if (j.status != Status.Accepted) revert BadState();
        if (block.timestamp >= j.deadline) revert ReceiptTooLate();
        if (j.expectedManifest == bytes32(0)) revert ManifestNotBound();
        if (j.expectedManifest != manifestId) revert ManifestMismatch();
        if (_recover(receiptDigest(jobId, manifestId), signature) != j.receiptSigner) revert BadReceiptSignature();
        j.manifestId = manifestId;
        j.deliveredAt = uint64(block.timestamp);
        j.status = Status.Delivered;
        emit ReceiptSubmitted(jobId, manifestId);
    }

    function _job(uint256 jobId) private view returns (Job storage j) {
        j = _jobs[jobId];
        if (j.status == Status.None) revert NoSuchJob();
    }

    function _pullExact(address token, address from, uint256 amount) private {
        uint256 beforeBal = IKilnEscrowToken(token).balanceOf(address(this));
        (bool ok, bytes memory ret) =
            token.call(abi.encodeCall(IKilnEscrowToken.transferFrom, (from, address(this), amount)));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
        uint256 afterBal = IKilnEscrowToken(token).balanceOf(address(this));
        if (afterBal - beforeBal != amount) revert TransferFailed();
    }

    function _push(address token, address to, uint256 amount) private {
        (bool ok, bytes memory ret) = token.call(abi.encodeCall(IKilnEscrowToken.transfer, (to, amount)));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }

    function _recover(bytes32 digest, bytes calldata sig) private pure returns (address) {
        if (sig.length != 65) revert BadReceiptSignature();
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(sig.offset)
            s := calldataload(add(sig.offset, 32))
            v := byte(0, calldataload(add(sig.offset, 64)))
        }
        if (uint256(s) > 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0) {
            revert MalleableSignature();
        }
        if (v < 27) v += 27;
        if (v != 27 && v != 28) revert BadReceiptSignature();
        address a = ecrecover(digest, v, r, s);
        if (a == address(0)) revert BadReceiptSignature();
        return a;
    }
}
