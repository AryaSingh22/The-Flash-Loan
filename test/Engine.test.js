const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { localMarket } = require("../scripts/local-market");
const { settings, scan, evaluate } = require("../bot/strategy");
const { atHead, snapshot, gasInUsdc } = require("../bot/pools");
const { Journal } = require("../bot/journal");
const { fill, replay } = require("../bot/replay");
const { resumeHeight } = require("../bot/monitor");

const options = settings({ LOAN_USDC: "100,10000", SIZE_MODE: "auto" });
const fees = { gasPrice: 2_000_000_000n };

describe("Two-pool flash swaps and loan sizing", function () {
  it("picks an interior size, repays exact USDC.e debt and preserves idle tokens", async function () {
    const { market, executor, tokens, routers, owner } = await localMarket({ spread: "weth", balanced: true });
    const trade = await scan(ethers.provider, market, options);
    expect(trade.kind).to.equal("two-pool");
    expect(trade.eligible).to.equal(true);
    const { plan } = trade;
    expect(plan.amount).to.be.gt(100_000_000n);
    expect(plan.amount).to.be.lt(10_000_000_000n);
    expect(plan.source).to.equal(market.sushi);
    expect(plan.token).to.equal(market.weth);
    const [due] = await routers.sushi.getAmountsIn(plan.borrow, [market.usdc, market.weth]);
    const [, sale] = await routers.quick.getAmountsOut(plan.borrow, [market.weth, market.usdc]);
    expect(trade.repayment).to.equal(due);
    expect(trade.output).to.equal(sale);
    const lender = market.pairs.usdcWeth[1];
    for (const token of [tokens.usdc, tokens.weth]) await token.transfer(executor.target, 51n);
    const before = await tokens.usdc.balanceOf(lender);
    const profit = sale - due;
    const ownerBefore = await tokens.usdc.balanceOf(owner.address);
    await expect(executor.initiateSpread(plan, trade.tx)).to.emit(executor, "Settled")
      .withArgs(owner.address, plan.amount, due, profit);
    expect(await tokens.usdc.balanceOf(lender)).to.equal(before + due);
    expect(await tokens.usdc.balanceOf(owner.address)).to.equal(ownerBefore + profit);
    expect(await tokens.usdc.balanceOf(executor.target)).to.equal(51n);
    expect(await tokens.weth.balanceOf(executor.target)).to.equal(51n);
    expect(await executor.dailyVolumeUsed()).to.equal(plan.amount);
  });

  it("rejects bad venues, over-budget debt, low outputs and unauthorized callers", async function () {
    const { market, executor, other } = await localMarket({ spread: "weth", balanced: true });
    const { plan } = await scan(ethers.provider, market, settings({ STRATEGY: "two-pool" }));
    for (const changes of [{ source: other.address }, { token: market.wpol }, { borrow: 0n }, { amount: 1_000_000n }]) {
      await expect(executor.initiateSpread({ ...plan, ...changes })).to.be.revertedWithCustomError(executor, "InvalidPlan");
    }
    await expect(executor.connect(other).initiateSpread(plan)).to.be.revertedWithCustomError(executor, "OwnableUnauthorizedAccount");
    await expect(executor.initiateSpread({ ...plan, minOut: ethers.MaxUint256 }))
      .to.be.revertedWithCustomError(executor, "InsufficientOutput");
    await expect(executor.initiateSpread({ ...plan, minProfit: ethers.MaxUint256 }))
      .to.be.revertedWithCustomError(executor, "InsufficientProfit");
    expect(await executor.dailyVolumeUsed()).to.equal(0n);
    await executor.pause();
    await expect(executor.initiateSpread(plan)).to.be.revertedWithCustomError(executor, "EnforcedPause");
  });

  it("borrows DAI on QuickSwap and sells it on SushiSwap", async function () {
    const { market, executor, owner } = await localMarket({ spread: "dai", balanced: true });
    const result = await scan(ethers.provider, market, settings({ STRATEGY: "two-pool" }));
    expect(result.plan.source).to.equal(market.quick);
    expect(result.plan.token).to.equal(market.dai);
    await expect(executor.initiateSpread(result.plan, result.tx)).to.emit(executor, "Settled")
      .withArgs(owner.address, result.plan.amount, result.repayment, result.output - result.repayment);
  });

  it("auto sizing keeps every fixed candidate and respects the cap", async function () {
    const { market } = await localMarket();
    const state = await snapshot(ethers.provider, market);
    const fixed = evaluate(state, market, { ...options, sizing: "fixed" }, fees);
    const auto = evaluate(state, market, options, fees);
    expect(auto.kind).to.equal("triangle");
    expect(auto.floorNet).to.be.gt(fixed.floorNet);
    expect(auto.comparison.every(row => row.amount >= 1_000_000n && row.amount <= 10_000_000_000n)).to.equal(true);
    for (const row of fixed.comparison) expect(auto.comparison).to.deep.include(row);
    for (const invalid of [{ SIZE_MODE: "guess" }, { STRATEGY: "anything" }]) {
      expect(() => settings(invalid)).to.throw();
    }
  });
});

describe("Market recording and chronological replay", function () {
  let db, market, state, first;
  beforeEach(async function () {
    db = new Journal(":memory:");
    ({ market } = await localMarket({ balanced: true, spread: "weth" }));
    const block = await ethers.provider.getBlock("latest");
    state = await atHead(ethers.provider, market, block);
    first = evaluate(state, market, options, fees);
    db.save(state, fees, options, first, 1.2, market);
  });
  afterEach(() => db.close());

  it("reopens a file and deterministically replays across multiple database pages", function () {
    const { mkdtempSync, unlinkSync, rmdirSync } = require("node:fs");
    const { tmpdir } = require("node:os");
    const { join } = require("node:path");
    const folder = mkdtempSync(join(tmpdir(), "v3-replay-"));
    const path = join(folder, "test.sqlite");
    let file = new Journal(path);
    try {
      const fixed = settings();
      const quote = evaluate(state, market, fixed, fees);
      for (let i = 0; i < 258; i++) {
        const frame = successor("block-" + i, i);
        frame.block.parentHash = "block-" + (i - 1);
        file.save(frame, fees, fixed, quote, 0);
      }
      file.close();
      file = new Journal(path);
      const a = replay(file.frames(market), market, fixed);
      expect(a).to.include({ blocks: 258, gaps: 0, filled: 257, pending: 1 });
      expect(replay(file.frames(market), market, fixed)).to.deep.equal(a);
    } finally {
      file.close();
      unlinkSync(path);
      rmdirSync(folder);
    }
  });

  function successor(hash, delta = 1) {
    const { number, timestamp } = state.block;
    return { ...state, block: { number: number + delta, parentHash: state.block.hash, timestamp: timestamp + 2, hash } };
  }

  it("deduplicates blocks, replays without lookahead and prices the last signal as pending", function () {
    expect(db.save(state, fees, options, first, 1)).to.equal(false);
    expect(replay(db.frames(market), market, options).pending).to.equal(1);
    db.save(successor("second"), fees, options, first, 2, market);
    expect(db.stats().paper).to.include({ filled: 1, reverted: 0 });
    const summary = replay(db.frames(market), market, options);
    expect(summary).to.deep.equal(replay(db.frames(market), market, options));
    expect(summary).to.include({ signals: 2, filled: 1, pending: 1, reverted: 0 });
    expect(summary.modeledNetUsdc).to.equal(ethers.formatUnits(first.net, 6));
    expect(db.stats()).to.include({ blocks: 2, signals: 2, gaps: 0 });
    db.recordReport(options, summary);
  });

  it("skips gaps and rolls back orphaned descendants", async function () {
    db.save(successor("gap", 2), fees, options, first, 1);
    expect(replay(db.frames(market), market, options)).to.include({ gaps: 1, filled: 0, unpriced: 1 });
    const replacement = successor("new");
    db.save(replacement, fees, options, first, 1);
    expect(db.stats().gaps).to.equal(0);
    const fork = successor("fork");
    const provider = { getBlock: async n => n === fork.block.number ? fork.block : state.block };
    expect(await resumeHeight(provider, db, fork.block)).to.equal(fork.block.number);
    db.save(fork, fees, options, first, 1);
    expect(db.last().hash).to.equal("fork");
    expect(db.stats().blocks).to.equal(2);
  });

  it("charges failed trades and never substitutes another venue on replay", function () {
    const adverse = successor("slippage");
    adverse.pools = new Map(state.pools);
    const key = market.weth + market.usdc;
    adverse.pools.set(key, state.pools.get(key).filter(pool => pool.router !== market.quick));
    expect(fill(first, adverse, market, fees, 0n)).to.deep.equal({ status: "reverted", net: -first.gasBudget });
    expect(fill(first, state, market, fees, 100_000_000_000n).status).to.equal("reverted");
    expect(fill(first, state, market, { baseFeePerGas: fees.gasPrice + 1n }, 0n).status).to.equal("unpriced");
    expect(() => gasInUsdc(state.lender, state.lender[1])).to.throw();
  });

  it("applies canonical Sync events and reconciles against a fresh snapshot", async function () {
    const [owner] = await ethers.getSigners();
    const router = await ethers.getContractAt("IUniswapV2Router01", market.quick);
    await router.swapExactTokensForTokens(1_000_000n, 1, [market.usdc, market.weth],
      owner.address, ethers.MaxUint256);
    const block = await ethers.provider.getBlock("latest");
    const updated = await atHead(ethers.provider, market, block, state);
    const full = await snapshot(ethers.provider, market, block.number);
    expect(updated.pools).to.deep.equal(full.pools);
    expect(updated.pools).not.to.deep.equal(state.pools);
    if (block.number % 32 !== 0) expect(updated.source).to.equal("sync");
    await network.provider.send("evm_mine");
    const gap = await atHead(ethers.provider, market, await ethers.provider.getBlock("latest"), state);
    expect(gap.source).to.equal("snapshot");
  });
});
