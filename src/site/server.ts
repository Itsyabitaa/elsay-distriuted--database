/**
 * Site server (S1-04, S3-02, S3-07, S4-01, S4-02, S5-02).
 *
 * Each site stores the fragments allocated to it and answers over HTTP/JSON:
 *   GET  /health          liveness, uptime, fragments held, request counters
 *   GET  /stats           per-fragment statistics for the optimizer (F-12)
 *   POST /load            bulk-load rows; rows violating the fragment predicate are rejected
 *   POST /semijoin        friend lists for given src ids, projected to [src, dst]
 *   POST /bloom-semijoin  friend lists for src ids matching a Bloom filter
 *   POST /expand          aggregation push-down: (seed, friend) pairs → (seed, suggestion, count)
 *   POST /scan            whole fragment
 *   POST /users           [id, name] for given ids
 * Errors return HTTP 500 (400 for malformed requests) with {"error": "..."}.
 */
import * as http from "http";
import { AddressInfo } from "net";
import { BloomFilter, BloomWire } from "../bloom";
import { rng } from "../datagen";
import { isRegion, Region, regionOf, SiteId, UserId } from "../model";

export type UserRow = [id: number, name: string, region: string, joined: number];
export type FriendRow = [src: number, dst: number, since: number];

interface UserFragment {
  kind: "USERS";
  region: Region;
  rows: Map<UserId, UserRow>;
}
interface FriendFragment {
  kind: "FRIENDSHIP";
  region: Region;
  rows: number;
  adj: Map<UserId, Array<[number, number]>>; // src -> [dst, since][]
}
type StoredFragment = UserFragment | FriendFragment;

export interface FragmentStats {
  fragment: string;
  relation: "USERS" | "FRIENDSHIP";
  region: Region;
  rows: number;
  /** distinct users (USERS rows, or distinct src values) */
  users: number;
  edges: number;
  sumDeg: number;
  sumDeg2: number;
  /** average bytes of one [src,dst] row in JSON, including the separating comma */
  avgRowBytes: number;
  /** average bytes of one full row as returned by /scan */
  avgScanRowBytes: number;
  /** sampled ratio of 2-hop paths to distinct endpoints for a typical friend set */
  dupFactor: number;
  /** average size of the friend sets used to sample dupFactor */
  dupSampleSize: number;
}

export interface SiteCounters {
  requests: number;
  bytesIn: number;
  bytesOut: number;
  errors: number;
}

export interface HealthResponse {
  site: SiteId;
  status: "ok";
  uptimeMs: number;
  fragments: string[];
  counters: SiteCounters;
}

/** Largest request body a site accepts (bulk-load chunks are well under 1 MB). */
export const MAX_BODY_BYTES = 64 * 1024 * 1024;

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

function parseFragmentName(name: unknown): { relation: "USERS" | "FRIENDSHIP"; region: Region } {
  if (typeof name !== "string") throw new HttpError(400, "fragment name required");
  const m = /^(USERS|FRIENDSHIP)_([A-Z]{2})$/.exec(name);
  if (!m || !isRegion(m[2])) throw new HttpError(400, `unknown fragment ${name}`);
  return { relation: m[1] as "USERS" | "FRIENDSHIP", region: m[2] };
}

function idList(x: unknown, what = "ids"): number[] {
  if (!Array.isArray(x)) throw new HttpError(400, `${what} must be an array`);
  for (const v of x) if (typeof v !== "number" || !Number.isInteger(v)) throw new HttpError(400, `${what} must be integers`);
  return x as number[];
}

export class SiteServer {
  private fragments = new Map<string, StoredFragment>();
  private server: http.Server | null = null;
  private startedAt = 0;
  private statsCache: FragmentStats[] | null = null;
  readonly counters: SiteCounters = { requests: 0, bytesIn: 0, bytesOut: 0, errors: 0 };

  constructor(readonly id: SiteId, public port: number, private host = "127.0.0.1") {}

  get running(): boolean {
    return this.server !== null;
  }

  get fragmentNames(): string[] {
    return [...this.fragments.keys()].sort();
  }

  async start(): Promise<void> {
    if (this.server) return;
    const srv = http.createServer((req, res) => void this.handle(req, res));
    srv.keepAliveTimeout = 5000;
    await new Promise<void>((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(this.port, this.host, () => resolve());
    });
    this.port = (srv.address() as AddressInfo).port;
    this.server = srv;
    this.startedAt = Date.now();
  }

  /** Stop listening and drop open connections. Stored data is kept (crash-stop simulation). */
  async stop(): Promise<void> {
    const srv = this.server;
    if (!srv) return;
    this.server = null;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
      srv.closeAllConnections();
    });
  }

  // -------------------------------------------------------------------------
  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    this.counters.requests++;
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > MAX_BODY_BYTES) tooLarge = true; // keep draining, but stop buffering
      else chunks.push(c as Buffer);
    }
    const raw = Buffer.concat(chunks);
    this.counters.bytesIn += size;
    let status = 200;
    let payload: unknown;
    try {
      if (tooLarge) throw new HttpError(413, `request body larger than ${MAX_BODY_BYTES} bytes`);
      const url = new URL(req.url ?? "/", "http://site");
      let body: Record<string, unknown> = {};
      if (req.method === "POST") {
        let parsed: unknown;
        try {
          parsed = raw.length ? JSON.parse(raw.toString("utf8")) : {};
        } catch {
          throw new HttpError(400, "request body is not valid JSON");
        }
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          throw new HttpError(400, "request body must be a JSON object");
        }
        body = parsed as Record<string, unknown>;
      }
      payload = this.route(req.method ?? "GET", url.pathname, body);
    } catch (e) {
      this.counters.errors++;
      status = e instanceof HttpError ? e.status : 500;
      payload = { error: (e as Error).message };
    }
    const text = JSON.stringify(payload);
    this.counters.bytesOut += Buffer.byteLength(text);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(text);
  }

  private route(method: string, path: string, body: Record<string, unknown>): unknown {
    if (method === "GET" && path === "/health") return this.health();
    if (method === "GET" && path === "/stats") return { site: this.id, fragments: this.stats() };
    if (method !== "POST") throw new HttpError(404, `no route ${method} ${path}`);
    switch (path) {
      case "/load":
        return this.load(body);
      case "/semijoin":
        return this.semijoin(body);
      case "/bloom-semijoin":
        return this.bloomSemijoin(body);
      case "/expand":
        return this.expand(body);
      case "/scan":
        return this.scan(body);
      case "/users":
        return this.users(body);
      case "/reset":
        this.fragments.clear();
        this.statsCache = null;
        return { ok: true };
      default:
        throw new HttpError(404, `no route POST ${path}`);
    }
  }

  health(): HealthResponse {
    return {
      site: this.id,
      status: "ok",
      uptimeMs: this.running ? Date.now() - this.startedAt : 0,
      fragments: this.fragmentNames,
      counters: { ...this.counters },
    };
  }

  private friendFragment(name: unknown): FriendFragment {
    const { relation } = parseFragmentName(name);
    if (relation !== "FRIENDSHIP") throw new HttpError(400, `${String(name)} is not a FRIENDSHIP fragment`);
    const f = this.fragments.get(name as string);
    if (!f || f.kind !== "FRIENDSHIP") throw new Error(`site ${this.id} does not hold ${String(name)}`);
    return f;
  }

  private userFragment(name: unknown): UserFragment {
    const { relation } = parseFragmentName(name);
    if (relation !== "USERS") throw new HttpError(400, `${String(name)} is not a USERS fragment`);
    const f = this.fragments.get(name as string);
    if (!f || f.kind !== "USERS") throw new Error(`site ${this.id} does not hold ${String(name)}`);
    return f;
  }

  /** Bulk load. The whole batch is rejected if any row breaks the fragment predicate. */
  private load(body: Record<string, unknown>): unknown {
    const name = body.fragment as string;
    const { relation, region } = parseFragmentName(name);
    if (!Array.isArray(body.rows)) throw new HttpError(400, "rows must be an array");
    const rows = body.rows as unknown[];
    if (relation === "USERS") {
      for (const r of rows) {
        const row = r as UserRow;
        if (!Array.isArray(row) || row.length !== 4 || typeof row[1] !== "string" || !Number.isInteger(row[3])) {
          throw new HttpError(400, "USERS rows are [id: integer, name: string, region, joined: integer]");
        }
        if (row[2] !== region || regionOf(row[0]) !== region) {
          throw new Error(`row ${JSON.stringify(row)} violates the predicate of ${name}: region = '${region}'`);
        }
      }
      let f = this.fragments.get(name) as UserFragment | undefined;
      if (!f || body.reset) {
        f = { kind: "USERS", region, rows: new Map() };
        this.fragments.set(name, f);
      }
      for (const r of rows) {
        const row = r as UserRow;
        f.rows.set(row[0], row);
      }
    } else {
      for (const r of rows) {
        const row = r as FriendRow;
        if (!Array.isArray(row) || row.length !== 3 || !Number.isInteger(row[2])) {
          throw new HttpError(400, "FRIENDSHIP rows are [src, dst, since] (integers)");
        }
        let ok = false;
        try {
          ok = regionOf(row[0]) === region && regionOf(row[1]) !== undefined;
        } catch {
          ok = false;
        }
        if (!ok) throw new Error(`row ${JSON.stringify(row)} violates the predicate of ${name}: regionOf(src) = '${region}'`);
      }
      let f = this.fragments.get(name) as FriendFragment | undefined;
      if (!f || body.reset) {
        f = { kind: "FRIENDSHIP", region, rows: 0, adj: new Map() };
        this.fragments.set(name, f);
      }
      for (const r of rows) {
        const [src, dst, since] = r as FriendRow;
        let l = f.adj.get(src);
        if (!l) f.adj.set(src, (l = []));
        l.push([dst, since]);
        f.rows++;
      }
    }
    this.statsCache = null;
    return { ok: true, fragment: name, loaded: rows.length };
  }

  stats(): FragmentStats[] {
    if (this.statsCache) return this.statsCache;
    const out: FragmentStats[] = [];
    for (const [name, f] of this.fragments) {
      if (f.kind === "USERS") {
        let bytes = 0;
        for (const row of f.rows.values()) bytes += JSON.stringify([row[0], row[1]]).length + 1;
        let scanBytes = 0;
        for (const row of f.rows.values()) scanBytes += JSON.stringify(row).length + 1;
        const n = f.rows.size;
        out.push({
          fragment: name,
          relation: "USERS",
          region: f.region,
          rows: n,
          users: n,
          edges: 0,
          sumDeg: 0,
          sumDeg2: 0,
          avgRowBytes: n ? bytes / n : 0,
          avgScanRowBytes: n ? scanBytes / n : 0,
          dupFactor: 1,
          dupSampleSize: 1,
        });
      } else {
        let sumDeg = 0;
        let sumDeg2 = 0;
        let bytes = 0;
        let scanBytes = 0;
        for (const [src, l] of f.adj) {
          sumDeg += l.length;
          sumDeg2 += l.length * l.length;
          for (const [dst, since] of l) {
            bytes += JSON.stringify([src, dst]).length + 1;
            scanBytes += JSON.stringify([src, dst, since]).length + 1;
          }
        }
        out.push({
          fragment: name,
          relation: "FRIENDSHIP",
          region: f.region,
          rows: f.rows,
          users: f.adj.size,
          edges: f.rows,
          sumDeg,
          sumDeg2,
          avgRowBytes: f.rows ? bytes / f.rows : 0,
          avgScanRowBytes: f.rows ? scanBytes / f.rows : 0,
          ...this.sampleDupFactor(f),
        });
      }
    }
    out.sort((a, b) => a.fragment.localeCompare(b.fragment));
    this.statsCache = out;
    return out;
  }

  /**
   * Duplicate factor: for a sampled user v, take v's friends that live in this
   * fragment (a realistic "friend set" sent here by a query), and compare the
   * number of 2-hop paths with the number of distinct endpoints.
   */
  private sampleDupFactor(f: FriendFragment): { dupFactor: number; dupSampleSize: number } {
    const srcs = [...f.adj.keys()];
    if (!srcs.length) return { dupFactor: 1, dupSampleSize: 1 };
    const r = rng(srcs.length * 31 + f.rows);
    let paths = 0;
    let distinct = 0;
    let sets = 0;
    let setSizes = 0;
    for (let i = 0; i < 200; i++) {
      const v = srcs[Math.floor(r() * srcs.length)];
      const friendsHere = (f.adj.get(v) ?? []).map(([d]) => d).filter((d) => f.adj.has(d));
      if (friendsHere.length < 2) continue;
      sets++;
      setSizes += friendsHere.length;
      const seen = new Set<number>();
      for (const fr of friendsHere) {
        for (const [d] of f.adj.get(fr) ?? []) {
          paths++;
          seen.add(d);
        }
      }
      distinct += seen.size;
    }
    return {
      dupFactor: distinct ? paths / distinct : 1,
      dupSampleSize: sets ? setSizes / sets : 1,
    };
  }

  private semijoin(body: Record<string, unknown>): unknown {
    const f = this.friendFragment(body.fragment);
    const rows: Array<[number, number]> = [];
    for (const id of idList(body.ids)) for (const [dst] of f.adj.get(id) ?? []) rows.push([id, dst]);
    return { rows };
  }

  private bloomSemijoin(body: Record<string, unknown>): unknown {
    const f = this.friendFragment(body.fragment);
    let bloom: BloomFilter;
    try {
      bloom = BloomFilter.fromWire(body.bloom as BloomWire);
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
    const rows: Array<[number, number]> = [];
    for (const [src, l] of f.adj) {
      if (!bloom.has(src)) continue;
      for (const [dst] of l) rows.push([src, dst]);
    }
    return { rows };
  }

  /** Aggregation push-down: join (seed, friend) with FRIENDSHIP and count per (seed, suggestion). */
  private expand(body: Record<string, unknown>): unknown {
    const f = this.friendFragment(body.fragment);
    if (!Array.isArray(body.pairs)) throw new HttpError(400, "pairs must be an array");
    const counts = new Map<number, Map<number, number>>();
    for (const p of body.pairs as unknown[]) {
      if (!Array.isArray(p) || p.length !== 2 || !p.every((x) => Number.isInteger(x))) {
        throw new HttpError(400, "pairs are [seed, friend] with integer ids");
      }
      const [seed, friend] = p as [number, number];
      let m = counts.get(seed);
      if (!m) counts.set(seed, (m = new Map()));
      for (const [dst] of f.adj.get(friend) ?? []) {
        if (dst === seed) continue;
        m.set(dst, (m.get(dst) ?? 0) + 1);
      }
    }
    const rows: Array<[number, number, number]> = [];
    for (const [seed, m] of counts) for (const [s, c] of m) rows.push([seed, s, c]);
    return { rows };
  }

  private scan(body: Record<string, unknown>): unknown {
    const { relation } = parseFragmentName(body.fragment);
    if (relation === "USERS") return { rows: [...this.userFragment(body.fragment).rows.values()] };
    const f = this.friendFragment(body.fragment);
    const rows: FriendRow[] = [];
    for (const [src, l] of f.adj) for (const [dst, since] of l) rows.push([src, dst, since]);
    return { rows };
  }

  private users(body: Record<string, unknown>): unknown {
    const f = this.userFragment(body.fragment);
    const rows: Array<[number, string]> = [];
    for (const id of idList(body.ids)) {
      const u = f.rows.get(id);
      if (u) rows.push([u[0], u[1]]);
    }
    return { rows };
  }
}
