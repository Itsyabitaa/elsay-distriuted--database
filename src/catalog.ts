/**
 * Global directory / catalog (S3-03, F-11, F-13, S5-03 F-36).
 *
 * Holds fragment definitions, the sites and their status, where every copy of
 * every allocation unit lives, and the per-fragment statistics gathered from
 * the sites. It also chooses which copy a query should read: the nearest copy
 * on a site that is up, with a local copy always winning.
 */
import { Allocation, copiesOf, siteLatency } from "./allocation";
import { FragmentDef, friendFragmentName, userFragmentName } from "./fragmentation";
import { Region, REGIONS, regionOf, SiteId, SITE_IDS, siteInfo, UserId } from "./model";
import { NetClient } from "./net/client";
import { FragmentStats } from "./site/server";

export class FragmentUnavailableError extends Error {
  constructor(public region: Region) {
    super(`fragment ${region} is unavailable`);
  }
}

export interface SiteEntry {
  id: SiteId;
  city: string;
  url: string;
  port: number;
  up: boolean;
  lastPingMs: number | null;
  lastChange: number;
}

export class Catalog {
  readonly sites = new Map<SiteId, SiteEntry>();
  readonly stats = new Map<string, FragmentStats>();

  constructor(
    readonly definitions: FragmentDef[],
    readonly allocation: Allocation,
    ports: Record<SiteId, number>,
    host = "127.0.0.1",
  ) {
    for (const id of SITE_IDS) {
      this.sites.set(id, {
        id,
        city: siteInfo(id).city,
        port: ports[id],
        url: `http://${host}:${ports[id]}`,
        up: true,
        lastPingMs: null,
        lastChange: Date.now(),
      });
    }
  }

  urlOf = (id: SiteId): string => {
    const s = this.sites.get(id);
    if (!s) throw new Error(`unknown site ${id}`);
    return s.url;
  };

  isUp(id: SiteId): boolean {
    return this.sites.get(id)?.up ?? false;
  }

  setUp(id: SiteId, up: boolean): void {
    const s = this.sites.get(id);
    if (s && s.up !== up) {
      s.up = up;
      s.lastChange = Date.now();
    }
  }

  /** All sites holding unit r (primary first), regardless of status. */
  copies(r: Region): SiteId[] {
    return copiesOf(this.allocation, r);
  }

  /** Fragments stored on a site. */
  fragmentsAt(site: SiteId): string[] {
    const out: string[] = [];
    for (const r of REGIONS) if (this.copies(r).includes(site)) out.push(userFragmentName(r), friendFragmentName(r));
    return out;
  }

  /**
   * Replica selection: nearest copy on a live site; a local copy (latency 0) wins.
   * Throws FragmentUnavailableError if every copy is down.
   */
  pickCopy(r: Region, from: SiteId, exclude: SiteId[] = []): SiteId {
    const live = this.copies(r).filter((s) => this.isUp(s) && !exclude.includes(s));
    if (!live.length) throw new FragmentUnavailableError(r);
    live.sort((a, b) => siteLatency(from, a) - siteLatency(from, b));
    return live[0];
  }

  /** Home site of a user: the primary of its unit, or the nearest live replica on failover. */
  homeSite(id: UserId): SiteId {
    const r = regionOf(id);
    return this.pickCopy(r, this.allocation.primaries[r]);
  }

  primaryOf(r: Region): SiteId {
    return this.allocation.primaries[r];
  }

  /** F-12: pull fragment statistics from every live site (the primary's numbers win). */
  async refreshStats(net: NetClient, from: SiteId = "S3"): Promise<void> {
    for (const site of SITE_IDS) {
      if (!this.isUp(site)) continue;
      const res = await net.call<{ fragments: FragmentStats[] }>(from, site, "/stats");
      for (const st of res.fragments) {
        const isPrimary = this.allocation.primaries[st.region] === site;
        if (isPrimary || !this.stats.has(st.fragment)) this.stats.set(st.fragment, st);
      }
    }
  }

  statsOf(fragment: string): FragmentStats {
    const s = this.stats.get(fragment);
    if (!s) throw new Error(`no statistics for ${fragment}; call refreshStats first`);
    return s;
  }
}
