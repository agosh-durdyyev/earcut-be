import postgres from "postgres";
import type { User } from "./auth.js";

// One Postgres for everything. Media files stay on the Railway volume (uploads/); rows point at them.
const url = process.env.DATABASE_URL;
export const sql = url
  ? postgres(url, { max: 5, idle_timeout: 30, ssl: url.includes("railway.internal") || url.includes("localhost") ? false : "prefer" })
  : null;

export function db() {
  if (!sql) throw new Error("DATABASE_URL is not set");
  return sql;
}

// Idempotent schema; runs on every boot. jsonb keeps the evolving shapes (analysis, plans, specs) flexible.
export async function migrate() {
  if (!sql) return console.warn("DATABASE_URL not set; running without a database");
  await sql`
    create table if not exists users (
      id text primary key,               -- Google "sub"
      email text not null,
      name text,
      picture text,
      created_at timestamptz not null default now(),
      last_login_at timestamptz not null default now()
    )`;
  await sql`
    create table if not exists registration_notifications (
      user_id text primary key references users(id) on delete cascade,
      registered_at timestamptz not null,
      next_attempt_at timestamptz not null default now(),
      attempts integer not null default 0
    )`;
  await sql`
    create table if not exists songs (
      id uuid primary key,
      owner_id text references users(id) on delete cascade,
      title text,
      artist text,
      file text not null,                -- path on the volume
      analysis jsonb not null,           -- durationSec, bpm, beats, bars, hook, lyrics, peaks
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    )`;
  await sql`
    create table if not exists plans (
      id uuid primary key,
      owner_id text references users(id) on delete cascade,
      song_id uuid references songs(id) on delete set null,
      artist text not null,
      title text not null,
      data jsonb not null,               -- markets[], errors[]
      created_at timestamptz not null default now()
    )`;
  await sql`
    create table if not exists brand_kits (
      id uuid primary key,
      owner_id text not null references users(id) on delete cascade,
      artist text not null,
      source_url text,
      style jsonb not null default '{}',
      voice jsonb not null default '{}',
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    )`;
  await sql`
    create table if not exists videos (
      id uuid primary key,
      owner_id text not null references users(id) on delete cascade,
      song_id uuid references songs(id) on delete cascade,
      pack_id uuid,
      template text not null,
      current_version int not null default 1,
      status text not null default 'draft',   -- draft | rendering | ready | failed
      url text,
      label text not null default 'ai_assisted',
      created_at timestamptz not null default now()
    )`;
  await sql`
    create table if not exists video_versions (
      video_id uuid not null references videos(id) on delete cascade,
      version int not null,
      spec jsonb not null,               -- VideoSpec
      created_at timestamptz not null default now(),
      primary key (video_id, version)
    )`;
  await sql`
    create table if not exists voiceovers (
      hash text primary key,
      language text not null,
      voice_id text not null,
      file text not null,
      words jsonb not null,
      created_at timestamptz not null default now()
    )`;
  await sql`
    create table if not exists approvals (
      token text primary key,            -- random 128-bit, bearer secret
      owner_id text not null references users(id) on delete cascade,
      pack_id uuid not null,
      decisions jsonb not null default '[]',
      expires_at timestamptz not null default now() + interval '14 days',
      created_at timestamptz not null default now()
    )`;
  await sql`
    create table if not exists chats (
      id uuid primary key,
      owner_id text not null references users(id) on delete cascade,
      title text not null,
      messages jsonb not null default '[]',   -- Claude API messages, append-only (thinking blocks kept as returned)
      ui jsonb not null default '[]',         -- what the chat panel renders: user / assistant text and tool cards
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    )`;
  await sql`
    create table if not exists video_shots (
      key text primary key,                   -- one paid-partnership video: plan, post, opening line and deal
      state jsonb,
      shots jsonb not null default '[]',
      updated_at timestamptz not null default now()
    )`;
  await sql`
    create table if not exists product_shots (
      key text primary key,                   -- hash of the deal's product photo, product and brand
      state jsonb,
      shots jsonb not null default '[]',
      updated_at timestamptz not null default now()
    )`;
  await sql`
    create table if not exists footage_cache (
      query text primary key,
      results jsonb not null,
      fetched_at timestamptz not null default now()
    )`;
  await sql`
    create table if not exists clips (
      id uuid primary key,
      owner_id text not null references users(id) on delete cascade,
      name text not null,
      file text not null,
      duration real not null,
      created_at timestamptz not null default now()
    )`;
  await sql`
    create table if not exists offers (
      id uuid primary key,
      owner_id text not null references users(id) on delete cascade,
      deal jsonb not null,               -- brand, product, brief, cta, image
      budget text,
      status text not null default 'open', -- open | accepted | closed
      accepted_by text references users(id) on delete set null,
      accepted_name text,
      plan_id uuid references plans(id) on delete set null,
      created_at timestamptz not null default now()
    )`;
  await sql`create index if not exists chats_owner on chats(owner_id, updated_at desc)`;
  await sql`create index if not exists songs_owner on songs(owner_id, created_at desc)`;
  await sql`create index if not exists plans_owner on plans(owner_id, created_at desc)`;
  await sql`create unique index if not exists brand_kits_owner_artist on brand_kits(owner_id, lower(artist))`;
  await sql`alter table users add column if not exists role text not null default 'artist'`; // artist | brand
  await sql`alter table users add column if not exists premium boolean not null default false`;
  await sql`alter table users add column if not exists profile jsonb not null default '{}'`; // { artist?, brand? } from onboarding (profile.ts)
  await sql`alter table offers add column if not exists details jsonb not null default '{}'`; // deliverables, deadline, dos, donts, usage, notes
  await sql`alter table offers add column if not exists amount numeric`;
  await sql`alter table offers add column if not exists currency text not null default 'EUR'`;
  await sql`alter table offers add column if not exists target_user text references users(id) on delete cascade`; // a bid to one premium artist
  await sql`alter table offers add column if not exists invoice_no int`;
  await sql`alter table offers add column if not exists accepted_at timestamptz`;
  await sql`alter table offers add column if not exists artist_paid_at timestamptz`;
  await sql`create index if not exists offers_accepted_plan on offers(plan_id, accepted_by) where status = 'accepted'`;
  await sql`
    create table if not exists applications (
      id uuid primary key,
      offer_id uuid not null references offers(id) on delete cascade,
      artist_id text not null references users(id) on delete cascade,
      artist_name text,
      plan_id uuid references plans(id) on delete set null,
      note text,
      status text not null default 'pending',   -- pending | approved | rejected
      created_at timestamptz not null default now(),
      unique (offer_id, artist_id)
    )`;
  await sql`create sequence if not exists invoice_seq start 1001`;
  await sql`alter table songs add column if not exists source jsonb`; // where an imported song came from (link, platform, artwork)
  await sql`alter table videos add column if not exists plan_id uuid references plans(id) on delete cascade`;
  await sql`alter table videos add column if not exists market text`;
  await sql`alter table videos add column if not exists post_index int`;
  await sql`alter table videos add column if not exists file text`;
  await sql`alter table videos add column if not exists rendered_version int`;
  await sql`alter table videos add column if not exists error text`;
  await sql`create unique index if not exists videos_post on videos(plan_id, market, post_index) where plan_id is not null`;
  await sql`create index if not exists videos_owner on videos(owner_id, created_at desc)`;
}

export async function upsertUser(u: User, notifyRegistration = false) {
  return db().begin(async (tx) => {
    const [created] = await tx`
      insert into users (id, email, name, picture) values (${u.sub}, ${u.email}, ${u.name ?? null}, ${u.picture ?? null})
      on conflict (id) do nothing returning created_at`;
    if (created) {
      if (notifyRegistration) await tx`insert into registration_notifications (user_id, registered_at) values (${u.sub}, ${created.created_at})`;
      return true;
    }
    await tx`update users set email = ${u.email}, name = ${u.name ?? null}, picture = ${u.picture ?? null}, last_login_at = now() where id = ${u.sub}`;
    return false;
  });
}

export type Role = "artist" | "brand";
export const isRole = (r: unknown): r is Role => r === "artist" || r === "brand";
export async function getRole(userId: string): Promise<Role> {
  const [r] = await db()`select role from users where id = ${userId}`;
  return r?.role === "brand" ? "brand" : "artist";
}
export async function setRole(userId: string, role: Role) {
  await db()`update users set role = ${role} where id = ${userId}`;
}
