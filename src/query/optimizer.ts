/**
 * Distributed query optimization (Ch. 5) — S4-04 .. S4-06.
 *
 *  F-19  cost model: request and response bytes per fragment for every join strategy,
 *        estimated from catalog statistics (friend degree = Σdeg² / Σdeg)
 *  F-20  per-fragment plan choice: the cheapest strategy is chosen for each fragment
 *  F-21  optimization objective: total WAN bytes, or response time
 *  F-22  Bloom false-positive rate chosen by cost
 *
 * The five join strategies for  (friend ids) ⋈ FRIENDSHIP_r :
 *   ship-whole  ship the whole fragment to the coordinator
 *   broadcast   send every friend id to every fragment (semijoin without localization)
 *   semijoin    send only the ids that live in this fragment, get back (src, dst)
 *   bloom       send a Bloom filter of those ids instead of the ids themselves
 *   expand      send (seed, friend) pairs; the site joins and aggregates and
 *               returns (seed, suggestion, count) — aggregation push-down
 */
import { BANDWIDTH_BYTES_PER_MS, siteLatency } from "../allocation";
import { BloomFilter } from "../bloom";
import { Region, SiteId } from "../model";
import { FragmentStats } from "../site/server";

export const STRATEGIES = ["ship-whole", "broadcast", "semijoin", "bloom", "expand"] as const;
export type Strategy = (typeof STRATEGIES)[number];
export type Mode = Strategy | "optimizer";
export const MODES: Mode[] = [...STRATEGIES, "optimizer"];
export type Objective = "bytes" | "time";

export function isMode(x: unknown): x is Mode {
  return typeof x === "string" && (MODES as string[]).includes(x);
}

export const BLOOM_FPR_CANDIDATES = [0.0005, 0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.3];

export interface FragmentJob {
  region: Region;
  fragment: string;
  site: SiteId;
  /** JSON size of the id list routed to this fragment. */
  idsJsonBytes: number;
  /** Number of distinct friend ids routed to this fragment. */
  ids: number;
  /** JSON size of the full id list (all fragments) — what broadcast sends. */
  allIdsJsonBytes: number;
  /** (seed, friend) pairs routed to this fragment, and their JSON size. */
  pairs: number;
  pairsJsonBytes: number;
  /** Seeds that have at least one friend in this fragment. */
  seedsHere: number;
}

export interface Estimate {
  strategy: Strategy;
  requestBytes: number;
  responseBytes: number;
  bytes: number;
  wanBytes: number;
  timeMs: number;
  fpr?: number;
}

const FRAG_JSON = (name: string) => `{"fragment":"${name}",`.length; // prefix of every request
const ROWS_ENVELOPE = `{"rows":[]}`.length;

/** Expected rows returned for n ids: n x friend degree (Σdeg² / Σdeg). */
export function friendDegree(st: FragmentStats): number {
  return st.sumDeg > 0 ? st.sumDeg2 / st.sumDeg : 0;
}

export interface BloomChoice {
  fpr: number;
  filterBytes: number;
  falseMatchBytes: number;
  total: number;
  table: Array<{ fpr: number; filterBytes: number; falseMatchBytes: number; total: number }>;
}

/** F-22: try several false-positive rates; keep the one with the fewest filter + false-match bytes. */
export function chooseBloomFpr(ids: number, st: FragmentStats): BloomChoice {
  const avgDeg = st.users ? st.sumDeg / st.users : 0;
  const others = Math.max(0, st.users - ids);
  const table = BLOOM_FPR_CANDIDATES.map((fpr) => {
    const filterBytes = BloomFilter.wireBytes(ids, fpr);
    const falseMatchBytes = fpr * others * avgDeg * st.avgRowBytes;
    return { fpr, filterBytes, falseMatchBytes, total: filterBytes + falseMatchBytes };
  });
  const best = table.reduce((a, b) => (b.total < a.total ? b : a));
  return { ...best, table };
}

export function estimate(strategy: Strategy, job: FragmentJob, st: FragmentStats, from: SiteId): Estimate {
  const prefix = FRAG_JSON(job.fragment);
  const dbar = friendDegree(st);
  const matchRows = job.ids * dbar;
  let req = 0;
  let res = 0;
  let fpr: number | undefined;
  switch (strategy) {
    case "ship-whole":
      req = prefix + 1;
      res = ROWS_ENVELOPE + st.edges * st.avgScanRowBytes;
      break;
    case "broadcast":
      req = prefix + `"ids":}`.length + job.allIdsJsonBytes;
      res = ROWS_ENVELOPE + matchRows * st.avgRowBytes;
      break;
    case "semijoin":
      req = prefix + `"ids":}`.length + job.idsJsonBytes;
      res = ROWS_ENVELOPE + matchRows * st.avgRowBytes;
      break;
    case "bloom": {
      const c = chooseBloomFpr(job.ids, st);
      fpr = c.fpr;
      const { m, k } = BloomFilter.params(job.ids, c.fpr);
      req = prefix + `"bloom":{"m":${m},"k":${k},"bits":""}}`.length + c.filterBytes;
      res = ROWS_ENVELOPE + matchRows * st.avgRowBytes + c.falseMatchBytes;
      break;
    }
    case "expand": {
      // Duplicates only arise among friends of the same seed, and grow with how many
      // of them land here: scale the sampled factor by friends-per-seed in this fragment.
      const paths = job.pairs * dbar;
      const perSeed = job.seedsHere ? job.pairs / job.seedsHere : 0;
      const dup = 1 + (Math.max(1, st.dupFactor) - 1) * Math.min(1, Math.max(0, perSeed - 1) / Math.max(1, st.dupSampleSize - 1));
      const triples = paths / dup;
      req = prefix + `"pairs":}`.length + job.pairsJsonBytes;
      res = ROWS_ENVELOPE + triples * (st.avgRowBytes + 2);
      break;
    }
  }
  const bytes = req + res;
  const local = from === job.site;
  return {
    strategy,
    requestBytes: Math.round(req),
    responseBytes: Math.round(res),
    bytes: Math.round(bytes),
    wanBytes: local ? 0 : Math.round(bytes),
    timeMs: local ? 0 : 2 * siteLatency(from, job.site) + bytes / BANDWIDTH_BYTES_PER_MS,
    fpr,
  };
}

export function estimateAll(job: FragmentJob, st: FragmentStats, from: SiteId): Record<Strategy, Estimate> {
  const out = {} as Record<Strategy, Estimate>;
  for (const s of STRATEGIES) out[s] = estimate(s, job, st, from);
  return out;
}

/**
 * F-20/F-21: pick the cheapest strategy for one fragment. Broadcast is never better
 * than the localized semijoin, so it is only used when explicitly requested.
 * A local fragment costs 0 WAN bytes under every strategy; ties go to the fewest bytes moved.
 */
export function choose(est: Record<Strategy, Estimate>, objective: Objective): Strategy {
  const cands = STRATEGIES.filter((s) => s !== "broadcast");
  const key = (e: Estimate) => (objective === "bytes" ? [e.wanBytes, e.bytes] : [e.timeMs, e.bytes]);
  return cands.reduce((best, s) => {
    const a = key(est[s]);
    const b = key(est[best]);
    return a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]) ? s : best;
  });
}
