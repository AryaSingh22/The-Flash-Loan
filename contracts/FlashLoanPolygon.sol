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

/// @notice Settle V2 triangles or borrow a token on one venue and sell it on the other.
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

    struct SpreadPlan {
        uint256 amount; // Maximum USDC.e repayment, also charged to the daily limit.
        address token;
        address source;
        uint256 borrow;
        uint256 minOut;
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

    // Routes still identify a venue by its router, but swaps settle pair to pair.
    IUniswapV2Factory private immutable quickFactory;
    IUniswapV2Factory private immutable sushiFactory;

    uint256 public constant MAX_LOAN = 10_000e6;
    uint256 public constant DAILY_LIMIT = 100_000e6;
    uint64 public volumeDay;
    uint64 public dailyVolumeUsed;
    bytes32 private pendingPlan;

    event Settled(address indexed recipient, uint256 principal, uint256 repaid, uint256 profit);
    error InvalidConfig();
    error InvalidPlan();
    error UnsafePrice();
    error DailyLimitExceeded();
    error UnauthorizedCallback();
    error InsufficientProfit();
    error InsufficientOutput(uint256 leg);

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

        quickFactory = IUniswapV2Factory(factory);
        sushiFactory = IUniswapV2Factory(IUniswapV2Router01(sushiRouter).factory());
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
        for (uint256 i; i < 3; ++i) {
            if ((plan.routers[i] != quick && plan.routers[i] != sushi) || plan.minOut[i] == 0) revert InvalidPlan();
        }
        _checkLimits(plan.amount, plan.minProfit, plan.deadline);
        _borrow(lender, usdcIsToken0, plan.amount, abi.encode(false, plan));
    }

    function initiateSpread(SpreadPlan calldata plan) external onlyOwner whenNotPaused nonReentrant {
        if ((plan.token != weth && plan.token != dai) || (plan.source != quick && plan.source != sushi)
            || plan.borrow == 0 || plan.minOut == 0) revert InvalidPlan();
        _checkLimits(plan.amount, plan.minProfit, plan.deadline);
        IUniswapV2Factory source = plan.source == quick ? quickFactory : sushiFactory;
        IUniswapV2Pair pair = IUniswapV2Pair(source.getPair(address(usdc), plan.token));
        if (address(pair) == address(0)) revert InvalidPlan();
        _borrow(pair, plan.token < address(usdc), plan.borrow, abi.encode(true, plan));
    }

    function _checkLimits(uint256 amount, uint256 minProfit, uint256 deadline) private {
        if (amount < 1e6 || amount > MAX_LOAN || minProfit == 0 ||
            deadline < block.timestamp || deadline > block.timestamp + 5 minutes) revert InvalidPlan();

        (, int256 price,, uint256 updatedAt,) = feed.latestRoundData();
        if (price < 95_000_000 || price > 105_000_000 || updatedAt == 0 ||
            updatedAt > block.timestamp || block.timestamp - updatedAt > 1 days) revert UnsafePrice();

        // Day and volume share one storage slot. DAILY_LIMIT fits in uint64.
        uint64 day = uint64(block.timestamp / 1 days);
        uint256 used = (volumeDay == day ? dailyVolumeUsed : 0) + amount;
        if (used > DAILY_LIMIT) revert DailyLimitExceeded();
        volumeDay = day;
        dailyVolumeUsed = uint64(used);
    }

    function _borrow(IUniswapV2Pair pair, bool first, uint256 amount, bytes memory data) private {
        uint256 amount0 = first ? amount : 0;
        uint256 amount1 = first ? 0 : amount;
        pendingPlan = keccak256(abi.encode(address(pair), amount0, amount1, data));
        pair.swap(amount0, amount1, address(this), data);
        if (pendingPlan != bytes32(0)) revert UnauthorizedCallback();
    }

    function uniswapV2Call(address sender, uint256 amount0, uint256 amount1, bytes calldata data) external override {
        if (sender != address(this) || pendingPlan == bytes32(0) ||
            pendingPlan != keccak256(abi.encode(msg.sender, amount0, amount1, data))) revert UnauthorizedCallback();
        delete pendingPlan;
        if (abi.decode(data, (bool))) {
            (, SpreadPlan memory plan) = abi.decode(data, (bool, SpreadPlan));
            _spread(plan);
        } else {
            (, Plan memory plan) = abi.decode(data, (bool, Plan));
            uint256 repayment = (plan.amount * 1000 + 996) / 997;
            _settle(plan.amount, _trade(plan), repayment, plan.minProfit);
        }
    }

    function _spread(SpreadPlan memory plan) private {
        IUniswapV2Factory venue = plan.source == quick ? sushiFactory : quickFactory;
        IUniswapV2Pair sale = IUniswapV2Pair(venue.getPair(plan.token, address(usdc)));
        if (address(sale) == address(0) || address(sale) == msg.sender) revert InvalidPlan();
        bool baseFirst = address(usdc) < plan.token;
        (uint112 r0, uint112 r1,) = IUniswapV2Pair(msg.sender).getReserves();
        (uint256 base, uint256 asset) = baseFirst ? (r0, r1) : (r1, r0);
        if (plan.borrow >= asset) revert InvalidPlan();
        // Exact V2 getAmountIn for cross-token repayment. Never exceed the signed debt cap.
        uint256 repayment = base * plan.borrow * 1000 / ((asset - plan.borrow) * 997) + 1;
        if (repayment > plan.amount) revert InvalidPlan();

        uint256 beforeBalance = usdc.balanceOf(address(this));
        IERC20(plan.token).safeTransfer(address(sale), plan.borrow);
        _swap(sale, !baseFirst, plan.borrow, plan.minOut, 0, address(this));
        uint256 received = usdc.balanceOf(address(this)) - beforeBalance;
        if (received < plan.minOut) revert InsufficientOutput(0);
        _settle(plan.amount, received, repayment, plan.minProfit);
    }

    function _settle(uint256 principal, uint256 received, uint256 repayment, uint256 minProfit) private {
        if (received < repayment || received - repayment < minProfit) revert InsufficientProfit();
        uint256 profit = received - repayment;
        usdc.safeTransfer(msg.sender, repayment);
        usdc.safeTransfer(owner(), profit);
        emit Settled(owner(), principal, repayment, profit);
    }

    function _trade(Plan memory plan) private returns (uint256) {
        address[4] memory tokens = [address(usdc), plan.daiFirst ? dai : weth,
            plan.daiFirst ? weth : dai, address(usdc)];
        IUniswapV2Pair[3] memory pairs;
        for (uint256 i; i < 3; ++i) {
            IUniswapV2Factory factory = plan.routers[i] == quick ? quickFactory : sushiFactory;
            address pair = factory.getPair(tokens[i], tokens[i + 1]);
            if (pair == address(0)) revert InvalidPlan();
            pairs[i] = IUniswapV2Pair(pair);
        }

        // Send only the borrowed principal. Each pair forwards output directly
        // to the next pair, so no router allowance or intermediate custody is needed.
        usdc.safeTransfer(address(pairs[0]), plan.amount);
        uint256 beforeBalance = usdc.balanceOf(address(this));
        uint256 amount = plan.amount;
        for (uint256 i; i < 3; ++i) {
            address to = i == 2 ? address(this) : address(pairs[i + 1]);
            amount = _swap(pairs[i], tokens[i] < tokens[i + 1], amount, plan.minOut[i], i, to);
        }
        uint256 received = usdc.balanceOf(address(this)) - beforeBalance;
        if (received < plan.minOut[2]) revert InsufficientOutput(2);
        return received;
    }

    function _swap(IUniswapV2Pair pair, bool first, uint256 amount, uint256 minimum, uint256 leg, address to)
        private returns (uint256 output)
    {
        (uint112 r0, uint112 r1,) = pair.getReserves();
        (uint256 inputReserve, uint256 outputReserve) = first ? (r0, r1) : (r1, r0);
        uint256 adjusted = amount * 997;
        output = adjusted * outputReserve / (inputReserve * 1000 + adjusted);
        if (output < minimum) revert InsufficientOutput(leg);
        pair.swap(first ? 0 : output, first ? output : 0, to, "");
    }

    function pause() external onlyOwner { _pause(); }
    function unpause() external onlyOwner { _unpause(); }

    function recover(IERC20 token) external onlyOwner whenPaused nonReentrant {
        token.safeTransfer(owner(), token.balanceOf(address(this)));
    }
}
