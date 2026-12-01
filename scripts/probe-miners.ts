import * as dotenv from "dotenv";
import { MongoClient, type Db } from "mongodb";
import { createTelegraphClient } from "@half-life/telegraph";
import { parseProbeArgs, formatProbeResults, runProbe } from "../apps/worker/src/probe.js";

dotenv.config();

async function main() {
  const { intent, miners, buy } = parseProbeArgs(process.argv.slice(2));
  const client = createTelegraphClient();

  let db: Db | undefined;
  let mongoClient: MongoClient | undefined;
  if (buy) {
    const mongoUri = process.env.MONGODB_URI_WORKER || process.env.MONGODB_URI_WEB;
    if (mongoUri) {
      mongoClient = new MongoClient(mongoUri);
      await mongoClient.connect();
      db = mongoClient.db(process.env.DB_NAME || "halflife");
    }
  }

  try {
    const outcome = await runProbe({ intent, miners, buy, client, db });
    console.log(formatProbeResults(outcome.results, buy));
    if (outcome.evidencePath) {
      console.log(`Evidence written to ${outcome.evidencePath}`);
    }
  } finally {
    if (mongoClient) {
      await mongoClient.close();
    }
  }
}

main().catch((err) => {
  console.error("Probe failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
