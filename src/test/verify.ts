/**
 * Test runner (S1-07, S2-09, S4-09, NF-01..NF-04).
 * Prints pass/fail per test and exits non-zero on any failure.
 *   npm test
 */
import { strict as assert } from "assert";
import { allocate, messageTimeMs, siteLatency, BANDWIDTH_BYTES_PER_MS } from "../allocation";
import { BloomFilter } from "../bloom";
import { Cluster } from "../cluster";
import { compareStrategies, pickDemoUser, sampleSeeds } from "../compare";
import { Coordinator, referenceFriendsOfFriends, sameAnswer } from "../coordinator";
import { generate, graphStats } from "../datagen";
import { fragment, fragmentFriendships, generateMinterms, regionPredicates } from "../fragmentation";
import { Dataset, makeUserId, regionOf, REGIONS } from "../model";
import { NetClient } from "../net/client";
import { MODES } from "../query/optimizer";

type Test = { name: string; fn: () => Promise<void> | void };
const tests: Test[] = [];
const test = (name: string, fn: Test["fn"]) => tests.push({ name, fn });

// ---------------------------------------------------------------- Sprint 1
test("model: regionOf(makeUserId(r, n)) = r for all 5 regions", () => {
  for (const r of REGIONS) for (const n of [0, 1, 4321, 999_999]) assert.equal(regionOf(makeUserId(r, n)), r);
});
test("model: malformed ids throw", () => {
  for (const bad of [0, 42, 999_999, 6_000_000, 9_000_001, 1.5, NaN, -3]) assert.throws(() => regionOf(bad));
  assert.throws(() => makeUserId("NA", 1_000_000));
  assert.throws(() => makeUserId("XX" as never, 1));
});

let ds20: Dataset;
test("datagen: same seed gives identical data", () => {
  const a = generate({ users: 3000, seed: 9 });
  const b = generate({ users: 3000, seed: 9 });
  const c = generate({ users: 3000, seed: 10 });
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.notEqual(JSON.stringify(a), JSON.stringify(c));
});
test("datagen: 20,000 users ≈ 273,000 friendships, ~82% in-region, heavy tail, communities", () => {
  ds20 = generate({ users: 20000, seed: 42 });
  const s = graphStats(ds20);
  assert.ok(Math.abs(s.friendships - 273000) / 273000 < 0.02, `friendships ${s.friendships}`);
  assert.ok(Math.abs(s.inRegionShare - 0.82) < 0.01, `in-region ${s.inRegionShare}`);
  assert.ok(s.maxDegree > 8 * s.medianDegree, `max ${s.maxDegree} vs median ${s.medianDegree}`);
  assert.ok(s.clustering > 0.05, `clustering ${s.clustering}`);
});
test("datagen: stored both ways, no self or duplicate edges", () => {
  const keys = new Set<string>();
  for (const f of ds20.friendships) {
    assert.notEqual(f.src, f.dst);
    const k = `${f.src}>${f.dst}`;
    assert.ok(!keys.has(k), `duplicate ${k}`);
    keys.add(k);
  }
  for (const f of ds20.friendships) assert.ok(keys.has(`${f.dst}>${f.src}`));
});
test("net: simulated time = 2 x latency + bytes / 100 Mbit/s; local = 0", () => {
  assert.equal(messageTimeMs("S1", "S1", 1e6), 0);
  assert.equal(messageTimeMs("S2", "S3", 12500), 2 * siteLatency("S2", "S3") + 1);
  assert.equal(BANDWIDTH_BYTES_PER_MS, 12500);
});
test("reference: excludes the seed and direct friends, counts mutual friends", () => {
  const seed = ds20.users[100].id;
  const res = referenceFriendsOfFriends(ds20, seed, 1000);
  const direct = new Set(ds20.friendships.filter((f) => f.src === seed).map((f) => f.dst));
  for (const r of res) {
    assert.ok(r.id !== seed && !direct.has(r.id));
    const theirs = new Set(ds20.friendships.filter((f) => f.src === r.id).map((f) => f.dst));
    assert.equal(r.mutual, [...direct].filter((d) => theirs.has(d)).length);
  }
});

// ---------------------------------------------------------------- Sprint 2 (Ch. 3)
test("fragmentation: 32 minterms → 27 contradictory eliminated → 5 kept", () => {
  const m = generateMinterms(regionPredicates());
  assert.equal(m.all.length, 32);
  assert.equal(m.eliminated.length, 27);
  assert.deepEqual(m.kept.map((k) => k.region), [...REGIONS]);
});
test("fragmentation: both relations complete, disjoint and reconstructible", () => {
  const f = fragment(ds20);
  for (const c of f.correctness) assert.ok(c.completeness && c.disjointness && c.reconstruction, c.details);
});
test("fragmentation: every edge stored with its src user; dangling edge raises", () => {
  const f = fragment(ds20);
  for (const [r, edges] of f.friendships) for (const e of edges) assert.equal(regionOf(e.src), r);
  assert.throws(() => fragmentFriendships([{ src: makeUserId("NA", 999_000), dst: ds20.users[0].id, since: 2020 }], f.users), /dangling/);
});
test("allocation: each unit has one primary; capacity respected; SA on S3", () => {
  const a = allocate(fragment(ds20));
  for (const r of REGIONS) assert.ok(a.primaries[r]);
  assert.equal(a.primaries.SA, "S3");
  for (const s of Object.keys(a.used) as Array<keyof typeof a.used>) assert.ok(a.used[s] <= a.capacity[s]);
});
test("allocation: default 4 updates/user gives exactly one replica, AF at S2", () => {
  const a = allocate(fragment(ds20), { updatesPerUser: 4 });
  const reps = REGIONS.flatMap((r) => a.replicas[r].map((s) => `${r}@${s}`));
  assert.deepEqual(reps, ["AF@S2"]);
  const cand = a.candidates.filter((c) => c.round === 1);
  assert.equal(cand.length, REGIONS.length * 3, "benefit and cost recorded for every candidate site");
});
test("allocation: more updates → fewer replicas", () => {
  const f = fragment(ds20);
  const n = [1, 2, 4, 8].map((u) => REGIONS.reduce((a, r) => a + allocate(f, { updatesPerUser: u }).replicas[r].length, 0));
  for (let i = 1; i < n.length; i++) assert.ok(n[i] <= n[i - 1], `replicas ${n.join(",")}`);
  assert.equal(n[3], 0);
});

// ---------------------------------------------------------------- Bloom
test("bloom: no false negatives; measured FPR within 2x of target", () => {
  for (const p of [0.01, 0.05, 0.1]) {
    const ids = Array.from({ length: 2000 }, (_, i) => 3_000_000 + i * 3);
    const f = BloomFilter.of(ids, ids.length, p);
    assert.ok(ids.every((x) => f.has(x)));
    let fp = 0;
    const T = 100_000;
    for (let i = 0; i < T; i++) if (f.has(1_000_000 + i * 7 + 1)) fp++;
    assert.ok(fp / T < 2 * p, `fpr ${fp / T} for target ${p}`);
    const back = BloomFilter.fromWire(f.toWire());
    assert.ok(ids.every((x) => back.has(x)));
  }
});

// ---------------------------------------------------------------- Sprints 3-5 on a live cluster
let cluster: Cluster;
let co: Coordinator;
test("cluster: bootstrap starts 4 sites and loads every copy", async () => {
  cluster = await Cluster.bootstrap({ users: 20000, seed: 42, basePort: 7501, delay: false });
  co = new Coordinator(cluster.catalog, () => cluster.queryClient());
  const net = cluster.control;
  for (const s of ["S1", "S2", "S3", "S4"] as const) {
    const h = await net.call<{ status: string; fragments: string[] }>(s, s, "/health");
    assert.equal(h.status, "ok");
    assert.deepEqual(h.fragments, cluster.catalog.fragmentsAt(s).sort());
  }
  assert.ok(cluster.loadReport.wanBytes > 0, "replica load crosses the WAN");
});
test("site: /load rejects a row that breaks the fragment predicate with HTTP 500 + JSON", async () => {
  const res = await fetch(cluster.catalog.urlOf("S2") + "/load", {
    method: "POST",
    body: JSON.stringify({ fragment: "USERS_TEST_BAD", rows: [] }),
  });
  assert.equal(res.status, 400);
  const bad = await fetch(cluster.catalog.urlOf("S2") + "/load", {
    method: "POST",
    body: JSON.stringify({ fragment: "FRIENDSHIP_EU", rows: [[makeUserId("NA", 1), makeUserId("EU", 1), 2020]] }),
  });
  assert.equal(bad.status, 500);
  assert.match(((await bad.json()) as { error: string }).error, /violates the predicate/);
});
test("net: every message records bytes; local calls count 0 WAN bytes", async () => {
  const net = new NetClient({ urlOf: cluster.catalog.urlOf });
  await net.call("S2", "S2", "/health");
  await net.call("S2", "S3", "/health");
  assert.equal(net.messages[0].wanBytes, 0);
  assert.ok(net.messages[1].wanBytes > 0 && net.messages[1].responseBytes > 0);
  await net.phase("p", [() => net.call("S1", "S3", "/health"), () => net.call("S1", "S4", "/health")]);
  const ph = net.phases[0];
  assert.equal(ph.simMs, Math.max(net.messages[2].simMs, net.messages[3].simMs));
});
test("catalog: statistics gathered; nearest live copy chosen, local wins", () => {
  const st = cluster.catalog.statsOf("FRIENDSHIP_EU");
  assert.ok(st.edges > 0 && st.sumDeg2 >= st.sumDeg && st.avgRowBytes > 0 && st.dupFactor >= 1);
  assert.equal(cluster.catalog.pickCopy("AF", "S2"), "S2");
  assert.equal(cluster.catalog.pickCopy("AF", "S1"), "S1");
  assert.equal(cluster.catalog.homeSite(makeUserId("SA", 3)), "S3");
});
test("localization: single-user query reads 1 seed fragment; the other 4 eliminated with a reason", async () => {
  const seed = pickDemoUser(cluster.ds);
  const r = await co.query([seed]);
  const stat = r.plan.eliminated.filter((e) => e.phase === "static");
  assert.equal(stat.length, 4);
  assert.ok(stat.every((e) => /contradicts/.test(e.reason)));
  const p1 = r.messages.filter((m) => m.phase === "1. seed lookup");
  assert.equal(p1.length, 1);
});
test("localization: run-time reduction sends each friend id only to its own fragment", async () => {
  const seed = sampleSeeds(cluster.ds, 1, 333)[0];
  const r = await co.query([seed], { strategy: "semijoin" });
  for (const p of r.plan.fragments) assert.ok(p.ids > 0, `${p.fragment} received no ids but was contacted`);
});
test("coordinator: every strategy equals the reference (single user and batch of 40)", async () => {
  const one = await compareStrategies(co, cluster.ds, [pickDemoUser(cluster.ds)]);
  for (const row of one.rows) assert.ok(row.correct, `${row.strategy} (single)`);
  const many = await compareStrategies(co, cluster.ds, sampleSeeds(cluster.ds, 40));
  for (const row of many.rows) assert.ok(row.correct, `${row.strategy} (batch)`);
  const get = (m: string) => many.rows.find((r) => r.strategy === m)!;
  assert.ok(get("semijoin").joinWanBytes <= get("broadcast").joinWanBytes, "localized sends no more than broadcast");
  assert.ok(get("optimizer").joinWanBytes < get("ship-whole").joinWanBytes / 5, "optimizer beats ship-whole");
  assert.equal(MODES.length, 6);
});
test("batch: N seeds use one message per fragment per phase", async () => {
  const seeds = sampleSeeds(cluster.ds, 40);
  const r = await co.query(seeds, { strategy: "semijoin" });
  for (const ph of ["1. seed lookup", "2. join", "3. profile fetch"]) {
    const frags = r.messages.filter((m) => m.phase === ph).map((m) => m.fragment);
    assert.equal(frags.length, new Set(frags).size, `${ph}: one message per fragment`);
    assert.ok(frags.length <= 5);
  }
});
test("optimizer: estimates within 2x of measured (semijoin, batch of 40)", async () => {
  const r = await co.query(sampleSeeds(cluster.ds, 40), { strategy: "semijoin" });
  for (const p of r.plan.fragments) {
    const est = p.estimates.semijoin.bytes;
    assert.ok(est / p.measuredBytes < 2 && p.measuredBytes / est < 2, `${p.fragment}: est ${est} vs measured ${p.measuredBytes}`);
  }
});
test("optimizer: objective can be switched to response time", async () => {
  const r = await co.query(sampleSeeds(cluster.ds, 10), { objective: "time" });
  assert.equal(r.objective, "time");
  for (const p of r.plan.fragments) {
    const best = Math.min(...Object.entries(p.estimates).filter(([s]) => s !== "broadcast").map(([, e]) => e.timeMs));
    assert.equal(p.estimates[p.chosen].timeMs, best);
  }
});
test("failover: stop S1 → AF query is served by S2; restart restores", async () => {
  const seed = pickDemoUser(cluster.ds); // an AF user
  await cluster.stopSite("S1");
  const r = await co.query([seed]);
  assert.equal(r.coordinator, "S2");
  assert.ok(sameAnswer(r.results[seed], referenceFriendsOfFriends(cluster.ds, seed, 10)));
  assert.ok(!r.messages.some((m) => m.to === "S1"));
  await cluster.startSite("S1");
  assert.equal((await co.query([seed])).coordinator, "S1");
});
test("failover: stop S3 → NA query fails with 'fragment NA is unavailable'", async () => {
  await cluster.stopSite("S3");
  await assert.rejects(co.query([makeUserId("NA", 5)]), /fragment NA is unavailable/);
  await cluster.startSite("S3");
});
test("failover: a site that dies without notice is detected and the replica is used", async () => {
  const seed = pickDemoUser(cluster.ds);
  await cluster.server("S1")!.stop(); // catalog still thinks S1 is up
  const r = await co.query([seed]); // catalog still routes to S1 first
  assert.ok(r.failovers.length > 0);
  assert.ok(sameAnswer(r.results[seed], referenceFriendsOfFriends(cluster.ds, seed, 10)));
  assert.equal(cluster.catalog.isUp("S1"), false);
  await cluster.server("S1")!.start();
  cluster.catalog.setUp("S1", true);
});
test("shutdown in-process cluster", async () => {
  await cluster.shutdown();
});
test("spawn: 4 OS processes, results match in-process mode", async () => {
  const c = await Cluster.bootstrap({ users: 3000, seed: 5, basePort: 7601, spawn: true });
  try {
    const c2 = new Coordinator(c.catalog, () => c.queryClient());
    const seeds = sampleSeeds(c.ds, 10);
    const r = await c2.query(seeds);
    for (const s of seeds) assert.ok(sameAnswer(r.results[s], referenceFriendsOfFriends(c.ds, s, 10)));
    assert.ok([...c.handles.values()].every((h) => h.proc && h.proc.pid));
  } finally {
    await c.shutdown();
  }
});

// ---------------------------------------------------------------- runner
async function run(): Promise<void> {
  const t0 = Date.now();
  let failed = 0;
  for (const t of tests) {
    const s = Date.now();
    try {
      await t.fn();
      console.log(`  PASS  ${t.name}  (${Date.now() - s} ms)`);
    } catch (e) {
      failed++;
      console.log(`  FAIL  ${t.name}\n        ${(e as Error).message.split("\n").join("\n        ")}`);
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} passed in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  if (cluster) await cluster.shutdown().catch(() => undefined);
  process.exit(failed ? 1 : 0);
}

void run();
