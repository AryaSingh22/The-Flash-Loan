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
        if (plan.amount < 1e6 || plan.amount > MAX_LOAN || plan.minProfit == 0 ||
            plan.deadline < block.timestamp || plan.deadline > block.timestamp + 5 minutes) revert InvalidPlan();
        for (uint256 i; i < 3; ++i) {
            if ((plan.routers[i] != quick && plan.routers[i] != sushi) || plan.minOut[i] == 0) revert InvalidPlan();
        }

        (, int256 price,, uint256 updatedAt,) = feed.latestRoundData();
        if (price < 95_000_000 || price > 105_000_000 || updatedAt == 0 ||
            updatedAt > block.timestamp || block.timestamp - updatedAt > 1 days) revert UnsafePrice();

        // Day and volume share one storage slot. DAILY_LIMIT fits in uint64.
        uint64 day = uint64(block.timestamp / 1 days);
        uint256 used = (volumeDay == day ? dailyVolumeUsed : 0) + plan.amount;
        if (used > DAILY_LIMIT) revert DailyLimitExceeded();
        volumeDay = day;
        dailyVolumeUsed = uint64(used);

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

        uint256 received = _trade(plan);

        // V2 charges 0.3% on the input returned to the pair. Round repayment up.
        uint256 repayment = (plan.amount * 1000 + 996) / 997;
        if (received < repayment || received - repayment < plan.minProfit) revert InsufficientProfit();
        uint256 profit = received - repayment;
        usdc.safeTransfer(msg.sender, repayment);
        usdc.safeTransfer(owner(), profit);
        emit Settled(owner(), plan.amount, repayment, profit);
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
            bool inputIsToken0 = tokens[i] < tokens[i + 1];
            (uint112 r0, uint112 r1,) = pairs[i].getReserves();
            (uint256 reserveIn, uint256 reserveOut) = inputIsToken0 ? (r0, r1) : (r1, r0);
            uint256 adjusted = amount * 997;
            amount = adjusted * reserveOut / (reserveIn * 1000 + adjusted);
            if (amount < plan.minOut[i]) revert InsufficientOutput(i);

            address to = i == 2 ? address(this) : address(pairs[i + 1]);
            pairs[i].swap(inputIsToken0 ? 0 : amount, inputIsToken0 ? amount : 0, to, "");
        }
        uint256 received = usdc.balanceOf(address(this)) - beforeBalance;
        if (received < plan.minOut[2]) revert InsufficientOutput(2);
        return received;
    }

    function pause() external onlyOwner { _pause(); }
    function unpause() external onlyOwner { _unpause(); }

    function recover(IERC20 token) external onlyOwner whenPaused nonReentrant {
        token.safeTransfer(owner(), token.balanceOf(address(this)));
    }
}
