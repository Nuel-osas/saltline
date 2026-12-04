// Tracking in Postgres (server/tracking.ts, server/sql/tracking.sql), against a real Postgres running in this process
// (PGlite), so nothing here needs a network or touches a real database. Each test gets its own schema.
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashId } from "../server/counts";
import { handleMetrics, newMetricsLimits, parseBeacon } from "../server/metrics";
import { passIssued, sessionIssued } from "../server/record";
import { handleStats, newStatsLimit } from "../server/stats";
import { offStore } from "../server/store";
import { type Db, type Row, dbConfig, readTracking, trackBeacon, trackPass, trackSignin } from "../server/tracking";

interface MigrateScript {
  statements(sqlText: string, schema: string): string[];
}
const migratePath = "../scripts/db-migrate.mjs";
const loadMigrate = async () => (await import(/* @vite-ignore */ migratePath)) as MigrateScript;

const SALT = "metrics-salt-for-tests-0123456789";
const ENV = { METRICS_SALT: SALT, PRIVY_APP_ID: "cmtestappid0000000000000a", WALLET_SECRET: "s".repeat(48) };
const DEV_A = "a".repeat(32);
const DEV_B = "b".repeat(32);
const GAME_1 = "1".repeat(32);
const GAME_2 = "2".repeat(32);
const ALICE = "did:privy:cmalice000000000000000001";
const T0 = Date.UTC(2026, 11, 4, 12, 0, 0);
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

let pg: PGlite;
let schemas = 0;
const SQL = readFileSync(new URL("../server/sql/tracking.sql", import.meta.url), "utf8");

beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
});
afterAll(async () => {
  await pg?.close();
});

async function fresh(): Promise<Db> {
  const schema = `t${++schemas}`;
  const { statements } = await loadMigrate();
  for (const st of statements(SQL, schema)) await pg.exec(st);
  return {
    schema,
    async query(text, params = []) {
      return (await pg.query(text, params)).rows as Row[];
    },
    async batch(list) {
      await pg.transaction(async (tx) => {
        for (const [text, params] of list) await tx.query(text, params);
      });
    },
  };
}

const rows = (db: Db, sql: string) => db.query(sql.replaceAll("$s", db.schema));

describe("the schema", () => {
  it("applies, and applies again without harm", async () => {
    const { statements } = await loadMigrate();
    const list = statements(SQL, "again");
    expect(list.length).toBeGreaterThanOrEqual(10);
    for (let round = 0; round < 2; round++) for (const st of list) await pg.exec(st);
    const tables = await pg.query<{ table_name: string }>("select table_name from information_schema.tables where table_schema = 'again' order by 1");
    expect(tables.rows.map((r) => r.table_name)).toEqual(["devices", "events", "games", "users"]);
  });

  it("refuses a schema name that isn't a plain identifier", async () => {
    const { statements } = await loadMigrate();
    expect(() => statements(SQL, "x; drop table y")).toThrow();
    expect(() => statements(SQL, "Saltline")).toThrow();
  });
});

describe("when it is on, and where it writes", () => {
  const url = "postgresql://u:p@host.example/db?sslmode=require";
  it("is off with no URL, and off (naming the setting, not its value) with a bad one", () => {
    expect(dbConfig({})).toEqual({ kind: "off", problems: [] });
    expect(dbConfig({ DATABASE_URL: "mysql://nope" })).toEqual({ kind: "off", problems: ["DATABASE_URL"] });
    expect(dbConfig({ DATABASE_URL: url, SALTLINE_DB_SCHEMA: "bad-name" })).toEqual({ kind: "off", problems: ["SALTLINE_DB_SCHEMA"] });
  });
  it("keeps production, previews and local runs in separate schemas", () => {
    expect(dbConfig({ DATABASE_URL: url, VERCEL_ENV: "production" })).toMatchObject({ kind: "postgres", schema: "saltline" });
    expect(dbConfig({ DATABASE_URL: url, VERCEL_ENV: "preview" })).toMatchObject({ schema: "saltline_preview" });
    expect(dbConfig({ DATABASE_URL: url })).toMatchObject({ schema: "saltline_dev" });
    expect(dbConfig({ POSTGRES_URL: url, SALTLINE_DB_SCHEMA: "mine" })).toMatchObject({ schema: "mine" });
  });
});

describe("game beacons are read strictly", () => {
  const b = (o: object) => parseBeacon(JSON.stringify(o));
  it("takes a start with an id and a mode, and an end with an id and a result", () => {
    expect(b({ e: "game_start", d: DEV_A, g: GAME_1, m: "skirmish" })).toEqual({ event: "game_start", device: DEV_A, game: GAME_1, mode: "skirmish" });
    expect(b({ e: "game_end", d: DEV_A, g: GAME_1, m: "raid", r: "died" })).toEqual({ event: "game_end", device: DEV_A, game: GAME_1, mode: "raid", result: "died" });
  });
  it("drops anything else", () => {
    expect(b({ e: "game_start", d: DEV_A, m: "raid" })).toBeNull(); // no id
    expect(b({ e: "game_start", d: DEV_A, g: "xyz", m: "raid" })).toBeNull(); // bad id
    expect(b({ e: "game_start", d: DEV_A, g: GAME_1, m: "pvp" })).toBeNull(); // unknown mode
    expect(b({ e: "game_start", d: DEV_A, g: GAME_1, m: "raid", r: "died" })).toBeNull(); // a result on a start
    expect(b({ e: "game_end", d: DEV_A, g: GAME_1, m: "raid", r: "won" })).toBeNull(); // unknown result
    expect(b({ e: "game_end", d: DEV_A, g: GAME_1, r: "died" })).toBeNull(); // an end without its mode
    expect(b({ e: "visit", d: DEV_A, g: GAME_1 })).toBeNull(); // a game id on anything else
    expect(b({ e: "game_end", d: DEV_A, g: GAME_1, m: "raid", r: "died", x: 1 })).toBeNull(); // an extra field
  });
});

describe("what is written", () => {
  it("a visit: the device (hashed, never the browser's own id) and the event; a heartbeat only moves last seen", async () => {
    const db = await fresh();
    await trackBeacon(db, SALT, { event: "visit", device: DEV_A, at: T0 });
    await trackBeacon(db, SALT, { event: "heartbeat", device: DEV_A, at: T0 + 60_000 });
    const [dev] = await rows(db, "select id, visits, first_seen, last_seen from $s.devices");
    expect(dev.id).toBe(hashId(SALT, "device", DEV_A));
    expect(dev.id).not.toContain(DEV_A);
    expect(dev.visits).toBe(1);
    expect((dev.last_seen as Date).getTime() - (dev.first_seen as Date).getTime()).toBe(60_000);
    expect((await rows(db, "select name from $s.events")).map((r) => r.name)).toEqual(["visit"]);
  });

  it("a game: started, then ended once, only by the device that started it, never before it started", async () => {
    const db = await fresh();
    await trackBeacon(db, SALT, { event: "game_start", device: DEV_A, game: GAME_1, mode: "raid", at: T0 });
    await trackBeacon(db, SALT, { event: "game_start", device: DEV_A, game: GAME_1, mode: "practice", at: T0 + 5 }); // a repeat: ignored
    await trackBeacon(db, SALT, { event: "game_end", device: DEV_B, game: GAME_1, mode: "raid", result: "extracted", at: T0 + 1000 }); // another device
    await trackBeacon(db, SALT, { event: "game_end", device: DEV_A, game: GAME_1, mode: "raid", result: "died", at: T0 - 1000 }); // before the start
    let [g] = await rows(db, "select mode, result, ended_at from $s.games");
    expect(g).toMatchObject({ mode: "raid", result: null, ended_at: null });
    await trackBeacon(db, SALT, { event: "game_end", device: DEV_A, game: GAME_1, mode: "raid", result: "died", at: T0 + 90_000 });
    await trackBeacon(db, SALT, { event: "game_end", device: DEV_A, game: GAME_1, mode: "raid", result: "extracted", at: T0 + 95_000 }); // a second end
    [g] = await rows(db, "select result, ended_at from $s.games");
    expect(g.result).toBe("died");
    expect((g.ended_at as Date).getTime()).toBe(T0 + 90_000);
  });

  it("an end that arrives before its start still records the game, and the late start doesn't undo it", async () => {
    const db = await fresh();
    await trackBeacon(db, SALT, { event: "game_end", device: DEV_A, game: GAME_1, mode: "practice", result: "died", at: T0 });
    await trackBeacon(db, SALT, { event: "game_start", device: DEV_A, game: GAME_1, mode: "practice", at: T0 + 3 });
    await trackBeacon(db, SALT, { event: "game_start", device: DEV_B, game: GAME_1, mode: "raid", at: T0 + 4 }); // another device: ignored
    const all = await rows(db, "select mode, result, device_id from $s.games");
    expect(all).toEqual([{ mode: "practice", result: "died", device_id: hashId(SALT, "device", DEV_A) }]);
  });

  it("a sign-in ties the device, and the games played on it before, to the player; a pass gives the callsign", async () => {
    const db = await fresh();
    await trackBeacon(db, SALT, { event: "game_start", device: DEV_A, game: GAME_1, mode: "practice", at: T0 });
    await trackSignin(db, SALT, { device: DEV_A, userId: ALICE, accountId: "acct.testnet", at: T0 + 10 });
    await trackPass(db, { userId: ALICE, accountId: "acct.testnet", callsign: "RURU123", at: T0 + 20 });
    await trackBeacon(db, SALT, { event: "game_start", device: DEV_A, game: GAME_2, mode: "raid", at: T0 + 30 });
    const [u] = await rows(db, "select account_id, callsign, visits, pass_at from $s.users");
    expect(u).toMatchObject({ account_id: "acct.testnet", callsign: "RURU123", visits: 1 });
    const s = await readTracking(db, T0 + 60);
    expect(s?.signedInPlayers).toBe(1);
    expect(s?.guestPlayers).toBe(0);
    expect(s?.topPlayers).toEqual([expect.objectContaining({ name: "RURU123", signedIn: true, games: 2, raids: 1, practice: 1 })]);
  });

  it("a guest pass (sign-in off) is counted as an event and makes no player", async () => {
    const db = await fresh();
    await trackPass(db, { userId: null, accountId: "guest.testnet", callsign: "GUEST1", at: T0 });
    expect(await rows(db, "select count(*)::int as n from $s.users")).toEqual([{ n: 0 }]);
    expect((await rows(db, "select name from $s.events")).map((r) => r.name)).toEqual(["pass_issued"]);
  });
});

describe("what the stats read", () => {
  it("totals by mode, today's numbers, unknown (not 0) before tracking began, and who is online", async () => {
    const db = await fresh();
    const day = 86_400_000;
    await trackBeacon(db, SALT, { event: "visit", device: DEV_A, at: T0 - day });
    await trackBeacon(db, SALT, { event: "game_start", device: DEV_A, game: GAME_1, mode: "raid", at: T0 - day });
    await trackBeacon(db, SALT, { event: "game_end", device: DEV_A, game: GAME_1, mode: "raid", result: "extracted", at: T0 - day + 60_000 });
    await trackBeacon(db, SALT, { event: "visit", device: DEV_B, at: T0 });
    await trackBeacon(db, SALT, { event: "game_start", device: DEV_B, game: GAME_2, mode: "skirmish", at: T0 });
    await trackBeacon(db, SALT, { event: "game_start", device: DEV_B, game: "3".repeat(32), mode: "skirmish", at: T0 + 1 });
    await trackBeacon(db, SALT, { event: "game_end", device: DEV_B, game: GAME_2, mode: "raid", result: "died", at: T0 + 30_000 });

    const s = (await readTracking(db, T0 + 60_000))!;
    expect(s.schema).toBe(db.schema);
    expect(s.since).toBe(new Date(T0 - day).toISOString());
    expect([s.devices, s.guestPlayers, s.signedInPlayers, s.onlineNow]).toEqual([2, 2, 0, 1]);
    expect(s.games.raid).toEqual({ games: 1, extracted: 1, died: 0, unfinished: 0 });
    expect(s.games.skirmish).toEqual({ games: 2, extracted: 0, died: 1, unfinished: 1 });
    expect(s.games.total).toEqual({ games: 3, extracted: 1, died: 1, unfinished: 1 });
    expect(s.days).toHaveLength(14);
    expect(s.days[0]).toEqual({ day: "2026-12-04", visitors: 1, players: 1, signIns: 0, games: 2, raids: 0, practice: 0, skirmish: 2, extracted: 0, died: 1 });
    expect(s.days[1]).toMatchObject({ day: "2026-12-03", visitors: 1, games: 1, raids: 1, extracted: 1 });
    expect(s.days[2]).toMatchObject({ day: "2026-12-02", visitors: null, games: null }); // before the first event
    expect(s.topPlayers.map((p) => [p.name.startsWith("guest ·"), p.games])).toEqual([
      [true, 2],
      [true, 1],
    ]);
  });

  it("answers null, not zeros, when the database can't be read", async () => {
    const broken: Db = { schema: "x", query: async () => Promise.reject(new Error("down")), batch: async () => undefined };
    expect(await readTracking(broken, T0)).toBeNull();
  });
});

describe("through the real endpoints", () => {
  const post = (body: object, headers: Record<string, string> = {}) =>
    new Request("http://localhost/api/metrics", { method: "POST", headers: { "user-agent": UA, "x-forwarded-for": "203.0.113.9", ...headers }, body: JSON.stringify(body) });

  it("POST /api/metrics writes games to Postgres with the key-value store off; with no salt it keeps nothing", async () => {
    const db = await fresh();
    const deps = { store: offStore(), db, limits: newMetricsLimits(), now: () => T0, verify: async () => ALICE };
    for (const body of [
      { e: "visit", d: DEV_A },
      { e: "game_start", d: DEV_A, g: GAME_1, m: "practice" },
      { e: "game_end", d: DEV_A, g: GAME_1, m: "practice", r: "extracted" },
    ])
      expect((await handleMetrics(post(body), ENV, deps)).status).toBe(204);
    expect((await handleMetrics(post({ e: "signin", d: DEV_A }, { authorization: "Bearer tok_" + "a".repeat(40) }), ENV, deps)).status).toBe(204);
    expect(await rows(db, "select mode, result from $s.games")).toEqual([{ mode: "practice", result: "extracted" }]);
    expect(await rows(db, "select d.user_id from $s.devices d")).toEqual([{ user_id: ALICE }]);

    const quiet = await fresh();
    const noSalt = { PRIVY_APP_ID: ENV.PRIVY_APP_ID };
    await handleMetrics(post({ e: "game_start", d: DEV_B, g: GAME_2, m: "raid" }), noSalt, { ...deps, db: quiet });
    expect(await rows(quiet, "select count(*)::int as n from $s.events")).toEqual([{ n: 0 }]);
  });

  it("a sign-in's wallet and a dock pass, recorded by the server, reach the player's row", async () => {
    const db = await fresh();
    await sessionIssued(ENV, { userId: ALICE, accountId: "acct.testnet", at: T0 }, { store: offStore(), db });
    await passIssued(ENV, { userId: ALICE, accountId: "acct.testnet", callsign: "RURU123", at: T0 + 1 }, { store: offStore(), db });
    expect(await rows(db, "select callsign, sessions from $s.users")).toEqual([{ callsign: "RURU123", sessions: 1 }]);
    expect((await rows(db, "select name from $s.events order by id")).map((r) => r.name)).toEqual(["session_issued", "pass_issued"]);
  });

  it("GET /api/stats carries the Postgres numbers as `tracking`", async () => {
    const db = await fresh();
    await trackBeacon(db, SALT, { event: "game_start", device: DEV_A, game: GAME_1, mode: "raid", at: T0 });
    const token = "admin-token-for-tests-0123456789";
    const res = await handleStats(new Request("http://localhost/api/stats", { headers: { authorization: `Bearer ${token}` } }), { STATS_ADMIN_TOKEN: token }, { store: offStore(), db, limit: newStatsLimit(), now: () => T0 + 1000 });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { tracking: { games: { raid: { games: number } } } };
    expect(body.tracking.games.raid.games).toBe(1);
  });
});

describe("npm run stats", () => {
  interface StatsScript {
    formatStats(stats: unknown): string[];
  }
  const statsPath = "../scripts/stats.mjs";
  const loadStats = async () => (await import(/* @vite-ignore */ statsPath)) as StatsScript;

  it("prints players, games by mode, the days and the top players from a real reading", async () => {
    const db = await fresh();
    await trackBeacon(db, SALT, { event: "visit", device: DEV_A, at: T0 });
    await trackBeacon(db, SALT, { event: "game_start", device: DEV_A, game: GAME_1, mode: "skirmish", at: T0 });
    await trackBeacon(db, SALT, { event: "game_end", device: DEV_A, game: GAME_1, mode: "raid", result: "died", at: T0 + 5000 });
    const tracking = await readTracking(db, T0 + 10_000);
    const text = (await loadStats()).formatStats({ ok: true, store: "off", at: new Date(T0).toISOString(), tracking }).join("\n");
    expect(text).toContain("Players: 0 signed in, 1 guests");
    expect(text).toMatch(/skirmish\s+1\s+0\s+1\s+0/);
    expect(text).toMatch(/2026-12-04 today\s+1\s+1\s+0\s+1/);
    expect(text).toContain("Top players by games");
    expect(text).not.toContain("Older daily counters"); // the key-value store is off there
  });

  it("says unknown, never 0, when Postgres couldn't be read", async () => {
    const text = (await loadStats()).formatStats({ ok: true, store: "off", at: new Date(T0).toISOString(), tracking: null }).join("\n");
    expect(text).toContain("unknown");
    expect(text).not.toMatch(/Players: 0/);
  });
});
