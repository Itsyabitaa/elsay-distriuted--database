/**
 * Cluster bootstrap (S3-01, S6-01): design → start sites → bulk load → gather statistics.
 *
 * One call generates the data, fragments and allocates it, starts the four
 * sites (in this process, or as separate OS processes with spawn: true), loads
 * every primary and replica copy, and pulls statistics into the catalog.
 * Load traffic is metered by its own client so it is reported apart from query traffic.
 */
import { ChildProcess, spawn } from "child_process";
import * as path from "path";
import { allocate, Allocation } from "./allocation";
import { Catalog } from "./catalog";
import { generate } from "./datagen";
import { fragment, Fragmentation, friendFragmentName, userFragmentName } from "./fragmentation";
import { Dataset, REGIONS, SiteId, SITE_IDS, siteInfo } from "./model";
import { Message, NetClient } from "./net/client";
import { FriendRow, SiteServer, UserRow } from "./site/server";

export interface ClusterOptions {
  users?: number;
  seed?: number;
  updatesPerUser?: number;
  /** Run each site as its own OS process. */
  spawn?: boolean;
  /** Sleep for simulated WAN time on query messages. */
  delay?: boolean;
  /** Port of S1; S2..S4 use the next ports. Default 7101. */
  basePort?: number;
  /** Rows per /load request. */
  chunk?: number;
  onMessage?: (m: Message) => void;
  log?: (s: string) => void;
}

interface SiteHandle {
  id: SiteId;
  port: number;
  inproc?: SiteServer;
  proc?: ChildProcess;
  running: boolean;
}

export interface LoadReport {
  messages: number;
  bytes: number;
  wanBytes: number;
  ms: number;
}

export class Cluster {
  readonly handles = new Map<SiteId, SiteHandle>();
  catalog!: Catalog;
  loadReport: LoadReport = { messages: 0, bytes: 0, wanBytes: 0, ms: 0 };
  /** Control-plane client (stats, health) — not counted as query traffic. */
  control!: NetClient;

  private constructor(
    readonly ds: Dataset,
    readonly frag: Fragmentation,
    readonly alloc: Allocation,
    readonly opts: ClusterOptions,
  ) {}

  static async bootstrap(opts: ClusterOptions = {}): Promise<Cluster> {
    const log = opts.log ?? (() => undefined);
    const t0 = Date.now();
    const ds = generate({ users: opts.users ?? 20000, seed: opts.seed ?? 42 });
    const frag = fragment(ds);
    const alloc = allocate(frag, { updatesPerUser: opts.updatesPerUser ?? 4 });
    const c = new Cluster(ds, frag, alloc, opts);
    log(`designed ${ds.users.length} users / ${ds.friendships.length} friendships in ${Date.now() - t0} ms`);

    const base = opts.basePort ?? 7101;
    const ports = {} as Record<SiteId, number>;
    SITE_IDS.forEach((id, i) => (ports[id] = base + i));
    c.catalog = new Catalog(frag.definitions, alloc, ports);
    c.control = new NetClient({ urlOf: c.catalog.urlOf });
    for (const id of SITE_IDS) c.handles.set(id, { id, port: ports[id], running: false });
    try {
      await Promise.all(SITE_IDS.map((id) => c.startProcess(id)));
      log(`started 4 sites (${opts.spawn ? "separate processes" : "in-process"}) on ports ${base}-${base + 3}`);
      const t1 = Date.now();
      await c.loadAll();
      c.loadReport.ms = Date.now() - t1;
      log(`loaded all copies: ${c.loadReport.messages} messages, ${(c.loadReport.bytes / 1e6).toFixed(1)} MB (${(c.loadReport.wanBytes / 1e6).toFixed(1)} MB over WAN)`);
      await c.catalog.refreshStats(c.control);
    } catch (e) {
      await c.shutdown();
      throw e;
    }
    return c;
  }

  /** A fresh metered client for one query. */
  queryClient(): NetClient {
    return new NetClient({ urlOf: this.catalog.urlOf, delay: this.opts.delay ?? false, onMessage: this.opts.onMessage });
  }

  private async startProcess(id: SiteId): Promise<void> {
    const h = this.handles.get(id)!;
    if (this.opts.spawn) {
      const script = path.join(__dirname, "bin", "site.js");
      const proc = spawn(process.execPath, [script, "--id", id, "--port", String(h.port)], {
        stdio: ["ignore", "ignore", "inherit"],
      });
      h.proc = proc;
      proc.on("exit", () => {
        h.running = false;
      });
      // Wait until the process answers /health.
      const deadline = Date.now() + 10_000;
      for (;;) {
        try {
          await this.control.call(id, id, "/health");
          break;
        } catch {
          if (Date.now() > deadline) throw new Error(`site ${id} did not start`);
          await new Promise((r) => setTimeout(r, 100));
        }
      }
    } else {
      if (!h.inproc) h.inproc = new SiteServer(id, h.port);
      await h.inproc.start();
    }
    h.running = true;
  }

  /** Load every copy (primary and replicas) of every allocation unit. */
  private async loadAll(only?: SiteId): Promise<void> {
    const loader = new NetClient({ urlOf: this.catalog.urlOf });
    const chunk = this.opts.chunk ?? 20000;
    const tasks: Array<() => Promise<unknown>> = [];
    for (const r of REGIONS) {
      const userRows: UserRow[] = (this.frag.users.get(r) ?? []).map((u) => [u.id, u.name, u.region, u.joined]);
      const friendRows: FriendRow[] = (this.frag.friendships.get(r) ?? []).map((f) => [f.src, f.dst, f.since]);
      const primary = this.alloc.primaries[r];
      for (const site of this.catalog.copies(r)) {
        if (only && site !== only) continue;
        tasks.push(async () => {
          for (const [name, rows] of [
            [userFragmentName(r), userRows],
            [friendFragmentName(r), friendRows],
          ] as const) {
            if (rows.length === 0) {
              await loader.call(primary, site, "/load", { fragment: name, rows: [], reset: true });
            }
            for (let i = 0; i < rows.length; i += chunk) {
              await loader.call(primary, site, "/load", { fragment: name, rows: rows.slice(i, i + chunk), reset: i === 0 });
            }
          }
        });
      }
    }
    await loader.phase("load", tasks);
    const t = loader.totals();
    this.loadReport.messages += t.messages;
    this.loadReport.bytes += t.requestBytes + t.responseBytes;
    this.loadReport.wanBytes += t.wanBytes;
  }

  /** Crash-stop a site (F-36). The catalog marks it down immediately. */
  async stopSite(id: SiteId): Promise<void> {
    const h = this.handles.get(id);
    if (!h) throw new Error(`unknown site ${id}`);
    if (h.inproc) await h.inproc.stop();
    if (h.proc) {
      const p = h.proc;
      h.proc = undefined;
      await new Promise<void>((resolve) => {
        if (p.exitCode !== null) return resolve();
        p.once("exit", () => resolve());
        p.kill();
      });
    }
    h.running = false;
    this.catalog.setUp(id, false);
  }

  /** Restart a site. A spawned process starts empty, so its copies are reloaded. */
  async startSite(id: SiteId): Promise<void> {
    const h = this.handles.get(id);
    if (!h) throw new Error(`unknown site ${id}`);
    if (h.running) return;
    await this.startProcess(id);
    if (this.opts.spawn) await this.loadAll(id);
    this.catalog.setUp(id, true);
  }

  isRunning(id: SiteId): boolean {
    return this.handles.get(id)?.running ?? false;
  }

  /** In-process server object (undefined in spawn mode). */
  server(id: SiteId): SiteServer | undefined {
    return this.handles.get(id)?.inproc;
  }

  describe(): string {
    return SITE_IDS.map((id) => `${id} ${siteInfo(id).city}: ${this.catalog.fragmentsAt(id).join(", ")}`).join("\n");
  }

  async shutdown(): Promise<void> {
    for (const h of this.handles.values()) {
      if (h.inproc) await h.inproc.stop();
      if (h.proc && h.proc.exitCode === null) h.proc.kill();
      h.running = false;
    }
  }
}
