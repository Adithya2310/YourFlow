// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @dev Test double for an HTS token's ERC-20 facade + HRC-719 associate (Foundry has no HTS precompile).
contract TestHtsToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    mapping(address => bool) public associated;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function associate() external returns (int64) {
        associated[msg.sender] = true;
        return 22;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(associated[to] || to.code.length == 0, "TOKEN_NOT_ASSOCIATED_TO_ACCOUNT");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// @dev Test double for SaucerSwap V1: fixed price, exact-out HBAR->token with refund, exact-in token->HBAR.
contract TestRouter {
    TestHtsToken public immutable token;
    /// tinybar per 1 token minor unit, scaled by 1e6 (e.g. 404_432 => 0.404432 tinybar/unit)
    uint256 public priceE6;
    address[] public lastPath;

    constructor(TestHtsToken token_, uint256 priceE6_) {
        token = token_;
        priceE6 = priceE6_;
    }

    receive() external payable {}

    function swapETHForExactTokens(uint256 amountOut, address[] calldata path, address to, uint256 deadline)
        external
        payable
        returns (uint256[] memory amounts)
    {
        require(block.timestamp <= deadline, "EXPIRED");
        lastPath = path;
        uint256 amountIn = (amountOut * priceE6 + 999_999) / 1e6;
        require(amountIn <= msg.value, "EXCESSIVE_INPUT_AMOUNT");
        token.transfer(to, amountOut);
        (bool ok,) = msg.sender.call{value: msg.value - amountIn}("");
        require(ok, "REFUND_FAILED");
        amounts = new uint256[](2);
        amounts[0] = amountIn;
        amounts[1] = amountOut;
    }

    function swapExactTokensForETH(uint256 amountIn, uint256 amountOutMin, address[] calldata path, address to, uint256)
        external
        returns (uint256[] memory amounts)
    {
        lastPath = path;
        token.transferFrom(msg.sender, address(this), amountIn);
        uint256 out = amountIn * priceE6 / 1e6;
        require(out >= amountOutMin, "INSUFFICIENT_OUTPUT_AMOUNT");
        (bool ok,) = to.call{value: out}("");
        require(ok, "SEND_FAILED");
        amounts = new uint256[](2);
        amounts[0] = amountIn;
        amounts[1] = out;
    }
}
