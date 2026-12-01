import type { Db } from "mongodb";
import { mergeIntents, parseSamplerIntents } from "@half-life/shared";

/**
 * Returns the union of configured SAMPLER_INTENTS (or DEFAULT_SAMPLER_INTENTS)
 * and distinct live intents recorded in atlas_samples.
 */
export async function getActiveAtlasIntents(
  db: Db,
  samplerIntentsEnv: string | undefined = process.env.SAMPLER_INTENTS
): Promise<string[]> {
  const configured = parseSamplerIntents(samplerIntentsEnv);
  try {
    const col = db.collection("atlas_samples") as any;
    let rawDistinct: unknown[] = [];
    if (typeof col.aggregate === "function") {
      const docs = await col
        .aggregate([
          { $match: { source: "live" } },
          { $group: { _id: "$intent" } },
        ])
        .toArray();
      rawDistinct = Array.isArray(docs) ? docs.map((d: any) => d?._id) : [];
    } else if (typeof col.distinct === "function") {
      // Fallback for minimal mock DBs that only implement distinct()
      rawDistinct = await col.distinct("intent", { source: "live" });
    }
    const dbIntents = Array.isArray(rawDistinct)
      ? rawDistinct.filter((v): v is string => typeof v === "string")
      : [];
    return mergeIntents(configured, dbIntents);
  } catch (err) {
    console.warn("[Atlas] Failed to query active intents; using configured defaults:", err);
    return configured;
  }
}
