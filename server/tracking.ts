// Tracking in Postgres (Neon): who plays and every game they play. Schema: server/sql/tracking.sql. What is kept and
// why: docs/DATA.md → "Postgres".
//
// It sits beside the older key-value store (server/store.ts) and follows the same three rules:
// - **The game never depends on it.** Callers give every write a time-box (store.ts → quietly) and go on without it.
// - **Unknown is not zero.** A read that failed is null, never 0.
// - **No secret or raw device id is stored.** A device is HMAC(salt, "device:" + id) (counts.ts → hashId). The Privy
//   user id is the key of that player's own row, as in the key-value store's user records.
//
// On when it is on: DATABASE_URL (or POSTGRES_URL, the name Vercel's Neon integration uses) set to a postgres:// URL.
// The schema it writes to is picked from Vercel's own VERCEL_ENV, so a local run or a preview never adds to the real
// numbers: `saltline` in production, `saltline_preview` on a preview, `saltline_dev` anywhere else.
// SALTLINE_DB_SCHEMA overrides it.
import { neon } from "@neondatabase/serverless";
import { hashId } from "./counts.js";

type Env = Record<string, string | undefined>;
export type Row = Record<string, unknown>;
export type Statement = [text: string, params: unknown[]];

export interface Db {
  /** Validated identifier: table names are written as `${schema}.users`. */
  readonly schema: string;
  query(text: string, params?: unknown[]): Promise<Row[]>;
  /** Several statements in one transaction (one HTTP round trip on Neon). */
  batch(statements: Statement[]): Promise<void>;
}

export const GAME_MODES = ["raid", "practice", "skirmish"] as const;
export type GameMode = (typeof GAME_MODES)[number];
export const GAME_RESULTS = ["extracted", "died"] as const;
export type GameResult = (typeof GAME_RESULTS)[number];

const SCHEMA = /^[a-z_][a-z0-9_]{0,62}$/;

export type DbConfig = { kind: "off"; problems: string[] } | { kind: "postgres"; url: string; schema: string };

/** Off unless a postgres:// URL is set. A malformed setting is off too, with its name (never its value) as the problem. */
export function dbConfig(env: Env): DbConfig {
  const url = (env.DATABASE_URL ?? env.POSTGRES_URL ?? "").trim();
  if (!url) return { kind: "off", problems: [] };
  if (!/^postgres(ql)?:\/\/\S+$/.test(url)) return { kind: "off", problems: ["DATABASE_URL"] };
  const fallback = env.VERCEL_ENV === "production" ? "saltline" : env.VERCEL_ENV === "preview" ? "saltline_preview" : "saltline_dev";
  const schema = (env.SALTLINE_DB_SCHEMA ?? "").trim() || fallback;
  if (!SCHEMA.test(schema)) return { kind: "off", problems: ["SALTLINE_DB_SCHEMA"] };
  return { kind: "postgres", url, schema };
}

/** Neon's HTTP driver: no connection to keep open, which suits a serverless function. */
export function neonDb(url: string, schema: string): Db {
  const sql = neon(url);
  return {
    schema,
    async query(text, params = []) {
      return (await sql.query(text, params)) as Row[];
    },
    async batch(statements) {
      if (!statements.length) return;
      await sql.transaction(statements.map(([text, params]) => sql.query(text, params)));
    },
  };
}

let cached: { key: string; db: Db } | null = null;

/** The deployment's database, or null when it is off. One client per URL and schema per server instance. */
export function dbFor(env: Env, log: (line: string) => void = (line) => console.warn(line)): Db | null {
  const cfg = dbConfig(env);
  if (cfg.kind === "off") {
    if (cfg.problems.length) log(`[db] off ${JSON.stringify({ problems: cfg.problems })}`);
    return null;
  }
  const key = `${cfg.url}\n${cfg.schema}`;
  if (cached?.key !== key) cached = { key, db: neonDb(cfg.url, cfg.schema) };
  return cached.db;
}

// ---------------------------------------------------------------------------------------------------------------
// Writes

const iso = (ms: number) => new Date(ms).toISOString();
const table = (db: Db, name: "users" | "devices" | "games" | "events") => `${db.schema}.${name}`;

function deviceSeen(db: Db, device: string, at: number, visit: boolean): Statement {
  return [
    `insert into ${table(db, "devices")} as d (id, first_seen, last_seen, visits) values ($1, $2, $2, $3)
     on conflict (id) do update set last_seen = greatest(d.last_seen, excluded.last_seen), visits = d.visits + excluded.visits`,
    [device, iso(at), visit ? 1 : 0],
  ];
}

function event(db: Db, name: string, at: number, device: string | null, game: string | null = null): Statement {
  return [`insert into ${table(db, "events")} (at, name, device_id, game_id) values ($1, $2, $3, $4)`, [iso(at), name, device, game]];
}

function userSeen(db: Db, u: { userId: string; accountId: string | null; at: number; sessions?: number; visits?: number }): Statement {
  return [
    `insert into ${table(db, "users")} as u (id, account_id, first_seen, last_seen, sessions, visits) values ($1, $2, $3, $3, $4, $5)
     on conflict (id) do update set account_id = coalesce(excluded.account_id, u.account_id),
       last_seen = greatest(u.last_seen, excluded.last_seen), sessions = u.sessions + excluded.sessions, visits = u.visits + excluded.visits`,
    [u.userId, u.accountId, iso(u.at), u.sessions ?? 0, u.visits ?? 0],
  ];
}

export type TrackedBeacon =
  | { event: string; device: string; at: number }
  | { event: "game_start"; device: string; at: number; game: string; mode: GameMode }
  | { event: "game_end"; device: string; at: number; game: string; mode: GameMode; result: GameResult };

/**
 * One beacon from a browser (already checked by server/metrics.ts → parseBeacon). A heartbeat only moves the
 * device's last-seen time.
 *
 * A game's start and end can arrive in either order (two requests a moment apart, handled at once), so either one
 * creates the game's row and the other fills in its half. The guards hold both ways: a game belongs to the device
 * that first named it, it ends once, and never before it started. Times are when each beacon arrived.
 */
export async function trackBeacon(db: Db, salt: string, b: TrackedBeacon): Promise<void> {
  const device = hashId(salt, "device", b.device);
  const statements: Statement[] = [deviceSeen(db, device, b.at, b.event === "visit")];
  if (b.event !== "heartbeat") statements.push(event(db, b.event, b.at, device, "game" in b ? b.game : null));
  if (b.event === "game_start" && "mode" in b) {
    statements.push([
      `insert into ${table(db, "games")} as g (id, device_id, mode, started_at) values ($1, $2, $3, $4)
       on conflict (id) do update set started_at = least(g.started_at, excluded.started_at) where g.device_id = excluded.device_id`,
      [b.game, device, b.mode, iso(b.at)],
    ]);
  }
  if (b.event === "game_end" && "result" in b) {
    statements.push([
      `insert into ${table(db, "games")} as g (id, device_id, mode, started_at, ended_at, result) values ($1, $2, $3, $4, $4, $5)
       on conflict (id) do update set ended_at = excluded.ended_at, result = excluded.result
       where g.device_id = excluded.device_id and g.ended_at is null and g.started_at <= excluded.ended_at`,
      [b.game, device, b.mode, iso(b.at), b.result],
    ]);
  }
  await db.batch(statements);
}

/** A sign-in the server verified, on this device: the player's row, and the device (with its games) tied to it. */
export async function trackSignin(db: Db, salt: string, s: { device: string; userId: string; accountId: string | null; at: number }): Promise<void> {
  const device = hashId(salt, "device", s.device);
  await db.batch([
    userSeen(db, { userId: s.userId, accountId: s.accountId, at: s.at, visits: 1 }),
    deviceSeen(db, device, s.at, false),
    [`update ${table(db, "devices")} set user_id = $2 where id = $1`, [device, s.userId]],
    event(db, "signin", s.at, device),
  ]);
}

/** The dock office handed a sign-in its wallet (server/session.ts). */
export async function trackSession(db: Db, s: { userId: string; accountId: string; at: number }): Promise<void> {
  await db.batch([userSeen(db, { ...s, sessions: 1 }), event(db, "session_issued", s.at, null)]);
}

/** The faucet issued a dock pass. `userId` null is a guest pass (sign-in off): counted, with no player to keep it under. */
export async function trackPass(db: Db, p: { userId: string | null; accountId: string; callsign: string; at: number }): Promise<void> {
  const statements: Statement[] = [event(db, "pass_issued", p.at, null)];
  if (p.userId) {
    statements.unshift([
      `insert into ${table(db, "users")} as u (id, account_id, callsign, first_seen, last_seen, pass_at) values ($1, $2, $3, $4, $4, $4)
       on conflict (id) do update set account_id = excluded.account_id, callsign = excluded.callsign,
         last_seen = greatest(u.last_seen, excluded.last_seen), pass_at = coalesce(u.pass_at, excluded.pass_at)`,
      [p.userId, p.accountId, p.callsign, iso(p.at)],
    ]);
  }
  await db.batch(statements);
}

// ---------------------------------------------------------------------------------------------------------------
// Reads (GET /api/stats → `tracking`)

export interface ModeCount {
  games: number;
  extracted: number;
  died: number;
  unfinished: number;
}

export interface TrackingDay {
  day: string;
  /** null for a day before tracking began: unknown, not 0. */
  visitors: number | null;
  players: number | null;
  signIns: number | null;
  games: number | null;
  raids: number | null;
  practice: number | null;
  skirmish: number | null;
  extracted: number | null;
  died: number | null;
}

export interface TrackingPlayer {
  /** Callsign, or "signed in ·abc123" / "guest ·abc123" (the end of an id: enough to tell rows apart). */
  name: string;
  signedIn: boolean;
  games: number;
  raids: number;
  practice: number;
  skirmish: number;
  extracted: number;
  died: number;
  firstPlayed: string;
  lastPlayed: string;
}

export interface TrackingStats {
  schema: string;
  /** When the first event arrived (ISO 8601), or null before any. */
  since: string | null;
  signedInPlayers: number;
  /** Devices that played at least one game and never signed in. */
  guestPlayers: number;
  devices: number;
  onlineNow: number;
  games: Record<GameMode, ModeCount> & { total: ModeCount };
  days: TrackingDay[];
  topPlayers: TrackingPlayer[];
}

export const TRACKING_DAYS = 14;
export const ONLINE_WINDOW_MS = 120_000;

const asIso = (v: unknown): string | null => {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "string" && !Number.isNaN(Date.parse(v))) return new Date(v).toISOString();
  return null;
};
const asInt = (v: unknown): number => (typeof v === "number" ? v : Number(v ?? 0));

/** Everything the stats answer shows, or null when any of it couldn't be read. */
export async function readTracking(db: Db, at: number, top = 10): Promise<TrackingStats | null> {
  try {
    const t = (name: "users" | "devices" | "games" | "events") => table(db, name);
    const today = iso(at).slice(0, 10);
    const [totals, modes, days, players] = await Promise.all([
      db.query(
        `select (select count(*) from ${t("users")})::int as users,
                (select count(*) from ${t("devices")})::int as devices,
                (select count(*) from ${t("devices")} d where d.user_id is null and exists (select 1 from ${t("games")} g where g.device_id = d.id))::int as guests,
                (select count(*) from ${t("devices")} where last_seen > $1)::int as online,
                (select min(at) from ${t("events")}) as since`,
        [iso(at - ONLINE_WINDOW_MS)],
      ),
      db.query(
        `select mode, count(*)::int as games, (count(*) filter (where result = 'extracted'))::int as extracted,
                (count(*) filter (where result = 'died'))::int as died, (count(*) filter (where ended_at is null))::int as unfinished
           from ${t("games")} group by mode`,
      ),
      db.query(
        `with d as (
           select ($1::date - i) as day, ($1::date - i)::timestamp at time zone 'UTC' as lo, ($1::date - i + 1)::timestamp at time zone 'UTC' as hi
             from generate_series(0, ${TRACKING_DAYS - 1}) as i)
         select to_char(d.day, 'YYYY-MM-DD') as day,
           (select count(distinct device_id) from ${t("events")} e where e.name = 'visit' and e.at >= d.lo and e.at < d.hi)::int as visitors,
           (select count(*) from ${t("events")} e where e.name = 'signin' and e.at >= d.lo and e.at < d.hi)::int as sign_ins,
           (select count(distinct coalesce(dv.user_id, 'd:' || dv.id)) from ${t("games")} g join ${t("devices")} dv on dv.id = g.device_id
              where g.started_at >= d.lo and g.started_at < d.hi)::int as players,
           g.games, g.raids, g.practice, g.skirmish, g.extracted, g.died
         from d cross join lateral (
           select count(*)::int as games, (count(*) filter (where mode = 'raid'))::int as raids,
                  (count(*) filter (where mode = 'practice'))::int as practice, (count(*) filter (where mode = 'skirmish'))::int as skirmish,
                  (count(*) filter (where result = 'extracted'))::int as extracted, (count(*) filter (where result = 'died'))::int as died
             from ${t("games")} where started_at >= d.lo and started_at < d.hi) g
         order by d.day desc`,
        [today],
      ),
      db.query(
        `select coalesce(dv.user_id, 'd:' || dv.id) as player, max(u.callsign) as callsign, bool_or(dv.user_id is not null) as signed_in,
                count(*)::int as games, (count(*) filter (where g.mode = 'raid'))::int as raids,
                (count(*) filter (where g.mode = 'practice'))::int as practice, (count(*) filter (where g.mode = 'skirmish'))::int as skirmish,
                (count(*) filter (where g.result = 'extracted'))::int as extracted, (count(*) filter (where g.result = 'died'))::int as died,
                min(g.started_at) as first_played, max(g.started_at) as last_played
           from ${t("games")} g join ${t("devices")} dv on dv.id = g.device_id left join ${t("users")} u on u.id = dv.user_id
          group by 1 order by games desc, last_played desc limit $1`,
        [Math.max(1, Math.min(100, Math.floor(top)))],
      ),
    ]);

    const tot = totals[0] ?? {};
    const since = asIso(tot.since);
    const sinceDay = since?.slice(0, 10) ?? null;
    const zero = (): ModeCount => ({ games: 0, extracted: 0, died: 0, unfinished: 0 });
    const games = { raid: zero(), practice: zero(), skirmish: zero(), total: zero() };
    for (const m of modes) {
      const mode = m.mode as GameMode;
      if (!(mode in games)) continue;
      const c = { games: asInt(m.games), extracted: asInt(m.extracted), died: asInt(m.died), unfinished: asInt(m.unfinished) };
      games[mode] = c;
      for (const k of Object.keys(c) as (keyof ModeCount)[]) games.total[k] += c[k];
    }

    return {
      schema: db.schema,
      since,
      signedInPlayers: asInt(tot.users),
      guestPlayers: asInt(tot.guests),
      devices: asInt(tot.devices),
      onlineNow: asInt(tot.online),
      games,
      days: days.map((d) => {
        const day = String(d.day);
        const known = sinceDay !== null && day >= sinceDay;
        const n = (v: unknown) => (known ? asInt(v) : null);
        return {
          day,
          visitors: n(d.visitors),
          players: n(d.players),
          signIns: n(d.sign_ins),
          games: n(d.games),
          raids: n(d.raids),
          practice: n(d.practice),
          skirmish: n(d.skirmish),
          extracted: n(d.extracted),
          died: n(d.died),
        };
      }),
      topPlayers: players.map((p) => {
        const id = String(p.player);
        const signedIn = p.signed_in === true;
        return {
          name: typeof p.callsign === "string" && p.callsign ? p.callsign : `${signedIn ? "signed in" : "guest"} ·${id.slice(-6)}`,
          signedIn,
          games: asInt(p.games),
          raids: asInt(p.raids),
          practice: asInt(p.practice),
          skirmish: asInt(p.skirmish),
          extracted: asInt(p.extracted),
          died: asInt(p.died),
          firstPlayed: asIso(p.first_played) ?? "",
          lastPlayed: asIso(p.last_played) ?? "",
        };
      }),
    };
  } catch {
    return null;
  }
}
