// Receives SparkRay webhooks and verifies them against the raw body.
// Run: SPARKRAY_WEBHOOK_SECRET=... PORT=3000 node examples/webhook-server.mjs
import { createServer } from "node:http";
import { SparkRayWebhookVerificationError, verifyWebhookRequest } from "@sparkray/sdk/webhooks";

const secret = process.env.SPARKRAY_WEBHOOK_SECRET;
if (!secret) throw new Error("set SPARKRAY_WEBHOOK_SECRET");
const seen = new Set(); // use a durable store in production

const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  try {
    const { event, deliveryId } = verifyWebhookRequest({ headers: req.headers, rawBody: Buffer.concat(chunks), secret });
    res.writeHead(204).end(); // answer fast
    if (deliveryId && seen.has(deliveryId)) return; // a redelivery
    if (deliveryId) seen.add(deliveryId);
    if (event.event === "webhook.test") console.log("test event received");
    else if (event.event === "billing.low_balance") console.log(`balance is ${event.balanceUsd} USD`);
    else if (event.event === "budget.threshold") console.log(`${event.threshold}% of a ${event.period} cap is used`);
    else console.log(`${event.event} ${event.taskId} ${event.state}`); // then re-read GET /v1/tasks/{id}
  } catch (error) {
    if (res.headersSent) throw error;
    const reason = error instanceof SparkRayWebhookVerificationError ? error.reason : "unexpected error";
    console.log(`rejected: ${reason}`);
    res.writeHead(error instanceof SparkRayWebhookVerificationError ? 400 : 500).end();
  }
});
server.listen(Number(process.env.PORT ?? 3000), "127.0.0.1", () => {
  console.log(`listening on http://127.0.0.1:${server.address().port}`);
});
