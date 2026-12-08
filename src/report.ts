/**
 * Console reports (S2-08 F-10, S4-08 F-28): fragmentation and allocation, query plans,
 * strategy comparisons. Plain text tables so they paste straight into the report.
 */
import { Allocation, regionToSiteLatency } from "./allocation";
import { QueryResult } from "./coordinator";
import { Fragmentation } from "./fragmentation";
import { GraphStats } from "./datagen";
import { REGIONS, SITE_IDS, siteInfo } from "./model";
import { STRATEGIES } from "./query/optimizer";

export function table(headers: string[], rows: Array<Array<string | number>>): string {
  const cells = [headers, ...rows.map((r) => r.map((c) => String(c)))];
  const w = headers.map((_, i) => Math.max(...cells.map((r) => (r[i] ?? "").length)));
  const numeric = (c: string) => /^-?[\d,.]+( ?(MB|KB|B|ms|x|%))?( \*)?$/.test(c);
  const right = headers.map((_, i) => i > 0 && cells.slice(1).every((r) => !r[i] || numeric(r[i])));
  const line = (r: string[]) => r.map((c, i) => (right[i] ? c.padStart(w[i]) : c.padEnd(w[i]))).join("  ").trimEnd();
  return [line(cells[0]), w.map((x) => "-".repeat(x)).join("  "), ...cells.slice(1).map(line)].join("\n");
}

export function fmtBytes(b: number): string {
  if (b >= 1e6) return `${(b / 1e6).toFixed(2)} MB`;
  if (b >= 1e3) return `${(b / 1e3).toFixed(1)} KB`;
  return `${Math.round(b)} B`;
}

export function fmtNum(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

export function heading(s: string): string {
  return `\n${"=".repeat(78)}\n${s}\n${"=".repeat(78)}`;
}

export function graphReport(s: GraphStats): string {
  return [
    `users ${fmtNum(s.users)}, friendships ${fmtNum(s.friendships)} (stored both ways)`,
    `degree: average ${s.avgDegree.toFixed(2)}, median ${s.medianDegree}, 99th percentile ${s.p99Degree}, max ${s.maxDegree}`,
    `in-region friendships ${(s.inRegionShare * 100).toFixed(1)}%, sampled clustering coefficient ${s.clustering.toFixed(3)}`,
  ].join("\n");
}

export function fragmentationReport(frag: Fragmentation): string {
  const out: string[] = [];
  const m = frag.minterms;
  out.push(`Simple predicates (${m.predicates.length}): ${m.predicates.map((p) => p.text).join(", ")}`);
  out.push(`Minterms: ${m.all.length} generated, ${m.eliminated.length} contradictory eliminated, ${m.kept.length} kept`);
  const reasons = new Map<string, number>();
  for (const e of m.eliminated) {
    const key = e.reason?.startsWith("region cannot") ? "two or more positive literals (region is single-valued)" : (e.reason ?? "");
    reasons.set(key, (reasons.get(key) ?? 0) + 1);
  }
  for (const [r, c] of reasons) out.push(`  eliminated ${c}: ${r}`);
  for (const k of m.kept) out.push(`  kept: ${k.text}   ≡  region = '${k.region}'`);
  out.push("");
  out.push(
    table(
      ["Fragment", "Definition", "Rows"],
      frag.definitions.map((d) => [
        d.name,
        d.definition,
        fmtNum((d.relation === "USERS" ? frag.users.get(d.region) : frag.friendships.get(d.region))?.length ?? 0),
      ]),
    ),
  );
  out.push("");
  out.push(
    table(
      ["Relation", "Complete", "Disjoint", "Reconstructs", "Details"],
      frag.correctness.map((c) => [c.relation, ok(c.completeness), ok(c.disjointness), ok(c.reconstruction), c.details]),
    ),
  );
  return out.join("\n");
}

const ok = (b: boolean) => (b ? "yes" : "NO");

export function allocationReport(a: Allocation): string {
  const out: string[] = [];
  out.push(`Workload: ${a.workload.readsPerFriendship} suggestion queries per user per period, ${a.workload.updatesPerUser} updates per user`);
  out.push(
    table(
      ["Unit", "Rows", "Updates", ...REGIONS.map((r) => `reads from ${r}`)],
      a.units.map((u) => [u.region, fmtNum(u.rows), fmtNum(a.workload.updates[u.region]), ...REGIONS.map((o) => fmtNum(a.workload.reads[u.region][o]))]),
    ),
  );
  out.push("");
  out.push("Placement cost = Σ (reads + updates) x latency (ms); * marks the chosen primary site");
  out.push(
    table(
      ["Unit", ...SITE_IDS.map((s) => `${s} ${siteInfo(s).city}`)],
      a.units.map((u) => [
        u.region,
        ...SITE_IDS.map((s) => `${fmtNum(a.cost[u.region][s])}${a.primaries[u.region] === s ? " *" : ""}`),
      ]),
    ),
  );
  out.push("");
  out.push(
    table(
      ["Site", "Capacity (rows)", "Used", "Copies"],
      SITE_IDS.map((s) => [
        `${s} ${siteInfo(s).city}`,
        fmtNum(a.capacity[s]),
        fmtNum(a.used[s]),
        REGIONS.filter((r) => a.primaries[r] === s || a.replicas[r].includes(s))
          .map((r) => (a.primaries[r] === s ? `${r} (primary)` : `${r} (replica)`))
          .join(", "),
      ]),
    ),
  );
  out.push("");
  out.push("Replication (all-beneficial-sites): benefit = read latency saved, cost = update propagation");
  const lastRound = Math.max(...a.candidates.map((c) => c.round));
  out.push(
    table(
      ["Round", "Unit", "Site", "Benefit", "Cost", "Decision"],
      a.candidates
        .filter((c) => c.round === 1 || c.added)
        .map((c) => [c.round, c.region, c.site, fmtNum(c.benefit), fmtNum(c.cost), c.added ? "REPLICATE" : c.benefit > c.cost ? "beneficial, not best / no room" : "no"]),
    ),
  );
  out.push(`Round ${lastRound}: no remaining candidate has benefit > cost — stop.`);
  const reps = REGIONS.filter((r) => a.replicas[r].length).map((r) => `${r} → ${a.replicas[r].join(", ")}`);
  out.push(`Replicas: ${reps.length ? reps.join("; ") : "none"}`);
  out.push(`SA has no site of its own; its users reach S3 Virginia in ${regionToSiteLatency("SA", "S3")} ms.`);
  return out.join("\n");
}

export function planReport(r: QueryResult): string {
  const out: string[] = [];
  out.push(`Seeds: ${r.seeds.length === 1 ? r.seeds[0] : `${r.seeds.length} users`}   coordinator: ${r.coordinator}   strategy: ${r.strategy}   objective: ${r.objective}`);
  out.push("\nGlobal query:\n" + r.plan.globalTree);
  out.push("\nAfter localization + reduction (sites annotated):\n" + r.plan.finalTree);
  out.push("\nEliminated fragments:");
  for (const e of r.plan.eliminated) out.push(`  [${e.phase}] ${e.fragment}: ${e.reason}`);
  out.push("\nOptimizer cost table (estimated WAN bytes per fragment; * = chosen):");
  out.push(
    table(
      ["Fragment", "Site", "ids", ...STRATEGIES],
      r.plan.fragments.map((p) => [
        p.fragment,
        p.site,
        p.ids,
        ...STRATEGIES.map((s) => `${fmtBytes(p.estimates[s].wanBytes)}${p.chosen === s ? " *" : ""}`),
      ]),
    ),
  );
  out.push("\nPhases:");
  out.push(table(["Phase", "Messages", "WAN bytes", "Simulated ms"], r.phases.map((p) => [p.name, p.messages, fmtBytes(p.wanBytes), p.simMs.toFixed(1)])));
  if (r.failovers.length) out.push("\nFailover:\n  " + r.failovers.join("\n  "));
  return out.join("\n");
}

export function suggestionsReport(r: QueryResult, limit = 3): string {
  const out: string[] = [];
  for (const s of r.seeds.slice(0, limit)) {
    out.push(`Suggestions for ${s} (home ${r.homeSites[s]}):`);
    for (const x of r.results[s]) out.push(`  ${String(x.id).padEnd(8)} ${String(x.name ?? "?").padEnd(22)} ${x.mutual} mutual`);
  }
  if (r.seeds.length > limit) out.push(`  … and ${r.seeds.length - limit} more seeds`);
  return out.join("\n");
}
