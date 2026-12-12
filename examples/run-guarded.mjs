// PAID. Quotes first, refuses anything above --max-cost, then creates the task and waits for it.
// Without --yes it only quotes. Run:
//   node examples/run-guarded.mjs <model-id> '<input-json>' --max-cost 0.50 --yes
import {
  SparkRayClient,
  SparkRayPriceChangedError,
  SparkRayTaskFailedError,
  SparkRayWaitTimeoutError,
  collectOutputFiles,
  evaluateQuote,
} from "@sparkray/sdk";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const [model, inputJson = "{}"] = args.filter((arg, i) => !arg.startsWith("--") && args[i - 1] !== "--max-cost");
const maxCostUsd = option("--max-cost");
if (!model || !maxCostUsd) {
  throw new Error("usage: node examples/run-guarded.mjs <model-id> [input-json] --max-cost <usd> [--yes]");
}
const request = { model, input: JSON.parse(inputJson) };
const client = new SparkRayClient();

if (!flag("--yes")) {
  const check = evaluateQuote(await client.quoteTask(request), { maxCostUsd });
  console.log(`Would reserve ${check.amountUsd} USD (worst case ${check.worstCaseUsd}). Add --yes to run it.`);
  process.exit(0);
}

try {
  const task = await client.run(request, {
    maxCostUsd, // quote first; refuse if the worst case is above this
    onAccepted: (accepted) => console.log(`Accepted ${accepted.taskId} (key ${accepted.idempotencyKey})`),
  });
  console.log(`${task.taskId} ${task.state}; cost ${task.cost} USD${task.settled ? "" : " (reserved, not settled yet)"}`);
  for (const file of collectOutputFiles(task.output)) console.log(`  output ${file.key ?? ""} ${file.mime ?? ""}`);
} catch (error) {
  if (error instanceof SparkRayWaitTimeoutError) {
    console.error(`${error.taskId} is still running. Resume with client.waitForTask(); do not resubmit.`);
  } else if (error instanceof SparkRayTaskFailedError) {
    console.error(`${error.taskId} ended ${error.state}: ${error.errorCode ?? ""} ${error.errorMessage ?? ""}`);
  } else if (error instanceof SparkRayPriceChangedError) {
    console.error("The price went up after the quote. Nothing was created; quote again before retrying.");
  } else {
    throw error; // includes SparkRayBudgetExceededError and SparkRayQuoteUnusableError: nothing was created
  }
  process.exitCode = 1;
}
