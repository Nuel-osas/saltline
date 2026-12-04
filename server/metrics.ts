// POST /api/metrics: the browser's beacon (src/economy/v2/metrics). One event per request:
//
//   { "e": "<event>", "d": "<device id>" }      e: one of BROWSER_EVENTS or "heartbeat"; d: 32 hex characters
//
// and two game events, which also carry the game's random id (made in the browser) and its mode or result:
//
//   { "e": "game_start", "d": "<device id>", "g": "<game id>", "m": "raid" | "practice" | "skirmish" }
//   { "e": "game_end",   "d": "<device id>", "g": "<game id>", "m": <the same mode>, "r": "extracted" | "died" }
//
// Game events go only to Postgres (server/tracking.ts); the key-value store keeps its own daily counters as before.
//
// A `signin` also carries the player's sign-in token in `authorization: Bearer …`, and is counted only if the server
// can verify it (server/auth.ts): the browser's word that someone signed in is not taken. A verified sign-in is the
// one place this file touches the user record (server/users.ts: last seen, and one more visit).
//
// It always answers 204 with nothing in it, whatever happened, so it tells a caller nothing and a page never waits
// on it. Fails closed: anything that isn't exactly one known event from one well-formed device id is dropped, and so
// is anything over MAX_BEACON_BYTES, anything past the rate limits, and anything from a crawler or a headless
// browser. With no salt (server/counts.ts → Privacy) nothing is counted at all; with the key-value store off and no
// Postgres database, nothing is kept either.
//
// The client address is used for the rate limit, in memory, and is never written anywhere. Nothing is logged about
// a request but that the handler itself failed.
import { type AuthConfig, authConfig, bearer, deriveWallet, verifyToken } from "./auth.js";
import { BROWSER_EVENTS, type BrowserEvent, HEARTBEAT, countBeacon, countUser, metricsSalt } from "./counts.js";
import { RateLimiter, defaultIp } from "./faucet.js";
import { type Store, quietly, storeFor } from "./store.js";
import { type Db, GAME_MODES, GAME_RESULTS, type GameMode, type GameResult, type TrackedBeacon, dbFor, trackBeacon, trackSignin } from "./tracking.js";
import { sawUser } from "./users.js";

type Env = Record<string, string | undefined>;

/** A beacon is about 60 bytes. Anything over this is not one. */
export const MAX_BEACON_BYTES = 256;
/** The longest the handler works on one beacon (checking a sign-in, then one round trip to the store). */
export const BEACON_JOB_MS = 2500;

const DEVICE_ID = /^[a-f0-9]{32}$/;
const GAME_ID = DEVICE_ID;
export const GAME_EVENTS = ["game_start", "game_end"] as const;
const EVENTS: ReadonlySet<string> = new Set([...BROWSER_EVENTS, HEARTBEAT, ...GAME_EVENTS]);
/** Crawlers, link previews, headless browsers and scripts: none of them is a player. (Cubot is a phone maker.) */
const NOT_A_PLAYER = /(?<!cu)bot|crawl|spider|headless|lighthouse|prerender|preview|facebookexternalhit|whatsapp|curl|wget|python|node|undici|axios|postman/i;

export interface MetricsLimits {
  ip: RateLimiter;
  device: RateLimiter;
}

/**
 * Per minute: 240 beacons from one address (a whole room behind one router fits), 40 from one device (a player in a
 * raid sends about three). In memory per server instance, like the faucet's.
 */
export const newMetricsLimits = (): MetricsLimits => ({ ip: new RateLimiter(240, 60_000), device: new RateLimiter(40, 60_000) });
const sharedLimits = newMetricsLimits();

export interface MetricsDeps {
  store?: Store;
  /** Postgres; the default is the deployment's (tracking.ts → dbFor), null when it is off. */
  db?: Db | null;
  verify?: (token: string, cfg: AuthConfig) => Promise<string>;
  limits?: MetricsLimits;
  now?: () => number;
  log?: (line: string) => void;
  clientIp?: (request: Request) => string;
}

export type Beacon =
  | { event: BrowserEvent | typeof HEARTBEAT; device: string }
  | { event: "game_start"; device: string; game: string; mode: GameMode }
  | { event: "game_end"; device: string; game: string; mode: GameMode; result: GameResult };

/** A well-formed beacon, or null. Each event takes exactly its own fields and no others. */
export function parseBeacon(text: string): Beacon | null {
  if (Buffer.byteLength(text) > MAX_BEACON_BYTES) return null;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const { e, d, g, m, r, ...rest } = body as { e?: unknown; d?: unknown; g?: unknown; m?: unknown; r?: unknown };
  if (Object.keys(rest).length) return null;
  if (typeof e !== "string" || !EVENTS.has(e)) return null;
  if (typeof d !== "string" || !DEVICE_ID.test(d)) return null;
  if (e === "game_start" || e === "game_end") {
    if (typeof g !== "string" || !GAME_ID.test(g)) return null;
    if (typeof m !== "string" || !(GAME_MODES as readonly string[]).includes(m)) return null;
    if (e === "game_start") return r === undefined ? { event: e, device: d, game: g, mode: m as GameMode } : null;
    if (typeof r !== "string" || !(GAME_RESULTS as readonly string[]).includes(r)) return null;
    return { event: e, device: d, game: g, mode: m as GameMode, result: r as GameResult };
  }
  if (g !== undefined || m !== undefined || r !== undefined) return null;
  return { event: e as BrowserEvent | typeof HEARTBEAT, device: d };
}

export async function handleMetrics(request: Request, env: Env, deps: MetricsDeps = {}): Promise<Response> {
  const done = () => new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  try {
    if (request.method !== "POST") return done();
    if (NOT_A_PLAYER.test(request.headers.get("user-agent") ?? "bot")) return done();
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (!Number.isFinite(declared) || declared > MAX_BEACON_BYTES) return done();

    const limits = deps.limits ?? sharedLimits;
    const at = (deps.now ?? Date.now)();
    if (!limits.ip.take((deps.clientIp ?? defaultIp)(request), at)) return done();

    const beacon = parseBeacon(await request.text());
    if (!beacon) return done();
    if (!limits.device.take(beacon.device, at)) return done();

    await quietly(async () => {
      const store = deps.store ?? storeFor(env);
      const db = deps.db === undefined ? dbFor(env) : deps.db;
      const salt = metricsSalt(env);
      if ((store.kind === "off" && !db) || !salt) return;
      const counted = store.kind === "off" ? null : store;
      if (beacon.event !== "signin") {
        const isGame = beacon.event === "game_start" || beacon.event === "game_end";
        await Promise.all([
          counted && !isGame ? countBeacon(counted, salt, { event: beacon.event as BrowserEvent | typeof HEARTBEAT, device: beacon.device, at }) : null,
          db ? trackBeacon(db, salt, { ...beacon, at } as TrackedBeacon).catch(() => undefined) : null,
        ]);
        return;
      }

      // A sign-in counts only when the server can check it. No token, a bad one, or sign-in not set up here: dropped.
      const auth = authConfig(env);
      const token = auth.state === "on" ? bearer(request) : null;
      if (auth.state !== "on" || !token) return;
      let userId: string;
      try {
        userId = await (deps.verify ?? verifyToken)(token, auth.cfg);
      } catch {
        return;
      }
      const accountId = deriveWallet(auth.cfg, userId).accountId;
      await Promise.all([
        counted ? countBeacon(counted, salt, { event: "signin", device: beacon.device, at }) : null,
        counted ? countUser(counted, salt, { userId, at }) : null,
        counted ? sawUser(counted, { userId, accountId, at, as: "visit" }) : null,
        db ? trackSignin(db, salt, { device: beacon.device, userId, accountId, at }).catch(() => undefined) : null,
      ]);
    }, BEACON_JOB_MS);
    return done();
  } catch (e) {
    (deps.log ?? ((line: string) => console.log(line)))(`[metrics] failed ${JSON.stringify({ error: (e as Error)?.name })}`);
    return done();
  }
}
