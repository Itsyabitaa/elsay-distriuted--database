#!/usr/bin/env node
/**
 * Console demo (S4-08, F-28): walks through Ch. 3–5 and compares all strategies.
 *
 *   npm run demo -- [--users N] [--user ID] [--batch N] [--objective bytes|time]
 *                   [--updates N] [--seed N] [--spawn] [--no-delay]
 */
import { Cluster } from "./cluster";
import { compareStrategies, pickDemoUser, sampleSeeds } from "./compare";
import { Coordinator } from "./coordinator";
import { graphStats } from "./datagen";
import { regionOf } from "./model";
import { Objective } from "./query/optimizer";
import {
  allocationReport,
  fmtBytes,
  fragmentationReport,
  graphReport,
  heading,
  planReport,
  suggestionsReport,
  table,
} from "./report";

interface DemoArgs {
  users: number;
  user?: number;
  batch: number;
  objective: Objective;
  updates: number;
  seed: number;
  spawn: boolean;
  delay: boolean;
  basePort: number;
}

export function parseArgs(argv: string[]): DemoArgs {
  const get = (name: string) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const num = (name: string, def: number, min = 0) => {
    const v = get(name);
    if (v === undefined) return def;
    const n = Number(v);
    if (!Number.isInteger(n) || n < min) throw new Error(`--${name} must be an integer ≥ ${min}, got ${v}`);
    return n;
  };
  const objective = (get("objective") ?? "bytes") as Objective;
  if (objective !== "bytes" && objective !== "time") throw new Error("--objective must be bytes or time");
  const user = get("user");
  return {
    users: num("users", 20000, 50),
    user: user === undefined ? undefined : Number(user),
    batch: num("batch", 40),
    objective,
    updates: num("updates", 4),
    seed: num("seed", 42),
    spawn: argv.includes("--spawn"),
    delay: !argv.includes("--no-delay"),
    basePort: num("port", 7101, 1),
  };
}

async function main(): Promise<void> {
  const a = parseArgs(process.argv.slice(2));
  console.log(heading("Distributed Social Graph DB — demo"));
  const cluster = await Cluster.bootstrap({
    users: a.users,
    seed: a.seed,
    updatesPerUser: a.updates,
    spawn: a.spawn,
    delay: a.delay,
    basePort: a.basePort,
    log: (s) => console.log("  " + s),
  });
  try {
    console.log(heading("Synthetic social graph"));
    console.log(graphReport(graphStats(cluster.ds)));

    console.log(heading("Chapter 3 — Fragmentation"));
    console.log(fragmentationReport(cluster.frag));

    console.log(heading("Chapter 3 — Allocation"));
    console.log(allocationReport(cluster.alloc));
    console.log("\n" + cluster.describe());

    const co = new Coordinator(cluster.catalog, () => cluster.queryClient());
    const seed = a.user ?? pickDemoUser(cluster.ds);
    regionOf(seed); // throws on a malformed id
    if (!cluster.ds.users.some((u) => u.id === seed)) throw new Error(`user ${seed} does not exist (try --user ${pickDemoUser(cluster.ds)})`);

    console.log(heading(`Chapter 4 — Localization of friends-of-friends for user ${seed}`));
    const r = await co.query([seed], { objective: a.objective });
    console.log(planReport(r));
    console.log("\n" + suggestionsReport(r));

    console.log(heading("Chapter 5 — Strategy comparison, single user"));
    const one = await compareStrategies(co, cluster.ds, [seed], { objective: a.objective });
    console.log(comparisonTable(one.rows));

    if (a.batch > 1) {
      const seeds = sampleSeeds(cluster.ds, a.batch);
      console.log(heading(`Chapter 5 — Strategy comparison, batch of ${seeds.length} users`));
      const many = await compareStrategies(co, cluster.ds, seeds, { objective: a.objective });
      console.log(comparisonTable(many.rows));
      const ship = many.rows.find((x) => x.strategy === "ship-whole")!;
      const opt = many.rows.find((x) => x.strategy === "optimizer")!;
      console.log(`\nship-whole moved ${fmtBytes(ship.joinWanBytes)}; the optimizer moved ${fmtBytes(opt.joinWanBytes)} (${(ship.joinWanBytes / Math.max(1, opt.joinWanBytes)).toFixed(0)}x less).`);
      console.log(`optimizer per-fragment choices: ${opt.chosen}`);
    }
    console.log(`\nLoad traffic (reported apart from queries): ${cluster.loadReport.messages} messages, ${fmtBytes(cluster.loadReport.wanBytes)} over WAN.`);
  } finally {
    await cluster.shutdown();
  }
}

export function comparisonTable(rows: Awaited<ReturnType<typeof compareStrategies>>["rows"]): string {
  return table(
    ["Strategy", "Join WAN (measured)", "Join WAN (estimated)", "Total WAN", "Sim. time", "Msgs", "Correct"],
    rows.map((x) => [
      x.strategy,
      fmtBytes(x.joinWanBytes),
      fmtBytes(x.joinEstimatedWanBytes),
      fmtBytes(x.totalWanBytes),
      `${x.simMs.toFixed(0)} ms`,
      x.messages,
      x.correct ? "yes" : "NO",
    ]),
  );
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
