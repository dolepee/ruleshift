// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @title RuleShiftMarket
/// @notice One asset lending market with a timelocked liquidation threshold, plus
/// the borrower's repay guard in the same contract. Keeping it single-contract is
/// deliberate: Hedera charges per deploy, and three contracts would cost more than
/// the demo budget.
contract RuleShiftMarket {
    error NotOwner(); error NotAgent(); error UnknownProposal(); error NotQueued();
    error NotReady(); error AboveCap(uint256 amount, uint256 cap); error Stale();
    error TransferFailed(); error NoPosition(); error BadAmount();

    // Payable repay: every invalid path reverts, so no HBAR can be taken while the
    // debt stands still. The human-readable reason lives in the agent's simulation,
    // not in the contract.
    error ZeroPayment();
    error PositionChanged(uint256 expected, uint256 actual);
    error WrongProposal(bytes32 given);
    error ProposalNotLive();
    error WrongProposalValue(uint256 expected, uint256 actual);
    error WrongEta(uint64 expected, uint64 actual);
    error ProposalExpired(uint64 eta);
    error Overpayment(uint256 amount, uint256 debt);

    event Proposed(bytes32 indexed key, uint256 value, uint64 eta);
    event Activated(bytes32 indexed key, uint256 value, uint64 at);
    event Repaid(address indexed borrower, uint256 amount, uint256 healthFactorBefore, uint256 healthFactorAfter);
    event Refused(address indexed borrower, uint256 amount, bytes32 reason);
    event PolicySet(bytes32 policyHash, uint256 maxRepayCap);

    struct Position { uint256 collateral; uint256 debt; }

    address public owner;
    address public agent;
    uint16 public liquidationThresholdBps = 7200; // 72.00%
    uint256 public constant BPS = 10_000;
    bytes32 public constant LT_KEY = keccak256("liquidationThresholdBps");

    mapping(address => Position) public positions;

    // Total spent per borrower per proposal. A per-payment cap alone can be
    // bypassed by calling repay twice, so the cap is cumulative and bound to the
    // proposal that justified the spend.
    mapping(address => mapping(bytes32 => uint256)) public consumed;

    // Repayments are credited inside the test market. Hedera refuses HBAR pushes
    // from a contract to an externally owned account, so the market keeps its own
    // accounting rather than pretending to settle to a wallet.
    mapping(address => uint256) public credited;

    uint256 public maxRepayCap;      // tinybars the agent may spend per repayment
    bytes32 public policyHash;       // hash of the published policy document
    uint64 public lastDebtRead;

    struct Proposal { uint256 value; uint64 eta; bool queued; bool used; }
    mapping(bytes32 => Proposal) public proposals;

    modifier onlyOwner() { if (msg.sender != owner) revert NotOwner(); _; }
    modifier onlyAgent() { if (msg.sender != agent) revert NotAgent(); _; }

    constructor(address owner_, address agent_, uint256 maxRepayCap_, bytes32 policyHash_) {
        owner = owner_; agent = agent_; maxRepayCap = maxRepayCap_; policyHash = policyHash_;
        emit PolicySet(policyHash_, maxRepayCap_);
    }

    receive() external payable {}

    // ---- governance timelock ------------------------------------------------
    function propose(bytes32 key, uint256 value, uint64 eta) external onlyOwner {
        proposals[key] = Proposal(value, eta, true, false);
        emit Proposed(key, value, eta);
    }

    function cancel(bytes32 key) external onlyOwner { delete proposals[key]; }

    function activate(bytes32 key) external onlyOwner {
        Proposal memory p = proposals[key];
        if (!p.queued) revert UnknownProposal();
        if (block.timestamp < p.eta) revert NotReady();
        if (key == keccak256("liquidationThresholdBps")) liquidationThresholdBps = uint16(p.value);
        delete proposals[key];
        emit Activated(key, p.value, uint64(block.timestamp));
    }

    function isQueued(bytes32 key) external view returns (bool) { return proposals[key].queued; }
    function queuedValue(bytes32 key) external view returns (uint256) { return proposals[key].value; }
    function queuedEta(bytes32 key) external view returns (uint64) { return proposals[key].eta; }

    // ---- position and health ------------------------------------------------
    /// @notice One transaction to seed both loans and queue the change, so a
    /// demo does not spend four separate Hedera fees.
    function setup(
        address a, uint256 collateralA, uint256 debtA,
        address b, uint256 collateralB, uint256 debtB,
        bytes32 key, uint256 newValue, uint64 eta
    ) external onlyOwner {
        positions[a] = Position(collateralA, debtA);
        positions[b] = Position(collateralB, debtB);
        lastDebtRead = uint64(block.timestamp);
        proposals[key] = Proposal(newValue, eta, true, false);
        emit Proposed(key, newValue, eta);
    }

    function setPosition(address borrower, uint256 collateral, uint256 debt) external onlyOwner {
        positions[borrower] = Position(collateral, debt);
        lastDebtRead = uint64(block.timestamp);
    }

    function healthFactor(address borrower) public view returns (uint256) {
        Position memory p = positions[borrower];
        if (p.debt == 0) return type(uint256).max;
        return (p.collateral * liquidationThresholdBps * 1e18) / (p.debt * BPS);
    }

    function healthFactorAfter(address borrower, uint16 nextBps) public view returns (uint256) {
        Position memory p = positions[borrower];
        if (p.debt == 0) return type(uint256).max;
        return (p.collateral * nextBps * 1e18) / (p.debt * BPS);
    }

    /// @notice The only way the agent moves money. Checks the cap and freshness first.
    /// @notice The only way the agent moves money. The HBAR arrives with the call,
    /// so the payment and the debt reduction happen in one atomic transaction, and
    /// the guard refuses anything that does not match a live queued proposal.
    function repay(
        address borrower,
        bytes32 proposalId,
        uint256 expectedDebt,
        uint256 expectedValue,
        uint64 expectedEta
    ) external payable onlyAgent {
        uint256 amount = msg.value;
        if (amount == 0) revert ZeroPayment();

        Position memory p = positions[borrower];
        if (p.debt == 0) revert NoPosition();
        if (p.debt != expectedDebt) revert PositionChanged(expectedDebt, p.debt);

        if (proposalId != LT_KEY) revert WrongProposal(proposalId);
        Proposal memory prop = proposals[proposalId];
        if (!prop.queued || prop.used) revert ProposalNotLive();
        if (prop.value != expectedValue) revert WrongProposalValue(expectedValue, prop.value);
        if (prop.eta != expectedEta) revert WrongEta(expectedEta, prop.eta);
        // The advance payment only makes sense before the change lands.
        if (block.timestamp > uint256(prop.eta)) revert ProposalExpired(prop.eta);
        if (uint64(block.timestamp) - lastDebtRead > 900) revert Stale();
        if (amount > p.debt) revert Overpayment(amount, p.debt);

        if (consumed[borrower][proposalId] + amount > maxRepayCap) {
            revert AboveCap(consumed[borrower][proposalId] + amount, maxRepayCap);
        }

        uint256 before = healthFactor(borrower);
        consumed[borrower][proposalId] += amount;
        positions[borrower].debt = p.debt - amount;
        proposals[proposalId].used = true;
        emit Repaid(borrower, amount, before, healthFactor(borrower));
    }

}
