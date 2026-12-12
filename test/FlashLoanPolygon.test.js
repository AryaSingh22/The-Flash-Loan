const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { localMarket } = require("../scripts/local-market");
const { scan, settings, constructorArgs, execute } = require("../bot/strategy");

describe("Polygon V2 flash swaps", function () {
  let fixture, executor, owner, other, market, tokens, result, plan, snapshot;

  before(async function () {
    fixture = await localMarket();
    ({ executor, owner, other, market, tokens } = fixture);
    result = await scan(ethers.provider, market, settings());
    plan = result.plan;
  });

  beforeEach(async function () {
    snapshot = await network.provider.send("evm_snapshot");
  });

  afterEach(async function () {
    await network.provider.send("evm_revert", [snapshot]);
  });

  it("quotes three distinct pairs and pays exactly the surplus, preserving dust", async function () {
    expect(result.eligible).to.equal(true);
    expect(plan.daiFirst).to.equal(false);
    expect(plan.routers).to.deep.equal([market.quick, market.sushi, market.quick]);
    expect(result.repayment).to.equal(100_300_903n);
    const lender = await executor.lender();
    const profit = result.output - result.repayment;
    const beforePair = await tokens.usdc.balanceOf(lender);
    for (const token of [tokens.usdc, tokens.weth, tokens.dai]) {
      await token.transfer(executor.target, 123n);
    }
    const beforeOwner = await tokens.usdc.balanceOf(owner.address);
    await expect(executor.initiateFlashLoan(plan, result.tx)).to.emit(executor, "Settled")
      .withArgs(owner.address, plan.amount, result.repayment, profit);
    expect(await tokens.usdc.balanceOf(owner.address)).to.equal(beforeOwner + profit);
    expect(await tokens.usdc.balanceOf(lender)).to.equal(beforePair + result.repayment - plan.amount);
    expect(await executor.dailyVolumeUsed()).to.equal(plan.amount);
    for (const token of [tokens.usdc, tokens.weth, tokens.dai]) {
      expect(await token.balanceOf(executor.target)).to.equal(123n);
      for (const router of [market.quick, market.sushi]) {
        expect(await token.allowance(executor.target, router)).to.equal(0n);
      }
    }
  });

  it("chooses and settles the reverse route when DAI buys more WETH", async function () {
    const reverse = await localMarket({ reverse: true });
    const trade = await scan(ethers.provider, reverse.market, settings());
    expect(trade.plan.daiFirst).to.equal(true);
    expect(trade.eligible).to.equal(true);
    await expect(reverse.executor.initiateFlashLoan(trade.plan, trade.tx)).to.emit(reverse.executor, "Settled");
  });

  it("ranks unique sizes by net after price impact and slippage, then settles the winner", async function () {
    const options = settings({ LOAN_USDC: "100, 5000,10000,5000.0" });
    const best = await scan(ethers.provider, market, options);
    expect(best.checked).to.equal(18);
    expect(best.plan.amount).to.equal(5_000_000_000n);
    expect(best.comparison[1].floorNet).to.equal(best.floorNet);
    expect(best.floorNet).to.be.gt(best.comparison[0].floorNet);
    expect(best.floorNet).to.be.gt(best.comparison[2].floorNet);
    await expect(executor.initiateFlashLoan(best.plan, best.tx)).to.emit(executor, "Settled")
      .withArgs(owner.address, best.plan.amount, best.repayment, best.output - best.repayment);
  });

  it("matches both V2 routers at every hop for mixed token precisions", async function () {
    const { snapshot } = require("../bot/pools");
    const { price, routes } = require("../bot/routes");
    const { pools } = await snapshot(ethers.provider, market);
    const { usdc, weth, dai } = market;
    for (const reverse of [false, true]) {
      const path = reverse ? [usdc, dai, weth, usdc] : [usdc, weth, dai, usdc];
      let amount = 333_123_456n;
      const quote = price(routes(pools, market, "triangle").find(r => r.daiFirst === reverse), amount, 0n);
      for (let i = 0; i < 3; i++) {
        const outputs = await Promise.all(Object.values(fixture.routers).map(async router =>
          (await router.getAmountsOut(amount, path.slice(i, i + 2)))[1]
        ));
        amount = outputs[0] >= outputs[1] ? outputs[0] : outputs[1];
        expect(quote.minOut[i]).to.equal(amount);
      }
      expect(quote.output).to.equal(amount);
    }
  });

  it("gets the same quote from one batched contract read for all 20 sizes", async function () {
    const { polygon } = require("../bot/strategy");
    const abi = new ethers.Interface([
      "function aggregate((address target,bytes callData)[]) returns (uint256,bytes[])",
      "function getCurrentBlockTimestamp() returns (uint256)",
    ]);
    const block = await ethers.provider.getBlock("latest");
    let calls = 0;
    const provider = {
      getFeeData: () => ethers.provider.getFeeData(),
      async call({ to, data }) {
        calls++;
        expect(to).to.equal(polygon.multicall);
        const [requests] = abi.decodeFunctionData("aggregate", data);
        expect(requests).to.have.length(8);
        const results = await Promise.all(requests.map(({ target, callData }) => {
          if (target === to) {
            expect(callData).to.equal(abi.encodeFunctionData("getCurrentBlockTimestamp"));
            return abi.encodeFunctionResult("getCurrentBlockTimestamp", [block.timestamp]);
          }
          return ethers.provider.call({ to: target, data: callData, blockTag: block.number });
        }));
        return abi.encodeFunctionResult("aggregate", [block.number, results]);
      },
    };
    const options = settings({ LOAN_USDC: Array.from({ length: 20 }, (_, i) => 10 * (i + 1)).join(",") });
    const direct = await scan(ethers.provider, market, options);
    const batched = await scan(provider, { ...market, multicall: polygon.multicall }, options);
    expect(calls).to.equal(1);
    expect(batched.checked).to.equal(120);
    expect(batched).to.deep.equal(direct);
  });

  it("skips balanced pools and reverts a forced loss even with idle USDC.e", async function () {
    const flat = await localMarket({ balanced: true });
    const quote = await scan(ethers.provider, flat.market, settings({ STRATEGY: "triangle" }));
    expect(quote.eligible).to.equal(false);
    expect(quote.net).to.be.lt(0n);
    await expect(execute(flat.executor, quote)).to.be.rejectedWith("configured limits");
    await flat.tokens.usdc.transfer(flat.executor.target, plan.amount);
    await expect(flat.executor.initiateFlashLoan(quote.plan))
      .to.be.revertedWithCustomError(flat.executor, "InsufficientProfit");
    expect(await flat.tokens.usdc.balanceOf(flat.executor.target)).to.equal(plan.amount);
    expect(await flat.executor.dailyVolumeUsed()).to.equal(0n);
  });

  it("converts the gas ceiling to six-decimal USDC.e and enforces the net floor", async function () {
    const [budget] = await fixture.routers.quick.getAmountsIn(
      result.tx.gasLimit * (result.tx.maxFeePerGas ?? result.tx.gasPrice), [market.usdc, market.wpol]
    );
    expect(result.gasBudget).to.equal(budget);
    expect(plan.minProfit).to.equal(budget + 1_000_000n);
    const strict = await scan(ethers.provider, market, settings({ MIN_NET_USDC: "3.6" }));
    expect(strict.net).to.be.gt(3_600_000n);
    expect(strict.eligible).to.equal(false); // The slippage floor is below the target.
  });

  it("does not pay an extra unit when the exact repayment divides evenly", async function () {
    const exact = await scan(ethers.provider, market, settings({ LOAN_USDC: "99.7" }));
    expect(exact.repayment).to.equal(100_000_000n);
    await expect(executor.initiateFlashLoan(exact.plan)).to.emit(executor, "Settled")
      .withArgs(owner.address, exact.plan.amount, exact.repayment, exact.output - exact.repayment);
  });

  it("rolls back the full route on slippage at any leg", async function () {
    for (let leg = 0; leg < 3; leg++) {
      const minOut = [...plan.minOut];
      minOut[leg] = ethers.MaxUint256;
      await expect(executor.initiateFlashLoan({ ...plan, minOut }))
        .to.be.revertedWithCustomError(executor, "InsufficientOutput").withArgs(leg);
      expect(await executor.dailyVolumeUsed()).to.equal(0n);
    }
    await expect(executor.initiateFlashLoan(plan)).to.emit(executor, "Settled");
  });

  it("sends intermediate outputs directly between the selected pairs without approvals", async function () {
    const { usdcWeth, wethDai, daiUsdc } = market.pairs;
    const tx = await executor.initiateFlashLoan(plan, result.tx);
    const receipt = await tx.wait();
    const transfers = receipt.logs.filter(log => log.topics[0] === ethers.id("Transfer(address,address,uint256)"))
      .map(log => tokens.usdc.interface.parseLog(log).args);
    expect(transfers.map(({ from, to }) => [from, to])).to.deep.equal([
      [market.pairs.lender, executor.target],
      [executor.target, usdcWeth[0]],
      [usdcWeth[0], wethDai[1]],
      [wethDai[1], daiUsdc[0]],
      [daiUsdc[0], executor.target],
      [executor.target, market.pairs.lender],
      [executor.target, owner.address],
    ]);
    expect(receipt.logs.some(log => log.topics[0] === ethers.id("Approval(address,address,uint256)"))).to.equal(false);
  });

  it("rejects direct callbacks and unsolicited swaps from the real lender", async function () {
    await expect(executor.uniswapV2Call(executor.target, 1, 0, "0x"))
      .to.be.revertedWithCustomError(executor, "UnauthorizedCallback");
    const pair = await ethers.getContractAt("IUniswapV2Pair", await executor.lender());
    await expect(pair.swap(1, 0, executor.target, "0x01"))
      .to.be.revertedWithCustomError(executor, "UnauthorizedCallback");
  });

  it("restricts execution, pausing and recovery to the two-step owner", async function () {
    await expect(executor.connect(other).initiateFlashLoan(plan))
      .to.be.revertedWithCustomError(executor, "OwnableUnauthorizedAccount");
    await expect(executor.connect(other).pause()).to.be.revertedWithCustomError(executor, "OwnableUnauthorizedAccount");
    await tokens.dai.transfer(executor.target, 50);
    await expect(executor.recover(market.dai)).to.be.revertedWithCustomError(executor, "ExpectedPause");
    await executor.pause();
    await expect(executor.initiateFlashLoan(plan)).to.be.revertedWithCustomError(executor, "EnforcedPause");
    await executor.transferOwnership(other.address);
    expect(await executor.owner()).to.equal(owner.address);
    await executor.connect(other).acceptOwnership();
    await expect(executor.recover(market.dai)).to.be.revertedWithCustomError(executor, "OwnableUnauthorizedAccount");
    await executor.connect(other).recover(market.dai);
    expect(await tokens.dai.balanceOf(other.address)).to.equal(50n);
    await executor.connect(other).unpause();
    expect(await executor.paused()).to.equal(false);
  });

  it("rejects an out-of-band or stale reference price and resets daily volume", async function () {
    await fixture.oracle.setPrice(90_000_000);
    await expect(executor.initiateFlashLoan(plan)).to.be.revertedWithCustomError(executor, "UnsafePrice");
    await fixture.oracle.setPrice(100_000_000);
    await executor.initiateFlashLoan(plan);
    const day = await executor.volumeDay();
    await network.provider.send("evm_increaseTime", [86401]);
    await network.provider.send("evm_mine");
    const next = await scan(ethers.provider, market, settings());
    await expect(executor.initiateFlashLoan(next.plan)).to.be.revertedWithCustomError(executor, "UnsafePrice");
    await fixture.oracle.setPrice(100_000_000);
    await executor.initiateFlashLoan(next.plan);
    expect(await executor.volumeDay()).to.be.gt(day);
    expect(await executor.dailyVolumeUsed()).to.equal(plan.amount);
  });

  it("rejects invalid routes, deadlines, and amounts before borrowing", async function () {
    for (const changes of [
      { amount: 999_999n }, { amount: 10_000_000_001n }, { minProfit: 0n },
      { deadline: 1 }, { deadline: plan.deadline + 301 }, { minOut: [1n, 0n, 1n] },
      { routers: [market.quick, other.address, market.sushi] },
    ]) {
      await expect(executor.initiateFlashLoan({ ...plan, ...changes }))
        .to.be.revertedWithCustomError(executor, "InvalidPlan");
    }
  });

  it("stops at the daily limit after ten maximum-size loans", async function () {
    const latest = await ethers.provider.getBlock("latest");
    await network.provider.send("evm_setNextBlockTimestamp", [(Math.floor(latest.timestamp / 86400) + 1) * 86400]);
    const deep = await localMarket({ depth: 20 });
    const options = settings({ LOAN_USDC: "10000" });
    for (let i = 0; i < 10; i++) {
      const quote = await scan(ethers.provider, deep.market, options);
      await deep.executor.initiateFlashLoan(quote.plan);
    }
    expect(await deep.executor.dailyVolumeUsed()).to.equal(await deep.executor.DAILY_LIMIT());
    const extra = await scan(ethers.provider, deep.market, settings());
    await expect(deep.executor.initiateFlashLoan(extra.plan))
      .to.be.revertedWithCustomError(deep.executor, "DailyLimitExceeded");
  });

  it("rejects a deployment with the wrong token precision or no lender", async function () {
    const factory = await ethers.getContractFactory("FlashLoanPolygon");
    for (const changes of [{ usdc: market.weth }, { wpol: other.address }]) {
      await expect(factory.deploy(...constructorArgs({ ...market, ...changes })))
        .to.be.revertedWithCustomError(factory, "InvalidConfig");
    }
  });

  it("requires bounded, exact configuration values", function () {
    for (const invalid of [
      { LOAN_USDC: "0" }, { LOAN_USDC: "10001" }, { LOAN_USDC: "1.0000001" },
      { LOAN_USDC: "1,0" }, { LOAN_USDC: "1,,2" }, { LOAN_USDC: "1,".repeat(20) + "2" },
      { MIN_NET_USDC: "-1" }, { SLIPPAGE_BPS: "1.25" }, { SLIPPAGE_BPS: "501" },
    ]) expect(() => settings(invalid)).to.throw();
  });
});
