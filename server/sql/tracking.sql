-- Saltline tracking in Postgres: who plays, and every game they play (docs/DATA.md → "Postgres").
--
-- {{schema}} is replaced by scripts/db-migrate.mjs (and the tests) with the schema the numbers belong to:
-- `saltline` for the deployed game, `saltline_preview` for Vercel previews, `saltline_dev` for a local run.
-- Keeping them apart means a local test can never add to the real numbers.
--
-- Safe to run again: every statement is "if not exists". Statements are separated by a semicolon at the end of a
-- line, which is how the migration script splits them (so no semicolons at line ends inside a statement).
--
-- What is never stored: an email address, a name, an IP address, a key, a token, or a browser's own device id. A
-- device appears only as HMAC-SHA256(salt, "device:" + id) cut to 32 hex characters (server/counts.ts → hashId).

create schema if not exists {{schema}};

-- One row per Google sign-in (Privy user id), written by the server when it checks the sign-in itself.
create table if not exists {{schema}}.users (
  id          text primary key,
  account_id  text,
  callsign    text,
  first_seen  timestamptz not null,
  last_seen   timestamptz not null,
  sessions    integer not null default 0,
  visits      integer not null default 0,
  pass_at     timestamptz
);

-- One row per browser (hashed). user_id is set once a sign-in is verified on it, which also gives that player every
-- game played on the device before signing in.
create table if not exists {{schema}}.devices (
  id          text primary key,
  user_id     text references {{schema}}.users (id) on delete set null,
  first_seen  timestamptz not null,
  last_seen   timestamptz not null,
  visits      integer not null default 0
);
create index if not exists devices_user_id on {{schema}}.devices (user_id);
create index if not exists devices_last_seen on {{schema}}.devices (last_seen);

-- One row per game. The id is random, made by the browser when the game starts, and only the device that started a
-- game can end it. A game with no end is one the player left (closed the tab, went back to the lobby).
create table if not exists {{schema}}.games (
  id          text primary key,
  device_id   text not null references {{schema}}.devices (id) on delete cascade,
  mode        text not null check (mode in ('raid', 'practice', 'skirmish')),
  started_at  timestamptz not null,
  ended_at    timestamptz,
  result      text check (result in ('extracted', 'died'))
);
create index if not exists games_device_id on {{schema}}.games (device_id);
create index if not exists games_started_at on {{schema}}.games (started_at);

-- Every event as it arrived (heartbeats excepted: they only move devices.last_seen).
create table if not exists {{schema}}.events (
  id          bigserial primary key,
  at          timestamptz not null,
  name        text not null,
  device_id   text,
  game_id     text
);
create index if not exists events_at on {{schema}}.events (at);
create index if not exists events_name_at on {{schema}}.events (name, at);
