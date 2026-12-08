/**
 * Bloom filter over integer user ids (S4-01, F-22).
 * Each of the k hash functions is an independently seeded 32-bit mixer, so tiny
 * filters (a handful of ids) behave as the theory predicts. No false negatives by construction.
 */

function mix32(x: number, seed: number): number {
  // murmur3 fmix32 over (x xor seed), with the high part of the id folded in.
  let h = (x ^ seed ^ Math.floor(x / 4294967296)) >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

export interface BloomWire {
  m: number;
  k: number;
  bits: string; // base64
}

export class BloomFilter {
  static readonly MAX_BITS = 1 << 30; // 128 MB filter
  static readonly MAX_HASHES = 32;
  readonly bits: Uint8Array;
  constructor(readonly m: number, readonly k: number, bits?: Uint8Array) {
    // Limits protect a site from filters that would take forever to evaluate or exhaust memory.
    if (!Number.isInteger(m) || !Number.isInteger(k) || m < 8 || m > BloomFilter.MAX_BITS || k < 1 || k > BloomFilter.MAX_HASHES) {
      throw new Error(`bad bloom parameters (need integer 8 ≤ m ≤ ${BloomFilter.MAX_BITS}, 1 ≤ k ≤ ${BloomFilter.MAX_HASHES})`);
    }
    this.bits = bits ?? new Uint8Array(Math.ceil(m / 8));
  }

  /** Optimal size for n items at false-positive rate p. */
  static params(n: number, p: number): { m: number; k: number } {
    const nn = Math.max(1, n);
    const m = Math.max(64, Math.ceil((-nn * Math.log(p)) / (Math.LN2 * Math.LN2)));
    const k = Math.min(16, Math.max(1, Math.round((m / nn) * Math.LN2)));
    return { m, k };
  }

  static create(n: number, p: number): BloomFilter {
    const { m, k } = BloomFilter.params(n, p);
    return new BloomFilter(m, k);
  }

  static of(ids: Iterable<number>, n: number, p: number): BloomFilter {
    const f = BloomFilter.create(n, p);
    for (const id of ids) f.add(id);
    return f;
  }

  /** Bytes of the base64 filter on the wire. */
  static wireBytes(n: number, p: number): number {
    const { m } = BloomFilter.params(n, p);
    return 4 * Math.ceil(Math.ceil(m / 8) / 3);
  }

  private positions(id: number): number[] {
    const out: number[] = [];
    for (let i = 0; i < this.k; i++) out.push(mix32(id, (0x9747b28c + Math.imul(i + 1, 0x61c88647)) >>> 0) % this.m);
    return out;
  }

  add(id: number): void {
    for (const p of this.positions(id)) this.bits[p >>> 3] |= 1 << (p & 7);
  }

  has(id: number): boolean {
    for (const p of this.positions(id)) if ((this.bits[p >>> 3] & (1 << (p & 7))) === 0) return false;
    return true;
  }

  toWire(): BloomWire {
    return { m: this.m, k: this.k, bits: Buffer.from(this.bits).toString("base64") };
  }

  static fromWire(w: BloomWire): BloomFilter {
    if (!w || typeof w.m !== "number" || typeof w.k !== "number" || typeof w.bits !== "string") {
      throw new Error("malformed bloom filter");
    }
    const bits = new Uint8Array(Buffer.from(w.bits, "base64"));
    if (bits.length !== Math.ceil(w.m / 8)) throw new Error("bloom filter size does not match m");
    return new BloomFilter(w.m, w.k, bits);
  }
}
