/**
 * Data localization (Ch. 4) — S3-05, S3-06.
 *
 *  F-14  localization program: every global relation is replaced by the union of its fragments
 *  F-15  static reduction (phase 1): selections on src are pushed into the union and
 *        fragments whose predicate contradicts them are eliminated, with a stated reason
 *  F-16  run-time reduction (phase 2): the join with FRIENDSHIP f2 depends on the friend ids
 *        found at run time; each id goes only to its own region's fragment, and fragments
 *        that receive no ids are skipped
 */
import { friendFragmentName, userFragmentName } from "../fragmentation";
import { Region, REGIONS, regionOf, SiteId, UserId } from "../model";
import { Node, rewrite } from "./algebra";

export interface Elimination {
  fragment: string;
  phase: "static" | "run-time";
  reason: string;
}

/** F-14: replace USERS and FRIENDSHIP with the union of their fragments. */
export function localize(tree: Node): Node {
  return rewrite(tree, (n) => {
    if (n.op !== "relation") return n;
    const name = n.name === "USERS" ? userFragmentName : friendFragmentName;
    return {
      op: "union",
      inputs: REGIONS.map((r) => ({ op: "fragment", name: name(r), alias: n.alias, region: r }) as Node),
    };
  });
}

/**
 * F-15: σ[src ∈ S](∪ F_r)  =  ∪ σ[src ∈ S](F_r), and F_r is empty whenever no
 * seed has regionOf(seed) = r (the fragment predicate regionOf(src) = r contradicts it).
 */
export function staticReduce(tree: Node): { tree: Node; eliminated: Elimination[] } {
  const eliminated: Elimination[] = [];
  const reduced = rewrite(tree, (n) => {
    if (n.op !== "select" || !n.srcIn || n.input.op !== "union") return n;
    const seedRegions = new Map<Region, UserId[]>();
    for (const s of n.srcIn) {
      const r = regionOf(s);
      seedRegions.set(r, [...(seedRegions.get(r) ?? []), s]);
    }
    const kept: Node[] = [];
    for (const f of n.input.inputs) {
      if (f.op !== "fragment") {
        kept.push(f);
        continue;
      }
      const ids = seedRegions.get(f.region);
      if (ids) {
        kept.push({ op: "select", pred: n.pred, srcIn: ids, input: f });
      } else {
        const example = n.srcIn[0];
        eliminated.push({
          fragment: f.name,
          phase: "static",
          reason:
            n.srcIn.length === 1
              ? `src = ${example} ⇒ regionOf(src) = '${regionOf(example)}', contradicts the predicate regionOf(src) = '${f.region}'`
              : `no seed has regionOf(src) = '${f.region}'`,
        });
      }
    }
    return kept.length === 1 ? kept[0] : { op: "union", inputs: kept };
  });
  return { tree: reduced, eliminated };
}

/** Group ids by home region (each id is routed only to its own fragment). */
export function routeByRegion(ids: Iterable<UserId>): Map<Region, UserId[]> {
  const out = new Map<Region, UserId[]>();
  for (const id of ids) {
    const r = regionOf(id);
    let l = out.get(r);
    if (!l) out.set(r, (l = []));
    l.push(id);
  }
  return out;
}

/**
 * F-16: once the friend ids are known, replace the f2 union by only the fragments
 * that receive ids. `alias` picks which relation instance to reduce (f2 or u).
 */
export function runtimeReduce(
  tree: Node,
  alias: string,
  ids: Iterable<UserId>,
  why: string,
): { tree: Node; routed: Map<Region, UserId[]>; eliminated: Elimination[] } {
  const routed = routeByRegion(ids);
  const eliminated: Elimination[] = [];
  const reduced = rewrite(tree, (n) => {
    if (n.op !== "union" || !n.inputs.every((c) => c.op === "fragment" && c.alias === alias)) return n;
    const kept: Node[] = [];
    for (const f of n.inputs) {
      if (f.op !== "fragment") continue;
      const got = routed.get(f.region)?.length ?? 0;
      if (got > 0) kept.push({ op: "select", pred: `${alias === "u" ? "u.id" : `${alias}.src`} ∈ {${got} ids}`, input: f });
      else eliminated.push({ fragment: f.name, phase: "run-time", reason: `received no ${why}` });
    }
    if (!kept.length) return { op: "empty", reason: `no ${why}` };
    return kept.length === 1 ? kept[0] : { op: "union", inputs: kept };
  });
  return { tree: reduced, routed, eliminated };
}

/** Annotate fragment leaves with the site chosen to read them. */
export function annotateSites(tree: Node, siteOf: (r: Region) => SiteId | undefined): Node {
  return rewrite(tree, (n) => (n.op === "fragment" ? { ...n, site: siteOf(n.region) } : n));
}
