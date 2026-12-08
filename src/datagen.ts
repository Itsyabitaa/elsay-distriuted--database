/**
 * Seeded synthetic social graph generator (S1-03, F-27, NF-09).
 *
 * - Deterministic: same seed and size give byte-identical data.
 * - Heavy-tailed degrees: every user gets a Pareto-distributed weight and
 *   endpoints are drawn proportionally to weight (Chung-Lu style).
 * - Communities: each region is split into communities; most in-region
 *   edges stay inside a community, which creates mutual friends.
 * - About 82% of friendships stay inside a region; cross-region edges follow
 *   a regional affinity matrix (e.g. strong Africa-Europe ties).
 * - Every friendship is stored both ways; no self loops or duplicates.
 */
import { Dataset, Friendship, makeUserId, Region, REGIONS, User, UserId } from "./model";

/** mulberry32: small, fast, seeded PRNG. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface GenOptions {
  users: number;
  seed: number;
  /** FRIENDSHIP rows per user (both directions counted). 13.65 → 20k users ≈ 273k rows. */
  rowsPerUser?: number;
  /** Probability that a friendship stays inside the region. */
  inRegion?: number;
  /** Probability that an in-region friendship stays inside the community. */
  inCommunity?: number;
}

export const REGION_SHARE: Record<Region, number> = {
  NA: 0.22,
  SA: 0.12,
  EU: 0.24,
  AF: 0.14,
  AS: 0.28,
};

/** Where cross-region friendships go, per source region (rows sum to 1). */
export const CROSS_AFFINITY: Record<Region, Record<Region, number>> = {
  NA: { NA: 0, SA: 0.3, EU: 0.35, AF: 0.1, AS: 0.25 },
  SA: { NA: 0.5, SA: 0, EU: 0.3, AF: 0.1, AS: 0.1 },
  EU: { NA: 0.3, SA: 0.1, EU: 0, AF: 0.35, AS: 0.25 },
  AF: { NA: 0.1, SA: 0.05, EU: 0.7, AF: 0, AS: 0.15 },
  AS: { NA: 0.35, SA: 0.05, EU: 0.35, AF: 0.25, AS: 0 },
};

const SYLLABLES = [
  "ka", "lo", "mi", "ra", "ze", "an", "to", "su", "ne", "li", "da", "vo", "ri", "ma", "ko",
  "el", "ya", "no", "bi", "sa", "fe", "ju", "ta", "ni", "or", "pe", "ha", "di", "us", "wa",
];

function makeName(r: () => number): string {
  const part = (n: number) => {
    let s = "";
    for (let i = 0; i < n; i++) s += SYLLABLES[Math.floor(r() * SYLLABLES.length)];
    return s[0].toUpperCase() + s.slice(1);
  };
  return `${part(2 + Math.floor(r() * 2))} ${part(2 + Math.floor(r() * 2))}`;
}

/** Weighted sampler over a list of indices using a cumulative array and binary search. */
class WeightedPicker {
  private cum: Float64Array;
  constructor(private items: number[], weights: Float64Array) {
    this.cum = new Float64Array(items.length);
    let acc = 0;
    for (let i = 0; i < items.length; i++) {
      acc += weights[items[i]];
      this.cum[i] = acc;
    }
  }
  get size(): number {
    return this.items.length;
  }
  pick(r: () => number): number {
    const total = this.cum[this.cum.length - 1];
    const x = r() * total;
    let lo = 0;
    let hi = this.cum.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.cum[mid] < x) lo = mid + 1;
      else hi = mid;
    }
    return this.items[lo];
  }
}

function pickFrom(dist: Record<Region, number>, r: () => number): Region {
  let x = r();
  for (const reg of REGIONS) {
    x -= dist[reg];
    if (x <= 0) return reg;
  }
  return REGIONS[REGIONS.length - 1];
}

export function generate(opts: GenOptions): Dataset {
  const n = opts.users;
  if (!Number.isInteger(n) || n < 50) throw new Error("need at least 50 users");
  const rowsPerUser = opts.rowsPerUser ?? 13.65;
  const inRegion = opts.inRegion ?? 0.82;
  const inCommunity = opts.inCommunity ?? 0.7;
  const r = rng(opts.seed);

  // ---- users -------------------------------------------------------------
  const users: User[] = [];
  const regionOfIdx: Region[] = [];
  const counts: Record<Region, number> = { NA: 0, SA: 0, EU: 0, AF: 0, AS: 0 };
  let assigned = 0;
  REGIONS.forEach((reg, i) => {
    counts[reg] = i === REGIONS.length - 1 ? n - assigned : Math.round(n * REGION_SHARE[reg]);
    assigned += counts[reg];
  });
  for (const reg of REGIONS) {
    for (let k = 0; k < counts[reg]; k++) {
      users.push({ id: makeUserId(reg, k), name: makeName(r), region: reg, joined: 2008 + Math.floor(r() * 17) });
      regionOfIdx.push(reg);
    }
  }

  // Pareto weights (tail index 1.1), capped so that one user cannot dominate.
  const weights = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const w = Math.pow(1 - r(), -1 / 1.1); // Pareto with x_min = 1, tail index 1.1 on weight
    weights[i] = Math.min(w, 80);
  }

  // Communities of 40..200 users inside each region.
  const community = new Int32Array(n);
  const communityMembers: number[][] = [];
  const regionMembers: Record<Region, number[]> = { NA: [], SA: [], EU: [], AF: [], AS: [] };
  let idx = 0;
  for (const reg of REGIONS) {
    let left = counts[reg];
    while (left > 0) {
      const size = Math.min(left, 40 + Math.floor(r() * 161));
      const members: number[] = [];
      for (let k = 0; k < size; k++) {
        community[idx] = communityMembers.length;
        members.push(idx);
        regionMembers[reg].push(idx);
        idx++;
      }
      communityMembers.push(members);
      left -= size;
    }
  }

  const all = new WeightedPicker(
    users.map((_, i) => i),
    weights,
  );
  const regionPickers = {} as Record<Region, WeightedPicker>;
  for (const reg of REGIONS) regionPickers[reg] = new WeightedPicker(regionMembers[reg], weights);
  const communityPickers = communityMembers.map((m) => new WeightedPicker(m, weights));

  // ---- friendships --------------------------------------------------------
  // Separate quotas keep the in-region share exact even though duplicate
  // rejection hits dense communities harder than cross-region draws.
  const targetPairs = Math.round((n * rowsPerUser) / 2);
  const inQuota = Math.round(targetPairs * inRegion);
  const crossQuota = targetPairs - inQuota;
  const seen = new Set<number>();
  const pairs: Array<[number, number]> = [];
  let inCount = 0;
  let crossCount = 0;
  let guard = 0;
  while (pairs.length < targetPairs) {
    if (++guard > targetPairs * 50) throw new Error("graph generation did not converge");
    const a = all.pick(r);
    const ra = regionOfIdx[a];
    const wantIn = crossCount >= crossQuota || (inCount < inQuota && r() < inRegion);
    let b: number;
    if (wantIn) {
      const cp = communityPickers[community[a]];
      b = r() < inCommunity && cp.size > 1 ? cp.pick(r) : regionPickers[ra].pick(r);
    } else {
      const rb = pickFrom(CROSS_AFFINITY[ra], r);
      if (regionPickers[rb].size === 0) continue;
      b = regionPickers[rb].pick(r);
    }
    if (a === b) continue;
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    const key = lo * n + hi;
    if (seen.has(key)) continue;
    seen.add(key);
    pairs.push([lo, hi]);
    if (wantIn) inCount++;
    else crossCount++;
  }

  const friendships: Friendship[] = [];
  for (const [a, b] of pairs) {
    const since = Math.max(users[a].joined, users[b].joined) + Math.floor(r() * 3);
    friendships.push({ src: users[a].id, dst: users[b].id, since });
    friendships.push({ src: users[b].id, dst: users[a].id, since });
  }
  return { users, friendships, seed: opts.seed };
}

export interface GraphStats {
  users: number;
  friendships: number;
  avgDegree: number;
  maxDegree: number;
  medianDegree: number;
  p99Degree: number;
  inRegionShare: number;
  perRegion: Record<Region, { users: number; rows: number }>;
  clustering: number;
}

export function graphStats(ds: Dataset): GraphStats {
  const deg = new Map<UserId, number>();
  const adj = new Map<UserId, Set<UserId>>();
  const regionById = new Map<UserId, Region>();
  for (const u of ds.users) {
    deg.set(u.id, 0);
    adj.set(u.id, new Set());
    regionById.set(u.id, u.region);
  }
  let inReg = 0;
  const perRegion = {} as Record<Region, { users: number; rows: number }>;
  for (const reg of REGIONS) perRegion[reg] = { users: 0, rows: 0 };
  for (const u of ds.users) perRegion[u.region].users++;
  for (const f of ds.friendships) {
    deg.set(f.src, (deg.get(f.src) ?? 0) + 1);
    adj.get(f.src)?.add(f.dst);
    const rs = regionById.get(f.src) as Region;
    perRegion[rs].rows++;
    if (rs === regionById.get(f.dst)) inReg++;
  }
  const degrees = [...deg.values()].sort((a, b) => a - b);
  // Sampled local clustering coefficient (shows community structure).
  const r = rng(ds.seed ^ 0x5eed);
  let cc = 0;
  let samples = 0;
  for (let i = 0; i < 300; i++) {
    const u = ds.users[Math.floor(r() * ds.users.length)];
    const nb = [...(adj.get(u.id) ?? [])];
    if (nb.length < 2) continue;
    let links = 0;
    for (let x = 0; x < nb.length; x++)
      for (let y = x + 1; y < nb.length; y++) if (adj.get(nb[x])?.has(nb[y])) links++;
    cc += (2 * links) / (nb.length * (nb.length - 1));
    samples++;
  }
  return {
    users: ds.users.length,
    friendships: ds.friendships.length,
    avgDegree: ds.friendships.length / ds.users.length,
    maxDegree: degrees[degrees.length - 1],
    medianDegree: degrees[Math.floor(degrees.length / 2)],
    p99Degree: degrees[Math.floor(degrees.length * 0.99)],
    inRegionShare: inReg / ds.friendships.length,
    perRegion,
    clustering: samples ? cc / samples : 0,
  };
}
