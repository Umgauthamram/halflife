import { z } from "zod";
import type { Miner } from "./types.js";

export const MinerOverrideRuleSchema = z.object({
  prefer: z.array(z.string()).optional(),
  exclude: z.array(z.string()).optional(),
});

export type MinerOverrideRule = z.infer<typeof MinerOverrideRuleSchema>;

export const MinerOverridesMapSchema = z.record(z.string(), MinerOverrideRuleSchema);

export type MinerOverridesMap = z.infer<typeof MinerOverridesMapSchema>;

export function parseSamplerMinerOverrides(raw?: string): MinerOverridesMap {
  if (!raw || !raw.trim()) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Invalid SAMPLER_MINER_OVERRIDES JSON: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      "Invalid SAMPLER_MINER_OVERRIDES: expected a JSON object keyed by intent name."
    );
  }

  const res = MinerOverridesMapSchema.safeParse(parsed);
  if (!res.success) {
    throw new Error(
      `Invalid SAMPLER_MINER_OVERRIDES schema: ${res.error.issues
        .map((i) => `${i.path.join(".") || "root"}: ${i.message}`)
        .join("; ")}`
    );
  }

  return res.data;
}

export type CooldownInput =
  | Set<string>
  | Map<string, number>
  | ReadonlyArray<string>
  | undefined;

function isMinerInCooldown(
  minerId: string,
  cooldown: CooldownInput,
  intent: string | undefined,
  nowMs: number
): boolean {
  if (!cooldown) return false;
  const keys = intent ? [`${intent}:${minerId}`, minerId] : [minerId];

  if (cooldown instanceof Set) {
    return keys.some((k) => cooldown.has(k));
  }
  if (Array.isArray(cooldown)) {
    return keys.some((k) => cooldown.includes(k));
  }
  if (cooldown instanceof Map) {
    for (const k of keys) {
      const until = cooldown.get(k);
      if (typeof until === "number") {
        if (until > nowMs) return true;
        cooldown.delete(k);
      }
    }
    return false;
  }
  return false;
}

function resolveOverrideRule(
  overrides: MinerOverrideRule | MinerOverridesMap | undefined,
  intent?: string
): MinerOverrideRule {
  if (!overrides) return {};
  if (intent && typeof overrides === "object" && intent in overrides) {
    const candidate = (overrides as MinerOverridesMap)[intent];
    if (candidate && typeof candidate === "object") {
      return candidate;
    }
  }
  const maybeRule = overrides as MinerOverrideRule;
  if (Array.isArray(maybeRule.prefer) || Array.isArray(maybeRule.exclude)) {
    return maybeRule;
  }
  return {};
}

/**
 * Filters and orders miners for sampling:
 * 1. Drops miners with `compatible === false`, in `exclude`, or in active `cooldown`.
 * 2. Orders `prefer` (in exact prefer order, if present), then `mapping === "code"`,
 *    then everything else, preserving the node's original order inside each group.
 */
export function orderMinersForSampling(
  miners: Miner[],
  overrides?: MinerOverrideRule | MinerOverridesMap,
  cooldown?: CooldownInput,
  intent?: string,
  nowMs: number = Date.now()
): Miner[] {
  const rule = resolveOverrideRule(overrides, intent);
  const excludeSet = new Set(rule.exclude ?? []);
  const preferList = rule.prefer ?? [];

  const eligible = miners.filter((m) => {
    if (m.compatible === false) return false;
    if (excludeSet.has(m.id)) return false;
    if (isMinerInCooldown(m.id, cooldown, intent, nowMs)) return false;
    return true;
  });

  const byId = new Map<string, Miner>();
  for (const m of eligible) {
    if (!byId.has(m.id)) {
      byId.set(m.id, m);
    }
  }

  const preferred: Miner[] = [];
  const preferredIds = new Set<string>();
  for (const id of preferList) {
    const miner = byId.get(id);
    if (miner && !preferredIds.has(id)) {
      preferred.push(miner);
      preferredIds.add(id);
    }
  }

  const codeMapped: Miner[] = [];
  const others: Miner[] = [];
  for (const m of eligible) {
    if (preferredIds.has(m.id)) continue;
    if (m.mapping === "code") {
      codeMapped.push(m);
    } else {
      others.push(m);
    }
  }

  return [...preferred, ...codeMapped, ...others];
}
