// Free and read-only: asks what one request would cost. Reserves nothing and creates nothing.
// Run: node examples/quote.mjs <model-id> '{"prompt":"a lighthouse at dusk"}'
import { SparkRayClient, evaluateQuote } from "@sparkray/sdk";

const [model, inputJson = "{}"] = process.argv.slice(2);
if (!model) throw new Error("usage: node examples/quote.mjs <model-id> [input-json]");

const client = new SparkRayClient();
const quote = await client.quoteTask({ model, input: JSON.parse(inputJson) });
const check = evaluateQuote(quote); // throws SparkRayQuoteUnusableError when there is no usable price

console.log(`Estimated: ${check.amountUsd} USD (${quote.quantity} ${quote.unit})`);
console.log(`Worst case: ${check.worstCaseUsd} USD`);
console.log("This is an estimate, not a locked price. Nothing was created.");
