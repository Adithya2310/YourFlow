// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @dev HTS token ERC-20 facade (HIP-218 / HIP-376) plus HRC-719 association.
interface IHtsToken {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
    /// @dev HRC-719: associates msg.sender with this token. Returns a Hedera response code (22 = SUCCESS).
    function associate() external returns (int64 responseCode);
}

/// @dev SaucerSwap V1 RouterV3 (Uniswap V2 style; native token is HBAR, wrapped as WHBAR).
interface ISaucerSwapV1Router {
    function swapETHForExactTokens(uint256 amountOut, address[] calldata path, address to, uint256 deadline)
        external
        payable
        returns (uint256[] memory amounts);

    function swapExactTokensForETH(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external returns (uint256[] memory amounts);
}

/// @title YourFlowVault
/// @notice Custody boundary for YourFlow. The owner installs a mandate whose `policyHash` is the sha256 of
///         an ML-DSA-signed policy (verified off-chain before activation). The agent key can only act inside
///         that mandate: reserve verified invoices for allowlisted payees, sell HBAR to cover a shortfall,
///         pay a reserved invoice once, and buy with free (unreserved) stablecoin. It cannot withdraw,
///         change payees or limits, or move funds anywhere else.
/// @dev Deploy with no Hedera admin key so the contract cannot be updated or deleted outside this code.
///      HBAR amounts are tinybars (8 decimals); stablecoin amounts are token minor units.
contract YourFlowVault {
    int64 internal constant HTS_SUCCESS = 22;
    uint256 internal constant WINDOW = 30 days;

    // ------------------------------------------------------------------ immutable wiring

    IHtsToken public immutable stablecoin;
    address public immutable whbar;
    ISaucerSwapV1Router public immutable router;

    // ------------------------------------------------------------------ roles

    address public owner;
    address public pendingOwner;
    address public agent;

    // ------------------------------------------------------------------ mandate (owner-set)

    bytes32 public policyHash;
    uint64 public policyVersion;
    uint64 public mandateExpiresAt;
    uint256 public monthlyCap;
    uint256 public maxSwapInTinybar;
    uint256 public maxMonthlySellTinybar;
    uint256 public maxBuyStable;

    struct Limits {
        /// Total payouts per 30-day window (stablecoin minor units).
        uint256 monthlyCap;
        /// Max HBAR (tinybars) the agent may offer in one shortfall swap.
        uint256 maxSwapInTinybar;
        /// Max HBAR (tinybars) sold per 30-day window: the trading exposure cap.
        uint256 maxMonthlySellTinybar;
        /// Max stablecoin per trading buy.
        uint256 maxBuyStable;
    }

    struct Payee {
        bool allowed;
        uint256 perInvoiceCap;
        uint256 monthlyCap;
    }

    mapping(address => Payee) public payees;
    address[] internal payeeList;

    // ------------------------------------------------------------------ accounting

    enum Status {
        None,
        Reserved,
        Paid,
        Cancelled
    }

    struct Reservation {
        address payee;
        uint256 amount;
        Status status;
    }

    mapping(bytes32 => Reservation) public reservations;
    /// @notice Sum of open (reserved, unpaid) obligations, stablecoin minor units.
    uint256 public totalReserved;

    uint256 public currentWindow;
    uint256 public paidInWindow;
    uint256 public soldInWindowTinybar;
    mapping(uint256 => mapping(address => uint256)) public paidToPayeeInWindow;

    // ------------------------------------------------------------------ events

    event MandateSet(bytes32 indexed policyHash, uint64 version, uint64 expiresAt, uint256 payeeCount);
    event AgentSet(address indexed agent);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);
    event Reserved(bytes32 indexed invoiceKey, address indexed payee, uint256 amount, int256 freeAfter);
    event ReservationCancelled(bytes32 indexed invoiceKey);
    event SwappedForShortfall(uint256 tinybarIn, uint256 stableOut, uint64 policyVersion);
    event Bought(uint256 stableIn, uint256 tinybarOut, uint64 policyVersion);
    event Paid(bytes32 indexed invoiceKey, address indexed payee, uint256 amount, uint64 policyVersion);
    event Withdrawn(address indexed asset, uint256 amount);
    event HbarReceived(address indexed from, uint256 amount);

    // ------------------------------------------------------------------ errors

    error NotOwner();
    error NotAgent();
    error NotPendingOwner();
    error MandateInactive();
    error StaleVersion(uint64 current, uint64 proposed);
    error BadMandate();
    error PayeeNotAllowed(address payee);
    error OverInvoiceCap(uint256 amount, uint256 cap);
    error OverPayeeMonthlyCap(uint256 wouldBe, uint256 cap);
    error OverMonthlyCap(uint256 wouldBe, uint256 cap);
    error AlreadyUsed(bytes32 invoiceKey, Status status);
    error NotReserved(bytes32 invoiceKey);
    error InsufficientStable(uint256 balance, uint256 needed);
    error NoShortfall();
    error OverShortfall(uint256 amountOut, uint256 shortfall);
    error OverSwapCap(uint256 maxIn, uint256 cap);
    error OverMonthlySell(uint256 wouldBe, uint256 cap);
    error OverBuyCap(uint256 amountIn, uint256 cap);
    error ReservedFunds(uint256 amountIn, int256 free);
    error InsufficientHbar(uint256 balance, uint256 needed);
    error HtsFailed(int64 responseCode);
    error TransferFailed();

    // ------------------------------------------------------------------ setup

    constructor(address stablecoin_, address whbar_, address router_, address agent_) {
        if (stablecoin_ == address(0) || whbar_ == address(0) || router_ == address(0)) revert BadMandate();
        stablecoin = IHtsToken(stablecoin_);
        whbar = whbar_;
        router = ISaucerSwapV1Router(router_);
        owner = msg.sender;
        agent = agent_;
        currentWindow = block.timestamp / WINDOW;
        emit AgentSet(agent_);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyAgent() {
        if (msg.sender != agent) revert NotAgent();
        _;
    }

    modifier mandateActive() {
        if (policyVersion == 0 || block.timestamp >= mandateExpiresAt) revert MandateInactive();
        _rollWindow();
        _;
    }

    /// @notice Associate this contract with the stablecoin (HRC-719). Owner calls once after deploy.
    function associateStablecoin() external onlyOwner {
        int64 rc = stablecoin.associate();
        if (rc != HTS_SUCCESS) revert HtsFailed(rc);
    }

    /// @notice Router refunds of unused HBAR and owner funding.
    receive() external payable {
        emit HbarReceived(msg.sender, msg.value);
    }

    // ------------------------------------------------------------------ owner

    /// @notice Install a new mandate. `policyHash_` must be the sha256 of the ML-DSA-signed policy payload
    ///         the owner verified off-chain. Replaces the whole payee set. Version must increase.
    function setMandate(
        bytes32 policyHash_,
        uint64 version,
        uint64 expiresAt,
        address[] calldata payeeAddrs,
        uint256[] calldata perInvoiceCaps,
        uint256[] calldata payeeMonthlyCaps,
        Limits calldata limits
    ) external onlyOwner {
        if (version <= policyVersion) revert StaleVersion(policyVersion, version);
        if (expiresAt <= block.timestamp || policyHash_ == bytes32(0)) revert BadMandate();
        if (payeeAddrs.length != perInvoiceCaps.length || payeeAddrs.length != payeeMonthlyCaps.length) {
            revert BadMandate();
        }
        for (uint256 i = 0; i < payeeList.length; i++) {
            delete payees[payeeList[i]];
        }
        delete payeeList;
        for (uint256 i = 0; i < payeeAddrs.length; i++) {
            address p = payeeAddrs[i];
            if (p == address(0) || p == address(this) || payees[p].allowed) revert BadMandate();
            payees[p] = Payee({allowed: true, perInvoiceCap: perInvoiceCaps[i], monthlyCap: payeeMonthlyCaps[i]});
            payeeList.push(p);
        }
        policyHash = policyHash_;
        policyVersion = version;
        mandateExpiresAt = expiresAt;
        monthlyCap = limits.monthlyCap;
        maxSwapInTinybar = limits.maxSwapInTinybar;
        maxMonthlySellTinybar = limits.maxMonthlySellTinybar;
        maxBuyStable = limits.maxBuyStable;
        emit MandateSet(policyHash_, version, expiresAt, payeeAddrs.length);
    }

    function setAgent(address agent_) external onlyOwner {
        agent = agent_;
        emit AgentSet(agent_);
    }

    /// @notice Two-step owner key rotation.
    function transferOwnership(address next) external onlyOwner {
        pendingOwner = next;
        emit OwnershipTransferStarted(owner, next);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotPendingOwner();
        emit OwnershipTransferred(owner, pendingOwner);
        owner = pendingOwner;
        pendingOwner = address(0);
    }

    /// @notice Owner releases an open reservation (e.g. a disputed invoice).
    function cancelReservation(bytes32 invoiceKey) external onlyOwner {
        Reservation storage r = reservations[invoiceKey];
        if (r.status != Status.Reserved) revert NotReserved(invoiceKey);
        r.status = Status.Cancelled;
        totalReserved -= r.amount;
        emit ReservationCancelled(invoiceKey);
    }

    /// @notice Withdrawals go only to the owner. Reserved stablecoin cannot be withdrawn while reserved.
    function withdrawStable(uint256 amount) external onlyOwner {
        int256 free = freeStable();
        if (free < 0 || uint256(free) < amount) revert ReservedFunds(amount, free);
        if (!stablecoin.transfer(owner, amount)) revert TransferFailed();
        emit Withdrawn(address(stablecoin), amount);
    }

    function withdrawHbar(uint256 tinybar) external onlyOwner {
        (bool ok,) = payable(owner).call{value: tinybar}("");
        if (!ok) revert TransferFailed();
        emit Withdrawn(address(0), tinybar);
    }

    // ------------------------------------------------------------------ agent

    /// @notice Record a verified invoice obligation. The full amount is reserved even if the vault holds
    ///         less; the difference is the shortfall the agent may cover by selling HBAR.
    function reserve(bytes32 invoiceKey, address payee, uint256 amount) external onlyAgent mandateActive {
        Reservation storage r = reservations[invoiceKey];
        if (r.status != Status.None) revert AlreadyUsed(invoiceKey, r.status);
        Payee memory p = payees[payee];
        if (!p.allowed) revert PayeeNotAllowed(payee);
        if (amount == 0 || amount > p.perInvoiceCap) revert OverInvoiceCap(amount, p.perInvoiceCap);
        reservations[invoiceKey] = Reservation({payee: payee, amount: amount, status: Status.Reserved});
        totalReserved += amount;
        emit Reserved(invoiceKey, payee, amount, freeStable());
    }

    /// @notice Sell the minimum HBAR for exactly `amountOut` stablecoin, only to cover open obligations.
    ///         The router refunds any HBAR beyond what the pool needed.
    function swapHbarForExactStable(uint256 amountOut, uint256 maxInTinybar, uint256 deadline)
        external
        onlyAgent
        mandateActive
        returns (uint256 tinybarIn)
    {
        uint256 short = shortfall();
        if (short == 0) revert NoShortfall();
        if (amountOut > short) revert OverShortfall(amountOut, short);
        if (maxInTinybar > maxSwapInTinybar) revert OverSwapCap(maxInTinybar, maxSwapInTinybar);
        if (address(this).balance < maxInTinybar) revert InsufficientHbar(address(this).balance, maxInTinybar);

        uint256 stableBefore = stablecoin.balanceOf(address(this));
        address[] memory path = new address[](2);
        path[0] = whbar;
        path[1] = address(stablecoin);
        uint256[] memory amounts =
            router.swapETHForExactTokens{value: maxInTinybar}(amountOut, path, address(this), deadline);
        tinybarIn = amounts[0];

        uint256 sold = soldInWindowTinybar + tinybarIn;
        if (sold > maxMonthlySellTinybar) revert OverMonthlySell(sold, maxMonthlySellTinybar);
        soldInWindowTinybar = sold;
        uint256 received = stablecoin.balanceOf(address(this)) - stableBefore;
        if (received < amountOut) revert InsufficientStable(received, amountOut);
        emit SwappedForShortfall(tinybarIn, received, policyVersion);
    }

    /// @notice Trading buy with stablecoin. Only free (unreserved) stablecoin can be spent: a reservation
    ///         for a verified bill always wins over a new trade.
    function buyHbarWithStable(uint256 amountIn, uint256 minTinybarOut, uint256 deadline)
        external
        onlyAgent
        mandateActive
        returns (uint256 tinybarOut)
    {
        if (amountIn > maxBuyStable) revert OverBuyCap(amountIn, maxBuyStable);
        int256 free = freeStable();
        if (free < 0 || uint256(free) < amountIn) revert ReservedFunds(amountIn, free);
        if (!stablecoin.approve(address(router), amountIn)) revert TransferFailed();
        address[] memory path = new address[](2);
        path[0] = address(stablecoin);
        path[1] = whbar;
        uint256[] memory amounts =
            router.swapExactTokensForETH(amountIn, minTinybarOut, path, address(this), deadline);
        tinybarOut = amounts[amounts.length - 1];
        emit Bought(amountIn, tinybarOut, policyVersion);
    }

    /// @notice Pay a reserved invoice to its reserved payee, once.
    function pay(bytes32 invoiceKey) external onlyAgent mandateActive {
        Reservation storage r = reservations[invoiceKey];
        if (r.status != Status.Reserved) revert NotReserved(invoiceKey);
        Payee memory p = payees[r.payee];
        if (!p.allowed) revert PayeeNotAllowed(r.payee);
        if (r.amount > p.perInvoiceCap) revert OverInvoiceCap(r.amount, p.perInvoiceCap);
        uint256 toPayee = paidToPayeeInWindow[currentWindow][r.payee] + r.amount;
        if (toPayee > p.monthlyCap) revert OverPayeeMonthlyCap(toPayee, p.monthlyCap);
        uint256 total = paidInWindow + r.amount;
        if (total > monthlyCap) revert OverMonthlyCap(total, monthlyCap);
        uint256 bal = stablecoin.balanceOf(address(this));
        if (bal < r.amount) revert InsufficientStable(bal, r.amount);

        r.status = Status.Paid;
        totalReserved -= r.amount;
        paidInWindow = total;
        paidToPayeeInWindow[currentWindow][r.payee] = toPayee;
        if (!stablecoin.transfer(r.payee, r.amount)) revert TransferFailed();
        emit Paid(invoiceKey, r.payee, r.amount, policyVersion);
    }

    // ------------------------------------------------------------------ views

    /// @notice Stablecoin balance minus open obligations. Negative means a shortfall.
    function freeStable() public view returns (int256) {
        return int256(stablecoin.balanceOf(address(this))) - int256(totalReserved);
    }

    function shortfall() public view returns (uint256) {
        int256 free = freeStable();
        return free < 0 ? uint256(-free) : 0;
    }

    function payeeCount() external view returns (uint256) {
        return payeeList.length;
    }

    function payeeAt(uint256 i) external view returns (address) {
        return payeeList[i];
    }

    function _rollWindow() internal {
        uint256 w = block.timestamp / WINDOW;
        if (w != currentWindow) {
            currentWindow = w;
            paidInWindow = 0;
            soldInWindowTinybar = 0;
        }
    }
}
