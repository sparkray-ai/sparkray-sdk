// Free and read-only: lists the model IDs your key can see. Needs no key permission and creates nothing.
// Run: node examples/check-connection.mjs
import { SparkRayClient } from "@sparkray/sdk";

const client = new SparkRayClient(); // reads SPARKRAY_API_KEY
const models = await client.listModelIds();

console.log(`Connected. ${models.data.length} models are available to this key.`);
for (const model of models.data.slice(0, 10)) console.log(`  ${model.id}`);
