/**
 * Query coordinator (S1-06, S3-08, S4-03, S4-07, S5-03).
 *
 * referenceFriendsOfFriends  centralized oracle used by the tests (NF-01)
 * Coordinator.query          distributed friends-of-friends, three phases (F-24):
 *    1. seed lookup      friends of each seed, from the seed's own fragment only
 *    2. join             friends' friend lists, using the chosen join strategy per fragment
 *    3. profile fetch    names of the top-k suggestions
 * N seeds are batched: one message per fragment per phase, not one per user (F-25).
 * If a site does not answer, it is marked down and the next copy is used (F-36).
 */
import { Catalog, FragmentUnavailableError } from "./catalog";
import { friendFragmentName, userFragmentName } from "./fragmentation";
import { Dataset, Region, REGIONS, regionOf, SiteId, UserId } from "./model";
import { Message, NetClient, PhaseRecord, SiteUnavailableError } from "./net/client";
import { BloomFilter } from "./bloom";
import { friendsOfFriendsTree, render } from "./query/algebra";
import { Elimination, localize, routeByRegion, runtimeReduce, staticReduce, annotateSites } from "./query/localizer";
import { choose, Estimate, estimateAll, FragmentJob, Mode, Objective, Strategy } from "./query/optimizer";

export interface Suggestion {
  id: UserId;
  name?: string;
  mutual: number;
}

// ---------------------------------------------------------------------------
// Centralized reference (the test oracle)
// ---------------------------------------------------------------------------

const adjCache = new WeakMap<Dataset, Map<UserId, UserId[]>>();

export function adjacency(ds: Dataset): Map<UserId, UserId[]> {
  let adj = adjCache.get(ds);
  if (!adj) {
    adj = new Map();
    for (const u of ds.users) adj.set(u.id, []);
    for (const f of ds.friendships) adj.get(f.src)!.push(f.dst);
    adjCache.set(ds, adj);
  }
  return adj;
}

/** Rank by mutual friends (desc), then id (asc). */
export function rank(counts: Map<UserId, number>, k: number): Suggestion[] {
  return [...counts]
    .map(([id, mutual]) => ({ id, mutual }))
    .sort((a, b) => b.mutual - a.mutual || a.id - b.id)
    .slice(0, k);
}

/** Friends-of-friends of `seed`, excluding the seed and its direct friends, with mutual-friend counts. */
export function referenceFriendsOfFriends(ds: Dataset, seed: UserId, k = 10): Suggestion[] {
  const adj = adjacency(ds);
  const friends = adj.get(seed);
  if (!friends) throw new Error(`unknown user ${seed}`);
  const direct = new Set(friends);
  const counts = new Map<UserId, number>();
  for (const f of friends) {
    for (const s of adj.get(f) ?? []) {
      if (s === seed || direct.has(s)) continue;
      counts.set(s, (counts.get(s) ?? 0) + 1);
    }
  }
  return rank(counts, k);
}

export function sameAnswer(a: Suggestion[], b: Suggestion[]): boolean {
  return a.length === b.length && a.every((x, i) => x.id === b[i].id && x.mutual === b[i].mutual);
}

// ---------------------------------------------------------------------------
// Distributed coordinator
// ---------------------------------------------------------------------------

export interface QueryOptions {
  strategy?: Mode;
  objective?: Objective;
  k?: number;
  /** Override the coordinator site (default: home site of the first seed). */
  coordinator?: SiteId;
}

export interface FragmentPlan {
  fragment: string;
  region: Region;
  site: SiteId;
  ids: number;
  pairs: number;
  estimates: Record<Strategy, Estimate>;
  chosen: Strategy;
  measuredBytes: number;
  measuredWanBytes: number;
  falseMatches: number;
}

export interface QueryResult {
  seeds: UserId[];
  strategy: Mode;
  objective: Objective;
  k: number;
  coordinator: SiteId;
  homeSites: Record<string, SiteId>;
  results: Record<string, Suggestion[]>;
  plan: {
    globalTree: string;
    localizedTree: string;
    reducedTree: string;
    finalTree: string;
    eliminated: Elimination[];
    fragments: FragmentPlan[];
  };
  phases: PhaseRecord[];
  messages: Message[];
  traffic: {
    wanBytes: number;
    joinWanBytes: number;
    joinBytes: number;
    joinEstimatedWanBytes: number;
    joinEstimatedBytes: number;
    simMs: number;
    messages: number;
  };
  failovers: string[];
  wallMs: number;
}

type EdgeRow = [number, number];
type TripleRow = [number, number, number];

export class Coordinator {
  constructor(private catalog: Catalog, private newClient: () => NetClient) {}

  /** Call the nearest live copy of unit r; on a dead site, mark it down and try the next copy. */
  private async callUnit<T>(
    net: NetClient,
    r: Region,
    from: SiteId,
    endpoint: string,
    body: Record<string, unknown>,
    failovers: string[],
    preferred?: SiteId,
  ): Promise<{ site: SiteId; res: T }> {
    const tried: SiteId[] = [];
    for (;;) {
      const site =
        preferred && !tried.includes(preferred) && this.catalog.isUp(preferred)
          ? preferred
          : this.catalog.pickCopy(r, from, tried);
      try {
        const res = await net.call<T>(from, site, endpoint, body, body.fragment as string);
        return { site, res };
      } catch (e) {
        if (!(e instanceof SiteUnavailableError)) throw e;
        this.catalog.setUp(site, false);
        tried.push(site);
        failovers.push(`${site} did not answer; marked down, retrying ${String(body.fragment)} on another copy`);
      }
    }
  }

  async query(seedsIn: UserId[], opts: QueryOptions = {}): Promise<QueryResult> {
    const t0 = Date.now();
    const seeds = [...new Set(seedsIn)];
    if (!seeds.length) throw new Error("at least one seed user is required");
    seeds.forEach((s) => regionOf(s)); // validates ids
    const strategy = opts.strategy ?? "optimizer";
    const objective = opts.objective ?? "bytes";
    const k = opts.k ?? 10;
    const net = this.newClient();
    const failovers: string[] = [];

    // Home sites; the coordinator runs at the first seed's home site.
    const homeSites: Record<string, SiteId> = {};
    for (const s of seeds) homeSites[s] = this.catalog.homeSite(s);
    const coord = opts.coordinator ?? homeSites[seeds[0]];
    if (!this.catalog.isUp(coord)) throw new Error(`coordinator site ${coord} is down`);

    // ---- localization -----------------------------------------------------
    const global = friendsOfFriendsTree(seeds, k);
    const localized = localize(global);
    const st = staticReduce(localized);
    const eliminated: Elimination[] = [...st.eliminated];

    // ---- phase 1: seed lookup (only the seeds' own fragments) ---------------
    const seedsByRegion = routeByRegion(seeds);
    const friendsOf = new Map<UserId, UserId[]>();
    for (const s of seeds) friendsOf.set(s, []);
    await net.phase(
      "1. seed lookup",
      [...seedsByRegion].map(([r, ids]) => async () => {
        const { res } = await this.callUnit<{ rows: EdgeRow[] }>(
          net, r, coord, "/semijoin", { fragment: friendFragmentName(r), ids }, failovers,
        );
        for (const [src, dst] of res.rows) friendsOf.get(src)?.push(dst);
      }),
    );

    // ---- run-time reduction ---------------------------------------------------
    const allFriends = new Set<UserId>();
    for (const l of friendsOf.values()) for (const f of l) allFriends.add(f);
    const rt = runtimeReduce(st.tree, "f2", allFriends, "friend ids");
    if (strategy !== "broadcast") eliminated.push(...rt.eliminated);
    const routed = rt.routed;

    // ---- plan: one job per fragment, estimates from catalog statistics -------
    const allIdsJsonBytes = JSON.stringify([...allFriends]).length;
    const regions = strategy === "broadcast" ? [...REGIONS] : REGIONS.filter((r) => routed.has(r));
    const pairsByRegion = new Map<Region, Array<[UserId, UserId]>>();
    for (const [s, fl] of friendsOf) {
      for (const f of fl) {
        const r = regionOf(f);
        let l = pairsByRegion.get(r);
        if (!l) pairsByRegion.set(r, (l = []));
        l.push([s, f]);
      }
    }
    const plans: FragmentPlan[] = [];
    for (const r of regions) {
      const fragment = friendFragmentName(r);
      let site: SiteId;
      try {
        site = this.catalog.pickCopy(r, coord);
      } catch (e) {
        // Broadcast also contacts fragments that hold none of the friends. If such a fragment
        // is down its answer is provably empty, so skip it instead of failing the query.
        if (e instanceof FragmentUnavailableError && !routed.has(r)) {
          failovers.push(`${fragment} is unavailable; skipped because no friend id belongs to it`);
          continue;
        }
        throw e; // a fragment the answer depends on: refuse rather than return a partial answer
      }
      const ids = routed.get(r) ?? [];
      const pairs = pairsByRegion.get(r) ?? [];
      const job: FragmentJob = {
        region: r,
        fragment,
        site,
        ids: ids.length,
        idsJsonBytes: JSON.stringify(ids).length,
        allIdsJsonBytes,
        pairs: pairs.length,
        pairsJsonBytes: JSON.stringify(pairs).length,
        seedsHere: new Set(pairs.map((x) => x[0])).size,
      };
      const estimates = estimateAll(job, this.catalog.statsOf(fragment), coord);
      const chosen: Strategy = strategy === "optimizer" ? choose(estimates, objective) : strategy;
      plans.push({ fragment, region: r, site, ids: ids.length, pairs: pairs.length, estimates, chosen, measuredBytes: 0, measuredWanBytes: 0, falseMatches: 0 });
    }

    // ---- phase 2: distributed join --------------------------------------------
    const friendAdj = new Map<UserId, UserId[]>(); // from edge-returning strategies
    const counts = new Map<UserId, Map<UserId, number>>();
    for (const s of seeds) counts.set(s, new Map());
    const edgeRegions = new Set<Region>();
    const phase2Start = net.messages.length;
    await net.phase(
      "2. join",
      plans.map((p) => async () => {
        const before = net.messages.length;
        const ids = routed.get(p.region) ?? [];
        const idSet = new Set(ids);
        const take = (rows: EdgeRow[]) => {
          for (const [src, dst] of rows) {
            if (!idSet.has(src)) {
              p.falseMatches++;
              continue;
            }
            let l = friendAdj.get(src);
            if (!l) friendAdj.set(src, (l = []));
            l.push(dst);
          }
        };
        const call = <T>(endpoint: string, body: Record<string, unknown>) =>
          this.callUnit<T>(net, p.region, coord, endpoint, { fragment: p.fragment, ...body }, failovers, p.site);
        switch (p.chosen) {
          case "ship-whole": {
            edgeRegions.add(p.region);
            const { res } = await call<{ rows: Array<[number, number, number]> }>("/scan", {});
            take(res.rows.filter((r) => idSet.has(r[0])).map((r) => [r[0], r[1]] as EdgeRow));
            break;
          }
          case "broadcast": {
            edgeRegions.add(p.region);
            const { res } = await call<{ rows: EdgeRow[] }>("/semijoin", { ids: [...allFriends] });
            take(res.rows);
            break;
          }
          case "semijoin": {
            edgeRegions.add(p.region);
            const { res } = await call<{ rows: EdgeRow[] }>("/semijoin", { ids });
            take(res.rows);
            break;
          }
          case "bloom": {
            edgeRegions.add(p.region);
            const fpr = p.estimates.bloom.fpr ?? 0.01;
            const bloom = BloomFilter.of(ids, ids.length, fpr);
            const { res } = await call<{ rows: EdgeRow[] }>("/bloom-semijoin", { bloom: bloom.toWire() });
            take(res.rows);
            break;
          }
          case "expand": {
            const { res } = await call<{ rows: TripleRow[] }>("/expand", { pairs: pairsByRegion.get(p.region) ?? [] });
            for (const [seed, sug, c] of res.rows) {
              const m = counts.get(seed);
              if (m) m.set(sug, (m.get(sug) ?? 0) + c);
            }
            break;
          }
        }
        for (const m of net.messages.slice(before)) {
          if (m.fragment !== p.fragment) continue;
          p.measuredBytes += m.requestBytes + m.responseBytes;
          p.measuredWanBytes += m.wanBytes;
        }
      }),
    );
    const joinMsgs = net.messages.slice(phase2Start);

    // Combine: friend lists → mutual counts; drop the seed and its direct friends.
    const results: Record<string, Suggestion[]> = {};
    for (const s of seeds) {
      const m = counts.get(s)!;
      const direct = new Set(friendsOf.get(s));
      for (const f of friendsOf.get(s) ?? []) {
        if (!edgeRegions.has(regionOf(f))) continue;
        for (const d of friendAdj.get(f) ?? []) {
          if (d === s) continue;
          m.set(d, (m.get(d) ?? 0) + 1);
        }
      }
      m.delete(s);
      for (const d of direct) m.delete(d);
      results[s] = rank(m, k);
    }

    // ---- phase 3: profile fetch ------------------------------------------------
    const want = new Set<UserId>();
    for (const l of Object.values(results)) for (const x of l) want.add(x.id);
    const ut = runtimeReduce(rt.tree, "u", want, "suggestion ids");
    eliminated.push(...ut.eliminated);
    const names = new Map<UserId, string>();
    await net.phase(
      "3. profile fetch",
      [...ut.routed].map(([r, ids]) => async () => {
        const { res } = await this.callUnit<{ rows: Array<[number, string]> }>(
          net, r, coord, "/users", { fragment: userFragmentName(r), ids }, failovers,
        );
        for (const [id, name] of res.rows) names.set(id, name);
      }),
    );
    for (const l of Object.values(results)) for (const x of l) x.name = names.get(x.id);

    const finalTree = annotateSites(ut.tree, (r) => {
      try {
        return this.catalog.pickCopy(r, coord);
      } catch {
        return undefined;
      }
    });
    const t = net.totals();
    return {
      seeds,
      strategy,
      objective,
      k,
      coordinator: coord,
      homeSites,
      results,
      plan: {
        globalTree: render(global),
        localizedTree: render(localized),
        reducedTree: render(st.tree),
        finalTree: render(finalTree),
        eliminated,
        fragments: plans,
      },
      phases: net.phases,
      messages: net.messages,
      traffic: {
        wanBytes: t.wanBytes,
        joinWanBytes: joinMsgs.reduce((a, m) => a + m.wanBytes, 0),
        joinBytes: joinMsgs.reduce((a, m) => a + m.requestBytes + m.responseBytes, 0),
        joinEstimatedWanBytes: plans.reduce((a, p) => a + p.estimates[p.chosen].wanBytes, 0),
        joinEstimatedBytes: plans.reduce((a, p) => a + p.estimates[p.chosen].bytes, 0),
        simMs: t.simMs,
        messages: t.messages,
      },
      failovers,
      wallMs: Date.now() - t0,
    };
  }
}
