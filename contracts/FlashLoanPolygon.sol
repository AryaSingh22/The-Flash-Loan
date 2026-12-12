// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SafeERC20, IERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {IUniswapV2Factory} from "@uniswap/v2-core/contracts/interfaces/IUniswapV2Factory.sol";
import {IUniswapV2Pair} from "@uniswap/v2-core/contracts/interfaces/IUniswapV2Pair.sol";
import {IUniswapV2Callee} from "@uniswap/v2-core/contracts/interfaces/IUniswapV2Callee.sol";
import {IUniswapV2Router01} from "@uniswap/v2-periphery/contracts/interfaces/IUniswapV2Router01.sol";
import {IAggregatorV3} from "./interfaces/IAggregatorV3.sol";

/// @notice Borrow USDC.e from the USDC.e/WPOL pair and trade a triangle on two V2 routers.
contract FlashLoanPolygon is IUniswapV2Callee, Ownable2Step, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Plan {
        uint256 amount;
        bool daiFirst;
        address[3] routers;
        uint256[3] minOut;
        uint256 minProfit;
        uint256 deadline;
    }

    IERC20 public immutable usdc;
    address public immutable weth;
    address public immutable dai;
    address public immutable quick;
    address public immutable sushi;
    IAggregatorV3 public immutable feed;
    IUniswapV2Pair public immutable lender;
    bool private immutable usdcIsToken0;

    uint256 public constant MAX_LOAN = 10_000e6;
    uint256 public constant DAILY_LIMIT = 100_000e6;
    uint256 public volumeDay;
    uint256 public dailyVolumeUsed;
    bytes32 private pendingPlan;

    event Settled(address indexed recipient, uint256 principal, uint256 repaid, uint256 profit);
    error InvalidConfig();
    error InvalidPlan();
    error UnsafePrice();
    error DailyLimitExceeded();
    error UnauthorizedCallback();
    error InsufficientProfit();

    constructor(
        address base, address wrappedNative, address ethToken, address daiToken,
        address quickRouter, address sushiRouter, address priceFeed
    ) Ownable(msg.sender) {
        if (IERC20Metadata(base).decimals() != 6 || IAggregatorV3(priceFeed).decimals() != 8 ||
            ethToken.code.length == 0 || daiToken.code.length == 0 || sushiRouter.code.length == 0 ||
            quickRouter == sushiRouter || base == ethToken || base == daiToken || ethToken == daiToken ||
            wrappedNative == ethToken || wrappedNative == daiToken || wrappedNative == base) revert InvalidConfig();

        address factory = IUniswapV2Router01(quickRouter).factory();
        IUniswapV2Pair pair = IUniswapV2Pair(IUniswapV2Factory(factory).getPair(base, wrappedNative));
        if (address(pair).code.length == 0) revert InvalidConfig();
        bool baseFirst = pair.token0() == base;
        if (pair.token0() != (baseFirst ? base : wrappedNative) ||
            pair.token1() != (baseFirst ? wrappedNative : base)) revert InvalidConfig();

        lender = pair;
        usdcIsToken0 = baseFirst;
        usdc = IERC20(base);
        weth = ethToken;
        dai = daiToken;
        quick = quickRouter;
        sushi = sushiRouter;
        feed = IAggregatorV3(priceFeed);
    }

    function initiateFlashLoan(Plan calldata plan) external onlyOwner whenNotPaused nonReentrant {
        if (plan.amount < 1e6 || plan.amount > MAX_LOAN || plan.minProfit == 0 ||
            plan.deadline < block.timestamp || plan.deadline > block.timestamp + 5 minutes) revert InvalidPlan();
        for (uint256 i; i < 3; ++i) {
            if ((plan.routers[i] != quick && plan.routers[i] != sushi) || plan.minOut[i] == 0) revert InvalidPlan();
        }

        (, int256 price,, uint256 updatedAt,) = feed.latestRoundData();
        if (price < 95_000_000 || price > 105_000_000 || updatedAt == 0 ||
            updatedAt > block.timestamp || block.timestamp - updatedAt > 1 days) revert UnsafePrice();

        uint256 day = block.timestamp / 1 days;
        if (volumeDay != day) {
            dailyVolumeUsed = 0;
            volumeDay = day;
        }
        dailyVolumeUsed += plan.amount;
        if (dailyVolumeUsed > DAILY_LIMIT) revert DailyLimitExceeded();

        bytes memory data = abi.encode(plan);
        pendingPlan = keccak256(data);
        lender.swap(usdcIsToken0 ? plan.amount : 0, usdcIsToken0 ? 0 : plan.amount, address(this), data);
        if (pendingPlan != bytes32(0)) revert UnauthorizedCallback();
    }

    // The pair calls back inside swap. Consume the commitment before calling any router.
    function uniswapV2Call(address sender, uint256 amount0, uint256 amount1, bytes calldata data) external override {
        if (msg.sender != address(lender) || sender != address(this) ||
            pendingPlan == bytes32(0) || pendingPlan != keccak256(data)) revert UnauthorizedCallback();
        delete pendingPlan;
        Plan memory plan = abi.decode(data, (Plan));
        if (amount0 != (usdcIsToken0 ? plan.amount : 0) ||
            amount1 != (usdcIsToken0 ? 0 : plan.amount)) revert UnauthorizedCallback();

        address[4] memory tokens = [address(usdc), plan.daiFirst ? dai : weth,
            plan.daiFirst ? weth : dai, address(usdc)];
        uint256 received = plan.amount;
        for (uint256 i; i < 3; ++i) {
            received = _trade(tokens[i], tokens[i + 1], received, plan.routers[i], plan.minOut[i], plan.deadline);
        }

        // V2 charges 0.3% on the input returned to the pair. Round repayment up.
        uint256 repayment = (plan.amount * 1000 + 996) / 997;
        if (received < repayment || received - repayment < plan.minProfit) revert InsufficientProfit();
        uint256 profit = received - repayment;
        usdc.safeTransfer(msg.sender, repayment);
        usdc.safeTransfer(owner(), profit);
        emit Settled(owner(), plan.amount, repayment, profit);
    }

    function _trade(
        address tokenIn, address tokenOut, uint256 amount, address router, uint256 minimum, uint256 deadline
    ) private returns (uint256 received) {
        address[] memory path = new address[](2);
        path[0] = tokenIn;
        path[1] = tokenOut;
        uint256 beforeBalance = IERC20(tokenOut).balanceOf(address(this));
        IERC20(tokenIn).forceApprove(router, amount);
        IUniswapV2Router01(router).swapExactTokensForTokens(amount, minimum, path, address(this), deadline);
        IERC20(tokenIn).forceApprove(router, 0);
        received = IERC20(tokenOut).balanceOf(address(this)) - beforeBalance;
        if (received < minimum) revert InvalidPlan();
    }

    function pause() external onlyOwner { _pause(); }
    function unpause() external onlyOwner { _unpause(); }

    function recover(IERC20 token) external onlyOwner whenPaused nonReentrant {
        token.safeTransfer(owner(), token.balanceOf(address(this)));
    }
}
