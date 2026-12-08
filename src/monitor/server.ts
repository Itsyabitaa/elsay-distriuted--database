#!/usr/bin/env node
/**
 * Monitor server (S5-01, S5-02, S5-03; F-29, F-30, F-35, F-36).
 *
 *   npm run monitor -- [--port 7100] [--users N] [--seed N] [--updates N] [--spawn] [--no-delay]
 *
 *   GET  /                      dashboard (single offline HTML file, no external libraries)
 *   GET  /api/overview          design: graph, fragments, allocation, sites, latency
 *   GET  /api/status            live site status and counters
 *   POST /api/query             run friends-of-friends     {user?, region?, batch?, strategy?, objective?, k?}
 *   POST /api/compare           run every strategy         (same body)
 *   POST /api/sites/:id/stop    crash-stop a site
 *   POST /api/sites/:id/start   restart a site
 *   GET  /api/events            Server-Sent Events: status, query, messages
 * Bad input returns HTTP 400 with {"error": "..."}.
 */
import * as fs from "fs";
import * as http from "http";
import * as path from "path";
import { REGION_LATENCY_MS, siteLatency } from "../allocation";
import { FragmentUnavailableError } from "../catalog";
import { Cluster } from "../cluster";
import { compareStrategies, pickDemoUser } from "../compare";
import { Coordinator, QueryResult } from "../coordinator";
import { graphStats, GraphStats } from "../datagen";
import { isRegion, Region, REGION_NAMES, REGIONS, regionOf, SiteId, SITE_IDS, siteInfo, UserId } from "../model";
import { Message } from "../net/client";
import { isMode, Mode, Objective } from "../query/optimizer";
import { HealthResponse, SiteCounters } from "../site/server";
import { parseArgs } from "../demo";

class BadRequest extends Error {}

interface SiteStatus {
  id: SiteId;
  city: string;
  up: boolean;
  pingMs: number | null;
  uptimeMs: number;
  counters: SiteCounters;
  fragments: string[];
  lastChange: number;
}

interface QuerySummary {
  id: number;
  at: number;
  kind: "query" | "compare";
  seeds: number;
  firstSeed: UserId;
  strategy: string;
  objective: string;
  coordinator: SiteId | null;
  wanBytes: number;
  simMs: number;
  messages: number;
  ok: boolean;
  error?: string;
  failovers: string[];
}

export class Monitor {
  private clients = new Set<http.ServerResponse>();
  private status = new Map<SiteId, SiteStatus>();
  private history: QuerySummary[] = [];
  private feed: Message[] = [];
  private pending: Message[] = [];
  private queryCount = 0;
  private lastCompare: unknown = null;
  private wanTotal = 0;
  private timer: NodeJS.Timeout | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private server: http.Server | null = null;
  private stats!: GraphStats;
  private co!: Coordinator;
  private html: string;

  constructor(readonly cluster: Cluster) {
    this.html = Monitor.loadDashboard();
    for (const id of SITE_IDS) {
      this.status.set(id, {
        id,
        city: siteInfo(id).city,
        up: true,
        pingMs: null,
        uptimeMs: 0,
        counters: { requests: 0, bytesIn: 0, bytesOut: 0, errors: 0 },
        fragments: cluster.catalog.fragmentsAt(id),
        lastChange: Date.now(),
      });
    }
  }

  static loadDashboard(): string {
    for (const p of [path.join(__dirname, "dashboard.html"), path.join(__dirname, "..", "..", "src", "monitor", "dashboard.html")]) {
      if (fs.existsSync(p)) return fs.readFileSync(p, "utf8");
    }
    throw new Error("dashboard.html not found");
  }

  /** Message hook installed on the cluster's query clients. */
  onMessage = (m: Message): void => {
    this.wanTotal += m.wanBytes;
    this.feed.push(m);
    if (this.feed.length > 500) this.feed.splice(0, this.feed.length - 500);
    this.pending.push(m);
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        this.broadcast("messages", this.pending.splice(0));
      }, 150);
    }
  };

  async start(port: number): Promise<void> {
    this.stats = graphStats(this.cluster.ds);
    this.co = new Coordinator(this.cluster.catalog, () => this.cluster.queryClient());
    const srv = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(port, "127.0.0.1", () => resolve());
    });
    this.server = srv;
    await this.pingAll();
    this.timer = setInterval(() => void this.pingAll(), 2000);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    for (const c of this.clients) c.end();
    this.clients.clear();
    const srv = this.server;
    if (srv) {
      await new Promise<void>((r) => {
        srv.close(() => r());
        srv.closeAllConnections();
      });
    }
  }

  /** S5-02: ping every site; update the catalog so queries fail over. */
  async pingAll(): Promise<void> {
    await Promise.all(
      SITE_IDS.map(async (id) => {
        const st = this.status.get(id)!;
        const t = Date.now();
        try {
          const res = await fetch(this.cluster.catalog.urlOf(id) + "/health", { signal: AbortSignal.timeout(1500) });
          const h = (await res.json()) as HealthResponse;
          if (!st.up) st.lastChange = Date.now();
          st.up = true;
          st.pingMs = Date.now() - t;
          st.uptimeMs = h.uptimeMs;
          st.counters = h.counters;
          st.fragments = h.fragments;
          this.cluster.catalog.setUp(id, true);
        } catch {
          if (st.up) st.lastChange = Date.now();
          st.up = false;
          st.pingMs = null;
          st.uptimeMs = 0;
          this.cluster.catalog.setUp(id, false);
        }
      }),
    );
    this.broadcast("status", this.statusPayload());
  }

  statusPayload(): unknown {
    return {
      sites: [...this.status.values()],
      header: {
        sitesOnline: [...this.status.values()].filter((s) => s.up).length,
        sites: SITE_IDS.length,
        users: this.stats.users,
        friendships: this.stats.friendships,
        queries: this.queryCount,
        wanBytes: this.wanTotal,
      },
    };
  }

  overview(): unknown {
    const c = this.cluster;
    const a = c.alloc;
    const f = c.frag;
    return {
      graph: this.stats,
      regions: REGIONS.map((r) => ({ id: r, name: REGION_NAMES[r] })),
      sites: SITE_IDS.map((id) => ({ ...siteInfo(id), fragments: c.catalog.fragmentsAt(id) })),
      siteLatency: SITE_IDS.map((x) => SITE_IDS.map((y) => siteLatency(x, y))),
      regionLatency: REGION_LATENCY_MS,
      minterms: {
        total: f.minterms.all.length,
        eliminated: f.minterms.eliminated.length,
        kept: f.minterms.kept.map((m) => ({ text: m.text, region: m.region })),
        reasons: summarizeReasons(f.minterms.eliminated.map((m) => m.reason ?? "")),
      },
      fragments: f.definitions.map((d) => ({
        ...d,
        stats: c.catalog.stats.get(d.name) ?? null,
        copies: c.catalog.copies(d.region),
        primary: a.primaries[d.region],
      })),
      correctness: f.correctness,
      allocation: {
        units: a.units,
        workload: a.workload,
        cost: a.cost,
        primaries: a.primaries,
        replicas: a.replicas,
        candidates: a.candidates,
        capacity: a.capacity,
        used: a.used,
      },
      load: c.loadReport,
      demoUser: pickDemoUser(c.ds),
      modes: ["optimizer", "semijoin", "bloom", "expand", "broadcast", "ship-whole"],
    };
  }

  private parseQuery(body: Record<string, unknown>): { seeds: UserId[]; strategy: Mode; objective: Objective; k: number } {
    const strategy = body.strategy ?? "optimizer";
    if (!isMode(strategy)) throw new BadRequest(`unknown strategy ${String(strategy)}`);
    const objective = body.objective ?? "bytes";
    if (objective !== "bytes" && objective !== "time") throw new BadRequest("objective must be 'bytes' or 'time'");
    const k = body.k === undefined || body.k === "" ? 10 : Number(body.k);
    if (!Number.isInteger(k) || k < 1 || k > 100) throw new BadRequest("k must be an integer 1-100");
    const batch = body.batch === undefined || body.batch === "" ? 1 : Number(body.batch);
    if (!Number.isInteger(batch) || batch < 1 || batch > 500) throw new BadRequest("batch must be an integer 1-500");
    const region = body.region === undefined || body.region === "" || body.region === "any" ? undefined : body.region;
    if (region !== undefined && !isRegion(region)) throw new BadRequest(`unknown region ${String(region)}`);
    const known = new Set(this.cluster.ds.users.map((u) => u.id));
    let seeds: UserId[];
    if (body.user !== undefined && body.user !== "") {
      const id = Number(body.user);
      if (!Number.isInteger(id)) throw new BadRequest(`user must be an integer id, got ${JSON.stringify(body.user)}`);
      try {
        regionOf(id);
      } catch (e) {
        throw new BadRequest((e as Error).message);
      }
      if (!known.has(id)) throw new BadRequest(`user ${id} does not exist`);
      seeds = [id];
      if (batch > 1) seeds.push(...this.pickSeeds(batch - 1, regionOf(id)).filter((s) => s !== id));
    } else {
      seeds = this.pickSeeds(batch, region as Region | undefined);
    }
    return { seeds, strategy, objective, k };
  }

  private pickSeeds(n: number, region?: Region): UserId[] {
    const pool = region ? this.cluster.ds.users.filter((u) => u.region === region) : this.cluster.ds.users;
    const out = new Set<UserId>();
    while (out.size < Math.min(n, pool.length)) out.add(pool[Math.floor(Math.random() * pool.length)].id);
    return [...out];
  }

  private record(kind: "query" | "compare", seeds: UserId[], strategy: string, objective: string, r: QueryResult | null, err?: string): QuerySummary {
    this.queryCount++;
    const s: QuerySummary = {
      id: this.queryCount,
      at: Date.now(),
      kind,
      seeds: seeds.length,
      firstSeed: seeds[0],
      strategy,
      objective,
      coordinator: r?.coordinator ?? null,
      wanBytes: r?.traffic.wanBytes ?? 0,
      simMs: r?.traffic.simMs ?? 0,
      messages: r?.traffic.messages ?? 0,
      ok: !err,
      error: err,
      failovers: r?.failovers ?? [],
    };
    this.history.unshift(s);
    if (this.history.length > 200) this.history.pop();
    this.broadcast("query", s);
    this.broadcast("status", this.statusPayload());
    return s;
  }

  private async runQuery(body: Record<string, unknown>): Promise<unknown> {
    const q = this.parseQuery(body);
    try {
      const r = await this.co.query(q.seeds, { strategy: q.strategy, objective: q.objective, k: q.k });
      this.record("query", q.seeds, q.strategy, q.objective, r);
      return {
        ...r,
        seedRegions: Object.fromEntries(q.seeds.map((s) => [s, regionOf(s)])),
        results: Object.fromEntries(Object.entries(r.results).slice(0, 20)),
        messages: r.messages.slice(0, 300),
      };
    } catch (e) {
      this.record("query", q.seeds, q.strategy, q.objective, null, (e as Error).message);
      throw e;
    }
  }

  private async runCompare(body: Record<string, unknown>): Promise<unknown> {
    const q = this.parseQuery(body);
    try {
      const { rows, results } = await compareStrategies(this.co, this.cluster.ds, q.seeds, { objective: q.objective, k: q.k });
      this.record("compare", q.seeds, "all strategies", q.objective, results.get("optimizer") ?? null);
      this.lastCompare = { seeds: q.seeds.length, firstSeed: q.seeds[0], objective: q.objective, rows };
      return this.lastCompare;
    } catch (e) {
      this.record("compare", q.seeds, "all strategies", q.objective, null, (e as Error).message);
      throw e;
    }
  }

  private broadcast(event: string, data: unknown): void {
    const text = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of this.clients) c.write(text);
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://monitor");
    const send = (status: number, payload: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(payload));
    };
    try {
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(this.html);
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/events") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        res.write(`event: status\ndata: ${JSON.stringify(this.statusPayload())}\n\n`);
        res.write(`event: history\ndata: ${JSON.stringify({ queries: this.history, messages: this.feed.slice(-200) })}\n\n`);
        this.clients.add(res);
        req.on("close", () => this.clients.delete(res));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/overview") return send(200, this.overview());
      if (req.method === "GET" && url.pathname === "/api/status") return send(200, this.statusPayload());
      if (req.method === "GET" && url.pathname === "/api/history") return send(200, { queries: this.history, messages: this.feed.slice(-200), lastCompare: this.lastCompare });

      if (req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        let body: Record<string, unknown> = {};
        if (chunks.length) {
          try {
            body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
          } catch {
            throw new BadRequest("request body is not valid JSON");
          }
          if (typeof body !== "object" || body === null || Array.isArray(body)) throw new BadRequest("body must be a JSON object");
        }
        if (url.pathname === "/api/query") return send(200, await this.runQuery(body));
        if (url.pathname === "/api/compare") return send(200, await this.runCompare(body));
        const m = /^\/api\/sites\/(S[1-4])\/(stop|start)$/.exec(url.pathname);
        if (m) {
          const id = m[1] as SiteId;
          if (m[2] === "stop") await this.cluster.stopSite(id);
          else await this.cluster.startSite(id);
          await this.pingAll();
          return send(200, { ok: true, site: id, action: m[2] });
        }
        if (/^\/api\/sites\//.test(url.pathname)) throw new BadRequest(`unknown site or action in ${url.pathname}`);
      }
      send(404, { error: `no route ${req.method} ${url.pathname}` });
    } catch (e) {
      // 400 = bad input, 503 = the data needed is on sites that are down, 500 = anything else
      send(e instanceof BadRequest ? 400 : e instanceof FragmentUnavailableError ? 503 : 500, { error: (e as Error).message });
    }
  }
}

function summarizeReasons(reasons: string[]): Array<{ reason: string; count: number }> {
  const m = new Map<string, number>();
  for (const r of reasons) {
    const key = r.startsWith("region cannot") ? "two or more positive literals — region is single-valued" : r;
    m.set(key, (m.get(key) ?? 0) + 1);
  }
  return [...m].map(([reason, count]) => ({ reason, count }));
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const a = parseArgs(argv);
  const i = argv.indexOf("--port");
  const port = i >= 0 ? Number(argv[i + 1]) : 7100;
  const sitePortIdx = argv.indexOf("--site-port");
  let monitor: Monitor | null = null;
  const cluster = await Cluster.bootstrap({
    users: a.users,
    seed: a.seed,
    updatesPerUser: a.updates,
    spawn: a.spawn,
    delay: a.delay,
    basePort: sitePortIdx >= 0 ? Number(argv[sitePortIdx + 1]) : 7101,
    onMessage: (m) => monitor?.onMessage(m),
    log: (s) => console.log(s),
  });
  monitor = new Monitor(cluster);
  await monitor.start(port);
  console.log(`\nMonitor running at http://127.0.0.1:${port}  (Ctrl+C to stop)`);
  const shutdown = async () => {
    await monitor?.stop();
    await cluster.shutdown();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
