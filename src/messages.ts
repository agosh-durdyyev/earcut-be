import { randomUUID } from "node:crypto";
import { db } from "./db.js";
import { UserError } from "./store.js";

// Inbox between a brand and an artist, one thread per (offer, artist), like a booking chat.
// An artist can open a thread on any offer they can see (open, a bid to them, or one they applied to or won).
// A brand can write to an artist who applied, was bid, or won the offer. Reads are tracked per user and thread.

export async function migrateMessages() {
  const sql = db();
  await sql`
    create table if not exists messages (
      id uuid primary key,
      offer_id uuid not null references offers(id) on delete cascade,
      artist_id text not null references users(id) on delete cascade,
      sender_id text not null references users(id) on delete cascade,
      body text not null,
      created_at timestamptz not null default now()
    )`;
  await sql`create index if not exists messages_thread on messages(offer_id, artist_id, created_at)`;
  await sql`
    create table if not exists thread_reads (
      user_id text not null references users(id) on delete cascade,
      offer_id uuid not null references offers(id) on delete cascade,
      artist_id text not null references users(id) on delete cascade,
      read_at timestamptz not null default now(),
      primary key (user_id, offer_id, artist_id)
    )`;
}

const name = (alias: string) => `coalesce(nullif(${alias}.profile->'artist'->>'name', ''), ${alias}.name, ${alias}.email)`;
const brandName = (alias: string) => `coalesce(nullif(${alias}.profile->'brand'->>'company', ''), ${alias}.name, ${alias}.email)`;

// Who may read and write a thread: the offer's brand, or the artist the thread is with (if the offer is visible to them).
async function access(userId: string, offerId: string, artistId: string) {
  const [o] = await db()`select owner_id, status, target_user, accepted_by from offers where id = ${offerId}`;
  if (!o) return null;
  const [applied] = await db()`select 1 from applications where offer_id = ${offerId} and artist_id = ${artistId}`;
  const [started] = await db()`select 1 from messages where offer_id = ${offerId} and artist_id = ${artistId} limit 1`;
  const involved = !!applied || o.target_user === artistId || o.accepted_by === artistId;
  if (userId === o.owner_id) {
    if (artistId === o.owner_id) return null;
    return involved || started ? "brand" : null;
  }
  if (userId !== artistId) return null;
  const visible = involved || !!started || (o.status === "open" && !o.target_user);
  return visible ? "artist" : null;
}

export async function listThreads(userId: string) {
  const rows = await db().unsafe(`
    with threads as (
      select distinct offer_id, artist_id from messages
      union select offer_id, artist_id from applications
      union select id, target_user from offers where target_user is not null
    )
    select t.offer_id, t.artist_id, o.owner_id, o.deal->>'brand' as brand, o.deal->>'product' as product, o.status,
           ${name("a")} as artist_name, ${brandName("b")} as brand_account,
           m.body as last_body, m.created_at as last_at, m.sender_id as last_sender,
           (select count(*)::int from messages x where x.offer_id = t.offer_id and x.artist_id = t.artist_id and x.sender_id <> $1
              and x.created_at > coalesce((select read_at from thread_reads r where r.user_id = $1 and r.offer_id = t.offer_id and r.artist_id = t.artist_id), 'epoch')) as unread
    from threads t
    join offers o on o.id = t.offer_id
    join users a on a.id = t.artist_id
    join users b on b.id = o.owner_id
    left join lateral (select body, created_at, sender_id from messages x where x.offer_id = t.offer_id and x.artist_id = t.artist_id order by created_at desc limit 1) m on true
    where (o.owner_id = $1 or t.artist_id = $1) and t.artist_id <> o.owner_id
    order by coalesce(m.created_at, o.created_at) desc
    limit 200`, [userId]);
  return rows.map((r) => {
    const asBrand = r.owner_id === userId;
    return {
      offerId: r.offer_id, artistId: r.artist_id, product: r.product, brand: r.brand, status: r.status,
      with: asBrand ? r.artist_name : r.brand || r.brand_account, as: asBrand ? "brand" : "artist",
      last: r.last_body ? { body: String(r.last_body).slice(0, 140), at: r.last_at, mine: r.last_sender === userId } : null,
      unread: r.unread,
    };
  });
}

export async function unreadCount(userId: string) {
  const threads = await listThreads(userId);
  return threads.reduce((n, t) => n + t.unread, 0);
}

export async function readThread(userId: string, offerId: string, artistId: string) {
  const as = await access(userId, offerId, artistId);
  if (!as) return null;
  const [o] = await db().unsafe(`select o.deal->>'brand' as brand, o.deal->>'product' as product, o.status, o.amount, o.currency, o.budget,
      ${name("a")} as artist_name from offers o join users a on a.id = $2 where o.id = $1`, [offerId, artistId]);
  const messages = await db()`select id, sender_id, body, created_at from messages where offer_id = ${offerId} and artist_id = ${artistId} order by created_at limit 500`;
  await db()`insert into thread_reads (user_id, offer_id, artist_id) values (${userId}, ${offerId}, ${artistId})
    on conflict (user_id, offer_id, artist_id) do update set read_at = now()`;
  return {
    as, offer: { offerId, brand: o.brand, product: o.product, status: o.status, amount: o.amount === null ? null : Number(o.amount), currency: o.currency, budget: o.budget },
    with: as === "brand" ? o.artist_name : o.brand,
    messages: messages.map((m) => ({ id: m.id, mine: m.sender_id === userId, body: m.body, at: m.created_at })),
  };
}

export async function sendMessage(userId: string, offerId: string, artistId: string, body: string) {
  const text = body.trim().slice(0, 2000);
  if (!text) throw new UserError("write a message");
  if (!(await access(userId, offerId, artistId))) throw new UserError("conversation not found");
  const id = randomUUID();
  await db()`insert into messages (id, offer_id, artist_id, sender_id, body) values (${id}, ${offerId}, ${artistId}, ${userId}, ${text})`;
  await db()`insert into thread_reads (user_id, offer_id, artist_id) values (${userId}, ${offerId}, ${artistId})
    on conflict (user_id, offer_id, artist_id) do update set read_at = now()`;
  return id;
}
