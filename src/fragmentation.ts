/**
 * Fragmentation (Ch. 3) — S2-01 .. S2-04.
 *
 *  F-01/F-02  simple predicates  →  minterm predicates, contradictory ones eliminated
 *  F-03       primary horizontal fragmentation of USERS:  USERS_r = σ[region = r](USERS)
 *  F-04       derived horizontal fragmentation of FRIENDSHIP:
 *             FRIENDSHIP_r = FRIENDSHIP ⋉[src = id] USERS_r
 *  F-05       correctness rules: completeness, disjointness, reconstruction
 */
import { Dataset, Friendship, Region, REGIONS, User, UserId } from "./model";

export interface SimplePredicate {
  attribute: "region";
  op: "=";
  value: Region;
  text: string;
}

export interface Literal {
  predicate: SimplePredicate;
  positive: boolean;
}

export interface Minterm {
  literals: Literal[];
  text: string;
  contradictory: boolean;
  reason?: string;
  /** For a kept minterm: the region it selects. */
  region?: Region;
}

export interface MintermResult {
  predicates: SimplePredicate[];
  all: Minterm[];
  kept: Minterm[];
  eliminated: Minterm[];
}

export function regionPredicates(): SimplePredicate[] {
  return REGIONS.map((r) => ({ attribute: "region", op: "=", value: r, text: `region = '${r}'` }));
}

/**
 * Build all 2^n minterms and eliminate contradictory ones.
 * region is single-valued with the closed domain {NA, SA, EU, AF, AS}, so
 *  - two or more positive literals contradict (a user cannot be in two regions);
 *  - zero positive literals contradict (every user is in some region).
 */
export function generateMinterms(preds: SimplePredicate[]): MintermResult {
  const all: Minterm[] = [];
  const n = preds.length;
  for (let mask = 0; mask < 1 << n; mask++) {
    const literals: Literal[] = preds.map((p, i) => ({ predicate: p, positive: (mask & (1 << i)) !== 0 }));
    const text = literals.map((l) => (l.positive ? l.predicate.text : `¬(${l.predicate.text})`)).join(" ∧ ");
    const positives = literals.filter((l) => l.positive);
    let contradictory = false;
    let reason: string | undefined;
    let region: Region | undefined;
    if (positives.length >= 2) {
      contradictory = true;
      reason = `region cannot equal both ${positives.map((l) => l.predicate.value).join(" and ")}`;
    } else if (positives.length === 0) {
      contradictory = true;
      reason = "region must take one of its 5 domain values";
    } else {
      region = positives[0].predicate.value;
    }
    all.push({ literals, text, contradictory, reason, region });
  }
  return {
    predicates: preds,
    all,
    kept: all.filter((m) => !m.contradictory),
    eliminated: all.filter((m) => m.contradictory),
  };
}

export interface FragmentDef {
  name: string;
  relation: "USERS" | "FRIENDSHIP";
  region: Region;
  kind: "primary" | "derived";
  /** Relational-algebra definition. */
  definition: string;
  /** Predicate a tuple must satisfy to be stored in this fragment. */
  predicate: string;
}

export function userFragmentName(r: Region): string {
  return `USERS_${r}`;
}
export function friendFragmentName(r: Region): string {
  return `FRIENDSHIP_${r}`;
}

export function fragmentDefinitions(): FragmentDef[] {
  const defs: FragmentDef[] = [];
  for (const r of REGIONS) {
    defs.push({
      name: userFragmentName(r),
      relation: "USERS",
      region: r,
      kind: "primary",
      definition: `σ[region = '${r}'](USERS)`,
      predicate: `region = '${r}'`,
    });
    defs.push({
      name: friendFragmentName(r),
      relation: "FRIENDSHIP",
      region: r,
      kind: "derived",
      definition: `FRIENDSHIP ⋉[src = id] USERS_${r}`,
      predicate: `regionOf(src) = '${r}'`,
    });
  }
  return defs;
}

/** F-03: one USERS fragment per kept minterm. Every user lands in exactly one. */
export function fragmentUsers(users: User[], minterms: MintermResult): Map<Region, User[]> {
  const out = new Map<Region, User[]>();
  for (const m of minterms.kept) out.set(m.region as Region, []);
  for (const u of users) {
    const matching = minterms.kept.filter((m) => m.region === u.region);
    if (matching.length !== 1) throw new Error(`user ${u.id} matches ${matching.length} minterms`);
    out.get(u.region)!.push(u);
  }
  return out;
}

/** F-04: FRIENDSHIP_r = FRIENDSHIP ⋉[src = id] USERS_r. A dangling edge raises an error. */
export function fragmentFriendships(
  friendships: Friendship[],
  userFragments: Map<Region, User[]>,
): Map<Region, Friendship[]> {
  const owner = new Map<UserId, Region>();
  const out = new Map<Region, Friendship[]>();
  for (const [r, us] of userFragments) {
    out.set(r, []);
    for (const u of us) owner.set(u.id, r);
  }
  for (const f of friendships) {
    const r = owner.get(f.src);
    if (r === undefined) throw new Error(`dangling edge ${f.src} -> ${f.dst}: src is not in any USERS fragment`);
    if (!owner.has(f.dst)) throw new Error(`dangling edge ${f.src} -> ${f.dst}: dst is not a known user`);
    out.get(r)!.push(f);
  }
  return out;
}

export interface CorrectnessResult {
  relation: "USERS" | "FRIENDSHIP";
  completeness: boolean;
  disjointness: boolean;
  reconstruction: boolean;
  details: string;
}

function checkRelation<T>(
  relation: "USERS" | "FRIENDSHIP",
  original: T[],
  fragments: Map<Region, T[]>,
  key: (t: T) => string,
): CorrectnessResult {
  const where = new Map<string, number>();
  let fragTotal = 0;
  for (const rows of fragments.values()) {
    fragTotal += rows.length;
    for (const t of rows) {
      const k = key(t);
      where.set(k, (where.get(k) ?? 0) + 1);
    }
  }
  const origKeys = new Set(original.map(key));
  // Completeness: every original tuple is in some fragment.
  let missing = 0;
  for (const k of origKeys) if (!where.has(k)) missing++;
  // Disjointness: no tuple is in two fragments.
  let dup = 0;
  for (const c of where.values()) if (c > 1) dup++;
  // Reconstruction: the union of the fragments equals the relation (no extra tuples, same size).
  let extra = 0;
  for (const k of where.keys()) if (!origKeys.has(k)) extra++;
  const reconstruction = extra === 0 && missing === 0 && fragTotal - dup === original.length;
  return {
    relation,
    completeness: missing === 0,
    disjointness: dup === 0,
    reconstruction,
    details: `${original.length} tuples, ${fragments.size} fragments holding ${fragTotal}; missing ${missing}, duplicated ${dup}, extra ${extra}`,
  };
}

export function checkCorrectness(
  ds: Dataset,
  userFragments: Map<Region, User[]>,
  friendFragments: Map<Region, Friendship[]>,
): CorrectnessResult[] {
  return [
    checkRelation("USERS", ds.users, userFragments, (u) => String(u.id)),
    checkRelation("FRIENDSHIP", ds.friendships, friendFragments, (f) => `${f.src}>${f.dst}`),
  ];
}

export interface Fragmentation {
  minterms: MintermResult;
  definitions: FragmentDef[];
  users: Map<Region, User[]>;
  friendships: Map<Region, Friendship[]>;
  correctness: CorrectnessResult[];
}

export function fragment(ds: Dataset): Fragmentation {
  const minterms = generateMinterms(regionPredicates());
  const users = fragmentUsers(ds.users, minterms);
  const friendships = fragmentFriendships(ds.friendships, users);
  return {
    minterms,
    definitions: fragmentDefinitions(),
    users,
    friendships,
    correctness: checkCorrectness(ds, users, friendships),
  };
}
