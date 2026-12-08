/**
 * Data model (S1-02, F-27).
 *
 * Global schema:
 *   USERS(id, name, region, joined)
 *   FRIENDSHIP(src, dst, since)        -- every friendship stored both ways
 *
 * User ids are region-encoded integers: id = regionCode * ID_SPACE + n.
 * That lets any component find the home region of a user from the id alone,
 * which is what makes static fragment elimination possible (Ch. 4).
 */

export const REGIONS = ["NA", "SA", "EU", "AF", "AS"] as const;
export type Region = (typeof REGIONS)[number];

export const REGION_NAMES: Record<Region, string> = {
  NA: "North America",
  SA: "South America",
  EU: "Europe",
  AF: "Africa",
  AS: "Asia",
};

/** Region code used inside user ids (1-based so that no valid id is < ID_SPACE). */
export const REGION_CODE: Record<Region, number> = { NA: 1, SA: 2, EU: 3, AF: 4, AS: 5 };

/** Size of the per-region id space: n must be in [0, ID_SPACE). */
export const ID_SPACE = 1_000_000;

export type UserId = number;

export interface User {
  id: UserId;
  name: string;
  region: Region;
  joined: number; // year joined
}

export interface Friendship {
  src: UserId;
  dst: UserId;
  since: number; // year the friendship started
}

export type SiteId = "S1" | "S2" | "S3" | "S4";
export const SITE_IDS: SiteId[] = ["S1", "S2", "S3", "S4"];

export interface SiteInfo {
  id: SiteId;
  city: string;
  /** Region the site is physically located in (used for latency). */
  location: Region;
  port: number;
  /** Storage capacity in rows (USERS + FRIENDSHIP rows). */
  capacityRows: number;
}

/** The four sites of the system. SA has no site of its own. */
export const SITES: SiteInfo[] = [
  { id: "S1", city: "Johannesburg", location: "AF", port: 7101, capacityRows: 0 },
  { id: "S2", city: "Frankfurt", location: "EU", port: 7102, capacityRows: 0 },
  { id: "S3", city: "Virginia", location: "NA", port: 7103, capacityRows: 0 },
  { id: "S4", city: "Singapore", location: "AS", port: 7104, capacityRows: 0 },
];

export function siteInfo(id: SiteId): SiteInfo {
  const s = SITES.find((x) => x.id === id);
  if (!s) throw new Error(`unknown site ${id}`);
  return s;
}

export function isRegion(x: unknown): x is Region {
  return typeof x === "string" && (REGIONS as readonly string[]).includes(x);
}

export function makeUserId(region: Region, n: number): UserId {
  if (!isRegion(region)) throw new Error(`unknown region ${String(region)}`);
  if (!Number.isInteger(n) || n < 0 || n >= ID_SPACE) {
    throw new Error(`user number ${n} out of range [0, ${ID_SPACE})`);
  }
  return REGION_CODE[region] * ID_SPACE + n;
}

/** Decode the home region of a user id. Throws on malformed ids. */
export function regionOf(id: UserId): Region {
  if (typeof id !== "number" || !Number.isInteger(id) || id < ID_SPACE) {
    throw new Error(`malformed user id ${String(id)}`);
  }
  const code = Math.floor(id / ID_SPACE);
  const region = REGIONS.find((r) => REGION_CODE[r] === code);
  if (!region) throw new Error(`malformed user id ${id}: unknown region code ${code}`);
  return region;
}

export function userNumber(id: UserId): number {
  regionOf(id); // validates
  return id % ID_SPACE;
}

export interface Dataset {
  users: User[];
  friendships: Friendship[];
  seed: number;
}
