/**
 * Strategy comparison shared by the demo, the monitor and the experiments:
 * run the same query under every strategy and check each answer against the reference.
 */
import { Coordinator, QueryResult, referenceFriendsOfFriends, sameAnswer } from "./coordinator";
import { Dataset, regionOf, UserId } from "./model";
import { adjacency } from "./coordinator";
import { Mode, MODES, Objective } from "./query/optimizer";

export interface ComparisonRow {
  strategy: Mode;
  joinWanBytes: number;
  joinEstimatedWanBytes: number;
  joinBytes: number;
  joinEstimatedBytes: number;
  totalWanBytes: number;
  simMs: number;
  messages: number;
  correct: boolean;
  chosen: string;
}

export async function compareStrategies(
  co: Coordinator,
  ds: Dataset,
  seeds: UserId[],
  opts: { objective?: Objective; k?: number; modes?: Mode[] } = {},
): Promise<{ rows: ComparisonRow[]; results: Map<Mode, QueryResult> }> {
  const k = opts.k ?? 10;
  const ref = new Map(seeds.map((s) => [s, referenceFriendsOfFriends(ds, s, k)]));
  const rows: ComparisonRow[] = [];
  const results = new Map<Mode, QueryResult>();
  for (const m of opts.modes ?? MODES) {
    const r = await co.query(seeds, { strategy: m, objective: opts.objective, k });
    results.set(m, r);
    rows.push({
      strategy: m,
      joinWanBytes: r.traffic.joinWanBytes,
      joinEstimatedWanBytes: r.traffic.joinEstimatedWanBytes,
      joinBytes: r.traffic.joinBytes,
      joinEstimatedBytes: r.traffic.joinEstimatedBytes,
      totalWanBytes: r.traffic.wanBytes,
      simMs: r.traffic.simMs,
      messages: r.traffic.messages,
      correct: seeds.every((s) => sameAnswer(r.results[s], ref.get(s)!)),
      chosen: r.plan.fragments.map((p) => `${p.region}:${p.chosen}`).join(" "),
    });
  }
  return { rows, results };
}

/** Deterministic sample of n seed users spread across the id list. */
export function sampleSeeds(ds: Dataset, n: number, offset = 7): UserId[] {
  const step = Math.max(1, Math.floor(ds.users.length / n));
  const out: UserId[] = [];
  for (let i = offset % step; out.length < n && i < ds.users.length; i += step) out.push(ds.users[i].id);
  return out;
}

/**
 * A good demo user: an Africa user (so the AF replica and S1 failover matter) whose
 * friends span at least three regions, so the join touches several remote sites.
 */
export function pickDemoUser(ds: Dataset): UserId {
  const adj = adjacency(ds);
  let best: UserId | null = null;
  let bestScore = -1;
  for (const u of ds.users) {
    if (u.region !== "AF") continue;
    const fr = adj.get(u.id) ?? [];
    if (fr.length < 12 || fr.length > 40) continue;
    const regions = new Set(fr.map(regionOf));
    const remote = fr.filter((f) => regionOf(f) !== "AF").length;
    const score = regions.size * 100 + remote;
    if (score > bestScore) {
      bestScore = score;
      best = u.id;
    }
  }
  return best ?? ds.users[0].id;
}
