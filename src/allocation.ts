/**
 * WAN latency model (S1-05) and allocation (Ch. 3) — S2-05 .. S2-07.
 *
 *  F-06  allocation units: {USERS_r, FRIENDSHIP_r} travel together
 *  F-07  workload derived from the data (reads per origin region, updates per user)
 *  F-08  each unit placed on its lowest-cost site, respecting site capacity
 *  F-09  replicas added with the all-beneficial-sites method
 */
import { Fragmentation } from "./fragmentation";
import { Region, REGIONS, SiteId, SITE_IDS, SITES, siteInfo, UserId, regionOf } from "./model";

// ---------------------------------------------------------------------------
// Latency model
// ---------------------------------------------------------------------------

/** One-way latency in ms between the five geographic regions. */
export const REGION_LATENCY_MS: Record<Region, Record<Region, number>> = {
  NA: { NA: 5, SA: 60, EU: 40, AF: 120, AS: 110 },
  SA: { NA: 60, SA: 5, EU: 100, AF: 170, AS: 160 },
  EU: { NA: 40, SA: 100, EU: 5, AF: 80, AS: 90 },
  AF: { NA: 120, SA: 170, EU: 80, AF: 5, AS: 140 },
  AS: { NA: 110, SA: 160, EU: 90, AF: 140, AS: 5 },
};

/** WAN bandwidth used by the time model: 100 Mbit/s. */
export const BANDWIDTH_BYTES_PER_MS = (100 * 1_000_000) / 8 / 1000; // 12,500 bytes per ms

/** One-way latency between two sites (0 for a site talking to itself). */
export function siteLatency(a: SiteId, b: SiteId): number {
  if (a === b) return 0;
  return REGION_LATENCY_MS[siteInfo(a).location][siteInfo(b).location];
}

/** One-way latency from users in a region to a site. */
export function regionToSiteLatency(r: Region, s: SiteId): number {
  return REGION_LATENCY_MS[r][siteInfo(s).location];
}

/** Simulated time of one request/response message: 2 x latency + bytes / bandwidth. */
export function messageTimeMs(from: SiteId, to: SiteId, bytes: number): number {
  if (from === to) return 0;
  return 2 * siteLatency(from, to) + bytes / BANDWIDTH_BYTES_PER_MS;
}

// ---------------------------------------------------------------------------
// Allocation
// ---------------------------------------------------------------------------

export interface AllocationUnit {
  region: Region;
  fragments: [string, string];
  rows: number;
  users: number;
  edges: number;
}

export interface Workload {
  /** reads[unit][origin]: readsPerFriendship x friendships whose src is in `origin` and dst is in `unit`. */
  reads: Record<Region, Record<Region, number>>;
  /** updates[unit] = users in the unit x updates per user. */
  updates: Record<Region, number>;
  updatesPerUser: number;
  readsPerFriendship: number;
}

export interface ReplicaCandidate {
  region: Region;
  site: SiteId;
  round: number;
  benefit: number;
  cost: number;
  added: boolean;
}

export interface Allocation {
  units: AllocationUnit[];
  workload: Workload;
  /** cost[unit][site] of placing the primary copy there. */
  cost: Record<Region, Record<SiteId, number>>;
  primaries: Record<Region, SiteId>;
  replicas: Record<Region, SiteId[]>;
  candidates: ReplicaCandidate[];
  capacity: Record<SiteId, number>;
  used: Record<SiteId, number>;
}

function emptyByRegion<T>(f: () => T): Record<Region, T> {
  const o = {} as Record<Region, T>;
  for (const r of REGIONS) o[r] = f();
  return o;
}
function emptyBySite<T>(f: () => T): Record<SiteId, T> {
  const o = {} as Record<SiteId, T>;
  for (const s of SITE_IDS) o[s] = f();
  return o;
}

export function buildUnits(frag: Fragmentation): AllocationUnit[] {
  return REGIONS.map((r) => {
    const users = frag.users.get(r)?.length ?? 0;
    const edges = frag.friendships.get(r)?.length ?? 0;
    return { region: r, fragments: [`USERS_${r}`, `FRIENDSHIP_${r}`], rows: users + edges, users, edges };
  });
}

/**
 * F-07: derive the workload from the data. A friends-of-friends query by a user in
 * region o reads the FRIENDSHIP fragment of each of its friends, so unit r is read
 * from origin o once for every edge (src in o, dst in r) each time the query runs.
 * readsPerFriendship = how many suggestion queries each user runs per period.
 */
export function deriveWorkload(frag: Fragmentation, updatesPerUser: number, readsPerFriendship = 2): Workload {
  const reads = emptyByRegion(() => emptyByRegion(() => 0));
  for (const [origin, edges] of frag.friendships) {
    for (const e of edges) reads[regionOf(e.dst)][origin] += readsPerFriendship;
  }
  const updates = emptyByRegion(() => 0);
  for (const r of REGIONS) updates[r] = (frag.users.get(r)?.length ?? 0) * updatesPerUser;
  return { reads, updates, updatesPerUser, readsPerFriendship };
}

/** Cost of hosting unit r at site s = Σ_o (reads_o + updates_o) x latency(o, s). */
export function placementCost(w: Workload, r: Region, s: SiteId): number {
  let c = 0;
  for (const o of REGIONS) {
    const reads = w.reads[r][o];
    const updates = o === r ? w.updates[r] : 0; // updates come from the unit's own users
    c += (reads + updates) * regionToSiteLatency(o, s);
  }
  return c;
}

export interface AllocateOptions {
  updatesPerUser?: number;
  /** Suggestion queries per user per period (default 2). */
  readsPerFriendship?: number;
  /** Fraction of all rows a single site may hold. */
  capacityShare?: number;
}

export function allocate(frag: Fragmentation, opts: AllocateOptions = {}): Allocation {
  const updatesPerUser = opts.updatesPerUser ?? 4;
  const readsPerFriendship = opts.readsPerFriendship ?? 2;
  const capacityShare = opts.capacityShare ?? 0.7;
  if (!Number.isFinite(updatesPerUser) || updatesPerUser < 0) throw new Error(`updates per user must be ≥ 0, got ${updatesPerUser}`);
  if (!Number.isFinite(readsPerFriendship) || readsPerFriendship < 0) throw new Error(`reads per friendship must be ≥ 0, got ${readsPerFriendship}`);
  if (!(capacityShare > 0 && capacityShare <= 1)) throw new Error(`capacity share must be in (0, 1], got ${capacityShare}`);
  const units = buildUnits(frag);
  const workload = deriveWorkload(frag, updatesPerUser, readsPerFriendship);
  const totalRows = units.reduce((a, u) => a + u.rows, 0);
  const capacity = emptyBySite(() => Math.ceil(totalRows * capacityShare));
  for (const s of SITES) s.capacityRows = capacity[s.id];
  const used = emptyBySite(() => 0);

  const cost = emptyByRegion(() => emptyBySite(() => 0));
  for (const u of units) for (const s of SITE_IDS) cost[u.region][s] = placementCost(workload, u.region, s);

  // F-08: biggest units first, each to its cheapest site that still has room.
  const primaries = {} as Record<Region, SiteId>;
  for (const u of [...units].sort((a, b) => b.rows - a.rows)) {
    const options = [...SITE_IDS].sort((a, b) => cost[u.region][a] - cost[u.region][b]);
    const site = options.find((s) => used[s] + u.rows <= capacity[s]);
    if (!site) throw new Error(`no site has capacity for unit ${u.region} (${u.rows} rows)`);
    primaries[u.region] = site;
    used[site] += u.rows;
  }

  // F-09: all-beneficial-sites. Add a replica at site s while
  //   benefit = Σ_o reads_o x (latency to nearest current copy − latency to s)  >
  //   cost    = updates x latency(primary, s)          (propagating each update)
  // Global greedy: each round evaluates every (unit, site) candidate and adds the
  // one with the largest net benefit, until no candidate is beneficial.
  const replicas = emptyByRegion<SiteId[]>(() => []);
  const candidates: ReplicaCandidate[] = [];
  for (let round = 1; ; round++) {
    let best: { cand: ReplicaCandidate; rows: number } | null = null;
    for (const u of units) {
      const r = u.region;
      const copies = [primaries[r], ...replicas[r]];
      for (const s of SITE_IDS) {
        if (copies.includes(s)) continue;
        let benefit = 0;
        for (const o of REGIONS) {
          const nearest = Math.min(...copies.map((c) => regionToSiteLatency(o, c)));
          benefit += workload.reads[r][o] * Math.max(0, nearest - regionToSiteLatency(o, s));
        }
        const c = workload.updates[r] * siteLatency(primaries[r], s);
        const cand: ReplicaCandidate = { region: r, site: s, round, benefit, cost: c, added: false };
        candidates.push(cand);
        const fits = used[s] + u.rows <= capacity[s];
        if (fits && benefit > c && (!best || benefit - c > best.cand.benefit - best.cand.cost)) {
          best = { cand, rows: u.rows };
        }
      }
    }
    if (!best) break;
    best.cand.added = true;
    replicas[best.cand.region].push(best.cand.site);
    used[best.cand.site] += best.rows;
  }

  return { units, workload, cost, primaries, replicas, candidates, capacity, used };
}

/** All sites holding a copy of unit r, primary first. */
export function copiesOf(a: Allocation, r: Region): SiteId[] {
  return [a.primaries[r], ...a.replicas[r]];
}

/** Home site of a user: the site holding the primary copy of the user's unit. */
export function homeSite(a: Allocation, id: UserId): SiteId {
  return a.primaries[regionOf(id)];
}
