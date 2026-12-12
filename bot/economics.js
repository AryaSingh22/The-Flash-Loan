const { gasInUsdc } = require("./pools");

const gasLimit = 1_200_000n;
// Initial local fixture measurements in RESULTS.md. These are research
// assumptions. They never lower the transaction budget used by the executor.
const units = { "two-pool": 277796n, triangle: 452026n };

function effectivePrice(fees) {
  const cap = fees.maxFeePerGas ?? fees.gasPrice;
  if (fees.baseFeePerGas == null || fees.maxPriorityFeePerGas == null) return cap;
  const bid = fees.baseFeePerGas + fees.maxPriorityFeePerGas;
  return bid < cap ? bid : cap;
}

function costs(lender, fees, estimate) {
  const forecastWei = effectivePrice(fees) * estimate;
  const ceilingWei = (fees.maxFeePerGas ?? fees.gasPrice) * gasLimit;
  return { estimate, forecastWei, ceilingWei, forecastUsdc: gasInUsdc(lender, forecastWei),
    ceilingUsdc: gasInUsdc(lender, ceilingWei), withinLimit: estimate <= gasLimit };
}

module.exports = { effectivePrice, costs, gasLimit, units };
