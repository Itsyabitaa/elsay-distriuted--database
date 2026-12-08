/**
 * Metered network client (S1-05, F-26).
 *
 * - Every message records request and response bytes (JSON body sizes).
 * - A call between a site and itself is local: it counts 0 WAN bytes and 0 ms.
 * - Simulated time of a message = 2 x latency + bytes / 100 Mbit/s.
 * - Calls issued together form a phase; a phase takes as long as its slowest call.
 * - Optionally sleeps for the simulated time so the demo "feels" the WAN.
 */
import { messageTimeMs } from "../allocation";
import { SiteId } from "../model";

export interface Message {
  seq: number;
  phase: string;
  from: SiteId;
  to: SiteId;
  endpoint: string;
  fragment?: string;
  requestBytes: number;
  responseBytes: number;
  wanBytes: number;
  simMs: number;
  ok: boolean;
  error?: string;
  at: number;
}

export interface PhaseRecord {
  name: string;
  simMs: number;
  messages: number;
  wanBytes: number;
}

export class SiteUnavailableError extends Error {
  constructor(public site: SiteId, cause: string) {
    super(`site ${site} is unavailable: ${cause}`);
  }
}

export class SiteRequestError extends Error {
  constructor(public site: SiteId, public status: number, message: string) {
    super(`site ${site} returned HTTP ${status}: ${message}`);
  }
}

export interface ClientOptions {
  /** Resolves a site id to its HTTP base URL. */
  urlOf: (site: SiteId) => string;
  /** Sleep for the simulated message time (default false). */
  delay?: boolean;
  /** Called after every message (used by the monitor's live feed). */
  onMessage?: (m: Message) => void;
  timeoutMs?: number;
}

let globalSeq = 0;

export class NetClient {
  readonly messages: Message[] = [];
  readonly phases: PhaseRecord[] = [];
  private currentPhase = "default";

  constructor(private opts: ClientOptions) {}

  /** Send one JSON request and record its traffic. */
  async call<T>(from: SiteId, to: SiteId, endpoint: string, body?: unknown, fragment?: string): Promise<T> {
    const reqText = body === undefined ? "" : JSON.stringify(body);
    const requestBytes = Buffer.byteLength(reqText);
    const msg: Message = {
      seq: ++globalSeq,
      phase: this.currentPhase,
      from,
      to,
      endpoint,
      fragment,
      requestBytes,
      responseBytes: 0,
      wanBytes: 0,
      simMs: 0,
      ok: false,
      at: Date.now(),
    };
    let resText = "";
    try {
      let res: Response;
      try {
        res = await fetch(this.opts.urlOf(to) + endpoint, {
          method: body === undefined ? "GET" : "POST",
          headers: body === undefined ? undefined : { "content-type": "application/json" },
          body: body === undefined ? undefined : reqText,
          signal: AbortSignal.timeout(this.opts.timeoutMs ?? 30_000),
        });
      } catch (e) {
        throw new SiteUnavailableError(to, (e as Error & { cause?: Error }).cause?.message ?? (e as Error).message);
      }
      resText = await res.text();
      msg.responseBytes = Buffer.byteLength(resText);
      if (!res.ok) {
        let m = resText;
        try {
          m = (JSON.parse(resText) as { error?: string }).error ?? resText;
        } catch {
          /* keep raw text */
        }
        throw new SiteRequestError(to, res.status, m);
      }
      msg.ok = true;
    } catch (e) {
      msg.error = (e as Error).message;
      throw e;
    } finally {
      const total = msg.requestBytes + msg.responseBytes;
      msg.wanBytes = from === to ? 0 : total;
      msg.simMs = messageTimeMs(from, to, total);
      this.messages.push(msg);
      this.opts.onMessage?.(msg);
      if (this.opts.delay && msg.simMs > 0) await new Promise((r) => setTimeout(r, msg.simMs));
    }
    return JSON.parse(resText) as T;
  }

  /**
   * Run a group of calls in parallel as one named phase. The phase's simulated
   * time is the time of its slowest message.
   */
  async phase<T>(name: string, tasks: Array<() => Promise<T>>): Promise<T[]> {
    const before = this.messages.length;
    const prev = this.currentPhase;
    this.currentPhase = name;
    try {
      return await Promise.all(tasks.map((t) => t()));
    } finally {
      this.currentPhase = prev;
      const msgs = this.messages.slice(before);
      this.phases.push({
        name,
        simMs: msgs.reduce((m, x) => Math.max(m, x.simMs), 0),
        messages: msgs.length,
        wanBytes: msgs.reduce((a, x) => a + x.wanBytes, 0),
      });
    }
  }

  totals(): { messages: number; requestBytes: number; responseBytes: number; wanBytes: number; simMs: number } {
    return {
      messages: this.messages.length,
      requestBytes: this.messages.reduce((a, m) => a + m.requestBytes, 0),
      responseBytes: this.messages.reduce((a, m) => a + m.responseBytes, 0),
      wanBytes: this.messages.reduce((a, m) => a + m.wanBytes, 0),
      simMs: this.phases.reduce((a, p) => a + p.simMs, 0),
    };
  }

  /** A fresh client with the same settings (one per query keeps traces separate). */
  fork(): NetClient {
    return new NetClient(this.opts);
  }
}
