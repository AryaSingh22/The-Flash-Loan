const { existsSync, statSync } = require("node:fs");
const { join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { Contract, ContractFactory, JsonRpcProvider, Wallet, getAddress, parseUnits } = require("ethers");
const { polygon, constructorArgs, settings, scan, report, execute } = require("./strategy");

function required(name) {
  if (!process.env[name]?.trim()) throw Error(`Set ${name} in the root .env or your shell`);
  return process.env[name].trim();
}

function signer(provider) {
  const key = required("POLYGON_PRIVATE_KEY");
  if (!/^(0x)?[a-fA-F0-9]{64}$/.test(key)) throw Error("Invalid POLYGON_PRIVATE_KEY");
  return new Wallet(key, provider);
}

// Deployment always compiles. For an existing deployment only the ABI is needed.
async function executorArtifact() {
  const source = "contracts/FlashLoanPolygon.sol";
  const file = join(__dirname, "..", "artifacts", source, "FlashLoanPolygon.json");
  if (!existsSync(file) || statSync(file).mtimeMs < statSync(join(__dirname, "..", source)).mtimeMs) {
    await require("hardhat").run("compile");
  }
  return require(file);
}

async function verifyExecutor(executor, wallet) {
  const { usdc, weth, dai, quick, sushi, feed, pairs } = polygon;
  const expected = { usdc, weth, dai, quick, sushi, feed, lender: pairs.lender, owner: wallet.address, paused: false };
  await Promise.all(Object.entries(expected).map(async ([field, value]) => {
    if (await executor[field]() !== value) throw Error(`Unexpected executor setting: ${field}`);
  }));
}

async function watch(provider, options) {
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  let lastBlock;
  while (!controller.signal.aborted) {
    const start = performance.now();
    try {
      const result = await scan(provider, polygon, options);
      if (result.block !== lastBlock) {
        report(result, polygon);
        lastBlock = result.block;
      }
    } catch (error) {
      console.error("Scan failed:", error.shortMessage || error.message);
    }
    const remaining = Math.max(0, 5000 - (performance.now() - start));
    await delay(remaining, undefined, { signal: controller.signal }).catch(error => {
      if (error.name !== "AbortError") throw error;
    });
  }
}

async function main(mode) {
  if (existsSync(".env")) process.loadEnvFile();
  if (!["scan", "watch", "deploy", "execute"].includes(mode)) throw Error("Unknown command");
  if (["deploy", "execute"].includes(mode) && process.env.ALLOW_POLYGON_TX !== "yes") {
    throw Error("Polygon transactions disabled");
  }
  const rpc = required("POLYGON_RPC_URL");
  if (!rpc.startsWith("https://")) throw Error("POLYGON_RPC_URL must use HTTPS");
  const provider = new JsonRpcProvider(rpc, 137);
  try {
    if ((await provider.getNetwork()).chainId !== 137n) throw Error("Expected Polygon (chain 137)");
    if (mode === "scan") return report(await scan(provider, polygon, settings(process.env)), polygon);
    if (mode === "watch") return await watch(provider, settings(process.env));

    const wallet = signer(provider);
    const artifact = await executorArtifact();
    const feeCap = parseUnits(required("MAX_GAS_GWEI"), "gwei");
    if (feeCap <= 0n) throw Error("MAX_GAS_GWEI must be positive");
    if (mode === "deploy") {
      const factory = new ContractFactory(artifact.abi, artifact.bytecode, wallet);
      const fees = await provider.getFeeData();
      if (!fees.maxFeePerGas || fees.maxFeePerGas > feeCap || fees.maxPriorityFeePerGas == null) {
        throw Error("Missing fees or gas price above MAX_GAS_GWEI");
      }
      const contract = await factory.deploy(...constructorArgs(polygon), {
        maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
      });
      console.log("Deployment submitted", contract.deploymentTransaction().hash);
      await contract.waitForDeployment();
      await verifyExecutor(contract, wallet);
      console.log("FLASH_LOAN_ADDRESS=" + contract.target);
      return;
    }

    const executor = new Contract(getAddress(required("FLASH_LOAN_ADDRESS")), artifact.abi, wallet);
    const [result] = await Promise.all([
      scan(provider, polygon, settings(process.env)),
      verifyExecutor(executor, wallet),
    ]);
    report(result, polygon);
    if (!result.eligible) return;
    if ((result.tx.maxFeePerGas ?? result.tx.gasPrice) > feeCap) throw Error("Above MAX_GAS_GWEI");
    await execute(executor, result);
  } finally {
    provider.destroy();
  }
}

main(process.argv[2]).catch(error => {
  console.error(error.shortMessage || error.message);
  process.exitCode = 1;
});
