#!/usr/bin/env node
/**
 * Experiments for the report (S6-02 .. S6-04).
 *   npm run experiments           → results/experiments.md, results/experiments.json, results/scale.svg
 *
 *  1. Strategy comparison: join bytes per strategy, 1 user and a batch of 60
 *  2. Localization benefit: bytes saved by the localized semijoin vs broadcast semijoin
 *  3. Replication sensitivity: replicas for --updates 1, 2, 4, 8
 *  4. Scale test: traffic per strategy at 10k, 20k and 50k users
 */
import * as fs from "fs";
import * as path from "path";
import { allocate } from "./allocation";
import { Cluster } from "./cluster";
import { compareStrategies, ComparisonRow, pickDemoUser, sampleSeeds } from "./compare";
import { adjacency, Coordinator } from "./coordinator";
import { generate } from "./datagen";
import { fragment } from "./fragmentation";
import { REGIONS, regionOf } from "./model";
import { fmtBytes } from "./report";

const OUT = path.join(__dirname, "..", "results");

function mdTable(headers: string[], rows: Array<Array<string | number>>): string {
  return [`| ${headers.join(" | ")} |`, `|${headers.map((_, i) => (i ? " ---: " : " --- ")).join("|")}|`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");
}

function strategyTable(rows: ComparisonRow[]): string {
  const ship = rows.find((r) => r.strategy === "ship-whole")!.joinWanBytes;
  return mdTable(
    ["Strategy", "Join WAN measured", "Join WAN estimated", "vs ship-whole", "Total WAN", "Simulated time", "Messages", "Correct"],
    rows.map((r) => [
      r.strategy === "optimizer" ? "**optimizer**" : r.strategy,
      fmtBytes(r.joinWanBytes),
      fmtBytes(r.joinEstimatedWanBytes),
      r.strategy === "ship-whole" || !r.joinWanBytes ? "—" : `${(ship / r.joinWanBytes).toFixed(1)}x less`,
      fmtBytes(r.totalWanBytes),
      `${r.simMs.toFixed(0)} ms`,
      r.messages,
      r.correct ? "yes" : "NO",
    ]),
  );
}

/** Line chart, log-y, linear x (users), one line per series. Offline SVG, light theme. */
function scaleSvg(sizes: number[], series: Array<{ name: string; color: string; values: number[] }>, note: string): string {
  const W = 760, H = 440, L = 80, R = 120, T = 58, B = 64;
  const all = series.flatMap((s) => s.values).filter((v) => v > 0);
  const lo = Math.pow(10, Math.floor(Math.log10(Math.min(...all))));
  const hi = Math.max(...all) * 1.6;
  const x = (n: number) => L + 44 + ((n - sizes[0]) / (sizes[sizes.length - 1] - sizes[0])) * (W - L - R - 64);
  const y = (v: number) => T + (1 - (Math.log10(v) - Math.log10(lo)) / (Math.log10(hi) - Math.log10(lo))) * (H - T - B);
  let s = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="system-ui, Segoe UI, sans-serif">`;
  s += `<rect width="${W}" height="${H}" fill="#ffffff"/>`;
  s += `<text x="${L}" y="22" font-size="15" font-weight="650" fill="#191919">Join WAN traffic vs number of users (batch of 40 seeds, log scale)</text>`;
  s += `<text x="${L}" y="40" font-size="12" fill="#666666">${note}</text>`;
  for (let d = lo; d <= hi; d *= 10) {
    for (const m of [1, 3]) {
      const v = d * m;
      if (v > hi) continue;
      s += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="#e7e7e7"/>`;
      s += `<text x="${L - 8}" y="${y(v) + 4}" font-size="12" text-anchor="end" fill="#666666">${fmtBytes(v)}</text>`;
    }
  }
  for (const n of sizes) s += `<text x="${x(n)}" y="${H - B + 22}" font-size="12" text-anchor="middle" fill="#666666">${n / 1000}k users</text>`;
  s += `<line x1="${L}" x2="${W - R}" y1="${H - B}" y2="${H - B}" stroke="#c2c2c2"/>`;
  for (const se of series) {
    const pts = se.values.map((v, i) => `${x(sizes[i]).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
    s += `<polyline points="${pts}" fill="none" stroke="${se.color}" stroke-width="2"/>`;
    se.values.forEach((v, i) => {
      s += `<circle cx="${x(sizes[i])}" cy="${y(v)}" r="4.5" fill="${se.color}" stroke="#ffffff" stroke-width="2"><title>${se.name}, ${sizes[i]} users: ${fmtBytes(v)}</title></circle>`;
      s += `<text x="${x(sizes[i])}" y="${y(v) - 10}" font-size="11" text-anchor="middle" fill="#666666">${fmtBytes(v)}</text>`;
    });
    s += `<text x="${W - R + 12}" y="${y(se.values[se.values.length - 1]) + 4}" font-size="12" fill="#191919">${se.name}</text>`;
  }
  series.forEach((se, i) => {
    const lx = L + i * 150;
    s += `<rect x="${lx}" y="${H - 20}" width="12" height="12" rx="3" fill="${se.color}"/><text x="${lx + 18}" y="${H - 10}" font-size="12" fill="#666666">${se.name}</text>`;
  });
  return s + "</svg>\n";
}

async function withCluster<T>(users: number, port: number, f: (c: Cluster, co: Coordinator) => Promise<T>): Promise<T> {
  const c = await Cluster.bootstrap({ users, seed: 42, basePort: port, delay: false });
  try {
    return await f(c, new Coordinator(c.catalog, () => c.queryClient()));
  } finally {
    await c.shutdown();
  }
}

async function main(): Promise<void> {
  fs.mkdirSync(OUT, { recursive: true });
  const json: Record<string, unknown> = {};
  const md: string[] = ["# Experiment results", "", `Generated by \`npm run experiments\` on ${new Date().toISOString().slice(0, 10)} (seed 42, 4 updates per user unless stated).`, ""];

  // ---- Experiments 1 + 2 (20k users) -------------------------------------
  console.log("experiments 1-2: 20,000 users");
  await withCluster(20000, 7701, async (c, co) => {
    const user = pickDemoUser(c.ds);
    const one = await compareStrategies(co, c.ds, [user]);
    const batch = sampleSeeds(c.ds, 60);
    const many = await compareStrategies(co, c.ds, batch);
    json.exp1 = { user, single: one.rows, batch: many.rows };
    md.push("## Experiment 1 — Strategy comparison", "");
    md.push(`### Single user ${user} (Africa, coordinator ${one.results.get("optimizer")!.coordinator})`, "", strategyTable(one.rows), "");
    md.push(`Optimizer choices: ${one.rows.find((r) => r.strategy === "optimizer")!.chosen}`, "");
    md.push(`### Batch of ${batch.length} users`, "", strategyTable(many.rows), "");
    md.push(`Optimizer choices: ${many.rows.find((r) => r.strategy === "optimizer")!.chosen}`, "");

    md.push("## Experiment 2 — Localization benefit (localized semijoin vs broadcast semijoin)", "");
    // A user whose friends all live in one other region shows run-time reduction skipping fragments.
    const adj = adjacency(c.ds);
    const narrow = c.ds.users.find((u) => {
      const fr = adj.get(u.id) ?? [];
      return u.region === "SA" && fr.length >= 8 && fr.every((f) => regionOf(f) === "SA");
    })!.id;
    const narrowRes = await compareStrategies(co, c.ds, [narrow], { modes: ["broadcast", "semijoin"] });
    const rows: Array<Array<string | number>> = [];
    const exp2: unknown[] = [];
    for (const [label, res] of [
      ["1 user, friends in 5 regions", one],
      [`1 user (${narrow}), friends in 1 region`, narrowRes],
      [`batch of ${batch.length}`, many],
    ] as const) {
      const b = res.results.get("broadcast")!;
      const s = res.results.get("semijoin")!;
      const bReq = b.messages.filter((m) => m.phase === "2. join").reduce((a, m) => a + m.requestBytes, 0);
      const sReq = s.messages.filter((m) => m.phase === "2. join").reduce((a, m) => a + m.requestBytes, 0);
      const bW = b.traffic.joinWanBytes;
      const sW = s.traffic.joinWanBytes;
      const frB = b.plan.fragments.length;
      const frS = s.plan.fragments.length;
      rows.push([label, frB, frS, fmtBytes(bReq), fmtBytes(sReq), fmtBytes(bW), fmtBytes(sW), fmtBytes(bW - sW), `${(((bW - sW) / bW) * 100).toFixed(1)}%`]);
      exp2.push({ label, fragmentsBroadcast: frB, fragmentsLocalized: frS, requestBroadcast: bReq, requestLocalized: sReq, joinWanBroadcast: bW, joinWanLocalized: sW });
    }
    json.exp2 = exp2;
    md.push(mdTable(["Query", "Fragments contacted (broadcast)", "(localized)", "Id bytes sent (broadcast)", "(localized)", "Join WAN (broadcast)", "(localized)", "Saved", "Saved %"], rows), "");
    md.push(
      "Static reduction always removes 4 of the 5 FRIENDSHIP fragments from the seed lookup of a single user. " +
        "Run-time reduction then contacts only the fragments that receive friend ids, and each id is sent to one fragment instead of five. " +
        "The saving is largest when friends are concentrated (the 1-region user: 1 fragment instead of 5); when friends span every region, " +
        "all 5 fragments are still needed and the saving is limited to the id lists, because the response (the friend lists) is the same either way.",
      "",
    );
  });

  // ---- Experiment 3: replication sensitivity -----------------------------
  console.log("experiment 3: replication sensitivity");
  const frag = fragment(generate({ users: 20000, seed: 42 }));
  const exp3: unknown[] = [];
  const rows3: Array<Array<string | number>> = [];
  for (const u of [1, 2, 4, 8]) {
    const a = allocate(frag, { updatesPerUser: u });
    const reps = REGIONS.flatMap((r) => a.replicas[r].map((s) => `${r}@${s}`));
    const af = a.candidates.find((c) => c.round === 1 && c.region === "AF" && c.site === "S2")!;
    rows3.push([u, reps.length, reps.join(", ") || "none", (af.benefit / af.cost).toFixed(2)]);
    exp3.push({ updatesPerUser: u, replicas: reps, afS2BenefitCost: af.benefit / af.cost });
  }
  json.exp3 = exp3;
  md.push("## Experiment 3 — Replication sensitivity", "");
  md.push(mdTable(["Updates per user", "Replicas", "Copies added", "AF→S2 benefit/cost"], rows3), "");
  md.push(
    "Read benefit does not depend on the update rate, but the cost of propagating updates grows linearly with it. " +
      "At 1 update per user most well-connected units earn a replica (capacity then decides which); at 2 only the strongest candidates survive; " +
      "at the default of 4 only Africa→Frankfurt survives, because Africa's friendships are dominated by Europe (70% of its cross-region ties) and Frankfurt is 75 ms closer to European readers; " +
      "at 8 the update cost exceeds every benefit and the design falls back to a single copy per unit.",
    "",
  );

  // ---- Experiment 4: scale -------------------------------------------------
  console.log("experiment 4: scale test");
  const sizes = [10000, 20000, 50000];
  const scale: Array<{ users: number; rows: ComparisonRow[] }> = [];
  for (const [i, n] of sizes.entries()) {
    console.log(`  ${n} users`);
    const rows = await withCluster(n, 7801 + i * 10, async (c, co) => (await compareStrategies(co, c.ds, sampleSeeds(c.ds, 40))).rows);
    scale.push({ users: n, rows });
  }
  json.exp4 = scale;
  const strategies = scale[0].rows.map((r) => r.strategy);
  md.push("## Experiment 4 — Scale test (batch of 40 seeds)", "");
  md.push(
    mdTable(
      ["Strategy", ...sizes.map((n) => `${n / 1000}k users`)],
      strategies.map((s) => [s, ...scale.map((x) => fmtBytes(x.rows.find((r) => r.strategy === s)!.joinWanBytes))]),
    ),
    "",
  );
  md.push(
    mdTable(
      ["All answers correct", ...sizes.map((n) => `${n / 1000}k`)],
      [["", ...scale.map((x) => (x.rows.every((r) => r.correct) ? "yes" : "NO"))]],
    ),
    "",
  );
  md.push("Ship-whole grows with the size of the fragments (the whole relation crosses the WAN), while the semijoin family grows only with the friend lists actually needed, so the gap widens as the network grows.", "");
  md.push("![Scale test](scale.svg)", "");
  const palette = ["#257de0", "#f47230"]; // validated categorical slots 1-2
  const plotted = ["ship-whole", "optimizer"];
  const spread = Math.max(
    ...scale.map((x) => {
      const fam = x.rows.filter((r) => r.strategy !== "ship-whole").map((r) => r.joinWanBytes);
      return Math.max(...fam) / Math.min(...fam) - 1;
    }),
  );
  fs.writeFileSync(
    path.join(OUT, "scale.svg"),
    scaleSvg(
      sizes,
      plotted.map((name, i) => ({ name, color: palette[i], values: scale.map((x) => x.rows.find((r) => r.strategy === name)!.joinWanBytes) })),
      `broadcast, semijoin, bloom and expand stay within ${(spread * 100).toFixed(0)}% of the optimizer at every size (see table)`,
    ),
  );

  fs.writeFileSync(path.join(OUT, "experiments.md"), md.join("\n"));
  fs.writeFileSync(path.join(OUT, "experiments.json"), JSON.stringify(json, null, 2));
  console.log(`wrote ${path.relative(process.cwd(), OUT)}/experiments.md, experiments.json, scale.svg`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
